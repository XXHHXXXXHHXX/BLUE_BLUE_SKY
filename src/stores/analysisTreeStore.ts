/** 数据分析树 Store
 *
 * 管理多棵分析树的列表、目录（归档）、当前激活树与当前节点（会话）。
 * 树的持久化在服务端（全局共享，多用户可见）；这里缓存当前工作副本。
 */
import { create } from 'zustand';
import type { AnalysisTree, AnalysisTreeNode, AnalysisFolder } from '../types/analysisTree';
import { getClientId } from '../utils/clientId';

interface AnalysisTreeState {
  trees: AnalysisTree[];
  folders: AnalysisFolder[];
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

  /** 拉取分析树列表。silent=true 时不翻 loading、且内容未变则不 set（供轮询用，避免闪烁）。 */
  fetchTrees: (opts?: { silent?: boolean }) => Promise<void>;
  createTree: (input: { title?: string; reportIds: string[]; reportSummary: string; folderId?: string | null }) => Promise<AnalysisTree | null>;
  saveTree: (tree: AnalysisTree) => Promise<void>;
  /** 更新某棵树的「钉住指引」（研究守则/目标/限制），保存到服务端 */
  setGuidance: (treeId: string, guidance: string) => Promise<void>;
  removeTree: (treeId: string) => Promise<void>;
  moveTree: (treeId: string, folderId: string | null) => Promise<void>;
  createFolder: (name: string, parentId?: string | null) => Promise<void>;
  renameFolder: (folderId: string, name: string) => Promise<void>;
  removeFolder: (folderId: string) => Promise<void>;

  /** 往指定树追加节点（流式期间用户切走时，结果仍写回原树）
   * @param followFromNodeId 只有用户仍停在这个父节点上时才跟随到新节点，
   *        避免别的分支跑完把正在查看的分支顶走 */
  appendNode: (treeId: string, node: AnalysisTreeNode, followFromNodeId?: string) => void;

  /** 把一轮问答并入已有节点（纯咨询/问答不新增节点，避免树被询问撑深） */
  appendTurnsToNode: (
    treeId: string,
    nodeId: string,
    turns: AnalysisTreeNode['turns'],
    steps?: AnalysisTreeNode['steps'],
    canvas?: AnalysisTreeNode['canvas'],
  ) => void;
}

function headers() {
  return { 'Content-Type': 'application/json', 'x-client-id': getClientId() };
}

/** 上次拉取到的树/目录快照（序列化串）：silent 轮询时内容不变就跳过 set，避免无谓重渲染。 */
let lastTreesSnapshot = '';
/** 上次 GET 拿到的 ETag：轮询时带上 If-None-Match，服务端数据没变就回 304，省掉整份大树传输。 */
let lastTreesEtag = '';
/** 任何写操作后置空：确保下一次 GET 一定重新拉全量（写后版本已变，缓存不再可信）。 */
function invalidateTreesEtag() {
  lastTreesEtag = '';
}

export const useAnalysisTreeStore = create<AnalysisTreeState>((set, get) => ({
  trees: [],
  folders: [],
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
  setActiveNode: (nodeId) => {
    set({ activeNodeId: nodeId });
    // 记住每棵树最后停留在哪个节点（刷新后回到原处）
    const treeId = get().activeTreeId;
    if (!treeId) return;
    try {
      if (nodeId) window.localStorage.setItem(`blue_sky_active_node:${treeId}`, nodeId);
      else window.localStorage.removeItem(`blue_sky_active_node:${treeId}`);
    } catch {
      /* 忽略 */
    }
  },

  activeTree: () => get().trees.find((t) => t.id === get().activeTreeId),
  activeNode: () => {
    const tree = get().activeTree();
    if (!tree) return undefined;
    return tree.nodes.find((n) => n.id === get().activeNodeId);
  },

  fetchTrees: async (opts?: { silent?: boolean }) => {
    const silent = opts?.silent === true;
    // 轮询用 silent：不翻 loading（避免每次轮询都触发一次 loading→unloaded 的整页重渲染闪烁）
    if (!silent) set({ loading: true });
    try {
      const reqHeaders: Record<string, string> = { ...headers() };
      if (lastTreesEtag) reqHeaders['If-None-Match'] = lastTreesEtag;
      const res = await fetch('/api/ai/analysis-trees', { headers: reqHeaders });
      // 304：数据未变，直接用本地缓存，跳过整份大树的下载+解析
      if (res.status === 304) return;
      const etag = res.headers.get('ETag');
      if (etag) lastTreesEtag = etag;
      const data = (await res.json()) as { success?: boolean; trees?: AnalysisTree[]; folders?: AnalysisFolder[] };
      // 服务端报错（500 等）时返回体没有 trees 字段，不能把本地树列表冲成空——
      // 否则一次瞬时错误就会让整页树凭空消失。只有成功且真的带 trees 才更新。
      if (!res.ok || data.success === false || !Array.isArray(data.trees)) return;
      const trees = data.trees;
      const folders = data.folders || [];
      // 内容没变就不 set：轮询时服务端数据常无变化，跳过可避免每 2.5s 无谓重渲染
      // （每次 set 都会换掉 trees 数组身份 → activeTree/nodeChain 全新 → 整页刷新闪烁）。
      const serialized = JSON.stringify({ trees, folders });
      if (silent && serialized === lastTreesSnapshot) {
        return;
      }
      lastTreesSnapshot = serialized;
      set({ trees, folders, loaded: true });
      if (!get().activeTreeId && trees.length) {
        // 优先恢复上次查看的树（localStorage），失效则退回第一棵
        let remembered: string | null = null;
        try { remembered = window.localStorage.getItem('blue_sky_active_tree'); } catch { /* 忽略 */ }
        const target = trees.find((t) => t.id === remembered) || trees[0];
        set({ activeTreeId: target.id });
      }
    } finally {
      if (!silent) set({ loading: false });
    }
  },

  createTree: async (input) => {
    invalidateTreesEtag();
    const res = await fetch('/api/ai/analysis-trees', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ create: input }),
    });
    const data = (await res.json()) as { success?: boolean; tree?: AnalysisTree; trees?: AnalysisTree[]; folders?: AnalysisFolder[] };
    if (data.tree && data.trees) {
      set({
        trees: data.trees,
        folders: data.folders || get().folders,
        activeTreeId: data.tree.id,
        activeNodeId: data.tree.nodes[0]?.id || null,
      });
      return data.tree;
    }
    return null;
  },

  saveTree: async (tree) => {
    invalidateTreesEtag();
    const res = await fetch('/api/ai/analysis-trees', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ tree }),
    });
    const data = (await res.json()) as { trees?: AnalysisTree[]; folders?: AnalysisFolder[] };
    if (data.trees) set({ trees: data.trees, folders: data.folders || get().folders });
  },

  setGuidance: async (treeId, guidance) => {
    const tree = get().trees.find((t) => t.id === treeId);
    if (!tree) return;
    // 先乐观更新本地，UI 立即反映
    const next: AnalysisTree = { ...tree, guidance, updatedAt: Date.now() };
    set((s) => ({ trees: s.trees.map((t) => (t.id === treeId ? next : t)) }));
    invalidateTreesEtag();
    const res = await fetch('/api/ai/analysis-trees', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ tree: next }),
    });
    const data = (await res.json()) as { trees?: AnalysisTree[]; folders?: AnalysisFolder[] };
    if (data.trees) set({ trees: data.trees, folders: data.folders || get().folders });
  },

  removeTree: async (treeId) => {
    invalidateTreesEtag();
    const res = await fetch(`/api/ai/analysis-trees?treeId=${encodeURIComponent(treeId)}`, {
      method: 'DELETE',
      headers: headers(),
    });
    const data = (await res.json()) as { trees?: AnalysisTree[]; folders?: AnalysisFolder[] };
    if (data.trees) {
      set((s) => ({
        trees: data.trees || [],
        folders: data.folders || s.folders,
        activeTreeId: s.activeTreeId === treeId ? data.trees?.[0]?.id || null : s.activeTreeId,
        // 删掉的正是当前节点所在树时，节点选择也要一并清掉
        activeNodeId: s.activeTreeId === treeId ? data.trees?.[0]?.nodes[data.trees[0].nodes.length - 1]?.id || null : s.activeNodeId,
      }));
      if (get().activeTreeId) {
        try { window.localStorage.setItem('blue_sky_active_tree', get().activeTreeId!); } catch { /* 忽略 */ }
      }
    }
  },

  moveTree: async (treeId, folderId) => {
    invalidateTreesEtag();
    const res = await fetch('/api/ai/analysis-trees', {
      method: 'PATCH',
      headers: headers(),
      body: JSON.stringify({ op: 'moveTree', treeId, folderId }),
    });
    const data = (await res.json()) as { trees?: AnalysisTree[]; folders?: AnalysisFolder[] };
    if (data.trees) set({ trees: data.trees, folders: data.folders || get().folders });
  },

  createFolder: async (name, parentId = null) => {
    invalidateTreesEtag();
    const res = await fetch('/api/ai/analysis-trees', {
      method: 'PATCH',
      headers: headers(),
      body: JSON.stringify({ op: 'createFolder', name, parentId }),
    });
    const data = (await res.json()) as { folders?: AnalysisFolder[] };
    if (data.folders) set({ folders: data.folders });
  },

  renameFolder: async (folderId, name) => {
    invalidateTreesEtag();
    const res = await fetch('/api/ai/analysis-trees', {
      method: 'PATCH',
      headers: headers(),
      body: JSON.stringify({ op: 'renameFolder', folderId, name }),
    });
    const data = (await res.json()) as { folders?: AnalysisFolder[] };
    if (data.folders) set({ folders: data.folders });
  },

  removeFolder: async (folderId) => {
    invalidateTreesEtag();
    const res = await fetch(`/api/ai/analysis-trees?folderId=${encodeURIComponent(folderId)}`, {
      method: 'DELETE',
      headers: headers(),
    });
    const data = (await res.json()) as { trees?: AnalysisTree[]; folders?: AnalysisFolder[] };
    if (data.trees) set({ trees: data.trees, folders: data.folders || get().folders });
  },

  appendNode: (treeId, node, followFromNodeId) => {
    const tree = get().trees.find((t) => t.id === treeId);
    if (!tree) return;
    const nextTree: AnalysisTree = { ...tree, nodes: [...tree.nodes, node], updatedAt: Date.now() };
    set((s) => {
      // 只有用户仍停在这一分支的末端（父节点）上时才跟随过去；
      // 用户在看别的分支时，后台跑完不能把他的视图顶走
      const stillOnThisBranch =
        s.activeTreeId === treeId &&
        (!followFromNodeId || s.activeNodeId === followFromNodeId || s.activeNodeId === node.parents[0]);
      return {
        trees: s.trees.map((t) => (t.id === treeId ? nextTree : t)),
        activeNodeId: stillOnThisBranch ? node.id : s.activeNodeId,
      };
    });
    void get().saveTree(nextTree);
  },

  appendTurnsToNode: (treeId, nodeId, turns, steps, canvas) => {
    const tree = get().trees.find((t) => t.id === treeId);
    if (!tree) return;
    const node = tree.nodes.find((n) => n.id === nodeId);
    if (!node) return;
    // 合并本轮画布块（同一 id 覆盖，其余追加）：AI 分叉/合并时结论落到已有节点，
    // 这里若丢弃 canvas，用户就会「看到文字、看不到图和指标卡」。
    let nextCanvas = node.canvas || [];
    if (canvas && canvas.length > 0) {
      nextCanvas = [...nextCanvas];
      for (const block of canvas) {
        const idx = nextCanvas.findIndex((b) => b.id === block.id);
        if (idx >= 0) nextCanvas[idx] = block;
        else nextCanvas.push(block);
      }
    }
    const updated: AnalysisTreeNode = {
      ...node,
      turns: [...node.turns, ...turns],
      steps: steps && steps.length > 0 ? [...(node.steps || []), ...steps] : node.steps,
      canvas: nextCanvas.length > 0 ? nextCanvas : node.canvas,
    };
    const nextTree: AnalysisTree = {
      ...tree,
      nodes: tree.nodes.map((n) => (n.id === nodeId ? updated : n)),
      updatedAt: Date.now(),
    };
    set((s) => ({
      trees: s.trees.map((t) => (t.id === treeId ? nextTree : t)),
    }));
    void get().saveTree(nextTree);
  },
}));
