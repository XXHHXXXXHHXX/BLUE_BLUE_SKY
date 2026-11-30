/**
 * BMC 会话管理 Store - 类似 Xshell 的会话持久化
 * 与拓扑完全解耦。会话以服务器端存储为准（所有用户共享），
 * localStorage 仅作为离线降级缓存。
 */
import { create } from 'zustand';
import type { BMCConfig } from '../types/topology';

const STORAGE_KEY = 'blue_sky_bmc_sessions_v1';

export interface BMCSession extends BMCConfig {
  id: string;
  name: string;
}

interface BMCSessionState {
  sessions: BMCSession[];
  activeSessionId: string | null;   // 当前在面板中选中编辑的会话
  connectedSessionId: string | null; // 已通过测试连接、可用于监控的会话

  // 初始化加载（从服务器拉取，失败时回退本地缓存）
  loadSessions: () => Promise<void>;

  // CRUD（写操作同步到服务器）
  addSession: (session: Omit<BMCSession, 'id'>) => string;
  updateSession: (id: string, updates: Partial<Omit<BMCSession, 'id'>>) => void;
  deleteSession: (id: string) => void;

  // 选中与连接
  setActiveSessionId: (id: string | null) => void;
  setConnectedSessionId: (id: string | null) => void;

  // 获取当前可用于监控的 BMC 配置
  getConnectedConfig: () => BMCConfig | null;

  // 测试连接（仅前端调用后端 API，结果由面板组件消费）
  testConnection: (config: BMCConfig) => Promise<{ success: boolean; message: string }>;
}

function loadFromStorage(): BMCSession[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch {
    // ignore
  }
  return [];
}

function saveToStorage(sessions: BMCSession[]) {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(sessions));
  } catch {
    // ignore
  }
}

/** 从服务器拉取会话；失败返回 null（调用方回退本地缓存） */
async function fetchSessionsFromServer(): Promise<BMCSession[] | null> {
  try {
    const res = await fetch('/api/test/sessions?kind=bmc');
    if (!res.ok) return null;
    const data = await res.json();
    if (!data.success || !Array.isArray(data.sessions)) return null;
    return data.sessions as BMCSession[];
  } catch {
    return null;
  }
}

/** 把单条会话写入服务器（失败静默，本地已有副本） */
function pushSessionToServer(session: BMCSession): void {
  void fetch('/api/test/sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: 'bmc', session }),
  }).catch(() => { /* ignore */ });
}

/** 从服务器删除会话 */
function deleteSessionOnServer(id: string): void {
  void fetch(`/api/test/sessions?kind=bmc&id=${encodeURIComponent(id)}`, {
    method: 'DELETE',
  }).catch(() => { /* ignore */ });
}

export const useBMCSessionStore = create<BMCSessionState>((set, get) => ({
  sessions: [],
  activeSessionId: null,
  connectedSessionId: null,

  loadSessions: async () => {
    // 先展示本地缓存，避免等待网络时列表空白
    const cached = loadFromStorage();
    if (cached.length > 0) set({ sessions: cached });
    const remote = await fetchSessionsFromServer();
    if (remote) {
      set({ sessions: remote });
      saveToStorage(remote);
    }
  },

  addSession: (session) => {
    const id = `bmc-session-${Date.now()}`;
    const newSession: BMCSession = { id, ...session };
    const sessions = [...get().sessions, newSession];
    set({ sessions, activeSessionId: id });
    saveToStorage(sessions);
    pushSessionToServer(newSession);
    return id;
  },

  updateSession: (id, updates) => {
    const sessions = get().sessions.map((s) =>
      s.id === id ? { ...s, ...updates } : s
    );
    set({ sessions });
    saveToStorage(sessions);
    const updated = sessions.find((s) => s.id === id);
    if (updated) pushSessionToServer(updated);
  },

  deleteSession: (id) => {
    const sessions = get().sessions.filter((s) => s.id !== id);
    const nextActive = sessions.length > 0 ? sessions[0].id : null;
    const nextConnected = get().connectedSessionId === id ? null : get().connectedSessionId;
    set({
      sessions,
      activeSessionId: nextActive,
      connectedSessionId: nextConnected,
    });
    saveToStorage(sessions);
    deleteSessionOnServer(id);
  },

  setActiveSessionId: (id) => set({ activeSessionId: id }),

  setConnectedSessionId: (id) => set({ connectedSessionId: id }),

  getConnectedConfig: () => {
    const { sessions, connectedSessionId } = get();
    if (!connectedSessionId) return null;
    const session = sessions.find((s) => s.id === connectedSessionId);
    if (!session) return null;
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { id: _id, name: _name, ...config } = session;
    return config;
  },

  testConnection: async (config) => {
    try {
      const response = await fetch('/api/bmc/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ config }),
      });
      const result = await response.json();
      return {
        success: result.success,
        message: result.message || '测试连接完成',
      };
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        message: `测试连接失败: ${errMsg}`,
      };
    }
  },
}));

// 客户端初始化时自动加载（先从服务器拉取，失败回退本地缓存）
if (typeof window !== 'undefined') {
  void useBMCSessionStore.getState().loadSessions();
}
