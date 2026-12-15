/** 数据分析树 API：列表 / 新建 / 保存 / 删除
 *
 * 按浏览器 clientId 隔离。树的节点、每个节点的工作目录都在服务端管理。
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import {
  loadTrees,
  upsertTree,
  deleteTree,
  nodeWorkspaceDir,
  nodeWorkspacePath,
  seedWorkspace,
} from '../../../../src/server/storage/analysisTreeStore';
import { makeRootNode } from '../../../../src/server/ai/analysisTreeLogic';
import { writeReportsToDir } from '../../../../src/server/ai/reportToCsv';
import { getReportById } from '../../../../src/server/storage/reportStore';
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
      // 新追加的子节点：把父节点工作目录继承过来，
      // 否则切到新节点后「工作目录」是空的，AI 也看不到之前写入的数据
      const tree = body.tree;
      for (const node of tree.nodes || []) {
        const dir = nodeWorkspacePath(tree.id, node.id);
        if (fs.existsSync(dir)) continue;
        const parent = (node.parents || [])
          .map((pid) => tree.nodes.find((n) => n.id === pid))
          .find(Boolean);
        if (parent) seedWorkspace(nodeWorkspacePath(tree.id, parent.id), dir);
        else fs.mkdirSync(dir, { recursive: true });
      }
      return NextResponse.json({ success: true, trees: upsertTree(clientId, tree) });
    }

    const create = body.create || {};
    const reportIds = Array.isArray(create.reportIds) ? create.reportIds : [];

    // 选中报告 → 数据写入根节点工作目录（CSV/JSON），让 AI 能直接读取分析
    const reports = reportIds
      .map((id) => getReportById(id))
      .filter((r): r is NonNullable<ReturnType<typeof getReportById>> => Boolean(r));

    const root = makeRootNode(create.reportSummary || '已选报告，等待分析。');
    const tree: AnalysisTree = {
      id: `tree-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      title: create.title || '数据分析',
      reportIds,
      nodes: [root],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const rootDir = nodeWorkspaceDir(tree.id, root.id);
    if (reports.length > 0) {
      const files = writeReportsToDir(reports, rootDir);
      const fileList = files
        .map((f) => `- ${f.reportName}: ${f.csvFile}（${f.rows} 行，列：${f.columns.join(', ')}）`)
        .join('\n');
      root.turns = [
        {
          role: 'assistant',
          content:
            `已选中 ${reports.length} 份报告，数据已写入工作目录，可直接读取分析：\n${fileList}\n` +
            '索引汇总在 reports-index.json。请告诉我你想分析什么、想论证什么结论，我会剖析数据、选择合适的图并画出结果。',
          createdAt: Date.now(),
        },
      ];
    }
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
