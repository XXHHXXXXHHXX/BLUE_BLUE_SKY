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
import type { AnalysisTree } from '@/src/types/analysisTree';

export async function POST(request: NextRequest) {
  try {
    const { messages, clientId, bypass, treeId, nodeId, tree, ancestorContext } =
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

    // 提示 AI 工作目录里已有数据文件（选报告/追加/上传时写入）
    const workspaceHint = workspaceRoot
      ? '你的工作目录里有 reports-index.json 以及每份报告的 .csv 与 .json 文件，也可能有用户手动上传或编辑的文件：' +
        '分析前先用 listDataFiles 看有哪些数据（非 CSV 用 listDirectory 看），再用 profileData 剖析 CSV（列类型/样本/分布/相关），' +
        '然后结合用户想论证的结论选合适的图（renderChart 等）画出，不要凭空编造数据。' +
        '若数据文件不在索引里（用户新上传的），直接按文件名读取即可。'
      : '';
    const fullExtra = [extraSystem, workspaceHint].filter(Boolean).join('\n\n') || undefined;

    // 带 treeId/nodeId 的是数据分析页：额外注册画布与数据剖析工具；
    // 全局助手（右下角）不传，只拿到通用操作工具，避免画布/分析类工具干扰
    const capability = treeId && nodeId ? 'analysis' : undefined;

    const stream = await runAgentStream({
      messages,
      clientId,
      bypass,
      modelName,
      extraSystem: fullExtra,
      workspaceRoot,
      capability,
    });

    return new Response(stream, { headers: SSE_HEADERS });
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'AI 分析服务异常';
    console.error('[AI Analyze] Error:', msg);
    return NextResponse.json({ success: false, error: msg }, { status: 500 });
  }
}
