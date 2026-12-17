/**
 * 配置模板拼接单测（node:test，零依赖）
 *
 * 关键约束：
 * - 拼接后所有 id 重新生成（避免跨模板同名覆盖）
 * - adjustmentCommands[i].paramId 必须重映射到新参数 id（旧数据缺失时按索引兜底）
 * - envVars 按 key 去重，后者覆盖前者并记录冲突
 * - 监控命令按完整签名去重
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeIterationConfigs,
  mergeMonitorConfigs,
  describeMerge,
} from '../src/utils/configTemplateMerge.ts';

const iterationConfig = (name, params, adj, extra = {}) => ({
  id: `cfg-${name}`,
  name,
  configType: 'iteration',
  iterationParams: params,
  adjustmentCommands: adj,
  ...extra,
});

const monitorConfig = (name, cmds, extra = {}) => ({
  id: `cfg-${name}`,
  name,
  configType: 'monitor',
  monitorCommands: cmds,
  ...extra,
});

test('mergeIterationConfigs：只拼 iteration 类型，忽略 monitor 模板', () => {
  const result = mergeIterationConfigs([
    iterationConfig('A', [{ id: 'p1', name: 'freq', mode: 'range', values: [] }], []),
    monitorConfig('M', [{ id: 'm1', command: 'cat x' }]),
  ]);
  assert.deepEqual(result.sources, ['A']);
  assert.equal(result.value.iterationParams.length, 1);
});

test('mergeIterationConfigs：重新生成 id，不同模板同名 id 不冲突', () => {
  const a = iterationConfig('A', [{ id: 'same', name: 'a', mode: 'range', values: [] }], []);
  const b = iterationConfig('B', [{ id: 'same', name: 'b', mode: 'custom', values: ['1', '2'] }], []);
  const { value } = mergeIterationConfigs([a, b]);
  assert.equal(value.iterationParams.length, 2);
  const [p1, p2] = value.iterationParams;
  assert.notEqual(p1.id, p2.id);
  assert.notEqual(p1.id, 'same');
  assert.equal(p1.mode, 'range');
  assert.equal(p2.mode, 'custom');
  assert.deepEqual(p2.values, ['1', '2']);
});

test('mergeIterationConfigs：paramId 重映射到新参数 id', () => {
  const a = iterationConfig(
    'A',
    [{ id: 'freq', name: '频率', mode: 'range', values: [] }],
    [{ id: 'adj1', command: 'set {freq}', paramId: 'freq', parameterName: '频率' }],
  );
  const { value } = mergeIterationConfigs([a]);
  const newParamId = value.iterationParams[0].id;
  assert.equal(value.adjustmentCommands[0].paramId, newParamId);
  assert.notEqual(value.adjustmentCommands[0].id, 'adj1');
});

test('mergeIterationConfigs：旧数据 paramId 缺失时按索引兜底', () => {
  const a = iterationConfig(
    'A',
    [
      { id: 'p0', name: 'x', mode: 'range', values: [] },
      { id: 'p1', name: 'y', mode: 'range', values: [] },
    ],
    [{ id: 'adj', command: 'set', parameterName: '' }],
  );
  const { value } = mergeIterationConfigs([a]);
  assert.equal(value.adjustmentCommands[0].paramId, value.iterationParams[0].id);
});

test('mergeIterationConfigs：paramId 指向其它模板时按索引映射（避免串模板）', () => {
  const a = iterationConfig('A', [{ id: 'pa', name: 'a', mode: 'range', values: [] }], []);
  const b = iterationConfig(
    'B',
    [{ id: 'pb', name: 'b', mode: 'range', values: [] }],
    [{ id: 'adj', command: 'set', paramId: 'pa' }], // 指向 A 的参数
  );
  const { value } = mergeIterationConfigs([a, b]);
  // B 的 adj 应按索引映射到 B 自己的新参数 id，而非 A 的
  assert.equal(value.adjustmentCommands[0].paramId, value.iterationParams[1].id);
});

test('mergeIterationConfigs：parameterName 回退到参数名', () => {
  const a = iterationConfig(
    'A',
    [{ id: 'p', name: '频率', mode: 'range', values: [] }],
    [{ id: 'adj', command: 'set' }],
  );
  assert.equal(mergeIterationConfigs([a]).value.adjustmentCommands[0].parameterName, '频率');
});

test('mergeEnvVars：按 key 去重，后者覆盖前者，冲突去重记录', () => {
  const a = iterationConfig('A', [], [], { envVars: [{ key: 'K', value: '1' }, { key: 'X', value: 'a' }] });
  const b = iterationConfig('B', [], [], { envVars: [{ key: 'K', value: '2' }, { key: 'K', value: '3' }] });
  const { value, envConflicts } = mergeIterationConfigs([a, b]);
  assert.deepEqual(value.envVars, [{ key: 'K', value: '3' }, { key: 'X', value: 'a' }]);
  assert.deepEqual(envConflicts, ['K']);
});

test('mergeEnvVars：空 key 被忽略，同值不记为冲突', () => {
  const a = iterationConfig('A', [], [], { envVars: [{ key: '', value: 'x' }, { key: 'K', value: '1' }, { key: 'K', value: '1' }] });
  const { value, envConflicts } = mergeIterationConfigs([a]);
  assert.deepEqual(value.envVars, [{ key: 'K', value: '1' }]);
  assert.deepEqual(envConflicts, []);
});

test('mergeIterationConfigs：logMonitorConfig / globalBmcSessionId 取最后一个显式配置', () => {
  const a = iterationConfig('A', [], [], { logMonitorConfig: { enabled: true }, globalBmcSessionId: 's1' });
  const b = iterationConfig('B', [], [], { globalBmcSessionId: 's2' });
  const { value } = mergeIterationConfigs([a, b]);
  assert.deepEqual(value.logMonitorConfig, { enabled: true });
  assert.equal(value.globalBmcSessionId, 's2');
});

test('mergeIterationConfigs：空数组返回空结构', () => {
  const { value, sources } = mergeIterationConfigs([]);
  assert.deepEqual(value.iterationParams, []);
  assert.deepEqual(value.adjustmentCommands, []);
  assert.deepEqual(value.envVars, []);
  assert.deepEqual(sources, []);
});

test('mergeMonitorConfigs：重新生成 id 并去重完全相同命令', () => {
  const a = monitorConfig('A', [
    { id: 'm1', target: 'host', command: 'cat /x' },
    { id: 'm2', target: 'host', command: 'cat /y' },
  ]);
  const b = monitorConfig('B', [
    { id: 'm1', target: 'host', command: 'cat /x' }, // 与 A 重复
    { id: 'm3', target: 'bmc', command: 'cat /x' }, // target 不同，保留
  ]);
  const { value, dedupedCommandCount } = mergeMonitorConfigs([a, b]);
  assert.equal(value.monitorCommands.length, 3);
  assert.equal(dedupedCommandCount, 1);
  assert.equal(new Set(value.monitorCommands.map((c) => c.id)).size, 3);
});

test('mergeMonitorConfigs：持续模式把启动/获取命令纳入去重签名', () => {
  const a = monitorConfig('A', [
    { id: 'm', target: 'host', command: '', continuous: true, startCommand: 'start1', fetchCommand: 'fetch1' },
  ]);
  const b = monitorConfig('B', [
    { id: 'm', target: 'host', command: '', continuous: true, startCommand: 'start2', fetchCommand: 'fetch1' },
  ]);
  const { value, dedupedCommandCount } = mergeMonitorConfigs([a, b]);
  assert.equal(value.monitorCommands.length, 2);
  assert.equal(dedupedCommandCount, 0);
});

test('mergeMonitorConfigs：命令内容 trim 后再比较', () => {
  const a = monitorConfig('A', [{ id: 'm', target: 'host', command: '  cat /x  ' }]);
  const b = monitorConfig('B', [{ id: 'm', target: 'host', command: 'cat /x' }]);
  assert.equal(mergeMonitorConfigs([a, b]).value.monitorCommands.length, 1);
});

test('mergeMonitorConfigs：envVars 与迭代模板一致地合并', () => {
  const a = monitorConfig('A', [], { envVars: [{ key: 'K', value: '1' }] });
  const b = monitorConfig('B', [], { envVars: [{ key: 'K', value: '2' }] });
  const { value, envConflicts } = mergeMonitorConfigs([a, b]);
  assert.deepEqual(value.envVars, [{ key: 'K', value: '2' }]);
  assert.deepEqual(envConflicts, ['K']);
});

test('describeMerge：迭代与监控两种摘要文案', () => {
  const iter = mergeIterationConfigs([
    iterationConfig('A', [{ id: 'p', name: 'n', mode: 'range', values: [] }], [{ id: 'a', command: 'c' }]),
  ]);
  const text = describeMerge(iter, 'iteration');
  assert.match(text, /已拼接 1 个模板/);
  assert.match(text, /1 个迭代参数/);
  assert.match(text, /1 条调整命令/);

  const mon = mergeMonitorConfigs([
    monitorConfig('A', [{ id: 'm', target: 'h', command: 'x' }]),
    monitorConfig('B', [{ id: 'm', target: 'h', command: 'x' }]),
  ]);
  const monText = describeMerge(mon, 'monitor');
  assert.match(monText, /1 条监控命令/);
  assert.match(monText, /去重 1 条重复命令/);
});

test('describeMerge：环境变量冲突附加提示', () => {
  const iter = mergeIterationConfigs([
    iterationConfig('A', [], [], { envVars: [{ key: 'K', value: '1' }] }),
    iterationConfig('B', [], [], { envVars: [{ key: 'K', value: '2' }] }),
  ]);
  assert.match(describeMerge(iter, 'iteration'), /环境变量覆盖：K/);
});
