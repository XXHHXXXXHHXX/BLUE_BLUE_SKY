/** 数据分析树 Store
 *
 * 管理多棵分析树的列表、当前激活树与当前节点（会话）。
 * 树的持久化在服务端（按 clientId 隔离）；这里缓存当前工作副本。
 */
import { create } from 'zustand';
import type { AnalysisTree, AnalysisTreeNode } from '../types/analysisTree';
import { getClientId } from '../utils/clientId';

interface AnalysisTreeState {
  trees: AnalysisTree[];
  activeTreeId: string | null;
  /** 当前会话挂在哪个节点（新分析会追加到该节点下） */
  activeNodeId: string | null;
  loading: boolean;
  loaded: boolean;

  setTrees: (trees: AnalysisTree[]) => void;
  setActiveTree: (treeId: string | null) => void;
  setActiveNode: (nodeId: string | null) => void;

  activeTree: () => AnalysisTree | undefined;
  activeNode: () => AnalysisTreeNode | undefined;

  fetchTrees: () => Promise<void>;
  createTree: (input: { title?: string; reportIds: string[]; reportSummary: string }) => Promise<AnalysisTree | null>;
  saveTree: (tree: AnalysisTree) => Promise<void>;
  removeTree: (treeId: string) => Promise<void>;

  /** 往当前树写回一个新节点并持久化 */
  commitNode: (node: AnalysisTreeNode) => void;
  /** 往指定树追加节点（流式期间用户切走时，结果仍写回原树） */
  appendNode: (treeId: string, node: AnalysisTreeNode) => void;
}

function headers() {
  return { 'Content-Type': 'application/json', 'x-client-id': getClientId() };
}

export const useAnalysisTreeStore = create<AnalysisTreeState>((set, get) => ({
  trees: [],
  activeTreeId: null,
  activeNodeId: null,
  loading: false,
  loaded: false,

  setTrees: (trees) => set({ trees }),
  setActiveTree: (treeId) => {
    set({ activeTreeId: treeId, activeNodeId: null });
    try {
      if (treeId) window.localStorage.setItem('blue_sky_active_tree', treeId);
      else window.localStorage.removeItem('blue_sky_active_tree');
    } catch {
      /* 忽略 */
    }
  },
  setActiveNode: (nodeId) => set({ activeNodeId: nodeId }),

  activeTree: () => get().trees.find((t) => t.id === get().activeTreeId),
  activeNode: () => {
    const tree = get().activeTree();
    if (!tree) return undefined;
    return tree.nodes.find((n) => n.id === get().activeNodeId);
  },

  fetchTrees: async () => {
    set({ loading: true });
    try {
      const res = await fetch(`/api/ai/analysis-trees?clientId=${encodeURIComponent(getClientId())}`, {
        headers: headers(),
      });
      const data = (await res.json()) as { success?: boolean; trees?: AnalysisTree[] };
      const trees = data.trees || [];
      set({ trees, loaded: true });
      if (!get().activeTreeId && trees.length) {
        // 优先恢复上次查看的树（localStorage），失效则退回第一棵
        let remembered: string | null = null;
        try { remembered = window.localStorage.getItem('blue_sky_active_tree'); } catch { /* 忽略 */ }
        const target = trees.find((t) => t.id === remembered) || trees[0];
        set({ activeTreeId: target.id });
      }
    } finally {
      set({ loading: false });
    }
  },

  createTree: async (input) => {
    const res = await fetch('/api/ai/analysis-trees', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ create: input }),
    });
    const data = (await res.json()) as { success?: boolean; tree?: AnalysisTree; trees?: AnalysisTree[] };
    if (data.tree && data.trees) {
      set({ trees: data.trees, activeTreeId: data.tree.id, activeNodeId: data.tree.nodes[0]?.id || null });
      return data.tree;
    }
    return null;
  },

  saveTree: async (tree) => {
    const res = await fetch('/api/ai/analysis-trees', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ tree }),
    });
    const data = (await res.json()) as { trees?: AnalysisTree[] };
    if (data.trees) set({ trees: data.trees });
  },

  removeTree: async (treeId) => {
    const res = await fetch(`/api/ai/analysis-trees?treeId=${encodeURIComponent(treeId)}`, {
      method: 'DELETE',
      headers: headers(),
    });
    const data = (await res.json()) as { trees?: AnalysisTree[] };
    if (data.trees) {
      set((s) => ({
        trees: data.trees || [],
        activeTreeId: s.activeTreeId === treeId ? data.trees?.[0]?.id || null : s.activeTreeId,
        // 删掉的正是当前节点所在树时，节点选择也要一并清掉
        activeNodeId: s.activeTreeId === treeId ? data.trees?.[0]?.nodes[data.trees[0].nodes.length - 1]?.id || null : s.activeNodeId,
      }));
      if (get().activeTreeId) {
        try { window.localStorage.setItem('blue_sky_active_tree', get().activeTreeId!); } catch { /* 忽略 */ }
      }
    }
  },

  commitNode: (node) => {
    const tree = get().activeTree();
    if (!tree) return;
    const nextTree: AnalysisTree = {
      ...tree,
      nodes: [...tree.nodes, node],
      updatedAt: Date.now(),
    };
    set((s) => ({
      trees: s.trees.map((t) => (t.id === tree.id ? nextTree : t)),
      activeNodeId: node.id,
    }));
    void get().saveTree(nextTree);
  },

  appendNode: (treeId, node) => {
    const tree = get().trees.find((t) => t.id === treeId);
    if (!tree) return;
    const nextTree: AnalysisTree = { ...tree, nodes: [...tree.nodes, node], updatedAt: Date.now() };
    set((s) => ({
      trees: s.trees.map((t) => (t.id === treeId ? nextTree : t)),
      // 只有仍停留在该树时才跟随到新节点，避免打断用户当前查看的分支
      activeNodeId: s.activeTreeId === treeId ? node.id : s.activeNodeId,
    }));
    void get().saveTree(nextTree);
  },
}));
