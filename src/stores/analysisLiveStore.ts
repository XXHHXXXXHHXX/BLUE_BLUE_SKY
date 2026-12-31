/** 数据分析页的运行态（流式进行中）—— 按分支隔离，支持多条并行
 *
 * 为什么放在组件外：
 * 页面切换时 `PageTransition` 会给页面整树重挂载，组件内的 useState 全部丢失。
 * 但后台的 fetch 流并不会中断，于是「切走再切回来」就看不到正在运行的对话了。
 * 把运行态提升到模块级 store，重挂载后能原样恢复（包括待确认操作）。
 *
 * 为什么要按分支存：
 * 用户会在不同分支上并行提问。运行态必须是「每个分支一份」，否则 B 分支的
 * 提问会覆盖 A 分支的进度，或者把 A 的思考过程显示到 B 上。
 * 键 = `treeId::nodeId`（nodeId 是发起这次提问的末端节点）。
 *
 * 注意：abort 控制器与续跑上下文（含 Map）不适合放进 zustand，单独放在
 * `analysisRuntime` 的普通 Map 里，同样跨挂载保留。
 */
import { create } from 'zustand';
import type { AnalysisCanvasBlock, AnalysisStep } from '../types/analysisTree';

export interface ApprovalLite {
  approvalId: string;
  toolCallId: string;
  toolName?: string;
  input?: unknown;
  reason?: string;
}

/** 一条分支上的一次运行 */
export interface LiveRun {
  treeId: string;
  /** 发起这次提问的末端节点（分支标识的一部分） */
  nodeId: string;
  streaming: boolean;
  liveText: string;
  liveReasoning: string;
  liveCanvas: AnalysisCanvasBlock[];
  liveSteps: AnalysisStep[];
  elapsedSec: number;
  idleSec: number;
  streamError: string;
  pendingApprovals: ApprovalLite[];
  pendingText: string;
  startedAt: number;
  lastEventAt: number;
}

interface AnalysisLiveState {
  /** 分支键 → 运行态 */
  runs: Record<string, LiveRun>;

  start: (key: string, treeId: string, nodeId: string) => void;
  touch: (key: string) => void;
  setText: (key: string, text: string) => void;
  appendReasoning: (key: string, text: string) => void;
  setCanvas: (key: string, blocks: AnalysisCanvasBlock[]) => void;
  setSteps: (key: string, steps: AnalysisStep[]) => void;
  /** 运行结束：移除该分支的运行态 */
  finish: (key: string) => void;
  /** 清掉某棵树所有分支的运行态（停止自主研究时用，避免「本树N个分支并行研究中」标签残留） */
  clearTree: (treeId: string) => void;
  setError: (key: string, msg: string) => void;
  /** 暂停等待用户确认 */
  setPending: (key: string, approvals: ApprovalLite[], text: string) => void;
  clearPending: (key: string) => void;
}

/** 分支键：树 + 发起提问的节点 */
export function liveKeyOf(treeId: string, nodeId: string): string {
  return `${treeId}::${nodeId}`;
}

let ticker: number | null = null;

function stopTicker() {
  if (ticker !== null) {
    window.clearInterval(ticker);
    ticker = null;
  }
}

function patchRun(
  runs: Record<string, LiveRun>,
  key: string,
  patch: Partial<LiveRun>,
): Record<string, LiveRun> {
  const cur = runs[key];
  if (!cur) return runs;
  return { ...runs, [key]: { ...cur, ...patch } };
}

/** 每秒推进所有运行中的分支的计时 */
function ensureTicker(get: () => AnalysisLiveState, set: (p: Partial<AnalysisLiveState>) => void) {
  if (ticker !== null || typeof window === 'undefined') return;
  ticker = window.setInterval(() => {
    const runs = get().runs;
    const streamingKeys = Object.keys(runs).filter((k) => runs[k].streaming);
    if (streamingKeys.length === 0) {
      stopTicker();
      return;
    }
    const now = Date.now();
    let next = runs;
    for (const k of streamingKeys) {
      next = patchRun(next, k, {
        elapsedSec: Math.floor((now - runs[k].startedAt) / 1000),
        idleSec: Math.floor((now - runs[k].lastEventAt) / 1000),
      });
    }
    set({ runs: next });
  }, 1000);
}

export const useAnalysisLiveStore = create<AnalysisLiveState>((set, get) => ({
  runs: {},

  start: (key, treeId, nodeId) => {
    const now = Date.now();
    set({
      runs: {
        ...get().runs,
        [key]: {
          treeId,
          nodeId,
          streaming: true,
          liveText: '',
          liveReasoning: '',
          liveCanvas: [],
          liveSteps: [],
          elapsedSec: 0,
          idleSec: 0,
          streamError: '',
          pendingApprovals: [],
          pendingText: '',
          startedAt: now,
          lastEventAt: now,
        },
      },
    });
    ensureTicker(get, set);
  },

  touch: (key) => set((s) => ({ runs: patchRun(s.runs, key, { lastEventAt: Date.now() }) })),
  setText: (key, text) => set((s) => ({ runs: patchRun(s.runs, key, { liveText: text }) })),
  appendReasoning: (key, text) =>
    set((s) => ({ runs: patchRun(s.runs, key, { liveReasoning: (s.runs[key]?.liveReasoning || '') + text }) })),
  setCanvas: (key, blocks) => set((s) => ({ runs: patchRun(s.runs, key, { liveCanvas: blocks }) })),
  setSteps: (key, steps) => set((s) => ({ runs: patchRun(s.runs, key, { liveSteps: steps }) })),

  clearTree: (treeId) => {
    const runs = get().runs;
    const rest = Object.fromEntries(Object.entries(runs).filter(([, r]) => r.treeId !== treeId));
    if (Object.keys(rest).length === Object.keys(runs).length) return;
    set({ runs: rest });
    if (!Object.values(rest).some((r) => r.streaming)) stopTicker();
  },

  finish: (key) => {
    const { [key]: _removed, ...rest } = get().runs;
    set({ runs: rest });
    if (!Object.values(rest).some((r) => r.streaming)) stopTicker();
  },

  setError: (key, msg) => {
    const runs = patchRun(get().runs, key, {
      streaming: false,
      streamError: msg,
      liveText: '',
      liveReasoning: '',
      liveCanvas: [],
      liveSteps: [],
      elapsedSec: 0,
      idleSec: 0,
    });
    set({ runs });
    if (!Object.values(runs).some((r) => r.streaming)) stopTicker();
  },

  setPending: (key, approvals, text) => {
    const runs = patchRun(get().runs, key, {
      streaming: false,
      pendingApprovals: approvals,
      pendingText: text,
      liveText: '',
      liveReasoning: '',
      liveCanvas: [],
      liveSteps: [],
      elapsedSec: 0,
      idleSec: 0,
    });
    set({ runs });
    if (!Object.values(runs).some((r) => r.streaming)) stopTicker();
  },

  clearPending: (key) => set((s) => ({ runs: patchRun(s.runs, key, { pendingApprovals: [], pendingText: '' }) })),
}));

/** 跨挂载保留的非响应式运行资源（按分支键隔离，支持并行） */
export const analysisRuntime: {
  /** 分支键 → 该次请求的取消控制器 */
  abort: Map<string, AbortController>;
  /** 分支键 → 暂停等待确认时的续跑上下文（类型由页面侧定义） */
  pendingCtx: Map<string, unknown>;
} = {
  abort: new Map(),
  pendingCtx: new Map(),
};
