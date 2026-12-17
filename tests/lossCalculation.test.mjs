/**
 * 链路损耗计算单测（node:test，零依赖）
 *
 * 前后端共用同一套损耗逻辑（监控与设计画布），这里锁住关键规则：
 * - 电源类作为上游用输出功率、作为下游用输入功率
 * - 一对多：源输出 ≥ 下游之和时按目标功率比例分摊总损耗
 * - 下游之和 ≥ 源输出时不整体置零，逐链路回退（历史 bug 的回归保护）
 * - 聚合器节点相连的边不单独算损耗
 * - 关闭损耗 / 控制边 / 传感器边不参与
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getNodeSourcePower,
  getNodeTargetPower,
  getNodeLossFieldAnnotation,
  calculateEdgeLosses,
  calculateAggregatorStats,
} from '../src/services/lossCalculation.ts';

const node = (id, nodeType, data) => ({ id, data: { nodeType, ...data } });
const edge = (source, target, data, type) => ({
  id: `${source}->${target}`,
  source,
  target,
  ...(type ? { type } : {}),
  data: data || {},
});
const lossOf = (edges, id) => edges.find((e) => e.id === id).data.loss;

test('getNodeLossFieldAnnotation：已知类型返回源/目标字段，未知返回 null', () => {
  assert.deepEqual(getNodeLossFieldAnnotation('psu').source, { key: 'outputPower', label: 'PSU输出功率' });
  assert.equal(getNodeLossFieldAnnotation('view'), null);
  assert.equal(getNodeLossFieldAnnotation(null), null);
});

test('电源类：上游取输出功率，下游取输入功率', () => {
  const psu = node('p', 'psu', { sourceData: { inputPower: 100, outputPower: 90 } });
  assert.equal(getNodeSourcePower(psu), 90);
  assert.equal(getNodeTargetPower(psu), 100);
});

test('负载类：源与目标都取 power', () => {
  const cpu = node('c', 'cpu', { cpuData: { power: 50 } });
  assert.equal(getNodeSourcePower(cpu), 50);
  assert.equal(getNodeTargetPower(cpu), 50);
});

test('custom：取 displayMetrics.power', () => {
  const c = node('x', 'custom', { displayMetrics: { power: 7 } });
  assert.equal(getNodeSourcePower(c), 7);
  assert.equal(getNodeTargetPower(c), 7);
});

test('缺失功率数据返回 null', () => {
  assert.equal(getNodeSourcePower(node('e', 'psu', {})), null);
  assert.equal(getNodeSourcePower(node('e', 'cpu', {})), null);
});

test('一对一：损耗 = 源输出 − 目标输入', () => {
  const nodes = [
    node('psu', 'psu', { sourceData: { outputPower: 100 } }),
    node('cpu', 'cpu', { cpuData: { power: 80 } }),
  ];
  const out = calculateEdgeLosses(nodes, [edge('psu', 'cpu')]);
  assert.equal(lossOf(out, 'psu->cpu'), 20);
});

test('一对一：目标功率大于源输出时夹到 0（不出现负损耗）', () => {
  const nodes = [
    node('psu', 'psu', { sourceData: { outputPower: 80 } }),
    node('cpu', 'cpu', { cpuData: { power: 100 } }),
  ];
  const out = calculateEdgeLosses(nodes, [edge('psu', 'cpu')]);
  assert.equal(lossOf(out, 'psu->cpu'), 0);
});

test('一对多：源输出大于下游之和时按目标功率比例分摊', () => {
  const nodes = [
    node('psu', 'psu', { sourceData: { outputPower: 100 } }),
    node('cpu1', 'cpu', { cpuData: { power: 30 } }),
    node('cpu2', 'cpu', { cpuData: { power: 10 } }),
  ];
  // 总损耗 = 100 - 40 = 60；cpu1 占 30/40 → 45；cpu2 占 10/40 → 15
  const out = calculateEdgeLosses(nodes, [
    edge('psu', 'cpu1'),
    edge('psu', 'cpu2'),
  ]);
  assert.equal(lossOf(out, 'psu->cpu1'), 45);
  assert.equal(lossOf(out, 'psu->cpu2'), 15);
});

test('一对多：下游之和 ≥ 源输出时逐链路回退相减，不整体置零', () => {
  const nodes = [
    node('psu', 'psu', { sourceData: { outputPower: 100 } }),
    node('cpu1', 'cpu', { cpuData: { power: 60 } }),
    node('cpu2', 'cpu', { cpuData: { power: 60 } }),
  ];
  const out = calculateEdgeLosses(nodes, [
    edge('psu', 'cpu1'),
    edge('psu', 'cpu2'),
  ]);
  assert.equal(lossOf(out, 'psu->cpu1'), 40);
  assert.equal(lossOf(out, 'psu->cpu2'), 40);
});

test('聚合器相连的边不单独计算损耗（标记 _aggregatedLoss）', () => {
  const nodes = [
    node('psu', 'psu', { sourceData: { outputPower: 100 } }),
    node('agg', 'aggregator', {}),
    node('cpu', 'cpu', { cpuData: { power: 50 } }),
  ];
  const out = calculateEdgeLosses(nodes, [
    edge('psu', 'agg'),
    edge('agg', 'cpu'),
  ]);
  for (const e of out) {
    assert.equal(e.data.loss, 0);
    assert.equal(e.data._aggregatedLoss, true);
  }
});

test('关闭损耗的边清零', () => {
  const nodes = [
    node('psu', 'psu', { sourceData: { outputPower: 100 } }),
    node('cpu', 'cpu', { cpuData: { power: 50 } }),
  ];
  const out = calculateEdgeLosses(nodes, [edge('psu', 'cpu', { lossEnabled: false })]);
  assert.equal(out[0].data.loss, 0);
});

test('控制边 / 传感器边原样返回', () => {
  const nodes = [node('a', 'psu', { sourceData: { outputPower: 100 } }), node('b', 'cpu', { cpuData: { power: 1 } })];
  const control = calculateEdgeLosses(nodes, [edge('a', 'b', {}, 'controlEdge')]);
  assert.equal(control[0].data.loss, undefined);
  const sensor = calculateEdgeLosses(nodes, [edge('a', 'b', {}, 'sensorEdge')]);
  assert.equal(sensor[0].data.loss, undefined);
});

test('_reversed 边交换源与目标计算', () => {
  const nodes = [
    node('psu', 'psu', { sourceData: { outputPower: 100, inputPower: 100 } }),
    node('cpu', 'cpu', { cpuData: { power: 80 } }),
  ];
  // 边方向 psu->cpu 但 _reversed：实际 source=cpu(80) target=psu 输入(100) → 夹 0
  const out = calculateEdgeLosses(nodes, [edge('psu', 'cpu', { _reversed: true })]);
  assert.equal(out[0].data.loss, 0);
  assert.equal(out[0].data.lossPercent, 0);
  // 反向再验证：psu 输入 60 时反向损耗 = 80 - 60 = 20
  const out2 = calculateEdgeLosses(
    [node('psu2', 'psu', { sourceData: { inputPower: 60 } }), node('cpu2', 'cpu', { cpuData: { power: 80 } })],
    [edge('psu2', 'cpu2', { _reversed: true })],
  );
  assert.equal(out2[0].data.loss, 20);
});

test('缺失功率数据的边保持原值（不写入 loss）', () => {
  const out = calculateEdgeLosses(
    [node('psu', 'psu', {}), node('cpu', 'cpu', { cpuData: { power: 50 } })],
    [edge('psu', 'cpu')],
  );
  assert.equal(out[0].data.loss, undefined);
});

test('calculateAggregatorStats：上下游都有连线才算整体损耗', () => {
  const nodes = [
    node('psu1', 'psu', { sourceData: { outputPower: 60 } }),
    node('psu2', 'psu', { sourceData: { outputPower: 40 } }),
    node('agg', 'aggregator', {}),
    node('cpu', 'cpu', { cpuData: { power: 70 } }),
  ];
  const stats = calculateAggregatorStats(nodes, [
    edge('psu1', 'agg'),
    edge('psu2', 'agg'),
    edge('agg', 'cpu'),
  ]).get('agg');
  assert.equal(stats.upstreamPower, 100);
  assert.equal(stats.downstreamPower, 70);
  assert.equal(stats.loss, 30);
  assert.equal(stats.lossPercent, 30);
  assert.equal(stats.upstreamCount, 2);
  assert.equal(stats.downstreamCount, 1);
});

test('calculateAggregatorStats：只有上游没有下游时损耗为 0', () => {
  const nodes = [
    node('psu', 'psu', { sourceData: { outputPower: 100 } }),
    node('agg', 'aggregator', {}),
  ];
  const stats = calculateAggregatorStats(nodes, [edge('psu', 'agg')]).get('agg');
  assert.equal(stats.loss, 0);
  assert.equal(stats.lossPercent, 0);
});

test('calculateAggregatorStats：无聚合器返回空 Map', () => {
  const stats = calculateAggregatorStats(
    [node('a', 'psu', {}), node('b', 'cpu', {})],
    [edge('a', 'b')],
  );
  assert.equal(stats.size, 0);
});
