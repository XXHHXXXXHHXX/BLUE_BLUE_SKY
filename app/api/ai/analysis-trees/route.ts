/** 数据分析树 API：列表 / 新建 / 保存 / 删除 / 目录归档
 *
 * 分析树服务器全局可见（多人共享同一份数据），`x-client-id` 仅用于记录创建者归属。
 * 目录归档：GET 返回 trees + folders；PATCH 移动树到目录/管理目录；DELETE 支持删除目录。
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import {
  loadTrees,
  upsertTree,
  deleteTree,
  getTree,
  loadTreeFolders,
  saveTreeFolders,
  deleteTreeFolder,
  getTreesVersion,
  nodeWorkspaceDir,
  nodeWorkspacePath,
  seedWorkspace,
} from '../../../../src/server/storage/analysisTreeStore';
import { makeRootNode } from '../../../../src/server/ai/analysisTreeLogic';
import { writeReportsToDir } from '../../../../src/server/ai/reportToCsv';
import { getReportById } from '../../../../src/server/storage/reportStore';
import type { AnalysisTree, AnalysisFolder } from '../../../../src/types/analysisTree';

function resolveClientId(request: NextRequest): string {
  return request.headers.get('x-client-id') || request.nextUrl.searchParams.get('clientId') || '';
}

export async function GET(request: NextRequest) {
  try {
    // 条件请求：树数据在两次轮询间没变时直接 304，让前端复用缓存。
    // 大树可达十几 MB，研究轮询每 2.5s 拉一次，多数轮次数据并无变化——
    // 用版本号做 ETag 可把空轮询的传输/反序列化成本降到接近 0。
    const version = getTreesVersion();
    const etag = `W/"trees-${version}"`;
    if (request.headers.get('if-none-match') === etag) {
      return new NextResponse(null, { status: 304, headers: { ETag: etag } });
    }
    return NextResponse.json(
      {
        success: true,
        trees: loadTrees(),
        folders: loadTreeFolders(),
      },
      { headers: { ETag: etag } },
    );
  } catch (error) {
    return NextResponse.json(
      { success: false, message: error instanceof Error ? error.message : '读取分析树失败' },
      { status: 500 },
    );
  }
}

/** 新建树 / 保存树 */
export async function POST(request: NextRequest) {
  const clientId = resolveClientId(request);
  try {
    const body = (await request.json()) as {
      tree?: AnalysisTree;
      create?: { title?: string; reportIds?: string[]; reportSummary?: string; folderId?: string | null };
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
      return NextResponse.json({ success: true, trees: upsertTree(tree), folders: loadTreeFolders() });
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
      ownerClientId: clientId || undefined,
      folderId: create.folderId ?? null,
    };
    const rootDir = nodeWorkspaceDir(tree.id, root.id);
    if (reports.length > 0) {
      const files = writeReportsToDir(reports, rootDir);
      const fileList = files
        .map((f) => {
          const samples = f.samplesFile
            ? `；原始采样点见 ${f.samplesFile}（${f.samplesRows} 行` +
              (f.samplesDownsampledFrom ? `，已从 ${f.samplesDownsampledFrom} 点等间距抽样` : '') +
              '）'
            : '';
          return `- ${f.reportName}: ${f.csvFile}（${f.rows} 行，列：${f.columns.join(', ')}）${samples}`;
        })
        .join('\n');
      root.turns = [
        {
          role: 'assistant',
          content:
            `已选中 ${reports.length} 份报告，数据已写入工作目录，可直接读取分析：\n${fileList}\n` +
            '`.csv` 是每轮一行的汇总（监控列只有平均值），`.samples.csv` 是每个监控列的原始采样点长表。' +
            '索引汇总在 reports-index.json。请告诉我你想分析什么、想论证什么结论，我会剖析数据、选择合适的图并画出结果。',
          createdAt: Date.now(),
        },
      ];
    }
    return NextResponse.json({ success: true, tree, trees: upsertTree(tree), folders: loadTreeFolders() });
  } catch (error) {
    return NextResponse.json(
      { success: false, message: error instanceof Error ? error.message : '保存分析树失败' },
      { status: 500 },
    );
  }
}

/** PATCH：移动树到目录 / 新建目录 / 重命名目录 */
export async function PATCH(request: NextRequest) {
  try {
    const body = (await request.json()) as {
      op?: 'moveTree' | 'createFolder' | 'renameFolder';
      treeId?: string;
      folderId?: string | null;
      name?: string;
      parentId?: string | null;
    };
    if (body.op === 'createFolder') {
      const name = (body.name || '').trim();
      if (!name) return NextResponse.json({ success: false, message: '目录名称不能为空' }, { status: 400 });
      const folders = loadTreeFolders();
      if (folders.some((f) => f.parentId === (body.parentId ?? null) && f.name === name)) {
        return NextResponse.json({ success: false, message: '同一目录下已存在同名文件夹' }, { status: 400 });
      }
      const folder: AnalysisFolder = {
        id: `af-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        name,
        parentId: body.parentId ?? null,
        createdAt: Date.now(),
      };
      folders.push(folder);
      saveTreeFolders(folders);
      return NextResponse.json({ success: true, folders: loadTreeFolders() });
    }
    if (body.op === 'renameFolder') {
      const name = (body.name || '').trim();
      if (!body.folderId || !name) {
        return NextResponse.json({ success: false, message: '缺少目录或名称' }, { status: 400 });
      }
      const folders = loadTreeFolders();
      const folder = folders.find((f) => f.id === body.folderId);
      if (!folder) return NextResponse.json({ success: false, message: '目录不存在' }, { status: 404 });
      folder.name = name;
      saveTreeFolders(folders);
      return NextResponse.json({ success: true, folders: loadTreeFolders() });
    }
    // moveTree
    if (!body.treeId) return NextResponse.json({ success: false, message: '缺少 treeId' }, { status: 400 });
    const tree = getTree(body.treeId);
    if (!tree) return NextResponse.json({ success: false, message: '分析树不存在' }, { status: 404 });
    const next: AnalysisTree = { ...tree, folderId: body.folderId ?? null, updatedAt: Date.now() };
    return NextResponse.json({ success: true, trees: upsertTree(next), folders: loadTreeFolders() });
  } catch (error) {
    return NextResponse.json(
      { success: false, message: error instanceof Error ? error.message : '更新分析树失败' },
      { status: 500 },
    );
  }
}

export async function DELETE(request: NextRequest) {
  const treeId = request.nextUrl.searchParams.get('treeId') || '';
  const folderId = request.nextUrl.searchParams.get('folderId') || '';
  try {
    if (folderId) {
      const result = deleteTreeFolder(folderId);
      return NextResponse.json({ success: true, trees: loadTrees(), folders: loadTreeFolders(), ...result });
    }
    if (!treeId) {
      return NextResponse.json({ success: false, message: '缺少 treeId 或 folderId' }, { status: 400 });
    }
    return NextResponse.json({ success: true, trees: deleteTree(treeId), folders: loadTreeFolders() });
  } catch (error) {
    return NextResponse.json(
      { success: false, message: error instanceof Error ? error.message : '删除分析树失败' },
      { status: 500 },
    );
  }
}
