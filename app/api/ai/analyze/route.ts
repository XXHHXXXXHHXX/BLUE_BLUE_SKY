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
    const { messages, clientId, bypass, treeId, nodeId, tree, ancestorContext, priorCanvas, priorAssistantText, priorSteps } =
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
    // 研究流程：只在数据分析页（有 treeId/nodeId）出现。核心是「证据驱动 + 推进节点」：
    // 不预置任何结论型 skill/报告，蓝天自己从原始证据（dmesg/vmcore/perf/复现）得出结论，
    // 每条证据落到当前节点工作目录，再沿分支推进。避免模型只给建议、或把结论写在对话里不落盘。
    const researchHint = treeId && nodeId
      ? '【研究方法·证据驱动】你的任务是把问题**真正研究到底**并留下可复查的证据，而不是给泛泛建议：' +
        '① 每轮先看当前节点工作目录的 evidence/INDEX.md 和上一轮结论，**在已有基础上往前走一步**，不要重复读同一批证据、不要反复列目录；' +
        '② 每一条结论都必须有证据文件支撑：远程命令/文件读取会自动归档进 evidence/，你自己推导的解读用 saveEvidence 显式写入；' +
        '③ 复现类任务要**自己动手**：在可写分析机上用 remotePut 写/改复现代码，remoteExec 编译并**实际运行**（后台 nohup 再轮询取输出），把运行结果作为证据——不能只读前人留下的代码就当复现；' +
        '④ 有多个待验证假设时用 forkBranch 开分支（note 写清要验证什么、预期看什么），各分支分别取证；证据够了用 mergeBranches 合并对照，指出一致/矛盾的证据；' +
        '⑤ 每轮必须给出**本轮结论**（已确认的事实 + 证据文件名 + 待验证假设 + 下一步取什么证），并据此决定是否 fork/merge；不要只列「我读了哪些文件」就结束。' +
        '需要补充真实数据（实验/机器）时：listExperimentPresets 看可复用环境（reachable 选在线主机），runExperiment 派实验' +
        '（优先复用 sourceJobId，不要编造目标机或密码），waitForJob 等结果，saveJobResultToBranch 回灌分支。' +
        '派实验/跑机器前用一句话说明「要验证的假设、为什么现有证据不够」；一次只派必要实验。' +
        '树与实验是会改变系统状态的操作，会弹确认框，直接调用即可，由用户决定是否执行。' +
        '【远程主机】分析真实机器/内核/芯片类问题时，先用 remoteListHosts 看已注册主机：' +
        '可写主机（analysis-252，Kunpeng920 128核）用 remotePut 上传复现代码、remoteExec 编译运行与采 perf；' +
        '只读主机（vmcore-195）用 remoteExec 跑白名单读命令、remoteGet 读 vmcore/dmesg/vmlinux。' +
        '**不要用本地 runShell 去分析这些远程数据**；远程输出会自动进 evidence/。' +
        '长任务（编译、perf 采集、crash 加载大 vmcore）用后台方式（nohup … &）再轮询，避免阻塞；' +
        '对 500M+ vmcore 的 crash 加载很慢（4~5 分钟），别在单次调用里反复加载，一次加载内连跑多条命令。'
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
    });

    return new Response(stream, { headers: SSE_HEADERS });
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'AI 分析服务异常';
    console.error('[AI Analyze] Error:', msg);
    return NextResponse.json({ success: false, error: msg }, { status: 500 });
  }
}
