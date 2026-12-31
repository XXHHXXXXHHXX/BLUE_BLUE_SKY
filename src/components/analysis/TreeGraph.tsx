'use client';

/** 分析树可视化
 *
 * 用 SVG 手绘一个自上而下的分层图（竖排）：
 *  - 节点按「到根的最长路径」分层，层内横向排布
 *  - 父子之间画贝塞尔连线
 *  - 点击节点 = 选中该节点（切换到该节点的会话）
 *  - 选中节点时显示 fork / merge 操作
 *
 * 竖排的原因：左栏宽度有限，横向生长会很快撑出横向滚动条，
 * 而纵向空间更充裕（历史对话本身也是纵向滚动的习惯）。
 *
 * 合并模式可勾选「其他分析树」，把它们也画在同一张图上（下方分块显示），
 * 直接点击多个节点（含跨树）即可融合；融合后的树本身就会包含这些外部节点。
 *
 * 不引入额外图库，纯 SVG，随容器滚动。
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Input, Modal, Popconfirm, Select, Space, Tag, Tooltip, Typography } from 'antd';
import { BranchesOutlined, EditOutlined, MergeCellsOutlined, NodeIndexOutlined, ExpandOutlined, PlusOutlined, ScissorOutlined } from '@ant-design/icons';
import { nodeResearchDone } from '../../types/analysisTree';
import type { AnalysisTree, AnalysisTreeNode } from '../../types/analysisTree';

const { Text } = Typography;

/** 价值分级：高 / 中 / 低 / 无。
 *  给「已结案」节点按正文价值打分，便于人类从高到低看结论、快速识别哪些分支真正有货。
 *  纯启发式（不调用模型），综合四个可量化信号：
 *  ① 正文篇幅（真做过活通常写得多）；② 数据密度（数字/百分号/比较符）；
 *  ③ 结构化证据（表格行、证据文件名、分位/次数等）；④ 结论强度（结论/证实/证伪/复现等强结论词）。
 *  阈值按实测调过：一份扎实的研究结论通常 ≥1000 字且带表格+数据+结论，得高分；
 *  空立论/一句带过则落到「无/低」。 */
export type LeafValueTier = 'high' | 'mid' | 'low' | 'none';
export interface LeafValue { tier: LeafValueTier; score: number; }
const VALUE_TIER_META: Record<LeafValueTier, { label: string; color: string; rank: number }> = {
  high: { label: '高价值', color: '#cf1322', rank: 3 },
  mid: { label: '中价值', color: '#d46b08', rank: 2 },
  low: { label: '低价值', color: '#8c8c8c', rank: 1 },
  none: { label: '无价值', color: '#bfbfbf', rank: 0 },
};
export function scoreLeafValue(node: AnalysisTreeNode): LeafValue {
  const text = node.turns.filter((t) => t.role === 'assistant').map((t) => t.content || '').join('\n');
  const chars = text.length;
  if (chars === 0) return { tier: 'none', score: 0 };
  // ① 篇幅分（0~35）：2500 字封顶，用较缓的斜率避免一过千字就饱和（保留区分余量）
  const lenScore = Math.min(35, (chars / 2500) * 35);
  // ② 数据密度分（0~25）：数字/百分号/比较符出现的丰富度（30 个数字才拿满长度档）
  const numbers = (text.match(/\d+(?:\.\d+)?/g) || []).length;
  const pcts = (text.match(/%/g) || []).length;
  const cmps = (text.match(/[<>≥≤±≈]|高于|低于|显著|倍/g) || []).length;
  const dataScore = Math.min(25, (numbers / 30) * 15 + Math.min(10, pcts + cmps));
  // ③ 结构化证据分（0~20）：Markdown 表格行 + 证据文件名 + 分位/次数词
  const tableRows = (text.match(/^\s*\|.*\|\s*$/gm) || []).length;
  const evidence = (text.match(/evidence|证据|\.json|\.md|\.csv/gi) || []).length;
  const quant = (text.match(/p50|p95|p99|中位|分位|次数|均值|方差|标准差|置信/g) || []).length;
  const structScore = Math.min(20, Math.min(12, tableRows * 1.5) + Math.min(5, evidence) + Math.min(3, quant));
  // ④ 结论强度分（0~15）：强结论词
  const strong = (text.match(/结论|证实|证伪|复现|定性|推翻|成立|不成立|根因|定论/g) || []).length;
  const conclScore = Math.min(15, strong * 2);
  // ⑤ 空壳惩罚：正文很短又几乎没数据/表格 → 明确判为无价值（如只剩一句立项/一句"没结论"）
  if (chars < 320 && tableRows === 0 && numbers < 6) return { tier: 'none', score: Math.min(3, Math.round(lenScore)) };
  const score = Math.round(lenScore + dataScore + structScore + conclScore);
  // 分级阈值：≥55 高；30~54 中；4~29 低；≤3 无
  const tier: LeafValueTier = score >= 55 ? 'high' : score >= 30 ? 'mid' : score > 3 ? 'low' : 'none';
  return { tier, score };
}

/** 左栏约 300px，两列节点并排也能放下（2*140+8=288），尽量减少横向滚动 */
const NODE_W = 140;
const NODE_H = 48;
/** 同层兄弟节点的横向间距 */
const GAP_X = 8;
/** 层与层（父 → 子）的纵向间距，留出连线的弯曲空间 */
const GAP_Y = 52;
/** 外部树分块之间的间距 */
const BLOCK_GAP = 44;

interface Positioned {
  node: AnalysisTreeNode;
  /** 全局唯一键：树 id + 节点 id */
  key: string;
  /** 所属分析树 id */
  treeId: string;
  x: number;
  y: number;
  depth: number;
  /** 是否是外部引入的树 */
  external: boolean;
}

/** 深度优先遍历序（先根后子、子按创建时间）：让同一子树的节点在横向排序时尽量连成一片，
 *  显著减少连线交叉——这是「整理后看着顺」的基础。 */
function computeDfsOrder(tree: AnalysisTree): Map<string, number> {
  const kids = new Map<string, AnalysisTreeNode[]>();
  const roots: AnalysisTreeNode[] = [];
  for (const n of tree.nodes) {
    if (!n.parents.length) roots.push(n);
    for (const p of n.parents) {
      const arr = kids.get(p) || [];
      arr.push(n);
      kids.set(p, arr);
    }
  }
  const order = new Map<string, number>();
  let idx = 0;
  const seen = new Set<string>();
  const visit = (n: AnalysisTreeNode) => {
    if (seen.has(n.id)) return;
    seen.add(n.id);
    order.set(n.id, idx++);
    const cs = (kids.get(n.id) || []).slice().sort((a, b) => a.createdAt - b.createdAt);
    for (const c of cs) visit(c);
  };
  roots.sort((a, b) => a.createdAt - b.createdAt).forEach(visit);
  // 兜底：环/孤立节点也分配序号（避免排序时 undefined）
  tree.nodes.forEach((n) => visit(n));
  return order;
}

/** 每个节点的子树大小（含自身），用于「按体量重排」让大分支占中间。 */
function computeSubtreeSize(tree: AnalysisTree): Map<string, number> {
  const kids = new Map<string, string[]>();
  for (const n of tree.nodes) for (const p of n.parents) {
    const arr = kids.get(p) || [];
    arr.push(n.id);
    kids.set(p, arr);
  }
  const memo = new Map<string, number>();
  const size = (id: string, guard: Set<string>): number => {
    if (memo.has(id)) return memo.get(id)!;
    if (guard.has(id)) return 1;
    guard.add(id);
    let s = 1;
    for (const c of kids.get(id) || []) s += size(c, guard);
    memo.set(id, s);
    return s;
  };
  tree.nodes.forEach((n) => size(n.id, new Set()));
  return memo;
}

/** 计算每个节点到根的最长路径深度 */
function computeDepths(tree: AnalysisTree): Map<string, number> {
  const byId = new Map(tree.nodes.map((n) => [n.id, n]));
  const memo = new Map<string, number>();
  const depth = (id: string, guard: Set<string>): number => {
    if (memo.has(id)) return memo.get(id)!;
    if (guard.has(id)) return 0;
    guard.add(id);
    const node = byId.get(id);
    const d = node && node.parents.length
      ? 1 + Math.max(0, ...node.parents.map((p) => depth(p, guard)))
      : 0;
    memo.set(id, d);
    return d;
  };
  tree.nodes.forEach((n) => depth(n.id, new Set()));
  return memo;
}

interface TreeBlock {
  tree: AnalysisTree;
  nodes: Positioned[];
  height: number;
  external: boolean;
}

/**
 * 单棵树的分层布局（坐标从 0 开始）。
 *
 * 纯按创建时间排同层节点会产生大量交叉：先 fork 第二个分支、再 fork 第一个时，
 * 新节点按创建时间排到右边，两条分支的连线就会来回缠绕。
 * 这里改用分层重心法（Sugiyama 的 barycenter 排序）：
 *   1. 同层先按创建时间给出初始顺序；
 *   2. 自顶向下按父节点横坐标均值重排，再自底向上按子节点横坐标均值重排，迭代几轮；
 *   3. 每次重排后顺次推开，保证同层不重叠。
 * 效果：同一分支尽量竖直，兄弟分叉按父节点顺序并排，交叉线基本消除。
 */
function layoutOne(
  tree: AnalysisTree,
  external: boolean,
  keyPrefix = '',
  tidy = false,
): { block: TreeBlock; maxCols: number } {
  const depths = computeDepths(tree);
  const byId = new Map(tree.nodes.map((n) => [n.id, n]));
  const maxDepth = tree.nodes.reduce((m, n) => Math.max(m, depths.get(n.id) || 0), 0);

  const levels: AnalysisTreeNode[][] = Array.from({ length: maxDepth + 1 }, () => []);
  for (const n of tree.nodes) levels[depths.get(n.id) || 0].push(n);
  // 初始顺序：普通模式按创建时间；「整理」模式按 DFS 序（同子树连成一片）+ 子树大小，
  // 让大分支居中、小分支靠边，连线交叉更少、观感更整齐。
  if (tidy) {
    const dfs = computeDfsOrder(tree);
    const sub = computeSubtreeSize(tree);
    levels.forEach((arr) =>
      arr.sort((a, b) => {
        const d = (dfs.get(a.id) ?? 0) - (dfs.get(b.id) ?? 0);
        return d !== 0 ? d : (sub.get(b.id) ?? 1) - (sub.get(a.id) ?? 1);
      }),
    );
  } else {
    levels.forEach((arr) => arr.sort((a, b) => a.createdAt - b.createdAt));
  }

  const xOf = new Map<string, number>();
  levels.forEach((arr) => arr.forEach((n, i) => xOf.set(n.id, i * (NODE_W + GAP_X))));

  /** 按目标横坐标排序后顺次排开（保持最小间距，不重叠） */
  const place = (arr: AnalysisTreeNode[], desired: Map<string, number>) => {
    arr.sort((a, b) => (desired.get(a.id)! - desired.get(b.id)!));
    let prev = -Infinity;
    for (const n of arr) {
      const x = Math.max(desired.get(n.id)!, prev + (NODE_W + GAP_X));
      xOf.set(n.id, x);
      prev = x;
    }
  };

  const parentsOf = (n: AnalysisTreeNode) => n.parents.map((p) => byId.get(p)).filter(Boolean) as AnalysisTreeNode[];
  const kidsOf = (n: AnalysisTreeNode) => tree.nodes.filter((c) => c.parents.includes(n.id));

  if (tidy) {
    // 「整理」模式：真正的 tidy-tree 递归布局（与重心法不同，效果明显、无交叉）。
    // 每个叶子占一个横向 slot；父节点横坐标 = 其所有（已排好）子节点的中点；
    // 无子节点（或子节点都没排到）的节点自己占一个 slot。兄弟按 DFS 序并排。
    // 这样每条分支竖直向下、子树整体成块、彼此不交叉——和默认的「按创建时间+重心」明显不同。
    const dfsOrder = computeDfsOrder(tree);
    const kidsSorted = new Map<string, AnalysisTreeNode[]>();
    for (const n of tree.nodes) {
      for (const p of n.parents) {
        const arr = kidsSorted.get(p) || [];
        arr.push(n);
        kidsSorted.set(p, arr);
      }
    }
    kidsSorted.forEach((arr) => arr.sort((a, b) => (dfsOrder.get(a.id) ?? 0) - (dfsOrder.get(b.id) ?? 0)));

    const slot = NODE_W + GAP_X;
    let nextLeafSlot = 0;
    const visiting = new Set<string>();
    // 返回该子树占据的横向区间 [min,max]（像素）
    const assign = (n: AnalysisTreeNode): number => {
      if (visiting.has(n.id)) {
        // 环保护：环上节点当作单 slot
        const x = nextLeafSlot * slot;
        nextLeafSlot += 1;
        xOf.set(n.id, x);
        return x;
      }
      visiting.add(n.id);
      const kids = (kidsSorted.get(n.id) || []).filter((k) => k.id !== n.id);
      if (kids.length === 0) {
        const x = nextLeafSlot * slot;
        nextLeafSlot += 1;
        xOf.set(n.id, x);
        visiting.delete(n.id);
        return x;
      }
      const childXs = kids.map((k) => assign(k));
      const x = (childXs[0] + childXs[childXs.length - 1]) / 2;
      xOf.set(n.id, x);
      visiting.delete(n.id);
      return x;
    };
    // 根按 DFS 序依次布局；非根可达节点（合并节点等）若未被父链遍历到也补上
    const roots = tree.nodes
      .filter((n) => n.parents.length === 0)
      .sort((a, b) => (dfsOrder.get(a.id) ?? 0) - (dfsOrder.get(b.id) ?? 0));
    for (const r of roots) assign(r);
    for (const n of tree.nodes) if (!xOf.has(n.id)) assign(n);
  } else {
    for (let iter = 0; iter < 8; iter += 1) {
      // 自顶向下：节点排到父节点中心下方（同父分支自然并排，不再按创建先后交叉）
      for (let d = 1; d <= maxDepth; d += 1) {
        const desired = new Map<string, number>();
        for (const n of levels[d]) {
          const ps = parentsOf(n);
          desired.set(
            n.id,
            ps.length ? ps.reduce((s, p) => s + (xOf.get(p.id) || 0), 0) / ps.length : xOf.get(n.id) || 0,
          );
        }
        place(levels[d], desired);
      }
      // 自底向上：父节点居中到子节点
      for (let d = maxDepth - 1; d >= 0; d -= 1) {
        const desired = new Map<string, number>();
        for (const n of levels[d]) {
          const ks = kidsOf(n);
          desired.set(
            n.id,
            ks.length ? ks.reduce((s, k) => s + (xOf.get(k.id) || 0), 0) / ks.length : xOf.get(n.id) || 0,
          );
        }
        place(levels[d], desired);
      }
    }
  }

  const allX = Array.from(xOf.values());
  const minX = allX.length ? Math.min(...allX) : 0;

  const nodes: Positioned[] = [];
  let maxCols = 0;
  levels.forEach((arr, d) => {
    maxCols = Math.max(maxCols, arr.length);
    for (const node of arr) {
      nodes.push({
        node,
        key: `${keyPrefix}${tree.id}::${node.id}`,
        treeId: tree.id,
        external,
        depth: d,
        x: (xOf.get(node.id) || 0) - minX,
        y: d * (NODE_H + GAP_Y),
      });
    }
  });
  const height = (maxDepth + 1) * (NODE_H + GAP_Y);
  return { block: { tree, nodes, height, external }, maxCols };
}

/** 块的实际像素宽度：重心布局下横向坐标可能超出「列数 × 列宽」，按真实 x 计算 */
function blockWidth(block: TreeBlock): number {
  if (block.nodes.length === 0) return 0;
  return Math.max(...block.nodes.map((n) => n.x)) + NODE_W;
}

export interface ExternalMergeSource {
  treeId: string;
  nodeId: string;
}

interface TreeGraphProps {
  tree: AnalysisTree;
  activeNodeId: string | null;
  /** 本树之外的其他分析树，供「跨树融合」选择 */
  otherTrees?: AnalysisTree[];
  onSelect: (nodeId: string) => void;
  onFork: (nodeId: string) => void;
  onMerge: (nodeIds: string[], external?: ExternalMergeSource[]) => void;
  /** 删除某节点的整条分支（该节点及其后代） */
  onDeleteBranch?: (nodeId: string) => void;
  /** 重命名节点（节点标题会出现在分支路径与树图里） */
  onRename?: (nodeId: string, title: string) => void;
}

const TreeGraph: React.FC<TreeGraphProps> = ({
  tree,
  activeNodeId,
  otherTrees = [],
  onSelect,
  onFork,
  onMerge,
  onDeleteBranch,
  onRename,
}) => {
  const [mergeMode, setMergeMode] = useState(false);
  const [mergeSel, setMergeSel] = useState<string[]>([]);
  /** 跨树融合选中的其他树节点（treeId + nodeId） */
  const [externalSel, setExternalSel] = useState<ExternalMergeSource[]>([]);
  /** 合并模式下展示在拓扑图上的其他树 */
  const [shownTreeIds, setShownTreeIds] = useState<string[]>([]);
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameText, setRenameText] = useState('');
  const canvasRef = useRef<HTMLDivElement | null>(null);
  /** 「整理」模式：用 DFS 序 + 子树大小重排，消除交叉、让大分支居中。 */
  const [tidy, setTidy] = useState(false);
  /** 放大到独立窗口（大画布看全貌） */
  const [expanded, setExpanded] = useState(false);

  /** 所有需要渲染的树：本树 + 合并模式下勾选的外部树 */
  const shownTrees = useMemo<Array<{ tree: AnalysisTree; external: boolean }>>(() => {
    const list: Array<{ tree: AnalysisTree; external: boolean }> = [{ tree, external: false }];
    if (mergeMode) {
      for (const id of shownTreeIds) {
        const t = otherTrees.find((x) => x.id === id);
        if (t) list.push({ tree: t, external: true });
      }
    }
    return list;
  }, [tree, mergeMode, shownTreeIds, otherTrees]);

  /** 组合布局：分块纵向堆叠，块内各自分层 */
  const { nodes, width, height, blocks } = useMemo(() => {
    const blocks: TreeBlock[] = [];
    let offsetY = 0;
    let width = 0;
    for (const entry of shownTrees) {
      const { block } = layoutOne(entry.tree, entry.external, '', tidy);
      const shifted = block.nodes.map((p) => ({ ...p, y: p.y + offsetY }));
      blocks.push({ ...block, nodes: shifted });
      width = Math.max(width, blockWidth(block));
      offsetY += block.height + BLOCK_GAP;
    }
    return { nodes: blocks.flatMap((b) => b.nodes), width, height: Math.max(0, offsetY - BLOCK_GAP), blocks };
  }, [shownTrees, tidy]);

  const posByKey = useMemo(() => new Map(nodes.map((p) => [p.key, p])), [nodes]);
  // 用 ref 持最新布局：下面的「选中即滚动」效果只想在**用户切换选中节点**时滚一次，
  // 不能把 posByKey 放进依赖——它对每次树刷新(轮询/AI落库)都是新对象，会让视口被反复
  // 强行滚回 activeNodeId，用户手动移走看别的分支就被"归位"（这是那个烦人问题的根因）。
  const posByKeyRef = useRef(posByKey);
  posByKeyRef.current = posByKey;

  const activeKey = activeNodeId ? `${tree.id}::${activeNodeId}` : '';

  // 当前选中节点的祖先链（高亮整条分支路径，便于看清「我在哪条线上」）
  const activeChain = useMemo(() => {
    const set = new Set<string>();
    if (!activeNodeId) return set;
    const byId = new Map(tree.nodes.map((n) => [n.id, n]));
    const walk = (id: string) => {
      if (set.has(id)) return;
      const node = byId.get(id);
      if (!node) return;
      set.add(id);
      for (const p of node.parents) walk(p);
    };
    walk(activeNodeId);
    return set;
  }, [tree.nodes, activeNodeId]);

  // 仅在**用户切换选中节点**时把它滚到可见区。
  // 依赖只放 activeKey：树刷新(nodes 变)不再触发滚动，用户可自由移走视口看别的分支，
  // 不会被反复"归位"到当前选中节点；位置从 ref 读最新布局即可。
  useEffect(() => {
    if (!activeKey) return;
    const pos = posByKeyRef.current.get(activeKey);
    const el = canvasRef.current;
    if (pos && el) {
      const targetX = Math.max(0, pos.x - el.clientWidth / 2 + NODE_W / 2);
      const targetY = Math.max(0, pos.y - el.clientHeight / 2 + NODE_H / 2);
      el.scrollTo({ left: targetX, top: targetY, behavior: 'smooth' });
    }
  }, [activeKey]);

  // 合并选择模式下按 Esc 退出
  useEffect(() => {
    if (!mergeMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMergeMode(false);
        setMergeSel([]);
        setExternalSel([]);
        setShownTreeIds([]);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mergeMode]);

  const toggleLocal = (id: string) => {
    setMergeSel((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };
  const toggleExternal = (treeId: string, nodeId: string) => {
    setExternalSel((prev) =>
      prev.some((s) => s.treeId === treeId && s.nodeId === nodeId)
        ? prev.filter((s) => !(s.treeId === treeId && s.nodeId === nodeId))
        : [...prev, { treeId, nodeId }],
    );
  };

  const handleClick = (p: Positioned) => {
    if (!mergeMode) {
      if (!p.external) {
        onSelect(p.node.id);
        // 放大窗口里点节点 = 主窗口切过去；点完收起放大窗
        if (expanded) setExpanded(false);
      }
      return;
    }
    if (p.external) toggleExternal(p.treeId, p.node.id);
    else toggleLocal(p.node.id);
  };

  const selectedCount = mergeSel.length + externalSel.length;
  const activeNode = activeNodeId ? tree.nodes.find((n) => n.id === activeNodeId) : undefined;

  /** 叶子节点分类（供放大窗口的「待挖掘 / 已结案」列表）：
   *  叶子 = 没有子节点的节点；已结案 = 助手轮出现【研究结束】；其余为待挖掘。
   *  已结案的再按「价值分」高→低排序，并附带 tier 供列表分级染色。 */
  const { waitingLeaves, doneLeaves } = useMemo(() => {
    const hasChild = new Set<string>();
    for (const n of tree.nodes) for (const p of n.parents) hasChild.add(p);
    const leaves = tree.nodes.filter((n) => !hasChild.has(n.id));
    const done: Array<{ node: AnalysisTreeNode; value: LeafValue; byModel: boolean }> = [];
    const waiting: AnalysisTreeNode[] = [];
    for (const n of leaves) {
      if (nodeResearchDone(n)) {
        // 优先用模型在结案时给出的价值评估（语义层面更准）；缺失时才回退启发式打分。
        const byModel = typeof n.valueScore === 'number' && !!n.valueTier;
        const value: LeafValue = byModel
          ? { tier: n.valueTier as LeafValueTier, score: n.valueScore as number }
          : scoreLeafValue(n);
        done.push({ node: n, value, byModel });
      } else waiting.push(n);
    }
    // 待挖掘的按「内容从少到多」排：最空的最该先挖，排在前面
    const len = (n: AnalysisTreeNode) => n.turns.reduce((a, t) => a + (t.content?.length || 0), 0);
    waiting.sort((a, b) => len(a) - len(b));
    // 已结案：价值分从高到低；同分按篇幅降序
    done.sort((a, b) => b.value.score - a.value.score || len(b.node) - len(a.node));
    return { waitingLeaves: waiting, doneLeaves: done };
  }, [tree.nodes]);

  /** 放大窗口里点列表项：切到该节点并收起放大窗（与点拓扑节点一致） */
  const jumpToLeaf = (nodeId: string) => {
    onSelect(nodeId);
    setExpanded(false);
  };

  /** SVG 主体（内联和放大弹窗共用；svgWidth 决定放大时撑满画布） */
  const renderSvg = (svgWidth?: number) => (
    <svg width={svgWidth ?? Math.max(width, 320)} height={Math.max(height, 120)}>
      {/* 外部树的分块标题与虚线框 */}
      {blocks.map((b) => {
        if (!b.external || b.nodes.length === 0) return null;
        const minY = Math.min(...b.nodes.map((n) => n.y)) - 26;
        const maxX = Math.max(...b.nodes.map((n) => n.x)) + NODE_W;
        return (
          <g key={`blk-${b.tree.id}`}>
            <text x={4} y={minY + 12} fontSize={11} fontWeight={700} fill="#8b5cf6">
              外部 · {b.tree.title}
            </text>
            <rect
              x={-4}
              y={minY}
              width={maxX + 8}
              height={b.height + 6}
              fill="none"
              stroke="#c4b5fd"
              strokeDasharray="4 4"
              rx={6}
            />
          </g>
        );
      })}

      {/* 连线 */}
      {blocks.map((b) =>
        b.nodes.map((p) =>
          p.node.parents.map((pid) => {
            const from = posByKey.get(`${p.treeId}::${pid}`);
            if (!from) return null;
            const x1 = from.x + NODE_W / 2;
            const y1 = from.y + NODE_H;
            const x2 = p.x + NODE_W / 2;
            const y2 = p.y;
            const my = (y1 + y2) / 2;
            const inActive = !p.external && activeChain.has(p.node.id) && activeChain.has(pid);
            return (
              <path
                key={`${p.key}-${pid}`}
                d={`M ${x1} ${y1} C ${x1} ${my}, ${x2} ${my}, ${x2} ${y2}`}
                fill="none"
                stroke={inActive ? '#1677ff' : p.external ? '#c4b5fd' : p.node.kind === 'merge' ? '#8b5cf6' : '#b6c6dc'}
                strokeWidth={inActive ? 2.2 : 1.6}
              />
            );
          }),
        ),
      )}

      {/* 节点 */}
      {nodes.map((p) => {
        const isActive = !p.external && p.node.id === activeNodeId;
        const isMergeSel = p.external
          ? externalSel.some((s) => s.treeId === p.treeId && s.nodeId === p.node.id)
          : mergeSel.includes(p.node.id);
        const inActive = !p.external && activeChain.has(p.node.id);
        const kindColor =
          p.node.kind === 'merge' ? '#8b5cf6' : p.node.kind === 'root' ? '#1677ff' : p.external ? '#a855f7' : '#12b5a5';
        return (
          <g
            key={p.key}
            transform={`translate(${p.x}, ${p.y})`}
            style={{ cursor: 'pointer' }}
            onClick={() => handleClick(p)}
          >
            <title>
              {`${p.node.title}\n类型：${
                p.node.kind === 'merge' ? '合并节点' : p.node.kind === 'root' ? '根节点' : '分析节点'
              }｜${p.node.turns.length} 轮｜父节点 ${p.node.parents.length}${p.external ? '\n（外部分析树）' : ''}`}
            </title>
            <rect
              width={NODE_W}
              height={NODE_H}
              rx={4}
              fill={isMergeSel ? '#ede9fe' : isActive ? '#e6f4ff' : inActive ? '#f2f8ff' : '#ffffff'}
              stroke={isMergeSel ? '#8b5cf6' : isActive ? '#1677ff' : inActive ? '#9cc3f5' : p.external ? '#d8ccfb' : '#e3e9f2'}
              strokeWidth={isActive || isMergeSel ? 2 : 1}
              strokeDasharray={p.external ? '4 2' : undefined}
            />
            <rect width={4} height={NODE_H} rx={2} fill={kindColor} />
            <text x={12} y={19} fontSize={12} fontWeight={700} fill="#1b2534">
              {p.node.title.length > 10 ? `${p.node.title.slice(0, 10)}…` : p.node.title}
            </text>
            <text x={12} y={35} fontSize={10} fill="#8b96ab">
              {p.node.kind === 'merge' ? '合并' : p.node.kind === 'root' ? '起点' : '分析'} · {p.node.turns.length} 轮
              {p.node.canvas.length > 0 ? ` · ${p.node.canvas.length} 图` : ''}
            </text>
          </g>
        );
      })}
    </svg>
  );

  return (
    <div className="ef-tree-graph">
      <div className="ef-tree-toolbar">
        {!mergeMode ? (
          <Space size={6} wrap>
            <Tooltip title="从当前选中节点分叉出一条独立分支">
              <Button
                size="small"
                icon={<BranchesOutlined />}
                disabled={!activeNodeId}
                onClick={() => activeNodeId && onFork(activeNodeId)}
              >
                Fork
              </Button>
            </Tooltip>
            <Tooltip title="选择多个节点融合成一个合并节点；也可把其他分析树画到同一张图上直接点选">
              <Button
                size="small"
                icon={<MergeCellsOutlined />}
                onClick={() => {
                  setMergeMode(true);
                  setMergeSel([]);
                  setExternalSel([]);
                  setShownTreeIds([]);
                }}
              >
                Merge
              </Button>
            </Tooltip>
            {onRename && (
              <Tooltip title="给当前节点改个名字">
                <Button
                  size="small"
                  icon={<EditOutlined />}
                  disabled={!activeNode}
                  onClick={() => { setRenameText(activeNode?.title || ''); setRenameOpen(true); }}
                >
                  改名
                </Button>
              </Tooltip>
            )}
            {onDeleteBranch && (
              <Popconfirm
                title="删除这条分支？"
                description="会删除该节点及其所有后代（工作目录一并清理），不可恢复。"
                okText="删除"
                okButtonProps={{ danger: true }}
                cancelText="取消"
                disabled={!activeNodeId || activeNodeId === tree.nodes[0]?.id}
                onConfirm={() => activeNodeId && onDeleteBranch(activeNodeId)}
              >
                <Button
                  size="small"
                  danger
                  icon={<ScissorOutlined />}
                  disabled={!activeNodeId || activeNodeId === tree.nodes[0]?.id}
                >
                  删分支
                </Button>
              </Popconfirm>
            )}
            <Tooltip title="一键重排拓扑：按子树聚拢、大分支居中，减少连线交叉，整理乱了的分支布局">
              <Button
                size="small"
                icon={<NodeIndexOutlined />}
                type={tidy ? 'primary' : 'default'}
                onClick={() => setTidy((v) => !v)}
              >
                {tidy ? '已整理' : '整理'}
              </Button>
            </Tooltip>
            <Tooltip title="把拓扑放大到独立窗口，方便看全貌；点其中任一分支即切回主窗口对应节点">
              <Button
                size="small"
                icon={<ExpandOutlined />}
                onClick={() => setExpanded(true)}
              >
                放大
              </Button>
            </Tooltip>
          </Space>
        ) : (
          <Space size={6} wrap style={{ width: '100%' }}>
            <Text type="secondary" style={{ fontSize: 12 }}>
              已选 {mergeSel.length} 个节点{externalSel.length > 0 ? ` + 外部 ${externalSel.length} 个` : ''}
            </Text>
            <Button
              size="small"
              type="primary"
              icon={<PlusOutlined />}
              disabled={selectedCount < 2}
              onClick={() => {
                onMerge(mergeSel, externalSel);
                setMergeMode(false);
                setMergeSel([]);
                setExternalSel([]);
                setShownTreeIds([]);
              }}
            >
              融合
            </Button>
            <Button
              size="small"
              onClick={() => {
                setMergeMode(false);
                setMergeSel([]);
                setExternalSel([]);
                setShownTreeIds([]);
              }}
            >
              取消
            </Button>
            {otherTrees.length > 0 && (
              <Space size={4} wrap style={{ width: '100%', marginTop: 4 }}>
                <Text type="secondary" style={{ fontSize: 12 }}>其他分析树：</Text>
                <Select
                  size="small"
                  mode="multiple"
                  style={{ minWidth: 200, maxWidth: '100%' }}
                  placeholder="选中后其节点会画到下面的拓扑图上"
                  value={shownTreeIds}
                  onChange={(vals) => {
                    setShownTreeIds(vals);
                    // 取消展示时同步移除其已选节点
                    const keep = new Set(vals);
                    setExternalSel((prev) => prev.filter((s) => keep.has(s.treeId)));
                  }}
                  options={otherTrees.map((t) => ({ value: t.id, label: `${t.title}（${t.nodes.length} 节点）` }))}
                  maxTagCount={2}
                />
              </Space>
            )}
          </Space>
        )}
      </div>

      <div className="ef-tree-canvas" ref={canvasRef}>
        {renderSvg()}
      </div>

      <Modal
        title={`分析树拓扑 · ${tree.title}`}
        open={expanded}
        onCancel={() => setExpanded(false)}
        footer={null}
        width="92vw"
        styles={{ body: { height: '80vh', padding: 0 } }}
        destroyOnHidden
      >
        <div className="ef-tree-expanded-wrap">
          {/* 左：终端节点列表（待挖掘 / 已结案），点即切过去 */}
          <div className="ef-tree-leaf-panel">
            <div className="ef-tree-leaf-group">
              <div className="ef-tree-leaf-title">
                <span className="ef-dot ef-dot-wait" /> 待挖掘 <span className="ef-leaf-count">{waitingLeaves.length}</span>
              </div>
              {waitingLeaves.length === 0 ? (
                <div className="ef-tree-leaf-empty">没有待挖掘的终端节点</div>
              ) : (
                <ul className="ef-tree-leaf-list">
                  {waitingLeaves.map((n) => {
                    const len = n.turns.reduce((a, t) => a + (t.content?.length || 0), 0);
                    const empty = len < 320;
                    return (
                      <li
                        key={n.id}
                        className={`ef-tree-leaf-item${n.id === activeNodeId ? ' is-active' : ''}`}
                        title={`${n.title}（${len} 字）${empty ? ' · 还很空，待深挖' : ''}`}
                        onClick={() => jumpToLeaf(n.id)}
                      >
                        <span className={`ef-leaf-badge${empty ? ' is-empty' : ''}`}>{empty ? '空' : len >= 1000 ? '深' : '进'}</span>
                        <span className="ef-tree-leaf-name">{n.title}</span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
            <div className="ef-tree-leaf-group">
              <div className="ef-tree-leaf-title">
                <span className="ef-dot ef-dot-done" /> 已结案（按价值高→低）
                <span className="ef-leaf-count">{doneLeaves.length}</span>
              </div>
              {doneLeaves.length > 0 && (
                <div style={{ display: 'flex', gap: 8, margin: '2px 0 6px', fontSize: 11 }}>
                  {(['high', 'mid', 'low', 'none'] as LeafValueTier[]).map((t) => {
                    const c = doneLeaves.filter((d) => d.value.tier === t).length;
                    if (!c) return null;
                    return (
                      <span key={t} style={{ color: VALUE_TIER_META[t].color }}>
                        ● {VALUE_TIER_META[t].label} {c}
                      </span>
                    );
                  })}
                </div>
              )}
              {doneLeaves.length === 0 ? (
                <div className="ef-tree-leaf-empty">暂无已结案的终端节点</div>
              ) : (
                <ul className="ef-tree-leaf-list">
                  {doneLeaves.map(({ node: n, value, byModel }) => {
                    const meta = VALUE_TIER_META[value.tier];
                    const tip = `${n.title}\n价值：${meta.label}（${value.score} 分${byModel ? '，模型评估' : '，启发式'}）` +
                      (byModel && n.valueNote ? `\n理由：${n.valueNote}` : '');
                    return (
                      <li
                        key={n.id}
                        className={`ef-tree-leaf-item${n.id === activeNodeId ? ' is-active' : ''}`}
                        title={tip}
                        onClick={() => jumpToLeaf(n.id)}
                      >
                        <span
                          className="ef-leaf-badge is-value"
                          style={{ background: meta.color, color: '#fff', borderColor: meta.color }}
                        >
                          {meta.label[0]}
                        </span>
                        <span className="ef-tree-leaf-name">{n.title}</span>
                        <span className="ef-leaf-value-score" style={{ color: meta.color, marginLeft: 'auto', fontSize: 11, flexShrink: 0 }}>
                          {value.score}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
          {/* 右：拓扑画布 */}
          <div className="ef-tree-canvas ef-tree-canvas-expanded">
            <div style={{ marginBottom: 8, display: 'flex', gap: 8, alignItems: 'center' }}>
              <Text type="secondary" style={{ fontSize: 12 }}>
                点任一分支/右侧列表项即切回主窗口该节点；可拖动画布查看全貌。
              </Text>
              <Button size="small" icon={<NodeIndexOutlined />} type={tidy ? 'primary' : 'default'} onClick={() => setTidy((v) => !v)}>
                {tidy ? '已整理' : '整理'}
              </Button>
            </div>
            {renderSvg(Math.max(width, 320))}
          </div>
        </div>
      </Modal>

      <Modal
        title="重命名节点"
        open={renameOpen}
        onCancel={() => setRenameOpen(false)}
        okText="保存"
        cancelText="取消"
        okButtonProps={{ disabled: !renameText.trim() }}
        onOk={() => {
          if (activeNodeId && renameText.trim()) onRename?.(activeNodeId, renameText.trim());
          setRenameOpen(false);
        }}
      >
        <Input
          value={renameText}
          maxLength={40}
          showCount
          onChange={(e) => setRenameText(e.target.value)}
          onPressEnter={() => { if (activeNodeId && renameText.trim()) { onRename?.(activeNodeId, renameText.trim()); setRenameOpen(false); } }}
        />
      </Modal>

      {activeNode && !mergeMode && (() => {
        const hasChild = tree.nodes.some((n) => n.parents.includes(activeNode.id));
        const readOnly = hasChild;
        return (
          <div className="ef-tree-active-hint">
            <Tag color={readOnly ? 'default' : 'blue'}>{activeNode.title}</Tag>
            <Text type="secondary" style={{ fontSize: 11 }}>
              {readOnly
                ? '历史节点仅作查看，需 Fork 新分支才能继续'
                : '当前会话挂在该节点，产出分析结果后会追加为子节点'}
            </Text>
          </div>
        );
      })()}
    </div>
  );
};

export default TreeGraph;
