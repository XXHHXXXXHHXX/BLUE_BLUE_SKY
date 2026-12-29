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
  Space,
  Spin,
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
  ArrowRightOutlined,
  CopyOutlined,
  DownloadOutlined,
  EditOutlined,
  FileAddOutlined,
  FolderOpenOutlined,
  MessageOutlined,
  SearchOutlined,
  PartitionOutlined,
  PushpinOutlined,
} from '@ant-design/icons';
import Markdown from '@/src/components/common/Markdown';
import { useTestReportStore } from '../../src/stores/testReportStore';
import { useAnalysisTreeStore } from '../../src/stores/analysisTreeStore';
import { useAiContextStore } from '../../src/stores/aiContextStore';
import { useAnalysisLiveStore, analysisRuntime, liveKeyOf } from '../../src/stores/analysisLiveStore';
import type { ApprovalLite } from '../../src/stores/analysisLiveStore';
import { getClientId } from '../../src/utils/clientId';
import { copyText } from '../../src/utils/clipboard';
import TreeGraph from '../../src/components/analysis/TreeGraph';
import WorkspaceBrowser from '../../src/components/analysis/WorkspaceBrowser';
import BlockView from '../../src/components/analysis/BlockView';
import ErrorBoundary from '../../src/components/common/ErrorBoundary';
import { mergeBlock } from '../../src/components/analysis/analysisCanvas';
import { branchTip, collectAncestors, leavesOf } from '../../src/server/ai/analysisTreeLogic';
import { currentInputBudget, getModelCapabilities } from '../../src/utils/aiBudget';
import { MAX_RESEARCH_CONCURRENCY as MAX_CONCURRENCY, nodeResearchDone } from '../../src/types/analysisTree';
import type { AnalysisCanvasBlock, AnalysisStep, AnalysisTree, AnalysisTreeNode } from '../../src/types/analysisTree';

const { Text, Title } = Typography;

/** 无运行态时的稳定空引用（避免每次渲染都新建数组导致下游 memo 失效） */
const EMPTY_CANVAS: AnalysisCanvasBlock[] = [];
const EMPTY_STEPS: AnalysisStep[] = [];
const EMPTY_APPROVALS: ApprovalLite[] = [];

/** 分析树回传模型的完整对话轮数下限；实际轮数按输入预算伸缩，避免上下文翻倍 */
const MAX_CHAIN_TURNS = 10;

/** 报告轮数：摘要模式下 results 为空，用服务端统计值 */
function reportCount(r: { results?: unknown[]; resultSummary?: { count: number } }): number {
  return r.resultSummary?.count ?? (Array.isArray(r.results) ? r.results.length : 0);
}

interface StreamEvent {
  type: string;
  text?: string;
  toolCall?: { toolName: string; input: unknown; toolCallId?: string; clientSide?: boolean };
  toolResult?: { toolName: string; output: unknown; toolCallId?: string; input?: unknown };
  toolError?: { toolName: string; error: string; toolCallId?: string };
  approval?: {
    approvalId: string;
    toolCallId: string;
    toolName?: string;
    input?: unknown;
    reason?: string;
  };
  finishReason?: string;
  error?: string;
  /** 服务端生成的画布块（生成式 UI：前端只展示，不再自己生成） */
  block?: AnalysisCanvasBlock;
  toolName?: string;
  /** 服务端已把本轮落库到节点：前端据此刷新树并定位，不再自己落库 */
  nodeId?: string;
  created?: boolean;
}

/** 会改变分析树结构的工具：执行后需要刷新本地树快照 */
const TREE_MUTATION_TOOLS = new Set([
  'forkBranch', 'mergeBranches', 'deleteBranch', 'renameBranch', 'addReportsToBranch',
]);

type Msg = { role: string; content: unknown };

/** 服务端研究任务状态（与 src/server/ai/researchTask.ts 的 ResearchTaskStatus 对齐的轻量视图） */
interface ResearchStatusLite {
  taskId: string;
  treeId: string;
  status: 'running' | 'stopped' | 'done' | 'error';
  concurrency: number;
  roundDone: number;
  message: string;
  branches: Array<{ nodeId: string; title: string; status: 'running' | 'done' | 'idle'; textTail: string; updatedAt: number }>;
}

/** 工具参数摘要（限长，避免步骤列表被超长 JSON 撑爆） */
function summarizeInput(input: unknown): string {
  try {
    const s = typeof input === 'string' ? input : JSON.stringify(input);
    return s.length > 240 ? `${s.slice(0, 240)}…` : s;
  } catch {
    return '';
  }
}

/** 推理文本落步摘要（限长，避免把整段思维链写进节点） */
function clipStepDetail(text: string): string {
  const s = String(text || '').trim();
  return s.length > 1200 ? `${s.slice(0, 1200)}…` : s;
}

/** 工具结果摘要（只取关键字段，避免把整张表写进步骤轨迹） */
function summarizeOutput(output: unknown): string {
  if (output === null || output === undefined) return '';
  try {
    if (Array.isArray(output)) return `返回 ${output.length} 项`;
    if (typeof output === 'object') {
      const obj = output as Record<string, unknown>;
      if (typeof obj.error === 'string') return `错误：${obj.error}`;
      if (typeof obj.message === 'string') return obj.message.slice(0, 240);
      if (typeof obj.success === 'boolean') return obj.success ? '成功' : '失败';
      const keys = Object.keys(obj).slice(0, 6);
      const s = JSON.stringify(Object.fromEntries(keys.map((k) => [k, obj[k]])));
      return s.length > 240 ? `${s.slice(0, 240)}…` : s;
    }
    const s = String(output);
    return s.length > 240 ? `${s.slice(0, 240)}…` : s;
  } catch {
    return '';
  }
}

interface ToolCallLite {
  toolCallId: string;
  toolName: string;
  input: unknown;
}

/** 一轮（或一段）对话的累积状态，贯穿多次流式请求 */
interface ResumeCtx {
  treeId: string;
  tipId: string;
  /** 本轮 AI 分叉/合并后实际所在的节点；审批续跑要带它，否则回灌会写回旧节点 */
  currentNodeId?: string;
  userText: string;
  ancestorContext: string;
  /** 本轮已发出的完整消息历史（续跑前缀） */
  messages: Msg[];
  /** 累计的助手文本 */
  text: string;
  accCanvas: AnalysisCanvasBlock[];
  /** 累计的 Agent 过程轨迹（思考 / 工具 / 结果 / 审批） */
  steps: AnalysisStep[];
  /** 本轮自上次「思考落步」以来累积的推理文本（step-finish 时并入 steps，便于历史回放） */
  reasoning?: string;
  /** 本轮所有客户端工具调用（含已执行） */
  calls: ToolCallLite[];
  /** toolCallId → 执行结果与工具名 */
  results: Map<string, { toolName: string; output: unknown }>;
  /** 待用户确认的写操作 */
  approvals: ApprovalLite[];
  /** 本轮（跨多次续跑轮）是否改过树；分叉可能发生在中间轮，需累积而非只看最后一轮 */
  treeChanged?: boolean;
  /** 删掉的节点 id（跨轮累积），收尾时用于把视图落回幸存节点 */
  removedNodeIds?: string[];
  /** 服务端已把本轮落库到该节点（生成式 UI）：收尾时只刷新树，前端不再重复落库 */
  persistedNodeId?: string;
  /** 服务端落库时是否新建了节点 */
  persistedCreated?: boolean;
  /** 静默运行：并行自主研究时，worker 只跑指定分支，绝不改动用户当前视图（不 setActiveNode） */
  silent?: boolean;
}

export default function AnalysisPage() {
  const { reports, fetchReports } = useTestReportStore();
  const treeStore = useAnalysisTreeStore();
  const { trees, activeTreeId } = treeStore;
  // 切换节点时回到「折叠历史」
  const setSelectedReportIds = useAiContextStore((s) => s.setSelectedReportIds);
  const analysisRequest = useAiContextStore((s) => s.analysisRequest);
  const consumeAnalysisRequest = useAiContextStore((s) => s.consumeAnalysisRequest);

  const [creating, setCreating] = useState(false);
  /** 往当前节点追加报告数据的对话框 */
  const [addReportOpen, setAddReportOpen] = useState(false);
  const [addReportKeys, setAddReportKeys] = useState<string[]>([]);
  const [adding, setAdding] = useState(false);
  /** AI 请求建树时建议的标题 */
  const [requestedTitle, setRequestedTitle] = useState('');

  /** 拖选文字后松手也会触发一次 click：若点在消息正文里且已有选区，
   *  这次 click 不能当作「切换节点」，否则节点重渲染会把刚选中的文本清掉
   *  （表现为鼠标一松选区就消失、无法 Ctrl+C）。点标题栏仍可正常切换。 */
  const clickedInsideSelectedText = (target: EventTarget | null) => {
    if (typeof window === 'undefined') return false;
    const el = target as HTMLElement | null;
    // 只要页面上存在非空选区（用户在任意消息正文里拖选后松手），这次 click 就视为
    // 「选字」而非「切换节点」——否则切节点会重渲染、把选区清掉/带偏。
    if (!el?.closest?.('.ef-analysis-messages')) return false;
    const sel = window.getSelection();
    return Boolean(sel && !sel.isCollapsed && sel.toString().trim());
  };

  const [input, setInput] = useState('');
  /**
   * 运行态放在全局 store，**按分支（树+提问节点）隔离**：
   * - 页面切换会整树重挂载，组件内 state 会丢，但流还在跑 → 需要跨挂载保存；
   * - 不同分支可以并行提问，各自只显示自己的进度，互不覆盖。
   */
  const {
    runs: liveRuns,
    start: startLive,
    touch: touchLive,
    setText: setLiveText,
    appendReasoning: appendLiveReasoning,
    setCanvas: setLiveCanvas,
    setSteps: setLiveSteps,
    finish: finishLive,
    setError: setLiveError,
    setPending: setLivePending,
  } = useAnalysisLiveStore();
  /** 当前选中的历史节点高亮（点击思维导图时定位到具体消息） */
  const [focusTurn, setFocusTurn] = useState<number | null>(null);
  /** bypass：跳过所有写操作确认（保存在本浏览器） */
  const [bypass, setBypass] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return window.localStorage.getItem('blue_sky_analysis_bypass') === '1';
  });
  useEffect(() => {
    try { window.localStorage.setItem('blue_sky_analysis_bypass', bypass ? '1' : '0'); } catch { /* 忽略 */ }
  }, [bypass]);
  /** 自主研究期间强制放行写操作审批：研究要不停跑远程命令/写复现代码/分叉，
   * 非 bypass 模式下每次 remoteExec/forkBranch 都会弹审批把研究卡住等人，根本没法自驱深挖。
   * 这是「自主研究」这一动作的固有语义（用户已显式开启让它自主跑），不是给普通对话开后门。 */
  const forceBypassRef = useRef(false);
  /** 自主研究：一轮结束但蓝天没宣告【研究结束】时，自动接着下一轮，直到复现/收敛或触顶。
   * **按树隔离**（关键）：自主研究开关属于「当前这棵树」，不是全局。
   * 旧版用单个全局 localStorage 标志，导致新建的任何分析树都继承「已开启」状态、一发消息就
   * 自己疯狂分析，甚至串到别的树。现在每棵树各自记录，新建树默认关闭。 */
  const [autoResearchTrees, setAutoResearchTrees] = useState<string[]>(() => {
    if (typeof window === 'undefined') return [];
    try {
      const raw = window.localStorage.getItem('blue_sky_analysis_auto_trees');
      const arr = raw ? (JSON.parse(raw) as unknown) : [];
      return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : [];
    } catch {
      return [];
    }
  });
  useEffect(() => {
    try { window.localStorage.setItem('blue_sky_analysis_auto_trees', JSON.stringify(autoResearchTrees)); } catch { /* 忽略 */ }
  }, [autoResearchTrees]);
  /** 当前树是否开启了自主研究（按 activeTreeId 派生） */
  const autoResearch = Boolean(activeTreeId && autoResearchTrees.includes(activeTreeId));
  /** 切换当前树的自主研究开关（只影响 activeTree，不动别的树） */
  const setAutoResearch = useCallback((v: boolean | ((prev: boolean) => boolean)) => {
    const treeId = useAnalysisTreeStore.getState().activeTreeId;
    if (!treeId) return;
    setAutoResearchTrees((prev) => {
      const has = prev.includes(treeId);
      const next = typeof v === 'function' ? v(has) : v;
      if (next === has) return prev;
      return next ? [...prev, treeId] : prev.filter((id) => id !== treeId);
    });
  }, []);
  /** 自主研究并发度：**按树独立**（每棵树各自记自己的并发，互不影响）。
   *  同时并行深挖的分支数量；共享同一台实验机时并发会串扰，故默认 1。 */
  const [autoConcurrencyMap, setAutoConcurrencyMap] = useState<Record<string, number>>(() => {
    if (typeof window === 'undefined') return {};
    try {
      const raw = window.localStorage.getItem('blue_sky_analysis_auto_concurrency_map');
      const obj = raw ? (JSON.parse(raw) as unknown) : {};
      if (obj && typeof obj === 'object') {
        const out: Record<string, number> = {};
        for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
          const n = Number(v);
          if (n >= 1 && n <= MAX_CONCURRENCY) out[k] = n;
        }
        return out;
      }
    } catch { /* 忽略 */ }
    return {};
  });
  useEffect(() => {
    try { window.localStorage.setItem('blue_sky_analysis_auto_concurrency_map', JSON.stringify(autoConcurrencyMap)); } catch { /* 忽略 */ }
  }, [autoConcurrencyMap]);
  /** 当前树的并发度（未设置回退 1） */
  const autoConcurrency = (activeTreeId && autoConcurrencyMap[activeTreeId]) || 1;
  /** 每棵树正在跑的研究当前轮次（treeId → round）；「有 key」即该树有运行中任务。
   *  用 map 而非单个 autoLoop：多棵树可同时各自独立研究，互不顶替。 */
  const [researchRounds, setResearchRounds] = useState<Record<string, number>>({});
  const researchRoundsRef = useRef(researchRounds);
  useEffect(() => { researchRoundsRef.current = researchRounds; }, [researchRounds]);
  /** 每棵树研究任务的实时提示（treeId → 服务端 message），让「退避重试/模型繁忙」对用户可见，
   *  而不是只看到一个不动了的「第 N 轮」。 */
  const [researchMessages, setResearchMessages] = useState<Record<string, string>>({});
  /** 设置某棵树的并发度：写入 map；若该树正在研究，实时 POST 调整（不重启任务）。 */
  const setTreeConcurrency = useCallback((treeId: string | null, n: number) => {
    if (!treeId) return;
    const c = Math.max(1, Math.min(MAX_CONCURRENCY, Math.round(n) || 1));
    setAutoConcurrencyMap((prev) => ({ ...prev, [treeId]: c }));
    // 该树有运行中任务 → 实时下发；没有则只记下来，下次启动用它
    if (researchRoundsRef.current[treeId] !== undefined) {
      void fetch('/api/ai/research', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-client-id': getClientId() },
        body: JSON.stringify({ action: 'concurrency', treeId, concurrency: c }),
      }).catch(() => { /* 忽略：下次轮询会带回真实并发 */ });
    }
  }, []);
  /** 当前树的运行态（供「停止研究」按钮 / 顶部「研究中·第 N 轮」） */
  const autoLoop = useMemo(() => {
    const round = activeTreeId ? researchRounds[activeTreeId] : undefined;
    return { active: round !== undefined, round: round ?? 0, treeId: activeTreeId ?? null };
  }, [researchRounds, activeTreeId]);
  /** 除当前树外，还有哪些树在研究中（用于「另一棵树研究中 →」提示） */
  const otherResearchTreeIds = useMemo(
    () => Object.keys(researchRounds).filter((id) => id !== activeTreeId),
    [researchRounds, activeTreeId],
  );
  /** 最新「哪些树开启了自主研究」——worker 用它判断自己所属的树是否仍被要求继续，
   *  而不是看「当前正在浏览的树」，这样切去看别的树不会误停正在研究的树。 */
  const autoResearchTreesRef = useRef<string[]>(autoResearchTrees);
  useEffect(() => { autoResearchTreesRef.current = autoResearchTrees; }, [autoResearchTrees]);
  const autoConcurrencyMapRef = useRef(autoConcurrencyMap);
  useEffect(() => { autoConcurrencyMapRef.current = autoConcurrencyMap; }, [autoConcurrencyMap]);
  /** 重命名分析树 */
  const [renameTreeId, setRenameTreeId] = useState<string | null>(null);
  const [renameTreeText, setRenameTreeText] = useState('');
  /** 编辑「钉住指引」（树级研究守则/目标/限制，贯穿所有分支、永不截断） */
  const [guidanceOpen, setGuidanceOpen] = useState(false);
  const [guidanceText, setGuidanceText] = useState('');
  const [refreshKey, setRefreshKey] = useState(0);
  const [rightTab, setRightTab] = useState<'chat' | 'workspace' | 'mindmap'>('chat');
  /** 历史节点 DOM 引用，思维导图点击时滚动定位 */
  const nodeRefs = useRef<Map<string, HTMLDivElement | null>>(new Map());
  const listRef = useRef<HTMLDivElement>(null);

  const [treeQuery, setTreeQuery] = useState('');
  /** 当前浏览的目录：null=全部，'__none__'=未分类，其余为目录 id */
  const [activeFolderId, setActiveFolderId] = useState<string | null>(null);
  const filteredTrees = useMemo(() => {
    const q = treeQuery.trim().toLowerCase();
    let list = trees;
    if (activeFolderId === '__none__') list = list.filter((t) => !t.folderId);
    else if (activeFolderId) list = list.filter((t) => t.folderId === activeFolderId);
    if (!q) return list;
    return list.filter((t) => t.title.toLowerCase().includes(q));
  }, [trees, treeQuery, activeFolderId]);
  const folders = treeStore.folders;
  const folderName = (id?: string | null) => folders.find((f) => f.id === id)?.name;
  /** 每个目录下的树数量（含子目录），用于侧边展示 */
  const folderCounts = useMemo(() => {
    const map = new Map<string, number>();
    const childIds = (rootId: string) => {
      const ids = new Set([rootId]);
      let grew = true;
      while (grew) {
        grew = false;
        for (const f of folders) {
          if (f.parentId && ids.has(f.parentId) && !ids.has(f.id)) { ids.add(f.id); grew = true; }
        }
      }
      return ids;
    };
    const uncategorized = trees.filter((t) => !t.folderId).length;
    map.set('__none__', uncategorized);
    for (const f of folders) {
      const ids = childIds(f.id);
      map.set(f.id, trees.filter((t) => t.folderId && ids.has(t.folderId)).length);
    }
    return map;
  }, [trees, folders]);

  const activeTree = useMemo(() => trees.find((t) => t.id === activeTreeId), [trees, activeTreeId]);
  // 选中的节点可能已不存在（被 AI deleteBranch/合并删掉，或别的客户端改了这棵树）：
  // 旧实现直接信任 treeStore.activeNodeId，一旦失效 activeNode 变 undefined → 对话区空白、
  // canChat=false 且无从恢复。这里校验它确实在当前树里，失效则回退到最新节点。
  const activeNodeId = useMemo(() => {
    const preferred = treeStore.activeNodeId;
    if (activeTree) {
      if (preferred && activeTree.nodes.some((n) => n.id === preferred)) return preferred;
      return activeTree.nodes[activeTree.nodes.length - 1]?.id || null;
    }
    return preferred || null;
  }, [activeTree, treeStore.activeNodeId]);

  /** 当前正在看的这一分支的运行态（只读自己的，不会串到别的分支） */
  const live = (activeTree && activeNodeId ? liveRuns[liveKeyOf(activeTree.id, activeNodeId)] : undefined);
  const streaming = Boolean(live?.streaming);
  const liveText = live?.liveText || '';
  const liveReasoning = live?.liveReasoning || '';
  const liveCanvas = live?.liveCanvas || EMPTY_CANVAS;
  const liveSteps = live?.liveSteps || EMPTY_STEPS;
  const elapsedSec = live?.elapsedSec || 0;
  const idleSec = live?.idleSec || 0;
  const streamError = live?.streamError || '';
  const pendingApprovals = live?.pendingApprovals || EMPTY_APPROVALS;
  const pendingText = live?.pendingText || '';

  /** **当前这棵树**里、除当前节点外正在跑的其它分支（用于「另一分支运行中」提示）。
   *  关键：只统计 activeTree 自己的分支，别的分析树的运行不串进来（各管各的显示）。 */
  const currentKey = activeTree && activeNodeId ? liveKeyOf(activeTree.id, activeNodeId) : '';
  const otherLiveRuns = useMemo(
    () => Object.entries(liveRuns).filter(
      ([k, r]) =>
        k !== currentKey &&
        r.treeId === activeTreeId &&
        (r.streaming || r.pendingApprovals.length > 0),
    ),
    [liveRuns, currentKey, activeTreeId],
  );
  /** 切到另一分支的运行态（树内直接跳节点） */
  const jumpToRun = (treeId: string, nodeId: string) => {
    treeStore.setActiveTree(treeId);
    treeStore.setActiveNode(nodeId);
  };

  useEffect(() => {
    void treeStore.fetchTrees();
    // 分析页只需要报告名/配置/轮数，用摘要模式：真实数据下全量明细约 92MB，摘要约 1.2MB
    void fetchReports({ summary: true });
    void getModelCapabilities(); // 提前拉取预算，首轮请求就能按真实窗口裁剪
    /* eslint-disable-next-line */
  }, []);

  useEffect(() => {
    if (activeTree && !treeStore.activeNodeId) {
      // 优先回到上次停留的节点，失效则落到分支末尾
      let remembered: string | null = null;
      try { remembered = window.localStorage.getItem(`blue_sky_active_node:${activeTree.id}`); } catch { /* 忽略 */ }
      const target =
        (remembered && activeTree.nodes.find((n) => n.id === remembered)?.id) ||
        activeTree.nodes[activeTree.nodes.length - 1]?.id ||
        null;
      treeStore.setActiveNode(target);
    }
  }, [activeTree, treeStore]);

  // 全局 AI 助手请求「用这些报告新建分析树」：直接建树并把这批报告写进根节点，
  // 不再弹选择器让用户二次确认（报告已由 AI 助手选好）。
  //
  // 防「幽灵建树」：analysisRequest 存在 zustand 里、跨会话残留。若进页面时它已存在
  // （不是本次页面生命周期内新发起的），说明是上次遗留的陈旧请求——直接丢弃，绝不能在
  // 用户刚打开/新建时凭空塞一棵带报告的树进来（用户实测吐槽过：新建后莫名多了份报告）。
  // 用 mountedAt 记录挂载时刻，只认领「挂载之后才出现的请求」。
  // 挂载瞬间若已存在 analysisRequest，即为陈旧请求，标记后由下面的 effect 丢弃
  const staleRequestAtMountRef = useRef<boolean>(!!analysisRequest);
  useEffect(() => {
    if (staleRequestAtMountRef.current && analysisRequest) {
      // 消费掉这个陈旧请求，不建树
      consumeAnalysisRequest();
      staleRequestAtMountRef.current = false;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (!analysisRequest) return;
    // 挂载前就存在的陈旧请求：丢弃，不建树（防幽灵建树）
    if (staleRequestAtMountRef.current) {
      staleRequestAtMountRef.current = false;
      consumeAnalysisRequest();
      return;
    }
    const preset = analysisRequest.reportIds.filter((id) => reports.some((r) => r.id === id));
    consumeAnalysisRequest();
    if (!preset.length) return; // 没有任何有效报告就别建空树打扰用户
    setRequestedTitle(analysisRequest.title || '');
    void createTree(preset);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [analysisRequest, reports]);

  // 运行态（含待确认操作）按分支隔离后，切换分支不再需要丢弃任何东西：
  // 每个分支只看到自己的进度与确认卡片，切回去还能接着确认。

  const nodeChain = useMemo<AnalysisTreeNode[]>(() => {
    if (!activeTree || !activeNodeId) return [];
    return collectAncestors(activeTree, activeNodeId);
  }, [activeTree, activeNodeId]);

  /** 默认只展开最近几步，超长分支可手动展开全部，避免一屏几千行 */
  const [showFullHistory, setShowFullHistory] = useState(false);
  /** 历史节点里「运行过程」展开状态（按节点 id） */
  const [openSteps, setOpenSteps] = useState<Set<string>>(() => new Set());
  const visibleChain = useMemo(() => {
    if (showFullHistory || nodeChain.length <= 4) return nodeChain;
    return nodeChain.slice(-4);
  }, [nodeChain, showFullHistory]);
  const hiddenCount = nodeChain.length - visibleChain.length;

  // 当前节点是否已有后续（有则可一键跳到分支末端）
  const hasChildren = useMemo(() => {
    if (!activeTree || !activeNodeId) return false;
    return activeTree.nodes.some((n) => n.parents.includes(activeNodeId));
  }, [activeTree, activeNodeId]);

  const activeNode = useMemo(
    () => activeTree?.nodes.find((n) => n.id === activeNodeId),
    [activeTree, activeNodeId],
  );

  /**
   * 分支末端节点（含根节点）都能直接继续对话：
   * 选完报告的根节点就是分析起点，不必先 Fork 一个空节点再开始。
   * 只有「已有后续的历史节点」需要 Fork，避免在历史中间意外长出新分叉。
   */
  const canChat = Boolean(activeNode) && !hasChildren;
  const readOnlyReason = !activeNode
    ? ''
    : '这是历史节点，已有后续分析。点 Fork 建一个新分支，即可从它的上下文继续对话';

  useEffect(() => { setShowFullHistory(false); }, [activeNodeId]);

  // 选中的节点被删（AI deleteBranch / 合并 / 别的客户端改动，经轮询刷新发现）时，
  // 把 store 里的 activeNodeId 一并接到回退节点，让下游所有读 getState().activeNodeId 的地方
  // 都看到一致的有效节点，而不只是本页 memo 回退（否则两处视图会不一致）。
  useEffect(() => {
    if (!activeTree) return;
    const stored = treeStore.activeNodeId;
    if (stored && !activeTree.nodes.some((n) => n.id === stored)) {
      treeStore.setActiveNode(activeTree.nodes[activeTree.nodes.length - 1]?.id || null);
    }
  }, [activeTree, treeStore]);

  /** 上一条轨迹是工具结果（用于显示「正在整理结果」状态） */
  const lastStepIsResult = () => liveSteps.length > 0 && liveSteps[liveSteps.length - 1].type === 'result';

  /** 每个节点自己的画布块（同一次渲染多次产出同 id 时以最后一次为准） */
  const canvasOfNode = useCallback((node: AnalysisTreeNode) => {
    const map = new Map<string, AnalysisCanvasBlock>();
    for (const b of node.canvas) map.set(b.id, b);
    return Array.from(map.values());
  }, []);

  // 自动跟随到底部：但**只在用户本来就贴着底部、且没有正在选中文本时**才滚。
  // 旧版无条件 scrollTo(bottom)，而研究轮询(每2.5s fetchTrees)会让 nodeChain 变成新对象、
  // 流式时 liveText 每个 delta 都变 → 每隔一会就把视图拽回底部，用户想拖选一段正文时选区
  // 立刻被滚动带偏/清掉（"一选就消失、自己跳到别处"的根因）。
  const stickBottomRef = useRef(true);
  const onMessagesScroll = () => {
    const el = listRef.current;
    if (!el) return;
    stickBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    // 有非空选区（正在拖选/已选中）时不自动滚动，避免把选区拖走
    const sel = typeof window !== 'undefined' ? window.getSelection() : null;
    if (sel && !sel.isCollapsed && sel.toString().trim()) return;
    // 用户已向上滚离底部（在阅读/选字）时不强制归位
    if (!stickBottomRef.current) return;
    el.scrollTo({ top: el.scrollHeight });
  }, [nodeChain, liveText, liveCanvas]);

  /** 新建分析树：不再强制先选报告，直接建一棵空树（根节点只有一句起点说明）。
   *  需要数据时再点上方「加报告」把报告写进当前节点工作目录即可。
   *  AI 助手请求建树带 reportIds 时，直接把这些报告写进根节点。 */
  const createTree = async (reportIds: string[] = []) => {
    setCreating(true);
    try {
      const picked = reports.filter((r) => reportIds.includes(r.id));
      const summary = picked.length
        ? '已选择以下报告作为分析对象，等待你的分析：\n' +
          picked.map((r) => `- ${r.name}（${reportCount(r)} 轮结果）`).join('\n')
        : '这是一个空的分析起点。先在上方「加报告」里选择要分析的测试报告，再直接提问即可。';
      const tree = await treeStore.createTree({
        title: requestedTitle || (picked.length === 1 ? picked[0].name : picked.length ? `${picked.length} 份报告分析` : '新的分析'),
        reportIds,
        reportSummary: summary,
        folderId: activeFolderId && activeFolderId !== '__none__' ? activeFolderId : null,
      });
      if (tree?.nodes[0]) {
        if (reportIds.length) setSelectedReportIds(reportIds);
        setRequestedTitle('');
        message.success(reportIds.length ? '已创建分析树' : '已创建分析树，可先加报告再提问');
      }
    } finally {
      setCreating(false);
    }
  };

  /** AI 直接操作了树（分叉/合并/删分支/改名/加报告）时，服务端已落库，
   *  但本地 store 仍是旧快照；这里重新拉一次树并把新节点接上。
   *  返回新的树快照（可能为 undefined，表示拉取失败、保持本地）。 */
  const refreshTreeAfterAiOp = useCallback(async (treeId: string): Promise<AnalysisTree | undefined> => {
    try {
      await treeStore.fetchTrees();
      return useAnalysisTreeStore.getState().trees.find((t) => t.id === treeId);
    } catch {
      return undefined;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [treeStore]);

  const commitTurn = useCallback(
    (ctx: ResumeCtx) => {
      // 用 store 的实时快照：AI 刚才可能分叉/合并过，render 时的 treeStore 已是旧值
      const tree = useAnalysisTreeStore.getState().trees.find((t) => t.id === ctx.treeId);
      if (!tree) return;
      const turns: AnalysisTreeNode['turns'] = [
        { role: 'user', content: ctx.userText, createdAt: Date.now() },
        { role: 'assistant', content: ctx.text || '（未返回文本）', createdAt: Date.now() },
      ];
      // 分析节点 = 一次真正分析了数据的对话：产出了画布（图/表/指标），
      // 或实际调用过数据工具（读文件、剖析、取采样点等）。
      // 纯询问、确认、解释类对话（不碰任何工具）只并入当前节点，避免把节点越撑越深。
      const producedAnalysis = ctx.accCanvas.length > 0 || ctx.calls.length > 0;
      // 本轮里 AI 自己分叉/合并出的节点：这一轮的结论属于新节点，不能挂回旧分支，
      // 否则用户会看到「新分支空着、旧分支上多了新数据」的错位。
      // currentNodeId 由 streamRound 从分叉/合并结果里记录（含审批续跑后的新节点）。
      const aiCreatedNode = ctx.currentNodeId && ctx.currentNodeId !== ctx.tipId ? ctx.currentNodeId : undefined;
      const attachTo = aiCreatedNode || ctx.tipId;
      const attachNode = tree.nodes.find((n) => n.id === attachTo);
      if (!attachNode) {
        treeStore.appendTurnsToNode(ctx.treeId, ctx.tipId, turns, ctx.steps, ctx.accCanvas);
        setRefreshKey((k) => k + 1);
        return;
      }
      if (!producedAnalysis || aiCreatedNode) {
        treeStore.appendTurnsToNode(ctx.treeId, attachTo, turns, ctx.steps, ctx.accCanvas);
        setRefreshKey((k) => k + 1);
        return;
      }
      const node: AnalysisTreeNode = {
        id: `n-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        parents: [attachTo],
        kind: 'turn',
        title: ctx.userText.length > 16 ? `${ctx.userText.slice(0, 16)}…` : ctx.userText,
        turns,
        canvas: ctx.accCanvas,
        steps: ctx.steps,
        createdAt: Date.now(),
      };
      treeStore.appendNode(ctx.treeId, node, attachTo);
      setRefreshKey((k) => k + 1);
    },
    [treeStore],
  );

  const runConversation = useCallback(
    async (userText: string, opts?: { nodeId?: string; silent?: boolean; treeId?: string }): Promise<ResumeCtx | null> => {
      // 读实时 store 状态（不是渲染闭包快照）：自主循环会在两轮之间 setActiveNode 切到别的
      // 分叉叶子，用闭包旧值会一直盯着同一个节点、切分支不生效。
      const live = useAnalysisTreeStore.getState();
      // 显式指定 treeId 时（并行 worker 绑定的树）用它，而不是当前浏览的树——
      // 用户切去看别的树时，正在研究的树仍能继续在自己的分支上跑。
      const tree = live.trees.find((t) => t.id === (opts?.treeId || live.activeTreeId));
      // 并行 worker 会显式指定 nodeId（各自锁一条分支），不读全局 activeNodeId，避免互抢当前分支。
      const tipId = opts?.nodeId || live.activeNodeId || tree?.nodes[tree.nodes.length - 1]?.id;
      if (!tree || !tipId) return null;
      const tipNode = tree.nodes.find((n) => n.id === tipId);
      if (!tipNode) return null;
      // 只有分支末端能继续；已有后续的历史节点必须先 Fork（根节点可直接作为起点对话）
      if (tree.nodes.some((n) => n.parents.includes(tipId))) {
        message.warning('这是历史节点，请先 Fork 一个新分支再提问');
        return null;
      }

      const chain = collectAncestors(tree, tipId);
      const baseMessages: Msg[] = [];
      // 回传最近若干轮完整对话：更早的已在下面压成「脉络摘要」。
      // 保留轮数随输入预算伸缩——窗口越大，能带上的完整历史越多，不浪费空间。
      const budget = currentInputBudget();
      const keepTurns = Math.max(MAX_CHAIN_TURNS, Math.min(200, Math.floor(budget / 4000)));
      const allTurns = chain.flatMap((n) => n.turns);
      for (const t of allTurns.slice(-keepTurns)) baseMessages.push({ role: t.role, content: t.content });
      // 起点节点只有一条 assistant 说明；对话历史必须以 user 开头才稳妥，这里补成起点背景
      if (baseMessages.length > 0 && baseMessages[0].role === 'assistant') {
        baseMessages[0] = { role: 'user', content: `【分析起点·已选报告与数据文件】\n${String(baseMessages[0].content)}` };
      }
      baseMessages.push({ role: 'user', content: userText });

      // 祖先脉络只保留「各节点标题 + 每轮开头摘要」，作为 system 里的背景，
      // 不再塞完整正文（完整正文已在 baseMessages 的最近轮次里）。
      // 深链（几十轮各建节点）下 chain 会很长：只保留最近 30 个祖先、总长兜底截断，
      // 避免 system prompt 无限膨胀（长研究的真实风险）。
      const ancestorContext = chain
        .slice(-30)
        .map((n) => {
          const lines = n.turns
            .map((t) => `${t.role === 'user' ? '用户' : '助手'}：${String(t.content).slice(0, 180)}`)
            .join('\n');
          return `【${n.kind === 'merge' ? '合并点' : n.kind === 'root' ? '起点' : '分析步骤'} · ${n.title}】\n${lines}`;
        })
        .join('\n\n')
        .slice(-12000); // 硬上限：超过则从前面截断，保留最近的脉络

      // 整树分支总览：自主研究跨多轮时，蓝天会因历史压缩忘掉兄弟分支。
      // 这里把全树每个分支的「标题 + 状态(空/已填) + 一句话结论」附在脉络末尾，
      // 让它始终掌握整张蜘蛛网（哪条挖过、哪条还空着没挖），避免重复劳动或漏挖。
      const treeOverview = (() => {
        if (tree.nodes.length <= 1) return '';
        const hasChild = new Set<string>();
        for (const n of tree.nodes) for (const p of n.parents) hasChild.add(p);
        const lines = tree.nodes
          .filter((n) => n.kind !== 'root')
          .slice(-30) // 树很大时只取最近 30 个，避免撑爆 system
          .map((n) => {
            const len = n.turns.reduce((a, t) => a + (t.content?.length || 0), 0);
            const done = nodeResearchDone(n);
            const state = done ? '已了结' : !hasChild.has(n.id) && len < 320 ? '空/待深挖' : '进行中/有内容';
            const lastAssistant = [...n.turns].reverse().find((t) => t.role === 'assistant');
            const gist = lastAssistant ? String(lastAssistant.content).replace(/\s+/g, ' ').slice(0, 90) : '';
            return `- [${state}] ${n.title}｜${gist}`;
          });
        return lines.length ? `\n\n【整树分支总览·供你掌握全局蜘蛛网】\n${lines.join('\n')}` : '';
      })();

      // 运行态按分支写进全局 store：切页面/切分支都不丢，也互不干扰
      const key = liveKeyOf(tree.id, tipId);
      startLive(key, tree.id, tipId);
      analysisRuntime.pendingCtx.delete(key);

      const ctx: ResumeCtx = {
        treeId: tree.id,
        tipId,
        userText,
        ancestorContext: ancestorContext + treeOverview,
        messages: baseMessages,
        text: '',
        accCanvas: [],
        steps: [],
        calls: [],
        results: new Map(),
        approvals: [],
        silent: opts?.silent,
      };

      try {
        await streamRound(ctx, baseMessages);
        return ctx;
      } catch (e) {
        if ((e as Error).name === 'AbortError') {
          // 用户中途停止：已产出的文字/图表作为节点保留，别让半截分析白跑
          if (ctx.text.trim() || ctx.accCanvas.length > 0) {
            ctx.text = `${ctx.text}\n\n_（已手动停止，以下为已生成的部分结果）_`;
            commitTurn(ctx);
            message.info('已停止，已保留当前产出');
          }
        } else {
          const msg = (e as Error).message || '分析失败';
          // 断流但已产出部分内容：照常落节点，避免结果丢失
          if (ctx.text.trim() || ctx.accCanvas.length > 0) {
            ctx.text = `${ctx.text}\n\n_（连接中断，以上为已生成的部分结果）_`;
            commitTurn(ctx);
          }
          setLiveError(key, msg);
          message.error(msg);
        }
        return ctx;
      } finally {
        // 失败时 setLiveError 已收尾；这里只兜底清掉仍在跑的状态
        if (useAnalysisLiveStore.getState().runs[key]?.streaming) finishLive(key);
        analysisRuntime.abort.delete(key);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [treeStore, commitTurn],
  );

  /** 服务端托管自主研究：只负责「启动任务 + 轮询状态」。循环本身在服务端跑
   * （src/server/ai/researchTask.ts），刷新/关页面任务照常进行，不再占用浏览器长连接。
   * 前端仅定时 GET 状态刷新展示，UI 永不被 SSE 占满。**按树独立**：每棵树各自记录轮次/并发，
   * 多棵树可同时研究、互不顶替；切到某棵已开研究的树会自动接上运行态。 */
  const startResearchTask = useCallback(async (firstUserText: string) => {
    const treeId = useAnalysisTreeStore.getState().activeTreeId;
    if (!treeId) return;
    if (researchRoundsRef.current[treeId] !== undefined) return; // 该树已在跑
    const conc = autoConcurrencyMapRef.current[treeId] || 1;
    setResearchRounds((prev) => ({ ...prev, [treeId]: 1 }));
    try {
      const res = await fetch('/api/ai/research', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-client-id': getClientId() },
        body: JSON.stringify({ action: 'start', treeId, firstUserText, concurrency: conc }),
      });
      const data = (await res.json()) as { success?: boolean; message?: string; status?: ResearchStatusLite };
      if (!data.success) {
        message.error(data.message || '研究任务启动失败');
        setResearchRounds((prev) => { const n = { ...prev }; delete n[treeId]; return n; });
      }
    } catch (e) {
      message.error((e as Error).message || '研究任务启动失败');
      setResearchRounds((prev) => { const n = { ...prev }; delete n[treeId]; return n; });
    }
  }, []);

  /** 停止指定树的服务端研究任务 */
  const stopResearchTask = useCallback(async (treeId: string | null) => {
    if (!treeId) return;
    try {
      await fetch('/api/ai/research', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-client-id': getClientId() },
        body: JSON.stringify({ action: 'stop', treeId }),
      });
    } catch { /* ignore */ }
    setResearchRounds((prev) => { const n = { ...prev }; delete n[treeId]; return n; });
    setResearchMessages((prev) => { if (!(treeId in prev)) return prev; const n = { ...prev }; delete n[treeId]; return n; });
    // 该树各分支的实时运行记录也要清掉：否则停止后「本树 N 个分支并行研究中」
    // 标签会残留（live store 里还挂着 streaming），用户以为后台仍在跑。
    useAnalysisLiveStore.getState().clearTree(treeId);
    // 清理该树各分支的 abort 控制器，避免残留句柄
    for (const k of [...analysisRuntime.abort.keys()]) {
      if (k.startsWith(`${treeId}::`)) analysisRuntime.abort.delete(k);
    }
  }, []);

  /** 把服务端返回的研究状态同步到本地 UI（轮次 / 各分支实时文本 / 结束提示）。按 status.treeId 归位。 */
  const applyResearchStatus = useCallback((status: ResearchStatusLite | null | undefined) => {
    if (!status) return;
    const running = status.status === 'running';
    const wasRunning = researchRoundsRef.current[status.treeId] !== undefined;
    // 轮次：按树更新（running 记当前轮；结束则从 map 移除）
    setResearchRounds((prev) => {
      if (running) {
        const round = Math.max(1, status.roundDone + 1);
        if (prev[status.treeId] === round) return prev;
        return { ...prev, [status.treeId]: round };
      }
      if (prev[status.treeId] === undefined) return prev;
      const n = { ...prev };
      delete n[status.treeId];
      return n;
    });
    // 结束提示：只在该树从「研究中」→「结束」那一刻提示一次，避免重复弹
    if (!running && wasRunning && status.message) {
      if (status.status === 'error') message.error(status.message);
      else message.success(status.message);
    }
    // 研究走到终态（挖完/出错/触顶）就把它从「自主研究已开启」里移除。
    // 否则开关仍显示「已开启」但后台其实没在跑，用户下一条消息会被 sendMessage 判为
    // 「开了研究但没在跑」→ 静默重启一整轮自主研究，与用户想「就普通问一句」的预期不符。
    if (!running && wasRunning) {
      setAutoResearchTrees((prev) => {
        if (!prev.includes(status.treeId)) return prev;
        return prev.filter((id) => id !== status.treeId);
      });
    }
    // 服务端 message（如「模型服务繁忙，Xs 后自动重试」）：让运行中的提示对用户可见
    setResearchMessages((prev) => {
      if (prev[status.treeId] === status.message) return prev;
      const n = { ...prev };
      if (running && status.message) n[status.treeId] = status.message;
      else delete n[status.treeId];
      return n;
    });
    // 把各分支的实时正文喂给 live store，让对话区/拓扑上能看到正在写什么。
    // 关键（性能/别乱刷新）：页面订阅的是整个 live store（任一 key 变都会整页重渲染）。
    // 若每 2.5s 给多个分支都 setLiveText，会疯狂重渲染=「UI 莫名其妙一直在刷新」。
    // 所以：**只有当前正在看的那条分支**才持续更新正文；其它分支仅在首次出现时标记
    // 「running」一次（给顶部「另一分支运行中」提示），结束标记「done」一次，不逐轮刷正文。
    const st = useAnalysisTreeStore.getState();
    const viewedKey = st.activeTreeId === status.treeId && st.activeNodeId
      ? liveKeyOf(status.treeId, st.activeNodeId)
      : '';
    for (const b of status.branches || []) {
      const key = liveKeyOf(status.treeId, b.nodeId);
      const cur = useAnalysisLiveStore.getState().runs[key];
      if (b.status === 'running') {
        if (!cur?.streaming) startLive(key, status.treeId, b.nodeId);
        if (key === viewedKey) {
          // 只看当前分支的实时正文
          setLiveText(key, b.textTail);
          touchLive(key);
        }
      } else if (b.status === 'done') {
        if (cur?.streaming) finishLive(key);
      }
    }
  }, []);

  /** 轮询**所有**运行中树的研究状态（每 ~2.5s）；用稳定的 treeId 集合作为依赖，避免每轮重挂。
   *  任一树结束会把它从 researchRounds 移除，key 随之变化、effect 重跑。 */
  const runningTreeIdsKey = useMemo(() => Object.keys(researchRounds).sort().join(','), [researchRounds]);
  useEffect(() => {
    const treeIds = runningTreeIdsKey ? runningTreeIdsKey.split(',') : [];
    if (treeIds.length === 0) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = async () => {
      if (cancelled) return;
      let anyRunning = false;
      for (const treeId of treeIds) {
        if (cancelled) return;
        try {
          const res = await fetch(`/api/ai/research?treeId=${encodeURIComponent(treeId)}`, {
            headers: { 'x-client-id': getClientId() },
          });
          const data = (await res.json()) as { success?: boolean; status?: ResearchStatusLite | null };
          if (cancelled) return;
          if (data.success && data.status) {
            applyResearchStatus(data.status);
            if (data.status.status === 'running') anyRunning = true;
          } else {
            // 查不到状态（任务已结束/进程重启）：移除该树并刷新
            setResearchRounds((prev) => {
              if (prev[treeId] === undefined) return prev;
              const n = { ...prev };
              delete n[treeId];
              return n;
            });
          }
        } catch {
          anyRunning = true; // 网络抖动：保持轮询
        }
      }
      // 树结构可能已被服务端改变（fork/merge/落库），定期刷新快照（silent，避免闪烁）
      void treeStore.fetchTrees({ silent: true });
      if (!cancelled && anyRunning) timer = setTimeout(tick, 2500);
    };
    void tick();
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runningTreeIdsKey, applyResearchStatus]);

  /** 页面初次加载：一次性拉取**所有**正在研究中的树，点亮它们的「● 研究中」徽标。
   *  否则只有当前浏览的那棵树能被下面的 effect 接上状态，别的树在跑却没标记，用户会以为停了。 */
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/ai/research?all=1', { headers: { 'x-client-id': getClientId() } });
        const data = (await res.json()) as { success?: boolean; running?: Array<{ treeId: string; roundDone: number }> };
        if (cancelled || !data.success || !Array.isArray(data.running)) return;
        setResearchRounds((prev) => {
          let changed = false;
          const n = { ...prev };
          for (const r of data.running!) {
            const round = Math.max(1, r.roundDone + 1);
            if (n[r.treeId] !== round) { n[r.treeId] = round; changed = true; }
          }
          return changed ? n : prev;
        });
      } catch { /* 忽略：轮询会再接上当前树 */ }
    })();
    return () => { cancelled = true; };
  }, []);

  /** 刷新/重进页面 / 切到某棵树时：若该树有运行中的服务端研究任务，自动接上「研究中」状态并继续轮询。
   * 这样刷新页面/切树任务都不中断，UI 也能重新接上。 */
  useEffect(() => {
    const treeId = activeTreeId;
    if (!treeId) return;
    if (researchRoundsRef.current[treeId] !== undefined) return; // 已接上
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/ai/research?treeId=${encodeURIComponent(treeId)}`, {
          headers: { 'x-client-id': getClientId() },
        });
        const data = (await res.json()) as { success?: boolean; status?: ResearchStatusLite | null };
        if (cancelled || !data.success || !data.status) return;
        if (data.status.status === 'running' && data.status.treeId === treeId) {
          setResearchRounds((prev) => ({ ...prev, [treeId]: Math.max(1, data.status!.roundDone + 1) }));
        }
      } catch { /* 忽略 */ }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTreeId]);

  /** study 运行态 → bypass：当前树在研究中时，其对话/写操作自动放行审批。 */
  useEffect(() => {
    forceBypassRef.current = Boolean(activeTreeId && researchRounds[activeTreeId] !== undefined);
  }, [researchRounds, activeTreeId]);

  /** 发起一次流式请求；一轮结束后视情况续跑、暂停待确认或落节点 */
  const streamRound = useCallback(
    async (ctx: ResumeCtx, messages: Msg[], depth = 0): Promise<void> => {
      // 分支键：本轮的运行态与取消控制器都挂在它下面，和其他分支互不覆盖
      const key = liveKeyOf(ctx.treeId, ctx.tipId);
      const controller = new AbortController();
      analysisRuntime.abort.set(key, controller);

      const roundCalls: ToolCallLite[] = [];
      const roundApprovals: ApprovalLite[] = [];
      let roundText = '';
      let finishReason = '';
      /** 本轮 AI 是否改过树；改了则在收尾时重新拉取，并接上新分叉的节点 */
      let treeChangedInRound = false;
      let roundNewNodeId: string | undefined;
      const roundRemovedNodeIds: string[] = [];

      const res = await fetch('/api/ai/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-client-id': getClientId() },
        body: JSON.stringify({
          messages,
          clientId: getClientId(),
          treeId: ctx.treeId,
          // AI 本轮已经分叉/合并过就落到新节点：审批续跑时若仍发旧节点，
          // 服务端会按旧节点执行写操作（例如回灌写到分叉前的分支）。
          nodeId: ctx.currentNodeId || ctx.tipId,
          ancestorContext: ctx.ancestorContext,
          bypass: bypass || forceBypassRef.current,
          // 自主研究：服务端在同一请求内自动续跑（不停深挖），与前端循环双保险
          autoResearch: forceBypassRef.current,
          // 续跑时把本轮已收到的服务端画布块/正文/步骤带回：服务端据此保持完整，落库不丢内容
          priorCanvas: ctx.accCanvas.length ? ctx.accCanvas : undefined,
          priorAssistantText: ctx.text || undefined,
          priorSteps: ctx.steps.length ? ctx.steps : undefined,
        }),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        // 路由异常时会返回 JSON 错误体，尽量把真实原因展示给用户
        let detail = '';
        try {
          const text = await res.text();
          const parsed = JSON.parse(text) as { error?: string; message?: string };
          detail = parsed.error || parsed.message || text.slice(0, 200);
        } catch {
          detail = '';
        }
        throw new Error(`请求失败 ${res.status}${detail ? `：${detail}` : ''}`);
      }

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
          // 每收到一个事件就刷新活动时间，用于判断「仍在跑」还是「长时间无响应」
          touchLive(key);
          if (ev.type === 'reasoning-delta' && ev.text) {
            appendLiveReasoning(key, ev.text);
            // 累积推理，等本轮结束（step-finish/done）落成一条 step，供历史回放展示
            ctx.reasoning = (ctx.reasoning || '') + ev.text;
          } else if (ev.type === 'text-delta' && ev.text) {
            roundText += ev.text;
            ctx.text += ev.text;
            setLiveText(key, ctx.text);
          } else if (ev.type === 'tool-call' && ev.toolCall) {
            const id = ev.toolCall.toolCallId || `local-${ctx.calls.length}`;
            const call: ToolCallLite = { toolCallId: id, toolName: ev.toolCall.toolName, input: ev.toolCall.input };
            roundCalls.push(call);
            ctx.calls.push(call);
            const toolStep: AnalysisStep = {
              type: 'tool',
              toolName: ev.toolCall.toolName,
              toolCallId: id,
              detail: summarizeInput(ev.toolCall.input),
              createdAt: Date.now(),
            };
            ctx.steps.push(toolStep);
            setLiveSteps(key, [...ctx.steps]);
          } else if (ev.type === 'canvas-block' && ev.block) {
            // 生成式 UI：画布块由服务端生成并推来，前端只做展示（同一 id 覆盖）
            ctx.accCanvas = mergeBlock(ctx.accCanvas, ev.block);
            setLiveCanvas(key, ctx.accCanvas);
          } else if (ev.type === 'tool-result' && ev.toolResult) {
            if (ev.toolResult.toolCallId) {
              ctx.results.set(ev.toolResult.toolCallId, { toolName: ev.toolResult.toolName, output: ev.toolResult.output });
            }
            // AI 改了树（分叉/合并/删分支/改名/加报告）：服务端已落库，本地快照需要同步
            if (TREE_MUTATION_TOOLS.has(ev.toolResult.toolName)) {
              const out = ev.toolResult.output as
                | { newNodeId?: string; removed?: string[]; currentNodeId?: string }
                | undefined;
              if (out?.newNodeId) {
                roundNewNodeId = out.newNodeId;
                // 后续轮次（含审批续跑）都以新节点为准
                ctx.currentNodeId = out.newNodeId;
              }
              // 删掉了正在用的分支：服务端落回幸存节点，前端视图也要跟上
              if (out?.currentNodeId && out.currentNodeId !== ctx.currentNodeId) {
                ctx.currentNodeId = out.currentNodeId;
              }
              if (out?.removed?.length) {
                roundRemovedNodeIds.push(...out.removed);
                ctx.removedNodeIds = [...(ctx.removedNodeIds || []), ...out.removed];
              }
              treeChangedInRound = true;
              ctx.treeChanged = true;
            }
            ctx.steps.push({
              type: 'result',
              toolName: ev.toolResult.toolName,
              toolCallId: ev.toolResult.toolCallId,
              detail: summarizeOutput(ev.toolResult.output),
              ok: !(ev.toolResult.output as { error?: unknown } | null)?.error,
              createdAt: Date.now(),
            });
            setLiveSteps(key, [...ctx.steps]);
          } else if (ev.type === 'tool-error' && ev.toolError) {
            const te = ev.toolError;
            ctx.steps.push({
              type: 'result',
              toolName: te.toolName,
              toolCallId: te.toolCallId,
              detail: te.error,
              ok: false,
              createdAt: Date.now(),
            });
            setLiveSteps(key, [...ctx.steps]);
          } else if (ev.type === 'tool-approval-request' && ev.approval) {
            roundApprovals.push(ev.approval);
            ctx.approvals.push(ev.approval);
            ctx.steps.push({
              type: 'approval',
              toolName: ev.approval.toolName,
              toolCallId: ev.approval.toolCallId,
              detail: summarizeInput(ev.approval.input),
              createdAt: Date.now(),
            });
            setLiveSteps(key, [...ctx.steps]);
          } else if (ev.type === 'step-finish') {
            finishReason = ev.finishReason || '';
            // 本轮结束：把累积的推理文本落成一条 step，历史回放才能看到 AI 的想法
            if (ctx.reasoning && ctx.reasoning.trim()) {
              ctx.steps.push({ type: 'step', detail: clipStepDetail(ctx.reasoning), createdAt: Date.now() });
              setLiveSteps(key, [...ctx.steps]);
              ctx.reasoning = '';
            }
          } else if (ev.type === 'round-persisted' && ev.nodeId) {
            // 服务端已把本轮正文/画布/步骤落库：记录节点，收尾时只刷新树、不再重复落库
            ctx.persistedNodeId = ev.nodeId;
            ctx.persistedCreated = ev.created;
          } else if (ev.type === 'done') {
            done = true;
          } else if (ev.type === 'error' && ev.error) {
            throw new Error(ev.error);
          }
        }
      }
      // 兜底：没有 step-finish 却已有推理（如流被截断），也落成一条 step
      if (ctx.reasoning && ctx.reasoning.trim()) {
        ctx.steps.push({ type: 'step', detail: clipStepDetail(ctx.reasoning), createdAt: Date.now() });
        setLiveSteps(key, [...ctx.steps]);
        ctx.reasoning = '';
      }

      // 需要用户确认：暂停，把续跑上下文留存到模块级运行对象（切页面也不丢）
      if (roundApprovals.length > 0) {
        analysisRuntime.pendingCtx.set(key, {
          ctx,
          prefix: messages,
          roundText,
          roundCalls,
          roundApprovals,
        });
        setLivePending(key, roundApprovals, ctx.text);
        return;
      }

      // 模型因等待前端工具结果而停下（finishReason=tool-calls）→ 回传结果续跑
      if (finishReason === 'tool-calls' && roundCalls.length > 0 && depth < 4) {
        const followUp: Msg[] = [
          ...messages,
          {
            role: 'assistant',
            content: [
              ...(roundText ? [{ type: 'text', text: roundText }] : []),
              ...roundCalls.map((c) => ({ type: 'tool-call', toolCallId: c.toolCallId, toolName: c.toolName, input: c.input })),
            ],
          },
          {
            role: 'tool',
            content: roundCalls.map((c) => ({
              type: 'tool-result',
              toolCallId: c.toolCallId,
              toolName: c.toolName,
              output: {
                type: 'json',
                value: ctx.results.get(c.toolCallId)?.output ?? {
                  ok: false,
                  message: '该界面操作在数据分析页不可用，请仅使用数据与画布工具',
                },
              },
            })),
          },
        ];
        await streamRound(ctx, followUp, depth + 1);
        return;
      }

      const aiChangedTree = treeChangedInRound || ctx.treeChanged;
      const aiNewNode = roundNewNodeId || (ctx.currentNodeId !== ctx.tipId ? ctx.currentNodeId : undefined);

      if (ctx.persistedNodeId) {
        // 生成式 UI：服务端已把正文/画布/步骤落库。前端只刷新树快照并接到该节点，
        // 不再自己 appendTurnsToNode / appendNode（否则同一轮会被写两遍）。
        const latest = await refreshTreeAfterAiOp(ctx.treeId);
        const target = latest?.nodes.some((n) => n.id === ctx.persistedNodeId)
          ? ctx.persistedNodeId
          : latest?.nodes[latest.nodes.length - 1]?.id;
        // 静默运行（并行 worker）不改用户视图，只刷树
        if (target && !ctx.silent) useAnalysisTreeStore.getState().setActiveNode(target);
        setRefreshKey((k) => k + 1);
      } else {
        // 兜底：用户中途停止 / 断流时服务端可能没走到落库，前端沿用旧逻辑落节点，
        // 避免「已生成的部分结果」丢失（服务端正常完成时不会进入这里）。
        if (aiChangedTree) {
          const latest = await refreshTreeAfterAiOp(ctx.treeId);
          if (latest && !ctx.silent) {
            // 分支末端被删除/替换时，把视图落到仍然存在的节点上，避免停在已删节点
            const removed = new Set([...roundRemovedNodeIds, ...(ctx.removedNodeIds || [])]);
            const active = useAnalysisTreeStore.getState().activeNodeId;
            if (active && (removed.has(active) || !latest.nodes.some((n) => n.id === active))) {
              useAnalysisTreeStore.getState().setActiveNode(
                aiNewNode || latest.nodes[latest.nodes.length - 1]?.id || null,
              );
            }
          }
        }
        commitTurn(ctx);
        // AI 新开的分支：把用户接到新分支上（与手动 fork 的行为一致）；静默运行时不切视图
        if (aiChangedTree && aiNewNode && !ctx.silent) {
          const exists = useAnalysisTreeStore.getState().trees
            .find((t) => t.id === ctx.treeId)?.nodes.some((n) => n.id === aiNewNode);
          if (exists) useAnalysisTreeStore.getState().setActiveNode(aiNewNode);
        }
      }
      finishLive(key);
      analysisRuntime.abort.delete(key);
    },
    [commitTurn, refreshTreeAfterAiOp, bypass],
  );

  /** 用户确认/拒绝写操作后，回传审批结果并继续 */
  const resumeAfterApproval = useCallback(
    async (approved: boolean) => {
      // 只取当前正在看的这一分支的待确认（别的分支的确认卡片不会串过来）
      if (!activeTree || !activeNodeId) return;
      const key = liveKeyOf(activeTree.id, activeNodeId);
      const pending = analysisRuntime.pendingCtx.get(key) as
        | {
            ctx: ResumeCtx;
            prefix: Msg[];
            roundText: string;
            roundCalls: ToolCallLite[];
            roundApprovals: ApprovalLite[];
          }
        | undefined;
      analysisRuntime.pendingCtx.delete(key);
      if (!pending) return;
      const { ctx, prefix, roundText, roundCalls, roundApprovals } = pending;

      const approvalIds = new Set(roundApprovals.map((a) => a.toolCallId));
      const executed = roundCalls.filter((c) => !approvalIds.has(c.toolCallId) && ctx.results.has(c.toolCallId));

      const assistantContent: Array<Record<string, unknown>> = [
        ...(roundText ? [{ type: 'text', text: roundText }] : []),
        ...roundCalls.map((c) => ({ type: 'tool-call', toolCallId: c.toolCallId, toolName: c.toolName, input: c.input })),
        ...roundApprovals.map((a) => ({ type: 'tool-approval-request', approvalId: a.approvalId, toolCallId: a.toolCallId })),
      ];
      const toolContent: Array<Record<string, unknown>> = [
        ...executed.map((c) => ({
          type: 'tool-result',
          toolCallId: c.toolCallId,
          toolName: c.toolName,
          output: { type: 'json', value: ctx.results.get(c.toolCallId)?.output },
        })),
        ...roundApprovals.map((a) => ({ type: 'tool-approval-response', approvalId: a.approvalId, approved })),
      ];

      const nextMessages: Msg[] = [
        ...prefix,
        { role: 'assistant', content: assistantContent },
        { role: 'tool', content: toolContent },
      ];
      startLive(key, ctx.treeId, ctx.tipId);
      try {
        await streamRound(ctx, nextMessages);
      } catch (e) {
        if ((e as Error).name !== 'AbortError') {
          const msg = (e as Error).message || '续跑失败';
          setLiveError(key, msg);
          message.error(msg);
        } else if (useAnalysisLiveStore.getState().runs[key]?.streaming) {
          finishLive(key);
        }
      }
    },
    [streamRound, startLive, setLiveError, finishLive, activeTree, activeNodeId],
  );

  const sendMessage = () => {
    const text = input.trim();
    if (!text || streaming) return;
    if (!activeTree) { message.warning('请先选择报告并创建分析树'); return; }
    setInput('');
    // 当前树开了自主研究且尚未在跑 → 交给服务端托管研究；否则普通单轮对话。
    // 注意：autoResearch / researchRounds 均按树隔离，新建/别的树默认关闭，不会自己开跑。
    if (autoResearch && activeTreeId && researchRoundsRef.current[activeTreeId] === undefined) void startResearchTask(text);
    else void runConversation(text);
  };

  /** 统一的树操作请求：网络异常（服务重启/断网）时弹出明确提示并返回 null，
   *  避免 fetch/json 抛错未捕获 → 用户点了按钮却毫无反应、也不知道失败了。
   *  调用方拿到 null 直接 return，拿到对象再按 success 自行处理。 */
  const postTreeOp = useCallback(
    async <T = { success?: boolean; trees?: AnalysisTree[]; message?: string }>(url: string, body: unknown): Promise<T | null> => {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-client-id': getClientId() },
          body: JSON.stringify(body),
        });
        return (await res.json()) as T;
      } catch (e) {
        message.error((e as Error)?.message || '请求失败：服务可能正在重启，请稍后重试');
        return null;
      }
    },
    [],
  );

  const doFork = async (fromNodeId: string) => {
    if (!activeTree) return;
    const data = await postTreeOp('/api/ai/analysis-trees/op', { op: 'fork', treeId: activeTree.id, fromNodeId });
    if (!data) return;
    if (data.success && data.trees) {
      useAnalysisTreeStore.setState({ trees: data.trees, activeNodeId: (data as { newNodeId?: string }).newNodeId || fromNodeId });
      message.success('已分叉新分支');
    } else message.error(data.message || '分叉失败');
  };

  const doMerge = async (nodeIds: string[], external?: Array<{ treeId: string; nodeId: string }>) => {
    if (!activeTree) return;
    const data = await postTreeOp<{ success?: boolean; trees?: AnalysisTree[]; newNodeId?: string; message?: string }>(
      '/api/ai/analysis-trees/op',
      { op: 'merge', treeId: activeTree.id, nodeIds, sources: external || [] },
    );
    if (!data) return;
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
    const data = await postTreeOp<{ success?: boolean; trees?: AnalysisTree[]; message?: string; removed?: string[] }>(
      '/api/ai/analysis-trees/op',
      { op: 'deleteBranch', treeId: activeTree.id, fromNodeId: nodeId },
    );
    if (!data) return;
    if (data.success && data.trees) {
      useAnalysisTreeStore.setState({ trees: data.trees, activeNodeId: survivor?.id || null });
      message.success(`已删除 ${data.removed?.length || 1} 个节点`);
    } else message.error(data.message || '删除失败');
  };

  const doRenameTree = async (treeId: string, title: string) => {
    const name = title.trim();
    if (!name) { message.warning('标题不能为空'); return; }
    const tree = treeStore.trees.find((t) => t.id === treeId);
    if (!tree) return;
    const data = await postTreeOp('/api/ai/analysis-trees', { tree: { ...tree, title: name.slice(0, 60), updatedAt: Date.now() } });
    if (!data) return;
    if (data.success && data.trees) {
      useAnalysisTreeStore.setState({ trees: data.trees });
      message.success('已重命名');
    } else message.error(data.message || '重命名失败');
  };

  const doRename = async (nodeId: string, title: string) => {
    if (!activeTree) return;
    const data = await postTreeOp('/api/ai/analysis-trees/op', { op: 'rename', treeId: activeTree.id, fromNodeId: nodeId, title });
    if (!data) return;
    if (data.success && data.trees) {
      useAnalysisTreeStore.setState({ trees: data.trees });
      message.success('已重命名');
    } else message.error(data.message || '重命名失败');
  };

  /** 往当前节点工作目录追加报告数据（不新增节点） */
  const addReportsToNode = async () => {
    if (!activeTree || !activeNodeId || !addReportKeys.length) return;
    setAdding(true);
    try {
      const res = await fetch('/api/ai/analysis-trees/op', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-client-id': getClientId() },
        body: JSON.stringify({
          op: 'addReports',
          treeId: activeTree.id,
          fromNodeId: activeNodeId,
          reportIds: addReportKeys,
        }),
      });
      const data = (await res.json()) as {
        success?: boolean;
        trees?: AnalysisTree[];
        added?: string[];
        skipped?: number;
        message?: string;
      };
      if (data.success && data.trees) {
        useAnalysisTreeStore.setState({ trees: data.trees });
        setRefreshKey((k) => k + 1);
        setAddReportOpen(false);
        setAddReportKeys([]);
        const added = data.added?.length || 0;
        message.success(
          added > 0
            ? `已追加 ${added} 份报告数据${data.skipped ? `（${data.skipped} 份已在当前节点跳过）` : ''}`
            : '这些报告的数据已在当前节点，无需重复追加',
        );
      } else message.error(data.message || '追加失败');
    } finally {
      setAdding(false);
    }
  };

  /** 把整棵树导出成 Markdown（含每个节点的对话与图表数据），便于存档/分享 */
  const exportTree = () => {
    if (!activeTree) return;
    const lines: string[] = [];
    lines.push(`# ${activeTree.title}`, '');
    lines.push(`- 报告数：${activeTree.reportIds.length}`);
    lines.push(`- 节点数：${activeTree.nodes.length}`);
    lines.push(`- 更新时间：${new Date(activeTree.updatedAt).toLocaleString()}`, '');

    // 按拓扑序输出（根在前，子在后）
    const ordered: AnalysisTreeNode[] = [];
    const seen = new Set<string>();
    const visit = (id: string) => {
      if (seen.has(id)) return;
      const n = activeTree.nodes.find((x) => x.id === id);
      if (!n) return;
      seen.add(id);
      for (const p of n.parents) visit(p);
      ordered.push(n);
    };
    for (const n of activeTree.nodes) if (n.parents.length === 0) visit(n.id);
    for (const n of activeTree.nodes) visit(n.id);

    ordered.forEach((n, idx) => {
      const kind = n.kind === 'merge' ? '合并点' : n.kind === 'root' ? '起点' : '分析步骤';
      lines.push('---', '', `## ${idx + 1}. ${n.title}（${kind}）`, '');
      for (const t of n.turns) {
        lines.push(`**${t.role === 'user' ? '用户' : 'AI'}：**`, '', t.content, '');
      }
      for (const b of n.canvas) {
        if (b.type === 'metrics' && b.metrics?.length) {
          lines.push(`### ${b.title || '关键指标'}`, '');
          for (const m of b.metrics) lines.push(`- ${m.label}：${m.value}${m.unit || ''}`);
          lines.push('');
        } else if (b.type === 'table' && b.columns?.length && b.rows?.length) {
          lines.push(`### ${b.title || '明细'}`, '');
          lines.push(`| ${b.columns.map((c) => c.title).join(' | ')} |`);
          lines.push(`| ${b.columns.map(() => '---').join(' | ')} |`);
          for (const row of b.rows.slice(0, 200)) {
            lines.push(`| ${b.columns.map((c) => String(row[c.key] ?? '')).join(' | ')} |`);
          }
          lines.push('');
        } else if (b.type === 'chart') {
          lines.push(`### ${b.title || '图表'}`, '', `（图表内容见分析页画布${b.description ? `：${b.description}` : ''}）`, '');
        } else if (b.content) {
          lines.push(`### ${b.title || '说明'}`, '', b.content, '');
        }
      }
    });

    const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(activeTree.title || '分析树').replace(/[\\/:*?"<>|]/g, '_')}.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const removeTree = (treeId: string) => {
    const researching = researchRoundsRef.current[treeId] !== undefined;
    Modal.confirm({
      title: '删除这棵分析树？',
      content: researching
        ? '该树正在自主研究中，删除会先停止其后台研究任务，再一并删除所有节点与会话工作目录，不可恢复。'
        : '会一并删除该树所有节点与会话工作目录，不可恢复。',
      okText: '删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        // 若该树正在自主研究，先停掉后台任务，避免 worker 拿着已删树空跑一轮才报错
        if (researchRoundsRef.current[treeId] !== undefined) await stopResearchTask(treeId);
        await treeStore.removeTree(treeId);
      },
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
          <Space size={6}>
            {activeTree && (
              <Tooltip title="设置这棵树的「钉住指引」：研究目标/限制/目标机器等，所有分支每轮都遵守、永不被历史截断遗忘">
                <Button
                  size="small"
                  icon={<PushpinOutlined />}
                  type={activeTree.guidance?.trim() ? 'default' : 'dashed'}
                  onClick={() => { setGuidanceText(activeTree.guidance || ''); setGuidanceOpen(true); }}
                >
                  指引{activeTree.guidance?.trim() ? '●' : ''}
                </Button>
              </Tooltip>
            )}
            <Button
              size="small"
              type="primary"
              icon={<PlusOutlined />}
              loading={creating}
              onClick={() => {
                setRequestedTitle('');
                void createTree();
              }}
            >
              新建
            </Button>
          </Space>
        </div>
        {trees.length > 3 && (
          <Input
            size="small"
            allowClear
            className="ef-tree-search"
            placeholder="搜索分析树"
            prefix={<SearchOutlined />}
            value={treeQuery}
            onChange={(e) => setTreeQuery(e.target.value)}
          />
        )}
        {/* 目录归档：全部 / 未分类 / 各目录（含计数） */}
        {folders.length > 0 || trees.length > 0 ? (
          <div className="ef-tree-folders">
            <Button
              size="small"
              type={activeFolderId === null ? 'primary' : 'text'}
              onClick={() => setActiveFolderId(null)}
            >
              全部（{trees.length}）
            </Button>
            <Button
              size="small"
              type={activeFolderId === '__none__' ? 'primary' : 'text'}
              onClick={() => setActiveFolderId('__none__')}
            >
              未分类（{folderCounts.get('__none__') || 0}）
            </Button>
            {folders.map((f) => (
              <Space.Compact key={f.id} size="small">
                <Button
                  size="small"
                  type={activeFolderId === f.id ? 'primary' : 'text'}
                  onClick={() => setActiveFolderId(f.id)}
                >
                  {f.name}（{folderCounts.get(f.id) || 0}）
                </Button>
                <Button
                  size="small"
                  type="text"
                  title="重命名目录"
                  onClick={() => {
                    let next = f.name;
                    Modal.confirm({
                      title: '重命名目录',
                      content: <Input defaultValue={f.name} onChange={(e) => { next = e.target.value; }} />,
                      okText: '保存',
                      cancelText: '取消',
                      onOk: async () => {
                        if (next.trim()) await treeStore.renameFolder(f.id, next.trim());
                      },
                    });
                  }}
                >
                  <EditOutlined />
                </Button>
                <Button
                  size="small"
                  type="text"
                  danger
                  title="删除目录（目录内分析树移回未分类）"
                  onClick={() => {
                    Modal.confirm({
                      title: '删除这个目录？',
                      content: '目录及其子目录会被删除，里面的分析树会移回未分类，不会被删除。',
                      okText: '删除',
                      okButtonProps: { danger: true },
                      cancelText: '取消',
                      onOk: async () => {
                        await treeStore.removeFolder(f.id);
                        if (activeFolderId === f.id) setActiveFolderId(null);
                      },
                    });
                  }}
                >
                  <DeleteOutlined />
                </Button>
              </Space.Compact>
            ))}
            <Button
              size="small"
              type="dashed"
              icon={<PlusOutlined />}
              onClick={() => {
                let name = '';
                Modal.confirm({
                  title: '新建分析树目录',
                  content: <Input placeholder="目录名称" onChange={(e) => { name = e.target.value; }} />,
                  okText: '创建',
                  cancelText: '取消',
                  onOk: async () => {
                    if (name.trim()) await treeStore.createFolder(name.trim());
                  },
                });
              }}
            >
              新建目录
            </Button>
          </div>
        ) : null}
        <div className="ef-tree-list">
          {filteredTrees.map((t) => (
            <div
              key={t.id}
              className={`ef-tree-item${t.id === activeTreeId ? ' is-active' : ''}`}
              onClick={() => {
                treeStore.setActiveTree(t.id);
                let remembered: string | null = null;
                try { remembered = window.localStorage.getItem(`blue_sky_active_node:${t.id}`); } catch { /* 忽略 */ }
                const target =
                  (remembered && t.nodes.find((n) => n.id === remembered)?.id) ||
                  t.nodes[t.nodes.length - 1]?.id ||
                  null;
                treeStore.setActiveNode(target);
              }}
            >
              <span className="ef-tree-item-name" title={t.title}>
                {t.title}
                {researchRounds[t.id] !== undefined && (
                  <span
                    title={`自主研究中·第 ${researchRounds[t.id]} 轮`}
                    style={{ marginLeft: 6, fontSize: 11, color: '#16a34a', whiteSpace: 'nowrap' }}
                  >
                    ● 研究中
                  </span>
                )}
              </span>
              <span className="ef-tree-item-meta">
                {t.nodes.length} 节点 · {leavesOf(t).length} 分支
                {folderName(t.folderId) ? ` · ${folderName(t.folderId)}` : ''}
                {t.ownerClientId ? ` · ${t.ownerClientId.slice(0, 6)}` : ''}
              </span>
              <Tooltip title="移动到目录">
                <Select
                  size="small"
                  style={{ width: 86 }}
                  value={t.folderId || '__none__'}
                  popupMatchSelectWidth={false}
                  onClick={(e) => e.stopPropagation()}
                  onChange={(v) => { void treeStore.moveTree(t.id, v === '__none__' ? null : v); }}
                  options={[
                    { value: '__none__', label: '未分类' },
                    ...folders.map((f) => ({ value: f.id, label: f.name })),
                  ]}
                />
              </Tooltip>
              <Tooltip title="重命名分析树">
                <Button
                  size="small"
                  type="text"
                  icon={<EditOutlined />}
                  onClick={(e) => {
                    e.stopPropagation();
                    setRenameTreeId(t.id);
                    setRenameTreeText(t.title);
                  }}
                />
              </Tooltip>
              <Tooltip title="删除">
                <Button size="small" type="text" danger icon={<DeleteOutlined />} onClick={(e) => { e.stopPropagation(); removeTree(t.id); }} />
              </Tooltip>
            </div>
          ))}
          {trees.length === 0 && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有分析树" />}
          {trees.length > 0 && filteredTrees.length === 0 && (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有匹配的分析树" />
          )}
        </div>
        {activeTree && (
          <TreeGraph
            tree={activeTree}
            activeNodeId={activeNodeId}
            otherTrees={trees.filter((t) => t.id !== activeTree.id)}
            onSelect={(id) => treeStore.setActiveNode(id)}
            onFork={doFork}
            onMerge={doMerge}
            onDeleteBranch={doDeleteBranch}
            onRename={doRename}
          />
        )}
      </div>

      {/* 右：对话 / 工作目录 */}
      <div className="ef-analysis-center">
        <div className="ef-analysis-tabs">
          {/* 第一行：视图切换 + 固定开关。位置恒定，不随分支状态增删元素而移动 */}
          <div className="ef-tabs-row">
            <Button type={rightTab === 'chat' ? 'primary' : 'text'} icon={<MessageOutlined />} onClick={() => setRightTab('chat')}>对话</Button>
            <Button type={rightTab === 'workspace' ? 'primary' : 'text'} icon={<FolderOpenOutlined />} onClick={() => setRightTab('workspace')}>工作目录</Button>
            <Tooltip title="从根到当前节点的思维链 / 分析思路，点击可定位到对话中的位置">
              <Button
                type={rightTab === 'mindmap' ? 'primary' : 'text'}
                icon={<PartitionOutlined />}
                onClick={() => setRightTab('mindmap')}
              >
                思维链
              </Button>
            </Tooltip>
            <div className="ef-tabs-spacer" />
            <Tooltip title="自主研究：开启后不用输入任何信息，蓝天立刻自己不停深挖、自己分叉，直到复现挂死或判定证据充分。期间自动放行写操作审批。">
              <Tag
                style={{ cursor: 'pointer', marginInlineEnd: 0 }}
                color={autoResearch ? 'processing' : 'default'}
                onClick={() => {
                  const turningOn = !autoResearch;
                  setAutoResearch(turningOn);
                  if (turningOn) {
                    if (activeTreeId && researchRoundsRef.current[activeTreeId] === undefined) {
                      // 一开启就立刻自动开跑，无需用户再输入任何信息
                      void startResearchTask('');
                    }
                  } else if (activeTreeId) {
                    // 关闭：立刻杀死该树后台所有 agent 并清空任务（不能只改前端开关，
                    // 否则后台继续跑、前端却看不到运行中任务——实测踩过）。
                    void stopResearchTask(activeTreeId);
                  }
                }}
              >
                自主研究 {autoResearch ? '已开启' : '关闭'}
              </Tag>
            </Tooltip>
            {autoResearch && (
              <span className="ef-auto-concurrency" title="并发度：同时并行深挖的分支数量（可按树独立设置，研究中也能实时调整）">
                并发
                <Select
                  size="small"
                  variant="borderless"
                  style={{ width: 56 }}
                  value={autoConcurrency}
                  onChange={(v) => setTreeConcurrency(activeTreeId, v)}
                  popupMatchSelectWidth={false}
                  options={Array.from({ length: MAX_CONCURRENCY }, (_, i) => i + 1).map((n) => ({ value: n, label: `${n}` }))}
                />
              </span>
            )}
            {autoLoop.active && autoLoop.treeId === activeTreeId && (
              <Tooltip title={researchMessages[activeTreeId ?? ''] || '服务端托管研究进行中，可实时调并发或停止'}>
              <Tag color="green" style={{ marginInlineEnd: 0 }}>
                研究中·第 {autoLoop.round} 轮（服务端）
                {researchMessages[activeTreeId ?? ''] && /重试|繁忙|超时/.test(researchMessages[activeTreeId ?? '']) && (
                  <span style={{ marginLeft: 6, fontSize: 12, color: 'var(--ef-warning, #d46b08)' }}>
                    · {researchMessages[activeTreeId ?? '']}
                  </span>
                )}
                <Button
                  type="link"
                  size="small"
                  style={{ padding: '0 0 0 6px', height: 'auto' }}
                  onClick={() => { void stopResearchTask(autoLoop.treeId); setAutoResearch(false); }}
                >
                  停止
                </Button>
              </Tag>
              </Tooltip>
            )}
            {otherResearchTreeIds.length > 0 && (
              <Tooltip title="还有别的分析树正在独立自主研究（各树互不干扰），点此切过去查看/停止">
                <Tag
                  color="blue"
                  style={{ cursor: 'pointer', marginInlineEnd: 0 }}
                  onClick={() => treeStore.setActiveTree(otherResearchTreeIds[0])}
                >
                  另 {otherResearchTreeIds.length} 棵树研究中 →
                </Tag>
              </Tooltip>
            )}
            <Tooltip title="Bypass：跳过所有写操作确认，全部权限交给 AI（仅本浏览器生效）">
              <Tag
                style={{ cursor: 'pointer', marginInlineEnd: 0 }}
                color={bypass ? 'red' : 'default'}
                onClick={() => setBypass((v) => !v)}
              >
                Bypass {bypass ? '已开启' : '关闭'}
              </Tag>
            </Tooltip>
          </div>
          {/* 第二行：分支路径（固定左）+ 右侧操作组（始终右对齐，成员增删不挤动别处） */}
          {activeTree && (
            <div className="ef-tabs-row ef-tabs-info">
              <div className="ef-branch-path" title="当前分支（从根到选中节点）">
                {nodeChain.map((n) => n.title).filter(Boolean).slice(-4).join(' › ')}
              </div>
              <div className="ef-tabs-spacer" />
              {streaming && (
                <Tag color="processing" bordered={false} style={{ marginInlineEnd: 0 }}>{elapsedSec}s</Tag>
              )}
              {otherLiveRuns.length > 0 && (
                <Tooltip
                  title={
                    <>
                      本树共 {otherLiveRuns.length + (streaming ? 1 : 0)} 个分支在并行研究（含当前）。
                      点击切到第一个其它分支查看。
                    </>
                  }
                >
                  <Tag
                    color="blue"
                    bordered={false}
                    style={{ cursor: 'pointer', marginInlineEnd: 0 }}
                    onClick={() => {
                      const first = otherLiveRuns[0];
                      if (first) jumpToRun(first[1].treeId, first[1].nodeId);
                    }}
                  >
                    本树 {otherLiveRuns.length + (streaming ? 1 : 0)} 个分支并行研究中 →
                  </Tag>
                </Tooltip>
              )}
              {activeNodeId && hasChildren && (
                <Tooltip title="当前节点已有后续，跳到这条分支的末端继续">
                  <Button
                    type="text"
                    size="small"
                    icon={<ArrowRightOutlined />}
                    onClick={() => {
                      const tip = branchTip(activeTree, activeNodeId);
                      if (tip) treeStore.setActiveNode(tip.id);
                    }}
                  >
                    到末尾
                  </Button>
                </Tooltip>
              )}
              {activeNodeId && (
                <Tooltip title="把报告数据补进当前节点的工作目录">
                  <Button type="text" size="small" icon={<FileAddOutlined />} onClick={() => { setAddReportKeys([]); setAddReportOpen(true); }}>
                    加报告
                  </Button>
                </Tooltip>
              )}
              <Tooltip title="把整棵树的对话、指标与表格导出为 Markdown">
                <Button type="text" size="small" icon={<DownloadOutlined />} onClick={exportTree}>导出</Button>
              </Tooltip>
            </div>
          )}
        </div>

        {rightTab === 'workspace' ? (
          activeTree && activeNodeId ? (
            <div style={{ flex: 1, overflow: 'auto', padding: 12 }}>
              <WorkspaceBrowser
                treeId={activeTree.id}
                nodeId={activeNodeId}
                refreshKey={refreshKey}
                onAsk={(text) => { setInput(text); setRightTab('chat'); }}
              />
            </div>
          ) : <Empty description="请选择分析树与节点" style={{ marginTop: 80 }} />
        ) : rightTab === 'mindmap' ? (
          activeTree && nodeChain.length > 0 ? (
            <div className="ef-mindmap">
              <div className="ef-mindmap-head">
                <Text type="secondary" style={{ fontSize: 12 }}>
                  从根到「{activeNode?.title || '当前节点'}」的完整思维链；点击任一节点跳到对话中对应位置。
                </Text>
              </div>
              <div className="ef-mindmap-body">
                {nodeChain.map((node, idx) => {
                  const stepCount = idx;
                  return (
                    <div key={node.id} className="ef-mindmap-item">
                      <div className="ef-mindmap-rail">
                        <span className={`ef-mindmap-dot${node.id === activeNodeId ? ' is-active' : ''}`} />
                        {idx < nodeChain.length - 1 && <span className="ef-mindmap-line" />}
                      </div>
                      <div
                        className={`ef-mindmap-card${node.id === activeNodeId ? ' is-active' : ''}`}
                        onClick={() => {
                          setRightTab('chat');
                          // 目标节点可能被折叠，先展开全部历史再定位
                          setShowFullHistory(true);
                          setFocusTurn(stepCount);
                          // 等切换到对话 Tab 渲染后再滚动定位
                          window.requestAnimationFrame(() => {
                            const el = nodeRefs.current.get(node.id);
                            el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                            window.setTimeout(() => setFocusTurn(null), 1600);
                          });
                        }}
                      >
                        <div className="ef-mindmap-card-head">
                          <Tag
                            color={node.kind === 'merge' ? 'purple' : node.kind === 'root' ? 'blue' : 'default'}
                            bordered={false}
                          >
                            {node.kind === 'merge' ? '合并' : node.kind === 'root' ? '起点' : `第 ${idx} 步`}
                          </Tag>
                          <span className="ef-mindmap-card-title">{node.title}</span>
                        </div>
                        {node.turns.find((t) => t.role === 'user') && (
                          <div className="ef-mindmap-q">
                            问：{node.turns.find((t) => t.role === 'user')!.content.slice(0, 60)}
                          </div>
                        )}
                        {node.steps && node.steps.length > 0 && (
                          <div className="ef-mindmap-steps">
                            {node.steps.map((s, i) => (
                              <div key={i} className={`ef-mindmap-step is-${s.type}${s.ok === false ? ' is-error' : ''}`}>
                                <span className="ef-mindmap-step-icon">
                                  {s.type === 'tool' ? '⚙' : s.type === 'result' ? (s.ok === false ? '✕' : '✓') : '!'}
                                </span>
                                <span>{s.toolName}</span>
                                {s.detail && <span className="ef-mindmap-step-detail" title={s.detail}>{s.detail}</span>}
                              </div>
                            ))}
                          </div>
                        )}
                        {node.canvas.length > 0 && (
                          <div className="ef-mindmap-meta">{node.canvas.length} 个可视化块</div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : <Empty description="请选择分析树与节点" style={{ marginTop: 80 }} />
        ) : (
          <>
            <div className="ef-analysis-messages" ref={listRef} onScroll={onMessagesScroll}>
              {!activeTree && (
                <div className="ef-analysis-onboarding">
                  <Empty
                    image={Empty.PRESENTED_IMAGE_SIMPLE}
                    description="还没有分析树：点「新建」建一棵空树，再让 AI 帮你分析并画图"
                  />
                  <ol>
                    <li>点击左侧「新建」直接建一棵空树（不用先选报告）</li>
                    <li>需要数据时点上方「加报告」，报告会转换成 CSV / JSON 写进当前节点工作目录</li>
                    <li>根节点就是分析起点，直接在下方提问即可，不用先点 Fork</li>
                    <li>每次真正产出分析结果（画图/出表）才新增一个子节点，纯询问并入当前节点不会堆节点；历史节点只能查看，要继续先 Fork；可 Merge 融合多个节点（含其他分析树）</li>
                  </ol>
                  <Button type="primary" icon={<PlusOutlined />} onClick={() => { setRequestedTitle(''); void createTree(); }}>
                    新建分析树
                  </Button>
                </div>
              )}
              {activeTree && (
                <div className="ef-analysis-context">
                  <Tag color={canChat ? 'blue' : 'default'}>
                    {nodeChain.length > 1 ? `分支第 ${nodeChain.length - 1} 步` : '起点'}
                  </Tag>
                  {canChat ? (
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      在此继续会以「{activeNode?.title || '当前节点'}」为父节点新增子节点，历史不受影响。
                    </Text>
                  ) : (
                    <Space size={8} wrap>
                      <Text type="secondary" style={{ fontSize: 12 }}>{readOnlyReason}</Text>
                      <Button
                        size="small"
                        type="primary"
                        icon={<BranchesOutlined />}
                        onClick={() => activeNodeId && void doFork(activeNodeId)}
                      >
                        Fork 新分支
                      </Button>
                    </Space>
                  )}
                </div>
              )}
              {activeTree && hiddenCount > 0 && (
                <div className="ef-history-collapsed">
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    已折叠更早的 {hiddenCount} 个节点（避免历史过长）
                  </Text>
                  <Button size="small" type="link" onClick={() => setShowFullHistory(true)}>展开全部</Button>
                </div>
              )}
              {activeTree && visibleChain.map((node) => {
                const stepsBack = nodeChain.indexOf(node);
                return (
                  <div
                    key={node.id}
                    ref={(el) => { if (el) nodeRefs.current.set(node.id, el); else nodeRefs.current.delete(node.id); }}
                    className={`ef-history-node${focusTurn === stepsBack ? ' is-focused' : ''}`}
                    onClick={(e) => {
                      // 拖选正文后松手会触发 click：此时不能切换节点，
                      // 否则重渲染会把选区清掉，用户无法 Ctrl+C
                      if (clickedInsideSelectedText(e.target)) return;
                      treeStore.setActiveNode(node.id);
                    }}
                  >
                    <div className="ef-history-node-head">
                      <Tag
                        color={node.kind === 'merge' ? 'purple' : node.kind === 'root' ? 'blue' : 'default'}
                        bordered={false}
                      >
                        {node.kind === 'merge' ? '合并' : node.kind === 'root' ? '起点' : `第 ${stepsBack} 步`}
                      </Tag>
                      <span className="ef-history-node-title" title={node.title}>{node.title}</span>
                    </div>
                    {node.turns.map((m, i) => (
                      <div key={i} className={`ef-msg ${m.role}`}>
                        <div className="ef-msg-role">{m.role === 'user' ? '你' : 'AI'}</div>
                        <div className="ef-msg-body">
                          {m.role === 'assistant' ? (
                            <Markdown content={m.content} />
                          ) : <Text>{m.content}</Text>}
                          <div className="ef-msg-actions">
                            <Tooltip title="复制这条内容">
                              <Button
                                size="small"
                                type="text"
                                icon={<CopyOutlined />}
                                onClick={async (e) => {
                                  e.stopPropagation();
                                  const ok = await copyText(m.content);
                                  if (ok) message.success('已复制');
                                  else message.warning('复制失败，请手动选择文本');
                                }}
                              />
                            </Tooltip>
                          </div>
                        </div>
                      </div>
                    ))}
                    {node.steps && node.steps.length > 0 && (
                      <div className="ef-history-steps">
                        <Button
                          size="small"
                          type="text"
                          className="ef-history-steps-toggle"
                          onClick={(e) => {
                            e.stopPropagation();
                            setOpenSteps((prev) => {
                              const next = new Set(prev);
                              if (next.has(node.id)) next.delete(node.id);
                              else next.add(node.id);
                              return next;
                            });
                          }}
                        >
                          {openSteps.has(node.id) ? '▾' : '▸'} 运行过程（{node.steps.length} 步：思考/工具/结果）
                        </Button>
                        {openSteps.has(node.id) && (
                          <div className="ef-live-steps">
                            {node.steps.map((s, i) => (
                              <div key={i} className={`ef-live-step is-${s.type}${s.ok === false ? ' is-error' : ''}`}>
                                <span className="ef-live-step-icon">
                                  {s.type === 'tool' ? '⚙' : s.type === 'result' ? (s.ok === false ? '✕' : '✓') : s.type === 'step' ? '💭' : '!'}
                                </span>
                                <span className="ef-live-step-name">
                                  {s.type === 'step' ? '思考' : s.toolName || (s.type === 'approval' ? '待确认' : '步骤')}
                                </span>
                                {s.detail && (
                                  <span
                                    className={s.type === 'step' ? 'ef-live-step-reasoning' : 'ef-live-step-detail'}
                                    title={s.detail}
                                  >
                                    {s.detail}
                                  </span>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                    {canvasOfNode(node).map((b) => (
                      <ErrorBoundary key={`${b.id}-${b.revision}`} title={b.title || '画布块'}>
                        <BlockView block={b} />
                      </ErrorBoundary>
                    ))}
                  </div>
                );
              })}
              {streaming && (
                <div className="ef-msg assistant">
                  <div className="ef-msg-role">AI</div>
                  <div className="ef-msg-body">
                    {/* 运行状态条：始终保留一个转圈 + 当前阶段 + 已用时，用来区分「仍在跑」和「挂掉」 */}
                    <div className={`ef-running-bar${idleSec >= 20 ? ' is-idle' : ''}`}>
                      <Spin size="small" />
                      <span className="ef-running-label">
                        {liveSteps.length > 0 && liveSteps[liveSteps.length - 1].type === 'tool'
                          ? `正在调用 ${liveSteps[liveSteps.length - 1].toolName || '工具'}…`
                          : lastStepIsResult()
                            ? '正在整理结果…'
                            : liveReasoning
                              ? '正在思考…'
                              : liveText
                                ? '正在输出…'
                                : '正在思考…'}
                      </span>
                      <span className="ef-running-elapsed">已运行 {elapsedSec}s</span>
                      {idleSec >= 20 && (
                        <span className="ef-running-idle">已 {idleSec}s 无新事件，可能在等模型或网络较慢</span>
                      )}
                    </div>
                    {liveSteps.length > 0 && (
                      <div className="ef-live-steps">
                        {liveSteps.map((s, i) => (
                          <div key={i} className={`ef-live-step is-${s.type}${s.ok === false ? ' is-error' : ''}`}>
                            <span className="ef-live-step-icon">
                              {s.type === 'tool' ? '⚙' : s.type === 'result' ? (s.ok === false ? '✕' : '✓') : '!'}
                            </span>
                            <span className="ef-live-step-name">{s.toolName || '步骤'}</span>
                            {s.detail && <span className="ef-live-step-detail" title={s.detail}>{s.detail}</span>}
                            {s.type === 'approval' && <span className="ef-live-step-detail">待确认</span>}
                          </div>
                        ))}
                      </div>
                    )}
                    {liveReasoning && (
                      <div className="ef-live-reasoning">
                        <div className="ef-live-reasoning-head">思考过程</div>
                        <div className="ef-live-reasoning-body">{liveReasoning}</div>
                      </div>
                    )}
                    {liveText && <Markdown content={liveText} />}
                    {liveCanvas.map((b) => (
                      <ErrorBoundary key={`${b.id}-${b.revision}`} title={b.title || '画布块'}>
                        <BlockView block={b} />
                      </ErrorBoundary>
                    ))}
                  </div>
                </div>
              )}
              {!streaming && streamError && (
                <div className="ef-msg assistant">
                  <div className="ef-msg-role">AI</div>
                  <div className="ef-msg-body">
                    <div className="ef-stream-error">
                      <Text strong style={{ color: 'var(--ef-danger)' }}>本轮运行已中断</Text>
                      <Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 4 }}>
                        {streamError}
                      </Text>
                      <Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 4 }}>
                        已产出的内容（如有）已作为节点保留，可直接重新提问。
                      </Text>
                    </div>
                  </div>
                </div>
              )}
              {!streaming && pendingApprovals.length > 0 && (
                <div className="ef-msg assistant">
                  <div className="ef-msg-role">AI</div>
                  <div className="ef-msg-body">
                    {pendingText && (
                      <Markdown content={pendingText} style={{ marginBottom: 8 }} />
                    )}
                    <div className="ef-approval">
                      <Text strong>需要你确认以下操作</Text>
                      <ul>
                        {pendingApprovals.map((a) => (
                          <li key={a.approvalId}>
                            <Tag color="orange">{a.toolName || '未知工具'}</Tag>
                            <Text type="secondary" style={{ fontSize: 12 }}>{a.reason || '该操作会改变系统状态'}</Text>
                            {a.input !== undefined && (
                              <pre className="ef-approval-input">
                                {JSON.stringify(a.input, null, 2).slice(0, 800)}
                              </pre>
                            )}
                          </li>
                        ))}
                      </ul>
                      <Space>
                        <Button size="small" type="primary" onClick={() => void resumeAfterApproval(true)}>允许执行</Button>
                        <Button size="small" danger onClick={() => void resumeAfterApproval(false)}>拒绝</Button>
                      </Space>
                    </div>
                  </div>
                </div>
              )}
            </div>
            {activeTree && !streaming && pendingApprovals.length === 0 && canChat && nodeChain.length <= 1 && (
              <div className="ef-analysis-suggest">
                {[
                  '这几份报告的整体表现如何？',
                  '对比各报告的能效并画柱状图',
                  '画出功率-分数的关系图',
                  '哪些迭代参数的波动最大？',
                ].map((s) => (
                  <Button key={s} size="small" type="dashed" onClick={() => { setInput(s); }}>
                    {s}
                  </Button>
                ))}
              </div>
            )}
            <div className="ef-analysis-input">
              <Input.TextArea
                value={input}
                onChange={(e) => setInput(e.target.value)}
                placeholder={
                  !activeTree
                    ? '请先在左侧新建分析树'
                    : canChat
                      ? '让 AI 分析并画图，例如「对比这几份报告的能效并画柱状图」'
                      : '当前是历史节点，请先 Fork 新分支再继续'
                }
                autoSize={{ minRows: 1, maxRows: 4 }}
                onPressEnter={(e) => { if (!e.shiftKey) { e.preventDefault(); sendMessage(); } }}
                disabled={!activeTree || !canChat || streaming || pendingApprovals.length > 0}
              />
              {streaming ? (
                <Button
                  danger
                  onClick={() => {
                    if (activeTree && activeNodeId) analysisRuntime.abort.get(liveKeyOf(activeTree.id, activeNodeId))?.abort();
                  }}
                >
                  停止
                </Button>
              ) : canChat ? (
                <Button
                  type="primary"
                  icon={<SendOutlined />}
                  onClick={sendMessage}
                  disabled={!activeTree || pendingApprovals.length > 0}
                >
                  发送
                </Button>
              ) : (
                <Button
                  type="primary"
                  icon={<BranchesOutlined />}
                  disabled={!activeTree || !activeNodeId}
                  onClick={() => activeNodeId && void doFork(activeNodeId)}
                >
                  Fork 继续
                </Button>
              )}
            </div>
          </>
        )}
      </div>

      {/* 树级钉住指引 */}
      <Modal
        title="钉住指引（这棵树的研究守则）"
        open={guidanceOpen}
        onCancel={() => setGuidanceOpen(false)}
        okText="保存并生效"
        cancelText="取消"
        width={680}
        onOk={async () => {
          if (!activeTree) return;
          await treeStore.setGuidance(activeTree.id, guidanceText.trim());
          setGuidanceOpen(false);
          message.success('指引已保存，下次发消息起所有分支都遵守');
        }}
      >
        <Text type="secondary" style={{ display: 'block', marginBottom: 10, fontSize: 12 }}>
          这里写的研究目标/限制/目标机器/排除项，会**每轮都拼进模型最前面、永不因历史变长被截断**，
          这棵树的单分支与并行分支都会遵守。适合钉住「一开始说过、但长分支容易忘」的约束。
        </Text>
        <Input.TextArea
          value={guidanceText}
          onChange={(e) => setGuidanceText(e.target.value)}
          placeholder={'例如：\n- 只追 Kunpeng920 多核 queued_spin_lock 写丢失/僵尸锁；\n- 排除用户态 UAF、rqstall 注入等干扰项；\n- 可写分析机 analysis-252，只读存档机 vmcore-195；\n- 结论必须有实测数据+分位+表格+证据文件。'}
          autoSize={{ minRows: 6, maxRows: 16 }}
          maxLength={4000}
          showCount
        />
      </Modal>

      {/* 重命名分析树 */}
      <Modal
        title="重命名分析树"
        open={Boolean(renameTreeId)}
        onCancel={() => setRenameTreeId(null)}
        okText="保存"
        cancelText="取消"
        okButtonProps={{ disabled: !renameTreeText.trim() }}
        onOk={async () => {
          if (renameTreeId) await doRenameTree(renameTreeId, renameTreeText);
          setRenameTreeId(null);
        }}
      >
        <Input
          value={renameTreeText}
          maxLength={60}
          showCount
          autoFocus
          onChange={(e) => setRenameTreeText(e.target.value)}
        />
      </Modal>

      {/* 追加报告数据到当前节点 */}
      <Modal
        title="把报告数据加入当前节点"
        open={addReportOpen}
        onCancel={() => setAddReportOpen(false)}
        onOk={addReportsToNode}
        okText="追加到工作目录"
        confirmLoading={adding}
        okButtonProps={{ disabled: !addReportKeys.length }}
        width={680}
      >
        <Text type="secondary" style={{ display: 'block', marginBottom: 10, fontSize: 12 }}>
          报告会被转换成 CSV / JSON 写入当前节点的工作目录，AI 之后就能直接读取分析。当前节点已有的报告会自动跳过（不同分支各自保留一份）。
        </Text>
        <Select
          mode="multiple"
          style={{ width: '100%', marginBottom: 12 }}
          placeholder="搜索并选择要追加的报告"
          value={addReportKeys}
          onChange={setAddReportKeys}
          optionFilterProp="label"
          options={reports.map((r) => ({
            value: r.id,
            label: `${r.name}（${reportCount(r)} 轮）${activeTree?.reportIds.includes(r.id) ? ' · 已在树中' : ''}`,
          }))}
          maxTagCount={4}
        />
      </Modal>
    </div>
  );
}
