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
      workspaceHint = files.length
        ? `你的工作目录里有这些文件：${files.join('、')}。` +
          '分析前先用 listDataFiles 看可分析的数据（非 CSV 用 listDirectory 看全部），' +
          '再用 profileData 剖析（列类型/样本/分布/相关），然后结合用户想论证的结论选图（renderChart 等）画出，不要凭空编造数据。' +
          '若需要的文件不在列表里，再考虑用 readFile 按文件名读取。' +
          '注意：`.csv` 是每轮一行的汇总（监控列只有平均值），`.samples.csv` 是每个监控列的原始采样点长表（每点一行）；' +
          '用户问某个监控列的逐点采样、波动或要画采样曲线时，读 `.samples.csv`，或对已选报告用 getReportDataPoints（reportId+iteration+commandId）。'
        : '你的工作目录当前是空的（没有任何数据文件）。' +
          '如果用户提到报告，用 listReports + getReportDetail 取数据；需要某个监控列的逐点采样时用 getReportDataPoints（reportId+iteration+commandId）；' +
          '再决定是直接用报告数据做分析，还是建议用户在页面上先选中报告/导入数据；不要在工作目录里反复找文件。';
    }
    // 研究流程：只在数据分析页（有 treeId/nodeId）出现，明确「侦探/助理」分工，
    // 避免模型在该动手时只给建议、或在该收手时到处分叉跑机器。
    const researchHint = treeId && nodeId
      ? '【研究流程】你是侦探，负责思考与结论；系统里的用例测试/实验工具是助理，负责替你跑机器。' +
        '分析时如果发现结论缺少数据支撑（样本太少、缺某个参数的对照组、缺某个监控指标），不要只给建议：' +
        '① 先想清楚要验证什么假设、需要哪些数据；' +
        '② 用 forkBranch 从当前节点开一条分支，把假设写进 note；' +
        '③ 在该分支上 listExperimentPresets 找可复用环境（看 reachable 选在线主机），再 runExperiment 派实验（优先复用 sourceJobId，不要编造目标机或密码；reachable=false 的先说明阻塞或换在线环境，别盲目派）；' +
        '④ 实验没结束就用 waitForJob 继续等，或先切到别的分支做别的方向；' +
        '⑤ 结束后 saveJobResultToBranch 把结果写进该分支，再读文件分析；' +
        '⑥ 多条分支都有可比较结论时，用 mergeBranches 合并继续研究，并在合并节点里说明各自结论。' +
        '派实验前必须用一句话说明「要验证的假设、为什么现有数据不够」；一次只派必要实验；' +
        '用户没有明确要求跑机器、只问现象/解释时，不要擅自派任务，先给分析结论。' +
        '树与实验都是会改变系统状态的操作，会弹确认框，直接调用即可，由用户决定是否执行。' +
        '【远程主机】分析真实机器/内核/芯片类问题时，先用 remoteListHosts 看已注册的远程分析主机：' +
        '可写主机（如 analysis-252，Kunpeng920）用 remotePut 上传复现代码、remoteExec 编译运行与采集 perf；' +
        '只读主机（如 vmcore-195）用 remoteExec 跑白名单读命令、remoteGet 读文件（vmcore/dmesg/vmlinux）。' +
        '任务涉及内核崩溃、vmcore、rq->lock/qspinlock、hard LOCKUP、芯片一致性、store 丢失、perf DDRC/HHA/L3 时，' +
        '必须先 readSkill name=chip-coherence 读分析报告与判据，再动手；不要用本地 runShell 去分析这些远程数据。' +
        '长任务（编译、perf 采集、crash 加载大 vmcore）用后台方式（nohup … &）再轮询，避免阻塞。'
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
