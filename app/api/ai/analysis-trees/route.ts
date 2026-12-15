/** 数据分析树 API：列表 / 新建 / 保存 / 删除
 *
 * 按浏览器 clientId 隔离。树的节点、每个节点的工作目录都在服务端管理。
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

import { NextRequest, NextResponse } from 'next/server';
import {
  loadTrees,
  upsertTree,
  deleteTree,
  nodeWorkspaceDir,
} from '../../../../src/server/storage/analysisTreeStore';
import { makeRootNode } from '../../../../src/server/ai/analysisTreeLogic';
import type { AnalysisTree } from '../../../../src/types/analysisTree';

function resolveClientId(request: NextRequest): string {
  return request.headers.get('x-client-id') || request.nextUrl.searchParams.get('clientId') || '';
}

export async function GET(request: NextRequest) {
  const clientId = resolveClientId(request);
  if (!clientId) return NextResponse.json({ success: false, message: '缺少 clientId' }, { status: 400 });
  try {
    return NextResponse.json({ success: true, trees: loadTrees(clientId) });
  } catch (error) {
    return NextResponse.json(
      { success: false, message: error instanceof Error ? error.message : '读取分析树失败' },
      { status: 500 },
    );
  }
}

/** 新建树：body 传 title / reportIds / reportSummary，服务端生成根节点与根工作目录 */
export async function POST(request: NextRequest) {
  const clientId = resolveClientId(request);
  if (!clientId) return NextResponse.json({ success: false, message: '缺少 clientId' }, { status: 400 });
  try {
    const body = (await request.json()) as {
      tree?: AnalysisTree;
      create?: { title?: string; reportIds?: string[]; reportSummary?: string };
    };

    if (body.tree?.id) {
      return NextResponse.json({ success: true, trees: upsertTree(clientId, body.tree) });
    }

    const create = body.create || {};
    const root = makeRootNode(create.reportSummary || '已选报告，等待分析。');
    const tree: AnalysisTree = {
      id: `tree-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      title: create.title || '数据分析',
      reportIds: Array.isArray(create.reportIds) ? create.reportIds : [],
      nodes: [root],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    nodeWorkspaceDir(tree.id, root.id);
    return NextResponse.json({ success: true, tree, trees: upsertTree(clientId, tree) });
  } catch (error) {
    return NextResponse.json(
      { success: false, message: error instanceof Error ? error.message : '保存分析树失败' },
      { status: 500 },
    );
  }
}

export async function DELETE(request: NextRequest) {
  const clientId = resolveClientId(request);
  const treeId = request.nextUrl.searchParams.get('treeId') || '';
  if (!clientId || !treeId) {
    return NextResponse.json({ success: false, message: '缺少 clientId 或 treeId' }, { status: 400 });
  }
  try {
    return NextResponse.json({ success: true, trees: deleteTree(clientId, treeId) });
  } catch (error) {
    return NextResponse.json(
      { success: false, message: error instanceof Error ? error.message : '删除分析树失败' },
      { status: 500 },
    );
  }
}
