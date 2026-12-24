/**
 * 运行级工具上下文单测（node:test，零依赖）
 *
 * 规则：一次请求内的所有工具（pi 工具循环 + 审批续跑的服务端执行）必须共用
 * **同一个**上下文对象——AI 分叉后改 nodeId，后续写操作要跟着落到新分支。
 * 这里只校验构造语义（context.ts 依赖运行时包，不适合在单测里加载）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createToolContext } from '../src/server/ai/pluginTypes.ts';

test('createToolContext 只复制已知字段', () => {
  const ctx = createToolContext({ clientId: 'c1', treeId: 't1', nodeId: 'n1', baseUrl: 'http://h:5555', extra: 'x' });
  assert.deepEqual(ctx, { clientId: 'c1', treeId: 't1', nodeId: 'n1', baseUrl: 'http://h:5555' });
});

test('createToolContext 缺省字段为 undefined', () => {
  const ctx = createToolContext({});
  assert.equal(ctx.clientId, undefined);
  assert.equal(ctx.treeId, undefined);
  assert.equal(ctx.nodeId, undefined);
});

test('同一上下文对象可被就地改写（分叉后切到新节点）', () => {
  const ctx = createToolContext({ treeId: 't1', nodeId: 'root' });
  const shared = ctx;
  shared.nodeId = 'forked';
  assert.equal(ctx.nodeId, 'forked');
});
