/** BMC / SSH 会话服务端存储
 *
 * 会话原先存在浏览器 localStorage，换浏览器或多人共用时看不到彼此的会话。
 * 改为服务器端统一保存（所有用户共享），本地缓存仅作为离线降级。
 */
import fs from 'fs';
import path from 'path';

const DATA_DIR = path.join(process.cwd(), '.data');
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');

export interface StoredBMCSession {
  id: string;
  name: string;
  ip: string;
  username: string;
  password: string;
  port?: number;
  protocol?: 'ssh';
  enabled: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface StoredSSHSession {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  /** 已加密（Base64）的密码，与前端存储格式一致 */
  passwordEncrypted: string;
  description?: string;
  createdAt: string;
  updatedAt: string;
  lastUsedAt?: string;
  useCount: number;
}

export type SessionKind = 'bmc' | 'ssh';

interface SessionFile {
  bmc: StoredBMCSession[];
  ssh: StoredSSHSession[];
}

function ensureDir(): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

export function loadSessions(): SessionFile {
  ensureDir();
  if (!fs.existsSync(SESSIONS_FILE)) return { bmc: [], ssh: [] };
  try {
    const raw = fs.readFileSync(SESSIONS_FILE, 'utf-8');
    if (!raw.trim()) return { bmc: [], ssh: [] };
    const parsed = JSON.parse(raw) as Partial<SessionFile>;
    return {
      bmc: Array.isArray(parsed.bmc) ? parsed.bmc : [],
      ssh: Array.isArray(parsed.ssh) ? parsed.ssh : [],
    };
  } catch (err) {
    console.error('[SessionStore] 读取会话失败:', err);
    return { bmc: [], ssh: [] };
  }
}

function saveSessions(data: SessionFile): void {
  ensureDir();
  const tmp = `${SESSIONS_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, SESSIONS_FILE);
}

function isKind(value: unknown): value is SessionKind {
  return value === 'bmc' || value === 'ssh';
}

/** 新增或更新一条会话（按 id 覆盖） */
export function upsertSession(
  kind: SessionKind,
  session: Record<string, unknown>,
): { success: boolean; message?: string; session?: unknown } {
  if (!isKind(kind)) return { success: false, message: '无效的会话类型' };
  const id = typeof session?.id === 'string' ? session.id : '';
  if (!id) return { success: false, message: '缺少会话 ID' };

  const data = loadSessions();
  const now = new Date().toISOString();
  const list = data[kind] as unknown as Array<Record<string, unknown>>;
  const idx = list.findIndex((s) => s.id === id);
  const record = {
    ...session,
    id,
    createdAt: (idx >= 0 ? (list[idx].createdAt as string) : undefined) || now,
    updatedAt: now,
  };
  if (idx >= 0) list[idx] = record;
  else list.push(record);
  saveSessions(data);
  return { success: true, session: record };
}

/** 删除一条会话 */
export function deleteSession(kind: SessionKind, id: string): boolean {
  if (!isKind(kind) || !id) return false;
  const data = loadSessions();
  const list = data[kind] as Array<{ id: string }>;
  const next = list.filter((s) => s.id !== id);
  if (next.length === list.length) return false;
  (data as unknown as Record<string, unknown[]>)[kind] = next;
  saveSessions(data);
  return true;
}
