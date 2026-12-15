'use client';

/** 数据分析页：完全由 Agent 问答驱动
 *
 * 布局：
 *   左：分析树（可视化 + 多棵树切换）
 *   中：与 Agent 的对话 / AI 工作目录（当前节点）
 *
 * 交互模型：
 *   - 选中报告 → 新建一棵树（根节点带报告摘要，根节点有独立工作目录）
 *   - 每次提问，AI 给出分析结果 → 当前分支追加一个子节点（图表/指标/表格就地展示）
 *   - 选中历史节点 → 可从那里 Fork 出独立分支（继承祖先上下文与工作目录）
 *   - 选中多个节点 → Merge 成融合节点
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Button,
  Empty,
  Input,
  Modal,
  Select,
  Spin,
  Table,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd';
import {
  SendOutlined,
  PlusOutlined,
  DeleteOutlined,
  BranchesOutlined,
  FolderOpenOutlined,
  MessageOutlined,
} from '@ant-design/icons';
import ReactMarkdown from 'react-markdown';
import { useTestReportStore } from '../../src/stores/testReportStore';
import { useAnalysisTreeStore } from '../../src/stores/analysisTreeStore';
import { useAiContextStore } from '../../src/stores/aiContextStore';
import { getClientId } from '../../src/utils/clientId';
import TreeGraph from '../../src/components/analysis/TreeGraph';
import WorkspaceBrowser from '../../src/components/analysis/WorkspaceBrowser';
import BlockView from '../../src/components/analysis/BlockView';
import { applyCanvasTool, mergeBlock } from '../../src/components/analysis/analysisCanvas';
import { collectAncestors } from '../../src/server/ai/analysisTreeLogic';
import type { AnalysisCanvasBlock, AnalysisTree, AnalysisTreeNode } from '../../src/types/analysisTree';

const { Text, Title } = Typography;

interface StreamEvent {
  type: string;
  text?: string;
  toolCall?: { toolName: string; input: unknown; toolCallId?: string; clientSide?: boolean };
  error?: string;
}

const CANVAS_TOOLS = new Set([
  'renderChart', 'renderMetrics', 'renderTable', 'renderFormula', 'renderTimeline', 'renderMarkdown',
]);

export default function AnalysisPage() {
  const { reports, fetchReports } = useTestReportStore();
  const treeStore = useAnalysisTreeStore();
  const { trees, activeTreeId } = treeStore;
  const setSelectedReportIds = useAiContextStore((s) => s.setSelectedReportIds);

  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerKeys, setPickerKeys] = useState<string[]>([]);
  const [creating, setCreating] = useState(false);

  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [liveText, setLiveText] = useState('');
  const [liveCanvas, setLiveCanvas] = useState<AnalysisCanvasBlock[]>([]);
  const [refreshKey, setRefreshKey] = useState(0);
  const [rightTab, setRightTab] = useState<'chat' | 'workspace'>('chat');
  const abortRef = useRef<AbortController | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const activeTree = useMemo(() => trees.find((t) => t.id === activeTreeId), [trees, activeTreeId]);
  const activeNodeId = treeStore.activeNodeId || activeTree?.nodes[activeTree.nodes.length - 1]?.id || null;

  useEffect(() => { void treeStore.fetchTrees(); void fetchReports(); /* eslint-disable-next-line */ }, []);

  useEffect(() => {
    if (activeTree && !treeStore.activeNodeId) {
      treeStore.setActiveNode(activeTree.nodes[activeTree.nodes.length - 1]?.id || null);
    }
  }, [activeTree, treeStore]);

  const nodeChain = useMemo<AnalysisTreeNode[]>(() => {
    if (!activeTree || !activeNodeId) return [];
    return collectAncestors(activeTree, activeNodeId);
  }, [activeTree, activeNodeId]);

  const historyMessages = useMemo(() => nodeChain.flatMap((n) => n.turns), [nodeChain]);
  const chainCanvas = useMemo<AnalysisCanvasBlock[]>(() => {
    const map = new Map<string, AnalysisCanvasBlock>();
    for (const n of nodeChain) for (const b of n.canvas) map.set(b.id, b);
    return Array.from(map.values());
  }, [nodeChain]);

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
  }, [historyMessages, liveText]);

  const createTree = async () => {
    if (!pickerKeys.length) return;
    setCreating(true);
    try {
      const picked = reports.filter((r) => pickerKeys.includes(r.id));
      const summary =
        '已选择以下报告作为分析对象，等待你的分析：\n' +
        picked.map((r) => `- ${r.name}（${r.results?.length || 0} 轮结果）`).join('\n');
      const tree = await treeStore.createTree({
        title: picked.length === 1 ? picked[0].name : `${picked.length} 份报告分析`,
        reportIds: pickerKeys,
        reportSummary: summary,
      });
      if (tree?.nodes[0]) {
        setSelectedReportIds(pickerKeys);
        setPickerOpen(false);
        message.success('已创建分析树');
      }
    } finally {
      setCreating(false);
    }
  };

  const runConversation = useCallback(
    async (userText: string) => {
      const tree = treeStore.trees.find((t) => t.id === treeStore.activeTreeId);
      const tipId = treeStore.activeNodeId || tree?.nodes[tree.nodes.length - 1]?.id;
      if (!tree || !tipId) return;

      const chain = collectAncestors(tree, tipId);
      const baseMessages: Array<{ role: string; content: unknown }> = [];
      for (const n of chain) for (const t of n.turns) baseMessages.push({ role: t.role, content: t.content });
      baseMessages.push({ role: 'user', content: userText });

      const ancestorContext = chain
        .map((n) => `【${n.kind === 'merge' ? '合并点' : n.kind === 'root' ? '起点' : '分析步骤'} · ${n.title}】\n${n.turns.map((t) => `${t.role === 'user' ? '用户' : '助手'}：${t.content}`).join('\n')}`)
        .join('\n\n');

      setStreaming(true);
      setLiveText('');
      setLiveCanvas([]);
      let accText = '';
      let accCanvas: AnalysisCanvasBlock[] = [];
      let serverText = '';

      const send = async (messages: Array<{ role: string; content: unknown }>, depth = 0): Promise<void> => {
        const controller = new AbortController();
        abortRef.current = controller;
        const clientCalls: Array<{ toolCallId: string; toolName: string; input: unknown; localKey: string }> = [];
        const early = new Map<string, unknown>();
        serverText = '';

        const res = await fetch('/api/ai/analyze', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-client-id': getClientId() },
          body: JSON.stringify({
            messages,
            clientId: getClientId(),
            treeId: tree.id,
            nodeId: tipId,
            ancestorContext,
          }),
          signal: controller.signal,
        });
        if (!res.ok || !res.body) throw new Error(`请求失败 ${res.status}`);

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let done = false;
        while (!done) {
          const { done: d, value } = await reader.read();
          if (d) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';
          for (const line of lines) {
            if (!line.startsWith('data: ')) continue;
            let ev: StreamEvent;
            try { ev = JSON.parse(line.slice(6)); } catch { continue; }
            if (ev.type === 'text-delta' && ev.text) {
              serverText += ev.text;
              accText += ev.text;
              setLiveText(accText);
            } else if (ev.type === 'tool-call' && ev.toolCall) {
              const localKey = ev.toolCall.toolCallId || `local-${clientCalls.length}`;
              if (CANVAS_TOOLS.has(ev.toolCall.toolName)) {
                const r = applyCanvasTool(ev.toolCall.toolName, (ev.toolCall.input as Record<string, unknown>) || {});
                early.set(localKey, r.ok ? { ok: true } : { ok: false, message: r.message });
                if (r.block) {
                  accCanvas = mergeBlock(accCanvas, r.block);
                  setLiveCanvas(accCanvas);
                }
              }
              clientCalls.push({ toolCallId: ev.toolCall.toolCallId || localKey, toolName: ev.toolCall.toolName, input: ev.toolCall.input, localKey });
            } else if (ev.type === 'done') {
              done = true;
            } else if (ev.type === 'error' && ev.error) {
              throw new Error(ev.error);
            }
          }
        }

        if (clientCalls.length > 0 && depth < 3) {
          const results = clientCalls.map((c) => ({
            type: 'tool-result',
            toolCallId: c.toolCallId,
            toolName: c.toolName,
            output: { type: 'json', value: early.get(c.localKey) || { ok: true } },
          }));
          const followUp = [
            ...messages,
            {
              role: 'assistant',
              content: [
                ...(serverText ? [{ type: 'text', text: serverText }] : []),
                ...clientCalls.map((c) => ({ type: 'tool-call', toolCallId: c.toolCallId, toolName: c.toolName, input: c.input })),
              ],
            },
            { role: 'tool', content: results },
          ];
          await send(followUp, depth + 1);
        }
      };

      try {
        await send(baseMessages);
        const node: AnalysisTreeNode = {
          id: `n-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
          parents: [tipId],
          kind: 'turn',
          title: userText.length > 16 ? `${userText.slice(0, 16)}…` : userText,
          turns: [
            { role: 'user', content: userText, createdAt: Date.now() },
            { role: 'assistant', content: accText || '（未返回文本）', createdAt: Date.now() },
          ],
          canvas: accCanvas,
          createdAt: Date.now(),
        };
        treeStore.commitNode(node);
        setRefreshKey((k) => k + 1);
      } catch (e) {
        if ((e as Error).name !== 'AbortError') message.error((e as Error).message || '分析失败');
      } finally {
        setStreaming(false);
        setLiveText('');
        setLiveCanvas([]);
        abortRef.current = null;
      }
    },
    [treeStore],
  );

  const sendMessage = () => {
    const text = input.trim();
    if (!text || streaming) return;
    if (!activeTree) { message.warning('请先选择报告并创建分析树'); return; }
    setInput('');
    void runConversation(text);
  };

  const doFork = async (fromNodeId: string) => {
    if (!activeTree) return;
    const res = await fetch('/api/ai/analysis-trees/op', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-client-id': getClientId() },
      body: JSON.stringify({ op: 'fork', treeId: activeTree.id, fromNodeId }),
    });
    const data = (await res.json()) as { success?: boolean; trees?: AnalysisTree[]; newNodeId?: string; message?: string };
    if (data.success && data.trees) {
      useAnalysisTreeStore.setState({ trees: data.trees, activeNodeId: data.newNodeId || fromNodeId });
      message.success('已分叉新分支');
    } else message.error(data.message || '分叉失败');
  };

  const doMerge = async (nodeIds: string[]) => {
    if (!activeTree) return;
    const res = await fetch('/api/ai/analysis-trees/op', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-client-id': getClientId() },
      body: JSON.stringify({ op: 'merge', treeId: activeTree.id, nodeIds }),
    });
    const data = (await res.json()) as { success?: boolean; trees?: AnalysisTree[]; newNodeId?: string; message?: string };
    if (data.success && data.trees) {
      useAnalysisTreeStore.setState({ trees: data.trees, activeNodeId: data.newNodeId || null });
      message.success('已融合节点');
    } else message.error(data.message || '融合失败');
  };

  const doDeleteBranch = async (nodeId: string) => {
    if (!activeTree) return;
    const removed = new Set<string>([nodeId]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const n of activeTree.nodes) {
        if (!removed.has(n.id) && n.parents.some((p) => removed.has(p))) { removed.add(n.id); grew = true; }
      }
    }
    const survivor = activeTree.nodes.find((n) => !removed.has(n.id));
    const res = await fetch('/api/ai/analysis-trees/op', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-client-id': getClientId() },
      body: JSON.stringify({ op: 'deleteBranch', treeId: activeTree.id, fromNodeId: nodeId }),
    });
    const data = (await res.json()) as { success?: boolean; trees?: AnalysisTree[]; message?: string; removed?: string[] };
    if (data.success && data.trees) {
      useAnalysisTreeStore.setState({ trees: data.trees, activeNodeId: survivor?.id || null });
      message.success(`已删除 ${data.removed?.length || 1} 个节点`);
    } else message.error(data.message || '删除失败');
  };

  const removeTree = (treeId: string) => {
    Modal.confirm({
      title: '删除这棵分析树？',
      content: '会一并删除该树所有节点与会话工作目录，不可恢复。',
      okText: '删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: () => treeStore.removeTree(treeId),
    });
  };

  return (
    <div className="ef-analysis-page">
      {/* 左：树列表 + 可视化 */}
      <div className="ef-analysis-left">
        <div className="ef-analysis-left-head">
          <Title level={5} style={{ margin: 0 }}>
            <BranchesOutlined /> 分析树
          </Title>
          <Button size="small" type="primary" icon={<PlusOutlined />} onClick={() => { setPickerKeys([]); setPickerOpen(true); }}>新建</Button>
        </div>
        <div className="ef-tree-list">
          {trees.map((t) => (
            <div
              key={t.id}
              className={`ef-tree-item${t.id === activeTreeId ? ' is-active' : ''}`}
              onClick={() => { treeStore.setActiveTree(t.id); treeStore.setActiveNode(t.nodes[t.nodes.length - 1]?.id || null); }}
            >
              <span className="ef-tree-item-name" title={t.title}>{t.title}</span>
              <span className="ef-tree-item-meta">{t.nodes.length} 节点</span>
              <Tooltip title="删除">
                <Button size="small" type="text" danger icon={<DeleteOutlined />} onClick={(e) => { e.stopPropagation(); removeTree(t.id); }} />
              </Tooltip>
            </div>
          ))}
          {trees.length === 0 && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有分析树" />}
        </div>
        {activeTree && (
          <TreeGraph
            tree={activeTree}
            activeNodeId={activeNodeId}
            onSelect={(id) => treeStore.setActiveNode(id)}
            onFork={doFork}
            onMerge={doMerge}
            onDeleteBranch={doDeleteBranch}
          />
        )}
      </div>

      {/* 右：对话 / 工作目录 */}
      <div className="ef-analysis-center">
        <div className="ef-analysis-tabs">
          <Button type={rightTab === 'chat' ? 'primary' : 'text'} icon={<MessageOutlined />} onClick={() => setRightTab('chat')}>对话</Button>
          <Button type={rightTab === 'workspace' ? 'primary' : 'text'} icon={<FolderOpenOutlined />} onClick={() => setRightTab('workspace')}>工作目录</Button>
          {activeTree && (
            <div className="ef-branch-path" title="当前分支（从根到选中节点）">
              {nodeChain.map((n) => n.title).filter(Boolean).slice(-4).join(' › ')}
            </div>
          )}
        </div>

        {rightTab === 'workspace' ? (
          activeTree && activeNodeId ? (
            <div style={{ flex: 1, overflow: 'auto', padding: 12 }}>
              <WorkspaceBrowser treeId={activeTree.id} nodeId={activeNodeId} refreshKey={refreshKey} />
            </div>
          ) : <Empty description="请选择分析树与节点" style={{ marginTop: 80 }} />
        ) : (
          <>
            <div className="ef-analysis-messages" ref={listRef}>
              {!activeTree && <Empty description="选择报告并新建分析树开始" style={{ marginTop: 80 }} />}
              {activeTree && (
                <div className="ef-analysis-context">
                  <Tag color={nodeChain.length > 1 ? 'blue' : 'default'}>
                    {nodeChain.length > 1 ? `分支第 ${nodeChain.length - 1} 步` : '起点'}
                  </Tag>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    在此继续分析会以「{nodeChain[nodeChain.length - 1]?.title || '当前节点'}」为父节点追加；想保留历史请先 Fork。
                  </Text>
                </div>
              )}
              {activeTree && historyMessages.map((m, i) => (
                <div key={i} className={`ef-msg ${m.role}`}>
                  <div className="ef-msg-role">{m.role === 'user' ? '你' : 'AI'}</div>
                  <div className="ef-msg-body">
                    {m.role === 'assistant' ? (
                      <div className="ai-markdown"><ReactMarkdown>{m.content}</ReactMarkdown></div>
                    ) : <Text>{m.content}</Text>}
                  </div>
                </div>
              ))}
              {chainCanvas.map((b) => <BlockView key={`${b.id}-${b.revision}`} block={b} />)}
              {streaming && (
                <div className="ef-msg assistant">
                  <div className="ef-msg-role">AI</div>
                  <div className="ef-msg-body">
                    {liveText ? <div className="ai-markdown"><ReactMarkdown>{liveText}</ReactMarkdown></div> : <Spin size="small" />}
                    {liveCanvas.map((b) => <BlockView key={`${b.id}-${b.revision}`} block={b} />)}
                  </div>
                </div>
              )}
            </div>
            <div className="ef-analysis-input">
              <Input.TextArea
                value={input}
                onChange={(e) => setInput(e.target.value)}
                placeholder={activeTree ? '让 AI 分析并画图，例如「对比这几份报告的能效并画柱状图」' : '请先在左侧新建分析树'}
                autoSize={{ minRows: 1, maxRows: 4 }}
                onPressEnter={(e) => { if (!e.shiftKey) { e.preventDefault(); sendMessage(); } }}
                disabled={!activeTree || streaming}
              />
              {streaming ? (
                <Button danger onClick={() => abortRef.current?.abort()}>停止</Button>
              ) : (
                <Button type="primary" icon={<SendOutlined />} onClick={sendMessage} disabled={!activeTree}>发送</Button>
              )}
            </div>
          </>
        )}
      </div>

      {/* 报告选择 */}
      <Modal
        title="选择分析报告"
        open={pickerOpen}
        onCancel={() => setPickerOpen(false)}
        onOk={createTree}
        okText="创建分析树"
        confirmLoading={creating}
        okButtonProps={{ disabled: !pickerKeys.length }}
        width={760}
      >
        <Select
          mode="multiple"
          style={{ width: '100%', marginBottom: 12 }}
          placeholder="搜索并选择一份或多份报告"
          value={pickerKeys}
          onChange={setPickerKeys}
          optionFilterProp="label"
          options={reports.map((r) => ({ value: r.id, label: `${r.name}（${r.results?.length || 0} 轮）` }))}
          maxTagCount={4}
        />
        <Table
          size="small"
          rowKey="id"
          pagination={{ pageSize: 6 }}
          rowSelection={{ selectedRowKeys: pickerKeys, onChange: (keys) => setPickerKeys(keys as string[]) }}
          onRow={(r) => ({ onClick: () => setPickerKeys((prev) => prev.includes(r.id) ? prev.filter((k) => k !== r.id) : [...prev, r.id]) })}
          dataSource={reports}
          columns={[
            { title: '报告名称', dataIndex: 'name', ellipsis: true },
            { title: '轮数', width: 80, render: (_: unknown, r: (typeof reports)[number]) => r.results?.length || 0 },
            { title: '创建时间', dataIndex: 'createdAt', width: 160, render: (v: string) => String(v || '').replace('T', ' ').slice(0, 16) },
          ]}
        />
      </Modal>
    </div>
  );
}
