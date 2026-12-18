/** 分析树的操作逻辑（纯函数 + 少量文件副作用）
 *
 * - 建根节点：选中报告后第一次对话，生成带报告摘要的根
 * - 追加节点：AI 有了分析结果就给当前分支末尾加一个节点
 * - fork：从历史节点复制出一条新分支（继承祖先上下文 + 工作目录）
 * - merge：把多个分支末尾合并成一个融合节点（父节点信息 + 工作目录都融合）
 *
 * 上下文构建：沿 parents 递归向上收集，按时间顺序输出「祖先 → 当前」的对话摘要。
 */
import type { AnalysisTree, AnalysisTreeNode, AnalysisTurn } from '../../types/analysisTree';

export function newId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** 收集某个节点的全部祖先（含自身），按拓扑序去重 */
export function collectAncestors(tree: AnalysisTree, nodeId: string): AnalysisTreeNode[] {
  const byId = new Map(tree.nodes.map((n) => [n.id, n]));
  const visited = new Set<string>();
  const ordered: AnalysisTreeNode[] = [];

  const visit = (id: string) => {
    if (visited.has(id)) return;
    const node = byId.get(id);
    if (!node) return;
    visited.add(id);
    for (const p of node.parents) visit(p);
    ordered.push(node);
  };
  visit(nodeId);
  return ordered;
}

/** 某个节点的祖先链（不含自身），用于 fork/合并时找源目录 */
export function parentChain(tree: AnalysisTree, nodeId: string): AnalysisTreeNode[] {
  return collectAncestors(tree, nodeId).filter((n) => n.id !== nodeId);
}

/** 某节点的子节点列表 */
export function childrenOf(tree: AnalysisTree, nodeId: string): AnalysisTreeNode[] {
  return tree.nodes.filter((n) => n.parents.includes(nodeId));
}

/** 叶子节点（没有子节点） */
export function leavesOf(tree: AnalysisTree): AnalysisTreeNode[] {
  const hasChild = new Set<string>();
  for (const n of tree.nodes) for (const p of n.parents) hasChild.add(p);
  return tree.nodes.filter((n) => !hasChild.has(n.id));
}

/** 当前分支末端：给定节点，沿「最新子节点」一路走到叶子 */
export function branchTip(tree: AnalysisTree, fromNodeId: string): AnalysisTreeNode | undefined {
  let cur = tree.nodes.find((n) => n.id === fromNodeId);
  const guard = new Set<string>();
  while (cur) {
    if (guard.has(cur.id)) return cur;
    guard.add(cur.id);
    const kids = childrenOf(tree, cur.id);
    if (!kids.length) return cur;
    // 取最新创建的子节点作为该分支延续
    cur = kids.sort((a, b) => a.createdAt - b.createdAt)[kids.length - 1];
  }
  return undefined;
}

/** 把祖先节点串成模型可读的分析脉络 */
export function buildAncestorContext(tree: AnalysisTree, nodeId: string): string {
  const chain = collectAncestors(tree, nodeId);
  if (!chain.length) return '';
  const parts: string[] = [];
  chain.forEach((node, i) => {
    const label = node.kind === 'merge' ? '合并点' : node.kind === 'root' ? '起点' : `第 ${i} 步`;
    parts.push(`【${label} · ${node.title}】`);
    for (const turn of node.turns) {
      const who = turn.role === 'user' ? '用户' : '助手';
      parts.push(`${who}：${turn.content}`);
    }
  });
  return parts.join('\n');
}

/** 建根节点 */
export function makeRootNode(reportSummary: string): AnalysisTreeNode {
  return {
    id: newId('n'),
    parents: [],
    kind: 'root',
    title: '分析起点',
    turns: [{ role: 'assistant', content: reportSummary, createdAt: Date.now() }],
    canvas: [],
    createdAt: Date.now(),
  };
}

/** 追加一个分析节点 */
export function makeTurnNode(
  parentIds: string[],
  title: string,
  turns: AnalysisTurn[],
  canvas: AnalysisTreeNode['canvas'],
  kind: 'turn' | 'merge' = 'turn',
): AnalysisTreeNode {
  return {
    id: newId('n'),
    parents: parentIds,
    kind,
    title,
    turns,
    canvas,
    createdAt: Date.now(),
  };
}

/** 某节点及其全部后代（删除分支/统计影响范围用）
 *
 * 按「父节点已在集合里」逐轮扩张，天然支持环与多父节点（合并节点）：
 * 只要有一条父链被删，合并节点也属于该子树。
 */
export function collectSubtreeIds(tree: AnalysisTree, nodeId: string): string[] {
  const doomed = new Set<string>([nodeId]);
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
  return [...doomed];
}

/** fork：把源节点及其祖先作为新分支的父链（新节点挂在源节点下） */
export function forkNode(tree: AnalysisTree, fromNodeId: string): AnalysisTreeNode {
  const src = tree.nodes.find((n) => n.id === fromNodeId);
  return {
    id: newId('n'),
    parents: [fromNodeId],
    kind: 'turn',
    title: src ? `${src.title} · 分支` : '分支',
    turns: [],
    canvas: src ? src.canvas : [],
    createdAt: Date.now(),
  };
}
