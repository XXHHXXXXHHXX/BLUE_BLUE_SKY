/** 数据分析树的服务端存储（全局共享 + 目录归档）
 *
 * 结构：`.data/analysis-trees.json`
 *   { version: 2, trees: AnalysisTree[], folders: AnalysisFolder[] }
 *
 * 说明：
 * - 分析树不再是「每个 clientId 各自一份」，而是服务器全局可见（多人共用同一份数据），
 *   每条树记录 `ownerClientId` 表明创建者，便于 UI 显示归属。
 * - 旧格式 `{ [clientId]: AnalysisTree[] }` 会在首次读取时自动迁移到新格式。
 * - 目录（folder）与报告目录类似，用 parentId 组织成树。
 *
 * 同时负责每个节点的工作目录：
 *   `.data/analysis-workspaces/<treeId>/<nodeId>/`
 * 根节点创建时初始化；fork 时把父节点目录整棵复制到子节点目录。
 */
import fs from 'fs';
import path from 'path';
import type { AnalysisTree, AnalysisTreeNode, AnalysisFolder } from '../../types/analysisTree';
import { cloneFile, replaceWorkspaceDir } from './workspaceCow';

const DATA_DIR = path.join(process.cwd(), '.data');
const TREES_FILE = path.join(DATA_DIR, 'analysis-trees.json');
const WORKSPACES_DIR = path.join(DATA_DIR, 'analysis-workspaces');

/** 全局最多保留的树数 / 单棵树最多节点数。
 *  节点上限从 400 提到 500：真实自驱研究很容易超过 400 个节点，400 太紧导致「根被裁」；
 *  配合 ensureWithinLimit 的「根/祖先永不丢」逻辑，超限时只裁最老的叶子，绝不会再丢根。 */
const MAX_TREES = 500;
const MAX_NODES = 500;

interface TreeData {
  version: 2;
  trees: AnalysisTree[];
  folders: AnalysisFolder[];
}

type LegacyMap = Record<string, AnalysisTree[]>;

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

let cache: TreeData | null = null;

/** 判断是否为旧格式（按 clientId 分组的 map） */
function isLegacy(raw: unknown): raw is LegacyMap {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw) && !('trees' in (raw as object));
}

function migrateLegacy(map: LegacyMap): TreeData {
  const trees: AnalysisTree[] = [];
  for (const [clientId, list] of Object.entries(map)) {
    if (!Array.isArray(list)) continue;
    for (const tree of list) {
      if (!tree || !tree.id) continue;
      trees.push({ ...tree, ownerClientId: tree.ownerClientId || clientId, folderId: tree.folderId ?? null });
    }
  }
  return { version: 2, trees, folders: [] };
}

/** 单调递增的「数据版本号」。每次落盘 +1，供 GET 用 ETag/304 做条件请求：
 *  树在两次轮询间没变时，前端不必再下载整份（大树可达十几 MB）再解析。 */
let dataVersion = 0;
/** 进程启动随机串：拼进 ETag，进程重启后版本从 0 重来也不会与重启前客户端的旧 ETag 撞车（否则会误 304 拿到过期缓存）。 */
const bootNonce = Math.random().toString(36).slice(2, 10);

function writeFile(data: TreeData) {
  ensureDir();
  const tmp = `${TREES_FILE}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, TREES_FILE);
  cache = data;
  dataVersion += 1;
}

/** 当前数据版本签名（进程启动串 + 自增版本）。用于 ETag 条件请求，避免轮询重复传输整树。 */
export function getTreesVersion(): string {
  // 尚未加载过就先载入（读盘会补建 cache）；版本仍在进程内单调递增
  loadAll();
  return `${bootNonce}-${dataVersion}`;
}

function readFile(): TreeData {
  try {
    if (!fs.existsSync(TREES_FILE)) return { version: 2, trees: [], folders: [] };
    const raw = fs.readFileSync(TREES_FILE, 'utf-8');
    if (!raw.trim()) return { version: 2, trees: [], folders: [] };
    const parsed: unknown = JSON.parse(raw);
    if (isLegacy(parsed)) {
      const migrated = migrateLegacy(parsed);
      writeFile(migrated);
      return migrated;
    }
    const data = parsed as Partial<TreeData>;
    return {
      version: 2,
      trees: Array.isArray(data.trees) ? data.trees : [],
      folders: Array.isArray(data.folders) ? data.folders : [],
    };
  } catch (err) {
    console.error('[AnalysisTree] 读取失败:', err);
    return { version: 2, trees: [], folders: [] };
  }
}

function loadAll(): TreeData {
  if (!cache) cache = readFile();
  return cache;
}

function saveAll(data: TreeData) {
  writeFile(data);
}

/** id 只允许字母数字与 - _，避免 ../ 之类的路径穿越 */
function safeSegment(id: string): string {
  return String(id || '').replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+$/, '_') || '_';
}

/** 节点工作目录的路径（不创建） */
export function nodeWorkspacePath(treeId: string, nodeId: string): string {
  return path.join(WORKSPACES_DIR, safeSegment(treeId), safeSegment(nodeId));
}

/** 节点工作目录（绝对路径），按需创建 */
export function nodeWorkspaceDir(treeId: string, nodeId: string): string {
  const dir = nodeWorkspacePath(treeId, nodeId);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** 把目录复制到目标（覆盖）；跨平台用 fs.cpSync
 *
 * 已改用写时拷贝（硬链接），见 workspaceCow。
 * @deprecated 新代码请用 replaceWorkspaceDir / cloneWorkspaceDir
 */
export function copyWorkspace(fromDir: string, toDir: string) {
  replaceWorkspaceDir(fromDir, toDir);
}

/** 为子节点预置工作目录：克隆父节点已有文件（硬链接，不占额外空间）
 *
 * 写入时由 CoW 模块先断链，因此共享 inode 不会让子节点编辑连带改掉父节点。
 * 大文件也可安全派生：硬链接只有一份数据，断链发生在真正写入时。
 */
export function seedWorkspace(fromDir: string, toDir: string) {
  fs.mkdirSync(toDir, { recursive: true });
  if (!fs.existsSync(fromDir)) return;
  for (const d of fs.readdirSync(fromDir, { withFileTypes: true })) {
    const src = path.join(fromDir, d.name);
    const dst = path.join(toDir, d.name);
    if (d.isDirectory()) seedWorkspace(src, dst);
    else if (!fs.existsSync(dst)) {
      try {
        cloneFile(src, dst);
      } catch {
        /* 忽略单个文件失败 */
      }
    }
  }
}

/** 超限裁剪时**绝不丢根/祖先**：
 * 旧实现 `slice(-MAX_NODES)` 保留数组末尾 N 个节点，而节点按创建顺序追加、根在最前——
 * 一旦节点数超过 MAX_NODES，最先被裁掉的恰恰是根；随后又过滤掉指向已删根的悬空父引用，
 * 根的直接子节点就全变成没有父节点的「伪根」（实测 400 节点树的根 `n-my38tv6v-0t2sfa`
 * 与其子 `n-my393zqc-wo8d8u` 被裁，5 个孙节点全变 depth=0 伪根）。
 * 现在改为：根全部保留 → 从新到旧填满预算 → 补全祖先闭包（保证根到叶连通）→
 * 仍超限时只从「叶子」里按创建时间裁掉最老的分支，根与任何有保留后代的祖先永不动。 */
function ensureWithinLimit(allNodes: AnalysisTreeNode[]): AnalysisTreeNode[] {
  if (allNodes.length <= MAX_NODES) return allNodes;
  const byId = new Map(allNodes.map((n) => [n.id, n]));

  // 1) 根节点全部保留
  const keep = new Set<string>();
  for (const n of allNodes) if (n.parents.length === 0) keep.add(n.id);
  // 2) 从新到旧填充剩余预算（数组顺序即创建顺序）
  for (let i = allNodes.length - 1; i >= 0 && keep.size < MAX_NODES; i -= 1) keep.add(allNodes[i].id);
  // 3) 补全祖先闭包：被保留节点的祖先一律加入，避免出现「父被裁 → 变伪根」
  const stack = [...keep];
  while (stack.length) {
    const n = byId.get(stack.pop()!);
    if (!n) continue;
    for (const p of n.parents) {
      if (byId.has(p) && !keep.has(p)) { keep.add(p); stack.push(p); }
    }
  }

  let list = allNodes.filter((n) => keep.has(n.id));
  // 4) 祖先闭包若把总量顶超上限，只裁最老的叶子（叶子=不再被任何节点引用的非根节点）
  while (list.length > MAX_NODES) {
    const referenced = new Set<string>();
    for (const n of list) for (const p of n.parents) referenced.add(p);
    const leaves = list
      .filter((n) => n.parents.length > 0 && !referenced.has(n.id))
      .sort((a, b) => a.createdAt - b.createdAt);
    if (leaves.length === 0) break; // 只剩根/单链，无法再裁，宁可略超限也不丢根
    const need = list.length - MAX_NODES;
    const drop = new Set(leaves.slice(0, need).map((n) => n.id));
    list = list.filter((n) => !drop.has(n.id));
  }

  const finalIds = new Set(list.map((n) => n.id));
  // 保持原始数组顺序返回
  return allNodes.filter((n) => finalIds.has(n.id));
}

function normalizeTree(input: AnalysisTree): AnalysisTree {
  const inputNodes = Array.isArray(input.nodes) ? input.nodes.map(normalizeNode) : [];
  const rawNodes = ensureWithinLimit(inputNodes);
  // 兜底：仍可能有悬空父引用（源数据本就不完整），过滤掉避免伪根
  const ids = new Set(rawNodes.map((n) => n.id));
  const nodes = rawNodes.map((n) => ({ ...n, parents: n.parents.filter((p) => ids.has(p)) }));
  return {
    id: String(input.id),
    title: typeof input.title === 'string' && input.title ? input.title : '未命名分析',
    reportIds: Array.isArray(input.reportIds) ? input.reportIds.map(String) : [],
    nodes,
    createdAt: Number(input.createdAt) || Date.now(),
    updatedAt: Number(input.updatedAt) || Date.now(),
    ownerClientId: input.ownerClientId ? String(input.ownerClientId) : undefined,
    ownerName: input.ownerName ? String(input.ownerName) : undefined,
    folderId: input.folderId ?? null,
    // 树级钉住指引：必须保留，否则保存时被 normalize 丢掉（曾导致指引存不住）
    guidance: typeof input.guidance === 'string' && input.guidance.trim() ? input.guidance : undefined,
  };
}

function normalizeNode(n: AnalysisTreeNode): AnalysisTreeNode {
  return {
    id: String(n.id),
    parents: Array.isArray(n.parents) ? n.parents.map(String) : [],
    kind: n.kind === 'root' || n.kind === 'merge' ? n.kind : 'turn',
    title: typeof n.title === 'string' ? n.title : '节点',
    turns: Array.isArray(n.turns) ? n.turns.slice(-40) : [],
    canvas: Array.isArray(n.canvas) ? n.canvas.slice(-60) : [],
    steps: Array.isArray(n.steps) ? n.steps.slice(-120) : undefined,
    // 结案价值评估（模型给出）：必须保留，否则保存时被 normalize 丢掉（曾导致 guidance 存不住）
    valueScore: typeof n.valueScore === 'number' ? n.valueScore : undefined,
    valueTier:
      n.valueTier === 'high' || n.valueTier === 'mid' || n.valueTier === 'low' || n.valueTier === 'none'
        ? n.valueTier
        : undefined,
    valueNote: typeof n.valueNote === 'string' ? n.valueNote : undefined,
    createdAt: Number(n.createdAt) || Date.now(),
  };
}

/** 全局列出所有分析树（多用户共享） */
export function loadTrees(): AnalysisTree[] {
  return loadAll().trees.map(normalizeTree).sort((a, b) => b.updatedAt - a.updatedAt);
}

export function getTree(treeId: string): AnalysisTree | undefined {
  return loadTrees().find((t) => t.id === treeId);
}

/** 新增或更新一棵树（按 id 覆盖） */
export function upsertTree(tree: AnalysisTree): AnalysisTree[] {
  const all = loadAll();
  const normalized = normalizeTree(tree);
  const list = all.trees;
  const idx = list.findIndex((t) => t.id === normalized.id);
  if (idx >= 0) {
    // 保留原有的归属信息，避免前端只回传部分字段时丢失
    const prev = list[idx];
    list[idx] = {
      ...normalized,
      ownerClientId: normalized.ownerClientId || prev.ownerClientId,
      ownerName: normalized.ownerName || prev.ownerName,
      folderId: normalized.folderId ?? prev.folderId ?? null,
      // 前端只回传部分字段时不要把已保存的指引抹掉
      guidance: normalized.guidance ?? prev.guidance,
    };
  } else {
    list.push(normalized);
  }
  list.sort((a, b) => b.updatedAt - a.updatedAt);
  if (list.length > MAX_TREES) list.splice(MAX_TREES);
  saveAll(all);
  return loadTrees();
}

/** 只更新某个节点的「结案价值评估」字段并落盘（模型评估完成后回填用）。
 *  直接改内存缓存里的树再 saveAll，避免整树回传的竞态（多分支并发时不会互相覆盖）。
 *  找不到树/节点则静默返回 false。 */
export function patchNodeValue(
  treeId: string,
  nodeId: string,
  value: { valueScore?: number; valueTier?: 'high' | 'mid' | 'low' | 'none'; valueNote?: string },
): boolean {
  const all = loadAll();
  const tree = all.trees.find((t) => t.id === treeId);
  if (!tree) return false;
  const node = tree.nodes.find((n) => n.id === nodeId);
  if (!node) return false;
  if (typeof value.valueScore === 'number') node.valueScore = value.valueScore;
  if (value.valueTier) node.valueTier = value.valueTier;
  if (typeof value.valueNote === 'string') node.valueNote = value.valueNote;
  tree.updatedAt = Date.now();
  saveAll(all);
  return true;
}

export function deleteTree(treeId: string): AnalysisTree[] {
  const all = loadAll();
  all.trees = all.trees.filter((t) => t.id !== treeId);
  saveAll(all);
  // 清理该树的工作目录
  try {
    const dir = path.join(WORKSPACES_DIR, safeSegment(treeId));
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    console.error('[AnalysisTree] 清理工作目录失败:', err);
  }
  return loadTrees();
}

// ==================== 目录（归档） ====================

export function loadTreeFolders(): AnalysisFolder[] {
  return loadAll().folders.slice().sort((a, b) => a.createdAt - b.createdAt);
}

export function saveTreeFolders(folders: AnalysisFolder[]) {
  const all = loadAll();
  all.folders = folders;
  saveAll(all);
}

/** 收集某目录及其全部子目录 id（用于按目录过滤树） */
export function collectFolderIds(folderId: string, folders: AnalysisFolder[]): Set<string> {
  const ids = new Set<string>([folderId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const f of folders) {
      if (f.parentId && ids.has(f.parentId) && !ids.has(f.id)) {
        ids.add(f.id);
        grew = true;
      }
    }
  }
  return ids;
}

/** 删除目录（含子目录），目录内的树移回未分类 */
export function deleteTreeFolder(folderId: string): { removedFolders: number; movedTrees: number } {
  const all = loadAll();
  const ids = collectFolderIds(folderId, all.folders);
  let moved = 0;
  for (const tree of all.trees) {
    if (tree.folderId && ids.has(tree.folderId)) {
      tree.folderId = null;
      moved++;
    }
  }
  all.folders = all.folders.filter((f) => !ids.has(f.id));
  saveAll(all);
  return { removedFolders: ids.size, movedTrees: moved };
}
