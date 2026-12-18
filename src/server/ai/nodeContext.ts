/** 请求级「当前分析节点」作用域
 *
 * 一次 Agent 运行期间，AI 可能自己从当前节点分叉出新分支。
 * 后续的 saveJobResultToBranch / addReportsToBranch 等工具必须知道
 * 「现在研究的是哪个节点」——否则会把实验数据写回分叉前的旧节点。
 *
 * 与 workspaceContext 一样用 AsyncLocalStorage 做请求级隔离，
 * 作用域内可切换（fork/merge 后就地改成新节点）。
 */
import { AsyncLocalStorage } from 'async_hooks';

const storage = new AsyncLocalStorage<{ nodeId?: string }>();

/** 在指定节点作用域下执行 fn（异步流式处理期间一直生效） */
export function runWithCurrentNode<T>(nodeId: string | undefined, fn: () => T): T {
  return storage.run({ nodeId }, fn);
}

/** 当前请求绑定的节点；没有则返回 undefined */
export function getCurrentNodeId(): string | undefined {
  return storage.getStore()?.nodeId;
}

/** 在当前请求内切换当前节点（AI 分叉/合并后）
 *
 * 返回 false 表示不在请求作用域内（无法切换）。
 */
export function setCurrentNodeId(nodeId: string): boolean {
  const store = storage.getStore();
  if (!store) return false;
  store.nodeId = nodeId;
  return true;
}
