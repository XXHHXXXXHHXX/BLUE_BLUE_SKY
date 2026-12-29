/** 分析树的分叉 / 合并 / 删分支操作（需要服务端管理节点工作目录）
 *
 * POST { op:'fork', treeId, fromNodeId, title?, note? } → 新建分支节点，复制源节点工作目录
 * POST { op:'merge', treeId, nodeIds, sources }  → 新建合并节点，融合多个节点工作目录；
 *      sources 可带其他分析树的节点 [{ treeId, nodeId }]，会先在目标树里克隆为「外部引入」节点再一起融合
 * POST { op:'deleteBranch', treeId, fromNodeId } → 删除节点及其全部后代，清理工作目录
 * POST { op:'rename', treeId, fromNodeId, title } → 重命名节点
 * POST { op:'addReports', treeId, fromNodeId, reportIds } → 把报告数据追加进该节点工作目录
 *
 * 返回更新后的整棵树（已持久化）。
 *
 * 具体操作实现在 `src/server/ai/treeOps.ts`：AI 研究工具也走同一套语义。
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

import { NextRequest, NextResponse } from 'next/server';
import {
  TreeOpError,
  renameNode,
  addReportsToNode,
  deleteBranch,
  forkBranch,
  mergeBranches,
} from '../../../../../src/server/ai/treeOps';

export async function POST(request: NextRequest) {
  try {
    const body = (await request.json()) as {
      op: 'fork' | 'merge' | 'deleteBranch' | 'rename' | 'addReports';
      treeId: string;
      fromNodeId?: string;
      nodeIds?: string[];
      /** 跨树融合：其他分析树里的节点 */
      sources?: Array<{ treeId?: string; nodeId?: string }>;
      title?: string;
      /** fork 时写进新分支的说明（研究假设/要验证什么） */
      note?: string;
      reportIds?: string[];
    };

    if (body.op === 'rename') {
      const trees = renameNode(body.treeId, body.fromNodeId || '', body.title || '');
      return NextResponse.json({ success: true, tree: trees.find((t) => t.id === body.treeId), trees });
    }

    if (body.op === 'addReports') {
      const result = addReportsToNode(body.treeId, body.fromNodeId || '', body.reportIds || []);
      return NextResponse.json({ success: true, ...result });
    }

    if (body.op === 'deleteBranch') {
      const result = deleteBranch(body.treeId, body.fromNodeId || '');
      return NextResponse.json({
        success: true,
        tree: result.trees.find((t) => t.id === body.treeId),
        ...result,
      });
    }

    if (body.op === 'fork') {
      const result = forkBranch(body.treeId, body.fromNodeId || '', body.title, body.note);
      return NextResponse.json({
        success: true,
        tree: result.trees.find((t) => t.id === body.treeId),
        ...result,
      });
    }

    if (body.op === 'merge') {
      const result = mergeBranches(body.treeId, body.nodeIds || [], body.sources, body.title);
      return NextResponse.json({
        success: true,
        tree: result.trees.find((t) => t.id === body.treeId),
        ...result,
      });
    }

    // 未知/缺失 op：明确报错，避免落进 merge 分支给出「至少选择两个节点」的误导性提示
    return NextResponse.json({ success: false, message: `未知操作：${body.op ?? '（空）'}` }, { status: 400 });
  } catch (error) {
    if (error instanceof TreeOpError) {
      return NextResponse.json({ success: false, message: error.message }, { status: error.status });
    }
    return NextResponse.json(
      { success: false, message: error instanceof Error ? error.message : '操作失败' },
      { status: 500 },
    );
  }
}
