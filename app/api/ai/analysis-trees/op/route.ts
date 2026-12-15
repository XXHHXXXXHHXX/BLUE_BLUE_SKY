/** 分析树的分叉 / 合并 / 删分支操作（需要服务端管理节点工作目录）
 *
 * POST { op:'fork', treeId, fromNodeId }        → 新建分支节点，复制源节点工作目录
 * POST { op:'merge', treeId, nodeIds }          → 新建合并节点，融合多个节点工作目录
 * POST { op:'deleteBranch', treeId, fromNodeId } → 删除节点及其全部后代，清理工作目录
 * POST { op:'rename', treeId, fromNodeId, title } → 重命名节点
 * POST { op:'addReports', treeId, fromNodeId, reportIds } → 把报告数据追加进该节点工作目录
 *
 * 返回更新后的整棵树（已持久化）。
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { loadTrees, upsertTree, nodeWorkspaceDir, nodeWorkspacePath, copyWorkspace } from '../../../../../src/server/storage/analysisTreeStore';
import { makeTurnNode, collectAncestors } from '../../../../../src/server/ai/analysisTreeLogic';
import { writeReportsToDir } from '../../../../../src/server/ai/reportToCsv';
import { getReportById } from '../../../../../src/server/storage/reportStore';
import type { AnalysisTree } from '../../../../../src/types/analysisTree';

function resolveClientId(request: NextRequest): string {
  return request.headers.get('x-client-id') || request.nextUrl.searchParams.get('clientId') || '';
}

/** 把多份 reports-index.json 合成一份（按 csv 文件名去重） */
function mergeIndexInto(srcIndex: string, dstIndex: string) {
  type Entry = { csv?: string; [k: string]: unknown };
  const read = (p: string): Entry[] => {
    try {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf-8')) as { reports?: Entry[] };
      return Array.isArray(parsed.reports) ? parsed.reports : [];
    } catch {
      return [];
    }
  };
  const merged = new Map<string, Entry>();
  for (const e of read(dstIndex)) if (e.csv) merged.set(String(e.csv), e);
  for (const e of read(srcIndex)) if (e.csv && !merged.has(String(e.csv))) merged.set(String(e.csv), e);
  fs.writeFileSync(
    dstIndex,
    JSON.stringify({ generatedAt: new Date().toISOString(), reports: Array.from(merged.values()) }, null, 2),
    'utf-8',
  );
}

/** 复制一个目录下所有文件到目标（合并用，不覆盖已有） */
function overlayCopy(from: string, to: string) {
  if (!fs.existsSync(from)) return;
  fs.mkdirSync(to, { recursive: true });
  for (const d of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, d.name);
    const dst = path.join(to, d.name);
    if (d.isDirectory()) overlayCopy(src, dst);
    else if (d.name === 'reports-index.json' && fs.existsSync(dst)) {
      // 索引文件合并而不是另存副本，否则 AI 只读到其中一份
      mergeIndexInto(src, dst);
    } else {
      // 同名文件加前缀避免互相覆盖
      let target = dst;
      if (fs.existsSync(target)) target = `${dst}.merged-${Math.random().toString(36).slice(2, 6)}`;
      fs.copyFileSync(src, target);
    }
  }
}

export async function POST(request: NextRequest) {
  const clientId = resolveClientId(request);
  if (!clientId) return NextResponse.json({ success: false, message: '缺少 clientId' }, { status: 400 });
  try {
    const body = (await request.json()) as {
      op: 'fork' | 'merge' | 'deleteBranch' | 'rename' | 'addReports';
      treeId: string;
      fromNodeId?: string;
      nodeIds?: string[];
      title?: string;
      reportIds?: string[];
    };
    const trees = loadTrees(clientId);
    const tree = trees.find((t) => t.id === body.treeId);
    if (!tree) return NextResponse.json({ success: false, message: '分析树不存在' }, { status: 404 });

    if (body.op === 'rename') {
      const node = tree.nodes.find((n) => n.id === body.fromNodeId);
      const title = (body.title || '').trim();
      if (!node) return NextResponse.json({ success: false, message: '节点不存在' }, { status: 404 });
      if (!title) return NextResponse.json({ success: false, message: '标题不能为空' }, { status: 400 });
      const next: AnalysisTree = {
        ...tree,
        nodes: tree.nodes.map((n) => (n.id === node.id ? { ...n, title: title.slice(0, 40) } : n)),
        updatedAt: Date.now(),
      };
      return NextResponse.json({ success: true, tree: next, trees: upsertTree(clientId, next) });
    }

    // 往当前节点工作目录追加报告数据（不新增节点，供本分支后续分析使用）
    if (body.op === 'addReports') {
      const node = tree.nodes.find((n) => n.id === body.fromNodeId);
      if (!node) return NextResponse.json({ success: false, message: '节点不存在' }, { status: 404 });
      const ids = Array.isArray(body.reportIds) ? body.reportIds.map(String) : [];
      if (ids.length === 0) return NextResponse.json({ success: false, message: '至少选择一份报告' }, { status: 400 });
      // 只处理该树里还没有的数据文件，避免覆盖 AI 后续改动
      const fresh = ids.filter((id) => !tree.reportIds.includes(id));
      const reports = fresh
        .map((id) => getReportById(id))
        .filter((r): r is NonNullable<ReturnType<typeof getReportById>> => Boolean(r));
      const written = reports.length > 0 ? writeReportsToDir(reports, nodeWorkspaceDir(tree.id, node.id)) : [];
      const next: AnalysisTree = {
        ...tree,
        reportIds: Array.from(new Set([...tree.reportIds, ...ids])),
        updatedAt: Date.now(),
      };
      return NextResponse.json({
        success: true,
        trees: upsertTree(clientId, next),
        added: written.map((f) => f.csvFile),
        skipped: ids.length - fresh.length,
      });
    }

    if (body.op === 'deleteBranch') {
      const start = tree.nodes.find((n) => n.id === body.fromNodeId);
      if (!start) return NextResponse.json({ success: false, message: '节点不存在' }, { status: 404 });
      if (start.parents.length === 0) {
        return NextResponse.json({ success: false, message: '根节点不能删除' }, { status: 400 });
      }
      // 收集该节点及其全部后代
      const doomed = new Set<string>([start.id]);
      let grew = true;
      while (grew) {
        grew = false;
        for (const n of tree.nodes) {
          if (!doomed.has(n.id) && n.parents.some((p) => doomed.has(p))) {
            doomed.add(n.id);
            grew = true;
          }
        }
      }
      const next: AnalysisTree = {
        ...tree,
        nodes: tree.nodes.filter((n) => !doomed.has(n.id)),
        updatedAt: Date.now(),
      };
      // 清理这些节点的工作目录
      for (const id of doomed) {
        try {
          const dir = nodeWorkspacePath(tree.id, id);
          if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
        } catch (err) {
          console.error('[AnalysisTree] 清理节点目录失败:', id, err);
        }
      }
      return NextResponse.json({ success: true, tree: next, trees: upsertTree(clientId, next), removed: [...doomed] });
    }

    if (body.op === 'fork') {
      const from = tree.nodes.find((n) => n.id === body.fromNodeId);
      if (!from) return NextResponse.json({ success: false, message: '源节点不存在' }, { status: 404 });
      // 新分支不复制源节点画布：源节点已在祖先链里展示，避免同一批图重复出现
      const node = makeTurnNode([from.id], body.title || `${from.title} · 分支`, [], [], 'turn');
      // 复制源节点工作目录到新节点
      copyWorkspace(nodeWorkspaceDir(tree.id, from.id), nodeWorkspaceDir(tree.id, node.id));
      const next: AnalysisTree = { ...tree, nodes: [...tree.nodes, node], updatedAt: Date.now() };
      return NextResponse.json({ success: true, tree: next, trees: upsertTree(clientId, next), newNodeId: node.id });
    }

    // merge
    const ids = Array.isArray(body.nodeIds) ? body.nodeIds : [];
    if (ids.length < 2) return NextResponse.json({ success: false, message: '至少选择两个节点' }, { status: 400 });
    const sources = tree.nodes.filter((n) => ids.includes(n.id));
    if (sources.length < 2) return NextResponse.json({ success: false, message: '源节点不足' }, { status: 400 });

    // 合并节点自身不复制来源画布：两条来源链已在祖先链里完整呈现，重复挂载会让同一张图出现多次

    // 合并节点标题：取来源标题摘要
    const title = body.title || `合并：${sources.map((s) => s.title).join(' + ').slice(0, 20)}`;

    // 祖先脉络作为合并节点自身的说明（让后续 AI 感知）
    const contextLines: string[] = ['这是一个合并节点，融合了以下分支的分析：'];
    for (const s of sources) {
      const chain = collectAncestors(tree, s.id);
      const summary = chain
        .flatMap((n) => n.turns.filter((t) => t.role === 'assistant').map((t) => `  · ${n.title}：${t.content.slice(0, 120)}`))
        .join('\n');
      contextLines.push(`【${s.title}】\n${summary}`);
    }

    const node = makeTurnNode(
      sources.map((s) => s.id),
      title,
      [{ role: 'assistant', content: contextLines.join('\n'), createdAt: Date.now() }],
      [],
      'merge',
    );
    const targetDir = nodeWorkspaceDir(tree.id, node.id);
    for (const s of sources) overlayCopy(nodeWorkspaceDir(tree.id, s.id), targetDir);

    const next: AnalysisTree = { ...tree, nodes: [...tree.nodes, node], updatedAt: Date.now() };
    return NextResponse.json({ success: true, tree: next, trees: upsertTree(clientId, next), newNodeId: node.id });
  } catch (error) {
    return NextResponse.json(
      { success: false, message: error instanceof Error ? error.message : '操作失败' },
      { status: 500 },
    );
  }
}
