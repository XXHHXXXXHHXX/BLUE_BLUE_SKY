/** 分析树分支操作（fork / merge / delete / rename / addReports）
 *
 * 从 `app/api/ai/analysis-trees/op/route.ts` 抽出：路由只做 HTTP 映射，
 * AI 研究工具也要用同一套语义，避免两处实现漂移。
 *
 * 每个函数接收 treeId、返回更新后的树列表（已持久化），失败抛 TreeOpError。
 */
import fs from 'fs';
import path from 'path';
import {
  loadTrees,
  upsertTree,
  nodeWorkspaceDir,
  nodeWorkspacePath,
  copyWorkspace,
} from '../storage/analysisTreeStore';
import { cloneFile, writeFileCoW } from '../storage/workspaceCow';
import { makeTurnNode, collectAncestors, collectSubtreeIds } from './analysisTreeLogic';
import { writeReportsToDir } from './reportToCsv';
import { mergeReportIndexEntries, type ReportIndexEntry } from '../../utils/reportIndexMerge';
import { getReportById } from '../storage/reportStore';
import type { AnalysisTree, AnalysisTreeNode } from '../../types/analysisTree';

export class TreeOpError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

/** 读取索引条目 */
function readIndexEntries(indexPath: string): ReportIndexEntry[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf-8')) as { reports?: ReportIndexEntry[] };
    return Array.isArray(parsed.reports) ? parsed.reports : [];
  } catch {
    return [];
  }
}

/** 合并索引并落盘；renames 记录数据文件被改名后的映射 */
function mergeIndexInto(srcIndex: string, dstIndex: string, renames: Map<string, string>) {
  const merged = mergeReportIndexEntries(readIndexEntries(dstIndex), readIndexEntries(srcIndex), renames);
  // dstIndex 可能是其他分支文件的硬链接，必须断链后再写
  writeFileCoW(
    dstIndex,
    JSON.stringify({ generatedAt: new Date().toISOString(), reports: merged }, null, 2),
    'utf-8',
  );
}

/** 复制一个目录下所有文件到目标（合并用，不覆盖已有）
 *
 * 重名文件会改名成 `X.merged-abcd`，并把改名映射带进索引合并——
 * 否则索引仍指向旧文件名，AI 按索引就找不到这份数据（目录里有文件但等于丢了）。
 */
function overlayCopy(from: string, to: string, renames = new Map<string, string>()) {
  if (!fs.existsSync(from)) return;
  fs.mkdirSync(to, { recursive: true });
  // 索引要最后再合并：数据文件先复制完，改名的映射才齐全
  let pendingIndex = false;
  for (const d of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, d.name);
    const dst = path.join(to, d.name);
    if (d.isDirectory()) overlayCopy(src, dst, renames);
    else if (d.name === 'reports-index.json') {
      if (!fs.existsSync(dst)) cloneFile(src, dst);
      else pendingIndex = true;
    } else {
      // 同名文件加前缀避免互相覆盖
      let target = dst;
      if (fs.existsSync(target)) target = `${dst}.merged-${Math.random().toString(36).slice(2, 6)}`;
      if (target !== dst) renames.set(d.name, path.basename(target));
      cloneFile(src, target);
    }
  }
  const srcIndex = path.join(from, 'reports-index.json');
  const dstIndex = path.join(to, 'reports-index.json');
  // 索引文件合并而不是另存副本，否则 AI 只读到其中一份
  if (pendingIndex && fs.existsSync(srcIndex)) mergeIndexInto(srcIndex, dstIndex, renames);
}

function requireTree(trees: AnalysisTree[], treeId: string): AnalysisTree {
  const tree = trees.find((t) => t.id === treeId);
  if (!tree) throw new TreeOpError('分析树不存在', 404);
  return tree;
}

function requireNode(tree: AnalysisTree, nodeId: string | undefined): AnalysisTreeNode {
  const node = tree.nodes.find((n) => n.id === nodeId);
  if (!node) throw new TreeOpError('节点不存在', 404);
  return node;
}

/** 重命名节点 */
export function renameNode(treeId: string, nodeId: string, title: string): AnalysisTree[] {
  const nextTitle = (title || '').trim();
  if (!nextTitle) throw new TreeOpError('标题不能为空');
  const tree = requireTree(loadTrees(), treeId);
  const node = requireNode(tree, nodeId);
  const next: AnalysisTree = {
    ...tree,
    nodes: tree.nodes.map((n) => (n.id === node.id ? { ...n, title: nextTitle.slice(0, 40) } : n)),
    updatedAt: Date.now(),
  };
  return upsertTree(next);
}

/** 往节点工作目录追加报告数据（不新增节点） */
export function addReportsToNode(
  treeId: string,
  nodeId: string,
  reportIds: string[],
): { trees: AnalysisTree[]; added: string[]; skipped: number; missing: string[] } {
  const tree = requireTree(loadTrees(), treeId);
  const node = requireNode(tree, nodeId);
  const ids = Array.isArray(reportIds) ? reportIds.map(String) : [];
  if (ids.length === 0) throw new TreeOpError('至少选择一份报告');
  // 去重是**按节点**判断，不是按整棵树：分叉/合并出来的新分支目录里原本没有这些文件，
  // 按 tree.reportIds 过滤会让 AI 在分支上回灌同一份报告时「什么都不写」，分支永远空着。
  const dir = nodeWorkspaceDir(tree.id, node.id);
  const existing = new Set<string>();
  try {
    const raw = fs.readFileSync(path.join(dir, 'reports-index.json'), 'utf-8');
    const parsed = JSON.parse(raw) as { reports?: Array<{ id?: string }> };
    for (const e of parsed.reports || []) if (e?.id) existing.add(String(e.id));
  } catch {
    /* 没有索引 = 目录还是空的 */
  }
  const fresh = ids.filter((id) => !existing.has(id));
  // 不存在的 id（模型编造/已删除的报告）要单独告诉调用方：
  // 否则 added=0、skipped=0，AI 会以为「没写也没跳过」是别的原因。
  const missing: string[] = [];
  const reports = fresh
    .map((id) => {
      const report = getReportById(id);
      if (!report) missing.push(id);
      return report;
    })
    .filter((r): r is NonNullable<ReturnType<typeof getReportById>> => Boolean(r));
  const written = reports.length > 0 ? writeReportsToDir(reports, dir) : [];
  // reportIds 只记录真正在树里的报告（不存在的 id 不该把树撑大）
  const valid = ids.filter((id) => !missing.includes(id));
  const next: AnalysisTree = {
    ...tree,
    reportIds: Array.from(new Set([...tree.reportIds, ...valid])),
    updatedAt: Date.now(),
  };
  return {
    trees: upsertTree(next),
    added: written.map((f) => f.csvFile),
    skipped: ids.length - fresh.length,
    missing,
  };
}

/** 删除节点及其全部后代，并清理工作目录 */
export function deleteBranch(treeId: string, fromNodeId: string): { trees: AnalysisTree[]; removed: string[] } {
  const tree = requireTree(loadTrees(), treeId);
  const start = requireNode(tree, fromNodeId);
  if (start.parents.length === 0) throw new TreeOpError('根节点不能删除');
  const doomed = new Set(collectSubtreeIds(tree, start.id));
  const next: AnalysisTree = {
    ...tree,
    nodes: tree.nodes.filter((n) => !doomed.has(n.id)),
    updatedAt: Date.now(),
  };
  for (const id of doomed) {
    try {
      const dir = nodeWorkspacePath(tree.id, id);
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      console.error('[AnalysisTree] 清理节点目录失败:', id, err);
    }
  }
  return { trees: upsertTree(next), removed: [...doomed] };
}

/** fork：新建分支节点并复制源节点工作目录
 *
 * note：写进新节点的一条 assistant 说明（研究假设/要验证什么），
 * 让后续进入该分支的 AI 知道这条线在查什么。
 */
export function forkBranch(
  treeId: string,
  fromNodeId: string,
  title?: string,
  note?: string,
): { trees: AnalysisTree[]; newNodeId: string } {
  const tree = requireTree(loadTrees(), treeId);
  const from = requireNode(tree, fromNodeId);
  // 新分支不复制源节点画布：源节点已在祖先链里展示，避免同一批图重复出现
  const turns = note && note.trim()
    ? [{ role: 'assistant' as const, content: note.trim(), createdAt: Date.now() }]
    : [];
  const node = makeTurnNode([from.id], title || `${from.title} · 分支`, turns, [], 'turn');
  copyWorkspace(nodeWorkspaceDir(tree.id, from.id), nodeWorkspaceDir(tree.id, node.id));
  const next: AnalysisTree = { ...tree, nodes: [...tree.nodes, node], updatedAt: Date.now() };
  return { trees: upsertTree(next), newNodeId: node.id };
}

/** merge：融合同树节点 + 可选其他树的节点（先克隆为外部引入节点） */
export function mergeBranches(
  treeId: string,
  nodeIds: string[],
  sources?: Array<{ treeId?: string; nodeId?: string }>,
  title?: string,
): { trees: AnalysisTree[]; newNodeId: string } {
  const trees = loadTrees();
  const tree = requireTree(trees, treeId);
  const ids = Array.isArray(nodeIds) ? nodeIds : [];
  const external = (Array.isArray(sources) ? sources : [])
    .filter((s) => s && s.treeId && s.nodeId && s.treeId !== tree.id);
  if (ids.length < 2 && ids.length + external.length < 2) throw new TreeOpError('至少选择两个节点');
  const localSources = tree.nodes.filter((n) => ids.includes(n.id));
  if (localSources.length + external.length < 2) throw new TreeOpError('源节点不足');

  // 合并节点自身不复制来源画布：来源链已在祖先链里完整呈现，重复挂载会让同一张图出现多次
  const mergedNodes = [...tree.nodes];
  interface MergeSource {
    node: AnalysisTreeNode;
    contextChain: AnalysisTreeNode[];
    workspaceFrom: { treeId: string; nodeId: string };
  }
  const mergeSources: MergeSource[] = localSources.map((n) => ({
    node: n,
    contextChain: collectAncestors(tree, n.id),
    workspaceFrom: { treeId: tree.id, nodeId: n.id },
  }));

  // 其他树里的节点：先在本树克隆一个「外部引入」节点（无父节点，成为独立起点），
  // 再把原节点的工作目录整棵复制过来，之后即可与本地节点一起融合。
  for (const ext of external) {
    const srcTree = trees.find((t) => t.id === ext.treeId);
    if (!srcTree) throw new TreeOpError(`分析树不存在: ${ext.treeId}`, 404);
    const srcNode = srcTree.nodes.find((n) => n.id === ext.nodeId);
    if (!srcNode) throw new TreeOpError(`节点不存在: ${ext.nodeId}`, 404);

    const cloned = makeTurnNode([], `外部·${srcTree.title}｜${srcNode.title}`.slice(0, 40), srcNode.turns, srcNode.canvas, 'turn');
    copyWorkspace(nodeWorkspaceDir(srcTree.id, srcNode.id), nodeWorkspaceDir(tree.id, cloned.id));
    mergedNodes.push(cloned);
    mergeSources.push({
      node: cloned,
      contextChain: collectAncestors(srcTree, srcNode.id),
      workspaceFrom: { treeId: srcTree.id, nodeId: srcNode.id },
    });
  }

  const mergedTitle = title || `合并：${mergeSources.map((s) => s.node.title).join(' + ').slice(0, 20)}`;

  // 祖先脉络作为合并节点自身的说明（让后续 AI 感知）
  const contextLines: string[] = ['这是一个合并节点，融合了以下分支的分析：'];
  for (const s of mergeSources) {
    const summary = s.contextChain
      .flatMap((n) => n.turns.filter((t) => t.role === 'assistant').map((t) => `  · ${n.title}：${t.content.slice(0, 120)}`))
      .join('\n');
    contextLines.push(`【${s.node.title}】\n${summary}`);
  }

  const node = makeTurnNode(
    mergeSources.map((s) => s.node.id),
    mergedTitle,
    [{ role: 'assistant', content: contextLines.join('\n'), createdAt: Date.now() }],
    [],
    'merge',
  );
  const targetDir = nodeWorkspaceDir(tree.id, node.id);
  // 改名映射必须跨来源累积：同一份报告在两条分支里都是 `X.csv`，
  // 第二个来源的 `X.csv` 被改名后，它的索引项也要改指到新名字，否则等于丢数据。
  const renames = new Map<string, string>();
  for (const s of mergeSources) {
    overlayCopy(nodeWorkspaceDir(s.workspaceFrom.treeId, s.workspaceFrom.nodeId), targetDir, renames);
  }
  mergedNodes.push(node);

  const next: AnalysisTree = { ...tree, nodes: mergedNodes, updatedAt: Date.now() };
  return { trees: upsertTree(next), newNodeId: node.id };
}

/** 树结构摘要（给 AI 用：节点 id/标题/父子关系/工作目录文件） */
export function describeTree(treeId: string): {
  id: string;
  title: string;
  reportCount: number;
  nodes: Array<{
    id: string;
    title: string;
    kind: string;
    parents: string[];
    children: string[];
    files: string[];
    lastAssistant?: string;
  }>;
} | null {
  const tree = loadTrees().find((t) => t.id === treeId);
  if (!tree) return null;
  const children = new Map<string, string[]>();
  for (const n of tree.nodes) {
    for (const p of n.parents) {
      const list = children.get(p) || [];
      list.push(n.id);
      children.set(p, list);
    }
  }
  return {
    id: tree.id,
    title: tree.title,
    reportCount: tree.reportIds.length,
    nodes: tree.nodes.map((n) => {
      let files: string[] = [];
      try {
        const dir = nodeWorkspacePath(tree.id, n.id);
        files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => !f.startsWith('.')).slice(0, 30) : [];
      } catch {
        files = [];
      }
      const lastAssistant = [...n.turns].reverse().find((t) => t.role === 'assistant');
      return {
        id: n.id,
        title: n.title,
        kind: n.kind,
        parents: n.parents,
        children: children.get(n.id) || [],
        files,
        ...(lastAssistant ? { lastAssistant: String(lastAssistant.content).slice(0, 200) } : {}),
      };
    }),
  };
}
