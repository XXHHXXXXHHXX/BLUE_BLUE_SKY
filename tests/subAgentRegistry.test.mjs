/** 子 Agent 注册表单测（node:test，零依赖）：验证角色工具解析与禁用工具剔除 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { AGENT_REGISTRY, resolveRoleTools, describeRegistry } from '../src/server/ai/subAgentRegistry.ts';

// 伪造一份「全量 analysis 工具」，含客户端工具与禁用工具，验证会被剔除
const fakeSpecs = [
  { name: 'readFile', description: '', inputSchema: {} },
  { name: 'runShell', description: '', inputSchema: {} },
  { name: 'analyzeGroups', description: '', inputSchema: {} },
  { name: 'renderChart', description: '', inputSchema: {} }, // 客户端，应剔除
  { name: 'spawnSubAgent', description: '', inputSchema: {} }, // 递归，应剔除
  { name: 'webSearch', description: '', inputSchema: {} },
];

test('注册表含 3 个角色，每个都有 label/bestFor/tools', () => {
  const roles = Object.keys(AGENT_REGISTRY);
  assert.ok(roles.length >= 3);
  for (const r of Object.values(AGENT_REGISTRY)) {
    assert.ok(r.label && r.bestFor && Array.isArray(r.tools) && r.systemFragment);
  }
  const desc = describeRegistry();
  assert.equal(desc.length, roles.length);
});

test('resolveRoleTools：data_analyst 只拿到数据/分析类工具，剔除画布与递归', () => {
  const tools = resolveRoleTools('data_analyst', fakeSpecs).map((t) => t.name);
  assert.ok(tools.includes('analyzeGroups'));
  assert.ok(tools.includes('readFile'));
  assert.ok(!tools.includes('renderChart'), '客户端工具必须剔除');
  assert.ok(!tools.includes('spawnSubAgent'), '子 Agent 不能再 spawn');
  assert.ok(!tools.includes('webSearch'), 'data_analyst 未声明检索工具');
});

test('resolveRoleTools：code_runner 能执行 shell 但不画图', () => {
  const tools = resolveRoleTools('code_runner', fakeSpecs).map((t) => t.name);
  assert.ok(tools.includes('runShell'));
  assert.ok(!tools.includes('renderChart'));
});

test('resolveRoleTools：search_agent 拿到检索工具、无 shell', () => {
  const tools = resolveRoleTools('search_agent', fakeSpecs).map((t) => t.name);
  assert.ok(tools.includes('webSearch'));
  assert.ok(!tools.includes('runShell'));
});

test('resolveRoleTools：未知角色返回空', () => {
  assert.deepEqual(resolveRoleTools('nope', fakeSpecs), []);
});
