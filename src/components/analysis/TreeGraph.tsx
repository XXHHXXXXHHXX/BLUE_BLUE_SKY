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
import { BranchesOutlined, EditOutlined, MergeCellsOutlined, PlusOutlined, ScissorOutlined } from '@ant-design/icons';
import type { AnalysisTree, AnalysisTreeNode } from '../../types/analysisTree';

const { Text } = Typography;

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

/** 单棵树的分层布局（坐标从 0 开始） */
function layoutOne(
  tree: AnalysisTree,
  external: boolean,
  keyPrefix = '',
): { block: TreeBlock; maxCols: number } {
  const depths = computeDepths(tree);
  const columns = new Map<number, AnalysisTreeNode[]>();
  for (const n of tree.nodes) {
    const d = depths.get(n.id) || 0;
    if (!columns.has(d)) columns.set(d, []);
    columns.get(d)!.push(n);
  }
  for (const arr of columns.values()) arr.sort((a, b) => a.createdAt - b.createdAt);

  const nodes: Positioned[] = [];
  let maxCols = 0;
  for (const [d, arr] of columns) {
    maxCols = Math.max(maxCols, arr.length);
    arr.forEach((node, i) => {
      nodes.push({
        node,
        key: `${keyPrefix}${tree.id}::${node.id}`,
        treeId: tree.id,
        external,
        depth: d,
        x: i * (NODE_W + GAP_X),
        y: d * (NODE_H + GAP_Y),
      });
    });
  }
  const height = (Math.max(0, ...columns.keys()) + 1) * (NODE_H + GAP_Y);
  return { block: { tree, nodes, height, external }, maxCols };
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
      const { block, maxCols } = layoutOne(entry.tree, entry.external);
      const shifted = block.nodes.map((p) => ({ ...p, y: p.y + offsetY }));
      blocks.push({ ...block, nodes: shifted });
      width = Math.max(width, maxCols * (NODE_W + GAP_X));
      offsetY += block.height + BLOCK_GAP;
    }
    return { nodes: blocks.flatMap((b) => b.nodes), width, height: Math.max(0, offsetY - BLOCK_GAP), blocks };
  }, [shownTrees]);

  const posByKey = useMemo(() => new Map(nodes.map((p) => [p.key, p])), [nodes]);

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

  // 选中节点变化时把它滚到可见区
  useEffect(() => {
    if (!activeKey) return;
    const pos = posByKey.get(activeKey);
    const el = canvasRef.current;
    if (pos && el) {
      const targetX = Math.max(0, pos.x - el.clientWidth / 2 + NODE_W / 2);
      const targetY = Math.max(0, pos.y - el.clientHeight / 2 + NODE_H / 2);
      el.scrollTo({ left: targetX, top: targetY, behavior: 'smooth' });
    }
  }, [activeKey, posByKey]);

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
      if (!p.external) onSelect(p.node.id);
      return;
    }
    if (p.external) toggleExternal(p.treeId, p.node.id);
    else toggleLocal(p.node.id);
  };

  const selectedCount = mergeSel.length + externalSel.length;
  const activeNode = activeNodeId ? tree.nodes.find((n) => n.id === activeNodeId) : undefined;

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
        <svg width={Math.max(width, 320)} height={Math.max(height, 120)}>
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
      </div>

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
        const isRoot = activeNode.kind === 'root';
        const hasChild = tree.nodes.some((n) => n.parents.includes(activeNode.id));
        const readOnly = isRoot || hasChild;
        return (
          <div className="ef-tree-active-hint">
            <Tag color={readOnly ? 'default' : 'blue'}>{activeNode.title}</Tag>
            <Text type="secondary" style={{ fontSize: 11 }}>
              {readOnly
                ? isRoot
                  ? '根节点仅作证据查看，需 Fork 新分支才能继续'
                  : '历史节点仅作查看，需 Fork 新分支才能继续'
                : '当前会话挂在该节点，新分析会追加为子节点'}
            </Text>
          </div>
        );
      })()}
    </div>
  );
};

export default TreeGraph;
