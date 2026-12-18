/** 请求级工作区作用域
 *
 * AI 的文件/命令工具原本固定访问全局沙箱 `.data/ai-workspace`。
 * 数据分析页要求「每棵分析树 / 每个会话有自己的工作目录」，因此需要在一次
 * Agent 运行期间把工作区根临时切换到该会话的目录。
 *
 * 用 AsyncLocalStorage 做**请求级隔离**：并发请求各自看到自己的根，
 * 不会互相串目录（进程级全局变量做不到这点）。
 *
 * 研究场景下 AI 会自己分叉分支，并希望「接下来的工具调用都落在新分支目录」，
 * 因此作用域存的是可变对象：`setRequestWorkspaceRoot` 就地改根，
 * 后续每次读取都拿到新值（仍是本请求私有，不影响其他请求）。
 */
import { AsyncLocalStorage } from 'async_hooks';

const storage = new AsyncLocalStorage<{ root: string }>();

/** 在指定工作区根下执行 fn（异步流式处理期间一直生效） */
export function runWithWorkspaceRoot<T>(root: string, fn: () => T): T {
  return storage.run({ root }, fn);
}

/** 当前请求绑定的工作区根；没有则返回 undefined（退回全局默认） */
export function getRequestWorkspaceRoot(): string | undefined {
  return storage.getStore()?.root;
}

/** 在当前请求内切换工作区根（如 AI 分叉后转入新分支目录）
 *
 * 返回 false 表示当前不在请求作用域内（全局助手），无法切换。
 */
export function setRequestWorkspaceRoot(root: string): boolean {
  const store = storage.getStore();
  if (!store) return false;
  store.root = root;
  return true;
}
