/**
 * 采样点长表抽样（纯逻辑单测，零依赖）
 *
 * 覆盖：未超上限不抽样、超上限按比例、异常输入兜底、保留行判定。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { sampleStride, keepSampleRow } from '../src/utils/csvSampling.ts';

test('sampleStride：未超上限返回 1', () => {
  assert.equal(sampleStride(0, 200), 1);
  assert.equal(sampleStride(200, 200), 1);
  assert.equal(sampleStride(199, 200), 1);
});

test('sampleStride：超上限按比例放大步长', () => {
  assert.equal(sampleStride(400, 200), 2);
  assert.equal(sampleStride(1000, 200), 5);
  assert.equal(sampleStride(200001, 200000), 2);
});

test('sampleStride：异常输入兜底为 1（不能返回 0 导致除零/死循环）', () => {
  assert.equal(sampleStride(Number.NaN, 200), 1);
  assert.equal(sampleStride(-5, 200), 1);
  assert.equal(sampleStride(1000, 0), 1);
  assert.equal(sampleStride(1000, Number.NaN), 1);
});

test('keepSampleRow：stride=1 全保留，stride>1 每 stride 行保留一行', () => {
  assert.equal(keepSampleRow(0, 1), true);
  assert.equal(keepSampleRow(999, 1), true);
  assert.equal(keepSampleRow(3, 3), true);
  assert.equal(keepSampleRow(4, 3), false);
  assert.equal(keepSampleRow(0, 3), true);
});

test('抽样后的行数不超过上限（含向上取整的边界）', () => {
  const total = 10_057_816;
  const max = 200_000;
  const stride = sampleStride(total, max);
  let kept = 0;
  for (let i = 0; i < total; i += 1) if (keepSampleRow(i, stride)) kept += 1;
  assert.ok(kept <= max, `kept ${kept} > max ${max}`);
  assert.ok(kept > max * 0.9, `抽样保留过少: ${kept}`);
});
