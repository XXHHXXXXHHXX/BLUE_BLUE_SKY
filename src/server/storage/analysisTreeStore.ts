/** 数据分析树的服务端存储
 *
 * 结构：`.data/analysis-trees.json` → `{ [clientId]: AnalysisTree[] }`
 * 按浏览器 clientId 隔离，与 AI 会话存储保持一致。
 *
 * 同时负责每个节点的工作目录：
 *   `.data/analysis-workspaces/<treeId>/<nodeId>/`
 * 根节点创建时初始化；fork 时把父节点目录整棵复制到子节点目录。
 */
import fs from 'fs';
import path from 'path';
import type { AnalysisTree, AnalysisTreeNode } from '../../types/analysisTree';

const DATA_DIR = path.join(process.cwd(), '.data');
const TREES_FILE = path.join(DATA_DIR, 'analysis-trees.json');
const WORKSPACES_DIR = path.join(DATA_DIR, 'analysis-workspaces');

/** 单个 client 最多保留的树数 */
const MAX_TREES = 40;
/** 单棵树最多节点数 */
const MAX_NODES = 400;

type TreeMap = Record<string, AnalysisTree[]>;

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function loadAll(): TreeMap {
  try {
    if (!fs.existsSync(TREES_FILE)) return {};
    const raw = fs.readFileSync(TREES_FILE, 'utf-8');
    if (!raw.trim()) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as TreeMap) : {};
  } catch (err) {
    console.error('[AnalysisTree] 读取失败:', err);
    return {};
  }
}

function saveAll(map: TreeMap) {
  ensureDir();
  const tmp = `${TREES_FILE}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(map));
  fs.renameSync(tmp, TREES_FILE);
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

/** 把目录复制到目标（覆盖）；跨平台用 fs.cpSync */
export function copyWorkspace(fromDir: string, toDir: string) {
  if (!fs.existsSync(fromDir)) {
    fs.mkdirSync(toDir, { recursive: true });
    return;
  }
  if (fs.existsSync(toDir)) fs.rmSync(toDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(toDir), { recursive: true });
  fs.cpSync(fromDir, toDir, { recursive: true });
}

function normalizeTree(input: AnalysisTree): AnalysisTree {
  const rawNodes = (Array.isArray(input.nodes) ? input.nodes : []).slice(-MAX_NODES).map(normalizeNode);
  // 超出上限被裁掉的祖先可能仍被引用：过滤掉悬空父引用，避免节点在图上变成孤立的“伪根”
  const ids = new Set(rawNodes.map((n) => n.id));
  const nodes = rawNodes.map((n) => ({ ...n, parents: n.parents.filter((p) => ids.has(p)) }));
  return {
    id: String(input.id),
    title: typeof input.title === 'string' && input.title ? input.title : '未命名分析',
    reportIds: Array.isArray(input.reportIds) ? input.reportIds.map(String) : [],
    nodes,
    createdAt: Number(input.createdAt) || Date.now(),
    updatedAt: Number(input.updatedAt) || Date.now(),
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
    createdAt: Number(n.createdAt) || Date.now(),
  };
}

export function loadTrees(clientId: string): AnalysisTree[] {
  const all = loadAll();
  return (all[clientId] || []).map(normalizeTree);
}

export function upsertTree(clientId: string, tree: AnalysisTree): AnalysisTree[] {
  const all = loadAll();
  const list = all[clientId] || [];
  const normalized = normalizeTree(tree);
  const idx = list.findIndex((t) => t.id === normalized.id);
  if (idx >= 0) list[idx] = normalized;
  else list.push(normalized);
  // 超出上限丢弃最旧的（按 updatedAt）
  list.sort((a, b) => b.updatedAt - a.updatedAt);
  all[clientId] = list.slice(0, MAX_TREES);
  saveAll(all);
  return all[clientId];
}

export function deleteTree(clientId: string, treeId: string): AnalysisTree[] {
  const all = loadAll();
  const list = (all[clientId] || []).filter((t) => t.id !== treeId);
  all[clientId] = list;
  saveAll(all);
  // 清理该树的工作目录
  try {
    const dir = path.join(WORKSPACES_DIR, safeSegment(treeId));
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    console.error('[AnalysisTree] 清理工作目录失败:', err);
  }
  return list;
}
