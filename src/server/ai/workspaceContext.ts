/** 请求级工作区作用域
 *
 * AI 的文件/命令工具原本固定访问全局沙箱 `.data/ai-workspace`。
 * 数据分析页要求「每棵分析树 / 每个会话有自己的工作目录」，因此需要在一次
 * Agent 运行期间把工作区根临时切换到该会话的目录。
 *
 * 用 AsyncLocalStorage 做**请求级隔离**：并发请求各自看到自己的根，
 * 不会互相串目录（进程级全局变量做不到这点）。
 */
import { AsyncLocalStorage } from 'async_hooks';

const storage = new AsyncLocalStorage<string>();

/** 在指定工作区根下执行 fn（异步流式处理期间一直生效） */
export function runWithWorkspaceRoot<T>(root: string, fn: () => T): T {
  return storage.run(root, fn);
}

/** 当前请求绑定的工作区根；没有则返回 undefined（退回全局默认） */
export function getRequestWorkspaceRoot(): string | undefined {
  return storage.getStore();
}
