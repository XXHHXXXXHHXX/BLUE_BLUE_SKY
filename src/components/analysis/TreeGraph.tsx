'use client';

/** 分析树可视化
 *
 * 用 SVG 手绘一个从左到右的分层图：
 *  - 节点按「到根的最长路径」分层，层内纵向排布
 *  - 父子之间画贝塞尔连线
 *  - 点击节点 = 选中该节点（切换到该节点的会话）
 *  - 选中节点时显示 fork / merge 操作
 *
 * 不引入额外图库，纯 SVG，随容器滚动。
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Input, Modal, Popconfirm, Space, Tag, Tooltip, Typography } from 'antd';
import { BranchesOutlined, EditOutlined, MergeCellsOutlined, PlusOutlined, ScissorOutlined } from '@ant-design/icons';
import type { AnalysisTree, AnalysisTreeNode } from '../../types/analysisTree';

const { Text } = Typography;

const NODE_W = 156;
const NODE_H = 48;
const GAP_X = 56;
const GAP_Y = 18;

interface Positioned {
  node: AnalysisTreeNode;
  x: number;
  y: number;
  depth: number;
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

function layout(tree: AnalysisTree): { nodes: Positioned[]; width: number; height: number } {
  const depths = computeDepths(tree);
  const columns = new Map<number, AnalysisTreeNode[]>();
  for (const n of tree.nodes) {
    const d = depths.get(n.id) || 0;
    if (!columns.has(d)) columns.set(d, []);
    columns.get(d)!.push(n);
  }
  // 每列内按创建时间排序
  for (const arr of columns.values()) arr.sort((a, b) => a.createdAt - b.createdAt);

  const nodes: Positioned[] = [];
  let maxRows = 0;
  for (const [d, arr] of columns) {
    maxRows = Math.max(maxRows, arr.length);
    arr.forEach((node, i) => {
      nodes.push({
        node,
        depth: d,
        x: d * (NODE_W + GAP_X),
        y: i * (NODE_H + GAP_Y),
      });
    });
  }
  const width = (Math.max(0, ...columns.keys()) + 1) * (NODE_W + GAP_X);
  const height = maxRows * (NODE_H + GAP_Y);
  return { nodes, width, height };
}

interface TreeGraphProps {
  tree: AnalysisTree;
  activeNodeId: string | null;
  onSelect: (nodeId: string) => void;
  onFork: (nodeId: string) => void;
  onMerge: (nodeIds: string[]) => void;
  /** 删除某节点的整条分支（该节点及其后代） */
  onDeleteBranch?: (nodeId: string) => void;
  /** 重命名节点（节点标题会出现在分支路径与树图里） */
  onRename?: (nodeId: string, title: string) => void;
}

const TreeGraph: React.FC<TreeGraphProps> = ({ tree, activeNodeId, onSelect, onFork, onMerge, onDeleteBranch, onRename }) => {
  const { nodes, width, height } = useMemo(() => layout(tree), [tree]);
  const posById = useMemo(() => new Map(nodes.map((p) => [p.node.id, p])), [nodes]);
  const [mergeMode, setMergeMode] = useState(false);
  const [mergeSel, setMergeSel] = useState<string[]>([]);
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameText, setRenameText] = useState('');
  const canvasRef = useRef<HTMLDivElement | null>(null);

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
    if (!activeNodeId) return;
    const pos = posById.get(activeNodeId);
    const el = canvasRef.current;
    if (pos && el) {
      const targetX = Math.max(0, pos.x - el.clientWidth / 2 + NODE_W / 2);
      const targetY = Math.max(0, pos.y - el.clientHeight / 2 + NODE_H / 2);
      el.scrollTo({ left: targetX, top: targetY, behavior: 'smooth' });
    }
  }, [activeNodeId, posById]);

  // 合并选择模式下按 Esc 退出
  useEffect(() => {
    if (!mergeMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMergeMode(false);
        setMergeSel([]);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mergeMode]);

  const toggleMergeSel = (id: string) => {
    setMergeSel((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const handleClick = (id: string) => {
    if (mergeMode) {
      toggleMergeSel(id);
    } else {
      onSelect(id);
    }
  };

  const activeNode = activeNodeId ? posById.get(activeNodeId)?.node : undefined;

  return (
    <div className="ef-tree-graph">
      <div className="ef-tree-toolbar">
        {!mergeMode ? (
          <Space size={6}>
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
            <Tooltip title="选择多个节点，融合成一个合并节点">
              <Button size="small" icon={<MergeCellsOutlined />} onClick={() => { setMergeMode(true); setMergeSel([]); }}>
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
          <Space size={6}>
            <Text type="secondary" style={{ fontSize: 12 }}>选择 {mergeSel.length} 个节点</Text>
            <Button
              size="small"
              type="primary"
              icon={<PlusOutlined />}
              disabled={mergeSel.length < 2}
              onClick={() => { onMerge(mergeSel); setMergeMode(false); setMergeSel([]); }}
            >
              融合
            </Button>
            <Button size="small" onClick={() => { setMergeMode(false); setMergeSel([]); }}>取消</Button>
          </Space>
        )}
      </div>

      <div className="ef-tree-canvas" ref={canvasRef}>
        <svg width={Math.max(width + NODE_W, 320)} height={Math.max(height, 120)}>
          {/* 连线 */}
          {nodes.map((p) =>
            p.node.parents.map((pid) => {
              const from = posById.get(pid);
              if (!from) return null;
              const x1 = from.x + NODE_W;
              const y1 = from.y + NODE_H / 2;
              const x2 = p.x;
              const y2 = p.y + NODE_H / 2;
              const mx = (x1 + x2) / 2;
              return (
                <path
                  key={`${pid}-${p.node.id}`}
                  d={`M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`}
                  fill="none"
                  stroke={
                    activeChain.has(p.node.id) && activeChain.has(pid)
                      ? '#1677ff'
                      : p.node.kind === 'merge' ? '#8b5cf6' : '#b6c6dc'
                  }
                  strokeWidth={activeChain.has(p.node.id) && activeChain.has(pid) ? 2.2 : 1.6}
                />
              );
            }),
          )}

          {/* 节点 */}
          {nodes.map((p) => {
            const isActive = p.node.id === activeNodeId;
            const isMergeSel = mergeSel.includes(p.node.id);
            const kindColor =
              p.node.kind === 'merge' ? '#8b5cf6' : p.node.kind === 'root' ? '#1677ff' : '#12b5a5';
            return (
              <g
                key={p.node.id}
                transform={`translate(${p.x}, ${p.y})`}
                style={{ cursor: 'pointer' }}
                onClick={() => handleClick(p.node.id)}
              >
                {/* 悬停提示：完整标题 + 父节点数（合并节点会显示多父） */}
                <title>
                  {`${p.node.title}\n类型：${
                    p.node.kind === 'merge' ? '合并节点' : p.node.kind === 'root' ? '根节点' : '分析节点'
                  }｜${p.node.turns.length} 轮｜父节点 ${p.node.parents.length}`}
                </title>
                <rect
                  width={NODE_W}
                  height={NODE_H}
                  rx={4}
                  fill={
                    isMergeSel ? '#ede9fe' : isActive ? '#e6f4ff' : activeChain.has(p.node.id) ? '#f2f8ff' : '#ffffff'
                  }
                  stroke={
                    isMergeSel ? '#8b5cf6' : isActive ? '#1677ff' : activeChain.has(p.node.id) ? '#9cc3f5' : '#e3e9f2'
                  }
                  strokeWidth={isActive || isMergeSel ? 2 : 1}
                />
                <rect width={4} height={NODE_H} rx={2} fill={kindColor} />
                <text x={12} y={19} fontSize={12} fontWeight={700} fill="#1b2534">
                  {p.node.title.length > 12 ? `${p.node.title.slice(0, 12)}…` : p.node.title}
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

      {activeNode && !mergeMode && (
        <div className="ef-tree-active-hint">
          <Tag color="blue">{activeNode.title}</Tag>
          <Text type="secondary" style={{ fontSize: 11 }}>
            当前会话挂在该节点，新分析会追加为子节点
          </Text>
        </div>
      )}
    </div>
  );
};

export default TreeGraph;
