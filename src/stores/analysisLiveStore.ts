/** 数据分析页的运行态（流式进行中）
 *
 * 为什么放在组件外：
 * 页面切换时 `PageTransition` 会给页面整树重挂载，组件内的 useState 全部丢失。
 * 但后台的 fetch 流并不会中断，于是「切走再切回来」就看不到正在运行的对话了。
 * 把运行态提升到模块级 store，重挂载后能原样恢复（包括待确认操作）。
 *
 * 注意：abort 控制器与续跑上下文（含 Map）不适合放进 zustand，单独放在
 * `analysisRuntime` 的普通对象里，同样跨挂载保留。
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

interface AnalysisLiveState {
  /** 当前运行的是哪棵树（null = 没在跑） */
  treeId: string | null;
  /** 本轮挂在该树的哪个节点下（用于切回时定位分支） */
  nodeId: string | null;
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

  /** 开始一轮运行（重置实时字段并启动计时） */
  start: (treeId: string, nodeId?: string) => void;
  /** 收到任何事件：刷新活动时间 */
  touch: () => void;
  setText: (text: string) => void;
  appendText: (text: string) => void;
  appendReasoning: (text: string) => void;
  setCanvas: (blocks: AnalysisCanvasBlock[]) => void;
  setSteps: (steps: AnalysisStep[]) => void;
  /** 运行结束：清空实时字段、停止计时 */
  finish: () => void;
  setError: (msg: string) => void;
  /** 暂停等待用户确认 */
  setPending: (approvals: ApprovalLite[], text: string) => void;
  clearPending: () => void;
}

let ticker: number | null = null;

function stopTicker() {
  if (ticker !== null) {
    window.clearInterval(ticker);
    ticker = null;
  }
}

export const useAnalysisLiveStore = create<AnalysisLiveState>((set, get) => ({
  treeId: null,
  nodeId: null,
  streaming: false,
  liveText: '',
  liveReasoning: '',
  liveCanvas: [],
  liveSteps: [],
  elapsedSec: 0,
  idleSec: 0,
  streamError: '',
  pendingApprovals: [],
  pendingText: '',
  startedAt: 0,
  lastEventAt: 0,

  start: (treeId, nodeId) => {
    stopTicker();
    const now = Date.now();
    set({
      treeId,
      nodeId: nodeId ?? null,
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
    });
    if (typeof window === 'undefined') return;
    ticker = window.setInterval(() => {
      const s = get();
      if (!s.streaming) {
        stopTicker();
        return;
      }
      set({
        elapsedSec: Math.floor((Date.now() - s.startedAt) / 1000),
        idleSec: Math.floor((Date.now() - s.lastEventAt) / 1000),
      });
    }, 1000);
  },

  touch: () => set({ lastEventAt: Date.now() }),
  setText: (text) => set({ liveText: text }),
  appendText: (text) => set((s) => ({ liveText: s.liveText + text })),
  appendReasoning: (text) => set((s) => ({ liveReasoning: s.liveReasoning + text })),
  setCanvas: (blocks) => set({ liveCanvas: blocks }),
  setSteps: (steps) => set({ liveSteps: steps }),

  finish: () => {
    stopTicker();
    set({
      streaming: false,
      liveText: '',
      liveReasoning: '',
      liveCanvas: [],
      liveSteps: [],
      elapsedSec: 0,
      idleSec: 0,
    });
  },

  setError: (msg) => {
    stopTicker();
    set({ streaming: false, streamError: msg, liveText: '', liveReasoning: '', liveCanvas: [], liveSteps: [] });
  },

  setPending: (approvals, text) => {
    stopTicker();
    set({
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
  },

  clearPending: () => set({ pendingApprovals: [], pendingText: '' }),
}));

/** 跨挂载保留的非响应式运行资源 */
export const analysisRuntime: {
  abort: AbortController | null;
  /** 暂停等待确认时的续跑上下文；类型由页面侧定义，这里只做占位 */
  pendingCtx: unknown;
} = {
  abort: null,
  pendingCtx: null,
};
