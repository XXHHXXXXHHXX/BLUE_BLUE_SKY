/**
 * 寻优目标组合单测（node:test，零依赖）
 *
 * 覆盖：纯分数模式、加权模式的量纲/方向/权重、缺失项跳过、
 * 全部缺失返回 null、明细转映射。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { computeObjective, breakdownToValues } from '../src/utils/optimizationObjective.ts';

const weighted = (terms) => ({ mode: 'weighted', terms });

test('未配置或纯分数模式直接用分数', () => {
  assert.deepEqual(computeObjective({ score: 500, monitorAverages: {} }, undefined), {
    value: 500,
    breakdown: [{ label: '用例分数', source: 'score', raw: 500, contribution: 500 }],
  });
  const cfg = { mode: 'score', terms: [{ source: 'monitor', label: 'x', weight: 1, direction: 'max' }] };
  assert.equal(computeObjective({ score: 300, monitorAverages: {} }, cfg).value, 300);
});

test('纯分数模式下非法分数返回 null', () => {
  assert.equal(computeObjective({ score: 0, monitorAverages: {} }, undefined), null);
  assert.equal(computeObjective({ score: -1, monitorAverages: {} }, undefined), null);
  assert.equal(computeObjective({ score: NaN, monitorAverages: {} }, undefined), null);
});

test('加权模式：分数与监控项按权重方向合成', () => {
  const cfg = weighted([
    { source: 'score', label: '性能', weight: 1, direction: 'max', scale: 100 },
    { source: 'monitor', monitorKey: 'pwr', label: '功耗', weight: 1, direction: 'min', scale: 100 },
  ]);
  const r = computeObjective({ score: 500, monitorAverages: { pwr: 120 } }, cfg);
  // 500/100 - 120/100 = 3.8
  assert.ok(Math.abs(r.value - 3.8) < 1e-9);
  assert.deepEqual(r.breakdown.map((b) => b.label), ['性能', '功耗']);
  assert.ok(Math.abs(r.breakdown[1].contribution + 1.2) < 1e-9);
});

test('缺失的监控项被跳过，不参与合成', () => {
  const cfg = weighted([
    { source: 'monitor', monitorKey: 'missing', label: '缺失', weight: 1, direction: 'max' },
    { source: 'score', label: '性能', weight: 2, direction: 'max' },
  ]);
  const r = computeObjective({ score: 10, monitorAverages: {} }, cfg);
  assert.equal(r.value, 20);
  assert.equal(r.breakdown.length, 1);
});

test('全部项缺失返回 null', () => {
  const cfg = weighted([
    { source: 'monitor', monitorKey: 'a', label: 'a', weight: 1, direction: 'max' },
  ]);
  assert.equal(computeObjective({ score: 10, monitorAverages: {} }, cfg), null);
});

test('terms 为空时回退到纯分数语义', () => {
  const r = computeObjective({ score: 7, monitorAverages: {} }, { mode: 'weighted', terms: [] });
  assert.equal(r.value, 7);
});

test('scale 非法（0/NaN）时按 1 处理', () => {
  const cfg = weighted([
    { source: 'monitor', monitorKey: 'v', label: 'v', weight: 1, direction: 'max', scale: 0 },
  ]);
  assert.equal(computeObjective({ score: 0, monitorAverages: { v: 42 } }, cfg).value, 42);
});

test('非有限监控值被跳过', () => {
  const cfg = weighted([
    { source: 'monitor', monitorKey: 'v', label: 'v', weight: 1, direction: 'max' },
  ]);
  assert.equal(computeObjective({ score: 0, monitorAverages: { v: Infinity } }, cfg), null);
});

test('breakdownToValues 输出标签到原始值的映射', () => {
  assert.deepEqual(
    breakdownToValues([
      { label: 'a', source: 'score', raw: 1, contribution: 1 },
      { label: 'b', source: 'monitor', raw: 2, contribution: -2 },
    ]),
    { a: 1, b: 2 },
  );
  assert.deepEqual(breakdownToValues([]), {});
});

test('多目标同时命中：分数 + 多个监控项', () => {
  const cfg = weighted([
    { source: 'score', label: '性能', weight: 2, direction: 'max' },
    { source: 'monitor', monitorKey: 'pwr', label: '功耗', weight: 1, direction: 'min', scale: 10 },
    { source: 'monitor', monitorKey: 'temp', label: '温度', weight: 0.5, direction: 'min', scale: 20 },
  ]);
  const r = computeObjective({ score: 10, monitorAverages: { pwr: 50, temp: 80 } }, cfg);
  // 20 - 5 - 2 = 13
  assert.equal(r.value, 13);
  assert.equal(r.breakdown.length, 3);
});
