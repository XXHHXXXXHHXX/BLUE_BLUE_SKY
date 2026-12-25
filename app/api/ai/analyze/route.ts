/** AI 分析接口 - 解析请求并交给 Agent 运行时编排
 *
 * 具体工具组装、system prompt、模型调用与流式协议映射都在
 * `src/server/ai/agentRuntime.ts`，这里只负责 HTTP 层。
 *
 * 数据分析树场景：请求可带 treeId/nodeId，服务端据此
 *   1. 把工作区根切到该节点目录（工具读写落在会话自己的目录）
 *   2. 把祖先节点的分析脉络拼进 system prompt（相当于「继承上下文」）
 */
import { NextRequest, NextResponse } from 'next/server';
import { runAgentStream, SSE_HEADERS } from '@/src/server/ai/agentRuntime';
import { nodeWorkspaceDir } from '@/src/server/storage/analysisTreeStore';
import { collectAncestors } from '@/src/server/ai/analysisTreeLogic';
import { ensureSamplesFiles } from '@/src/server/ai/reportToCsv';
import { getReportById } from '@/src/server/storage/reportStore';
import type { AnalysisTree, AnalysisCanvasBlock, AnalysisStep } from '@/src/types/analysisTree';

export async function POST(request: NextRequest) {
  try {
    const { messages, clientId, bypass, treeId, nodeId, tree, ancestorContext, priorCanvas, priorAssistantText, priorSteps, autoResearch } =
      (await request.json()) as {
        messages: Array<{ role: string; content: unknown }>;
        clientId?: string;
        bypass?: boolean;
        /** 数据分析树：定位节点工作目录；带上 treeId/nodeId 即视为数据分析场景 */
        treeId?: string;
        nodeId?: string;
        /** 客户端带上整棵树快照，便于服务端计算祖先脉络（可选） */
        tree?: AnalysisTree;
        /** 客户端直接给祖先脉络文本（优先于 tree 计算） */
        ancestorContext?: string;
        /** 续跑时前端带回的本轮已画好的画布块（保证服务端落库画布完整） */
        priorCanvas?: AnalysisCanvasBlock[];
        /** 续跑时前端带回的本轮已累积助手正文与步骤（保证落库完整） */
        priorAssistantText?: string;
        priorSteps?: AnalysisStep[];
        /** 自主研究：服务端在同一请求内自动续跑（不停深挖） */
        autoResearch?: boolean;
      };
    const modelName = process.env.AI_MODEL_NAME || 'gpt-4o-mini';

    // 工作区根：按树节点隔离
    let workspaceRoot: string | undefined;
    if (treeId && nodeId) {
      workspaceRoot = nodeWorkspaceDir(treeId, nodeId);
    }

    // 祖先上下文：优先用客户端传的，其次按 tree 计算
    let context = ancestorContext || '';
    if (!context && tree && nodeId) {
      const chain = collectAncestors(tree, nodeId);
      if (chain.length) {
        context = chain
          .map((n) => {
            const turns = n.turns.map((t) => `${t.role === 'user' ? '用户' : '助手'}：${t.content}`).join('\n');
            return `【${n.kind === 'merge' ? '合并点' : n.kind === 'root' ? '起点' : '分析步骤'} · ${n.title}】\n${turns}`;
          })
          .join('\n\n');
      }
    }

    const extraSystem = context
      ? '以下是本分析分支到目前为止的脉络（来自祖先节点）。请在此基础上继续分析，不要重复已完成的工作：\n' +
        context +
        '\n你的工作目录里保留着这些分析产出的文件，可随时读取。'
      : undefined;

    // 提示 AI 工作目录里有什么。必须按真实内容描述：
    // 旧文案无条件说「有 reports-index.json」，而新建的空节点目录里其实什么都没有，
    // 模型会照着提示反复找文件、查报告列表，白白烧掉好几轮。
    let workspaceHint = '';
    if (workspaceRoot) {
      // 老分析树目录里只有汇总 CSV（监控列只有均值），进来时补一次原始采样点长表，
      // 让「看某个监控列的详细采样」在旧树上也能用；已存在的会跳过。
      try {
        ensureSamplesFiles(workspaceRoot, getReportById);
      } catch {
        /* 补写失败不影响分析 */
      }
      const { readdirSync, existsSync } = await import('fs');
      let files: string[] = [];
      try {
        files = existsSync(workspaceRoot)
          ? readdirSync(workspaceRoot).filter((f) => !f.startsWith('.')).slice(0, 30)
          : [];
      } catch {
        files = [];
      }
      // 已有证据：列出 evidence/ 下的文件，让模型知道之前取证到哪一步、可继续复用
      let evidenceFiles: string[] = [];
      try {
        const evDir = `${workspaceRoot}/evidence`;
        if (existsSync(evDir)) evidenceFiles = readdirSync(evDir).filter((f) => !f.startsWith('.')).slice(0, 40);
      } catch {
        evidenceFiles = [];
      }
      const evidenceHint = evidenceFiles.length
        ? `\n【已有证据】evidence/ 目录下已有 ${evidenceFiles.length} 个文件：${evidenceFiles.join('、')}。` +
          '先用 readFile 读它们（尤其 evidence/INDEX.md 看清单）再决定还需补什么证据，不要重复取证。'
        : '';
      workspaceHint = (files.length
        ? `你的工作目录里有这些文件：${files.join('、')}。` +
          '分析前先用 listDataFiles 看可分析的数据（非 CSV 用 listDirectory 看全部），' +
          '再用 profileData 剖析（列类型/样本/分布/相关），然后结合用户想论证的结论选图（renderChart 等）画出，不要凭空编造数据。' +
          '若需要的文件不在列表里，再考虑用 readFile 按文件名读取。' +
          '注意：`.csv` 是每轮一行的汇总（监控列只有平均值），`.samples.csv` 是每个监控列的原始采样点长表（每点一行）；' +
          '用户问某个监控列的逐点采样、波动或要画采样曲线时，读 `.samples.csv`，或对已选报告用 getReportDataPoints（reportId+iteration+commandId）。'
        : '你的工作目录当前是空的（没有任何数据文件）。' +
          '如果用户提到报告，用 listReports + getReportDetail 取数据；需要某个监控列的逐点采样时用 getReportDataPoints（reportId+iteration+commandId）；' +
          '再决定是直接用报告数据做分析，还是建议用户在页面上先选中报告/导入数据；不要在工作目录里反复找文件。') + evidenceHint;
    }
    // 研究流程：只在数据分析页（有 treeId/nodeId）出现。
    // 这里是**唯一**给蓝天下指令的地方，刻意保持极简：只交代「你是独立侦探、环境是什么、
    // 什么时候算结束」，把方法（怎么查、怎么分叉、怎么复现）全部留给蓝天自己决定。
    // 不写 checklist、不逐步指挥——那样只会把它框成单细胞、按清单交差。
    const researchHint = treeId && nodeId
      ? '【你是独立的根因侦探】把这个问题当成只有你能破的悬案，自己决定怎么查、先查什么、往哪深挖，' +
        '别等指令、别只给建议。像侦探布蜘蛛网一样铺开线索：并行开多条假设分支（forkBranch），' +
        '各自取证、互相印证或推翻，再把有价值的线索用 mergeBranches 汇合继续追，直到锁定真因。\n' +
        '**分叉要开成真并行（关键）**：多个假设方向要在**同一个父节点**上 forkBranch 出多条**兄弟**分支' +
        '（fromNodeId 指回那个共同起点），不要在上一条新分支上接着再 fork——那样会串成一条链、每层只剩一句说明、' +
        '看不到真正的蜘蛛网。开完兄弟分支后逐条深入，把每条都挖出结论。\n' +
        '**研究靶心（锁定，不要跑偏）**：只追这一件事——Kunpeng920/鲲鹏多核 **queued_spin_lock 写丢失导致的僵尸锁 / hard LOCKUP 挂死**' +
        '（现网 39 案「临界区 store 丢失」家族）。**已排除的干扰项，别再花力气**：' +
        '① 用户态程序人为触发的内核 UAF（如 CONFIG_QOS_SCHED / repro_qos_uaf.sh 那类 cfs_rq 生命周期 UAF）——那是软件 bug，与芯片写丢失不是一回事；' +
        '② 人为注入模块持锁（rqstall HOLD）造成的放大链——只是放大验证，不是天然复现。' +
        '判断是否命中真靶心的硬判据是**锁属主健康判定**：从锁字 tail 解出属主 CPU，若属主集合与受害集合交集为空、且属主在 dmesg 里零栈零异常（健康活着却攥锁不放）→ 僵尸锁/写丢失；' +
        '若属主本身是受害者或在用户态可控 UAF 路径上 → 不是我们的案子，果断放弃该线索。\n' +
        '**环境**：可写分析机 analysis-252（Kunpeng920 128核，能编译能跑）；只读存档机 vmcore-195' +
        '（真实崩溃现场 dmesg/vmcore/vmlinux，能 crash/objdump 反汇编）。用 remoteListHosts 看清单，' +
        'remoteExec/remoteGet 取证，remotePut 上传你写的复现代码。**别用本地 runShell 分析远程数据**。\n' +
        '**证据即结论**：所有远程输出会自动归档进当前节点工作目录的 evidence/；你自己的推导、对照、' +
        '关键结论用 saveEvidence 写进去。工作目录会随分叉继承，后续节点（包括你自己）能接着用。\n' +
        '**每一轮都必须交出一份结构化报告（写进回复正文，不是只放在思考里）**——这是硬性要求，' +
        '只有思考没有正文=没干活。报告至少包含：\n' +
        '  · 一句话本轮结论/进展；\n' +
        '  · **实测数据**：具体数值、次数、占比、延迟分位（p50/p95/p99/max）、命中次数等，附原始证据文件名；\n' +
        '  · **表格**：关键对照/统计用 Markdown 表格呈现（如 各CPU锁字/各假设证据对照/复现各轮指标）；\n' +
        '  · **解释**：这些数据如何支持或推翻你的判断，讲清机理与因果链；\n' +
        '  · 待验证的假设与下一步取什么证。\n' +
        '**质量底线**：结论必须建立在实测证据和真实数字上，不要用「可能、大概、看起来」这类空话糊弄，' +
        '也不要把「读了一堆文件」「我先看看」当成结论；宁可少写空话、多贴实测数字和表格。\n' +
        '**自驱，不停（关键）**：每轮报告写完，立刻自问「还有没有没被验证的假设、没锁死的机理、能更有力复现/证伪的实验」——' +
        '**有，就自己 forkBranch 开分支接着挖、或 mergeBranches 汇合后继续，不要停下等用户催**。' +
        '只有当：要么真的复现了挂死（给出可重复步骤+证据），要么已收集到足以定性的充分证据、能讲清根因与置信度——' +
        '才在回复最后单独一行写 `【研究结束】`；否则永远自己往下潜。'
      : undefined;
    const fullExtra = [extraSystem, workspaceHint, researchHint].filter(Boolean).join('\n\n') || undefined;

    // 带 treeId/nodeId 的是数据分析页：额外注册画布与数据剖析工具；
    // 全局助手（右下角）不传，只拿到通用操作工具，避免画布/分析类工具干扰
    const capability = treeId && nodeId ? 'analysis' : undefined;

    // 推导本服务 base url：AI 通过 OpenAPI 调自身后端时据此拼请求。
    // 优先用请求头里的 host（用户实际访问的地址），回退到 nextUrl 的 origin。
    const host = request.headers.get('x-forwarded-host') || request.headers.get('host');
    const proto = request.headers.get('x-forwarded-proto') || request.nextUrl.protocol.replace(':', '') || 'http';
    const baseUrl = host ? `${proto}://${host}` : request.nextUrl.origin;

    const stream = await runAgentStream({
      messages,
      clientId,
      bypass,
      modelName,
      extraSystem: fullExtra,
      workspaceRoot,
      capability,
      treeId,
      nodeId,
      baseUrl,
      priorCanvas,
      priorAssistantText,
      priorSteps,
      autoResearch,
    });

    return new Response(stream, { headers: SSE_HEADERS });
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'AI 分析服务异常';
    console.error('[AI Analyze] Error:', msg);
    return NextResponse.json({ success: false, error: msg }, { status: 500 });
  }
}
