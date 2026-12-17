/**
 * 贝叶斯核心纯函数单测（node:test，零依赖）
 *
 * 覆盖寻优最底层的两个不变量：
 * - quantize：建议点必须量化到合法档位（自定义列表 / 步长网格 / 边界夹取）
 * - repairConstraints：修复后必须满足 left <= right
 * 这两处错了会直接给目标机器下发非法参数。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeRng, quantize, repairConstraints } from '../src/utils/bayesCore.ts';

const spec = (over) => ({
  key: 'p', label: 'P', group: 'hardware', min: 0, max: 10, step: 1, default: 0, ...over,
});

test('makeRng：同一 seed 产出相同序列（可复现）', () => {
  const a = makeRng(42);
  const b = makeRng(42);
  const seqA = Array.from({ length: 5 }, () => a());
  const seqB = Array.from({ length: 5 }, () => b());
  assert.deepEqual(seqA, seqB);
});

test('makeRng：不同 seed 序列不同，值域 [0,1)', () => {
  const a = makeRng(1);
  const b = makeRng(2);
  assert.notEqual(a(), b());
  const r = makeRng(7);
  for (let i = 0; i < 100; i += 1) {
    const v = r();
    assert.ok(v >= 0 && v < 1);
  }
});

test('quantize：步长网格四舍五入到最近档', () => {
  const s = spec({ min: 0, max: 10, step: 2 });
  assert.equal(quantize(s, 3.1), 4);
  assert.equal(quantize(s, 2.9), 2);
  assert.equal(quantize(s, 0), 0);
  assert.equal(quantize(s, 10), 10);
});

test('quantize：超出取值范围时夹到 min/max', () => {
  const s = spec({ min: 1, max: 5, step: 1 });
  assert.equal(quantize(s, -100), 1);
  assert.equal(quantize(s, 100), 5);
});

test('quantize：自定义候选列表取最近候选', () => {
  const s = spec({ candidates: [0, 10, 100] });
  assert.equal(quantize(s, 49), 10);
  // 距 10 为 41、距 100 为 49：仍取更近的 10
  assert.equal(quantize(s, 51), 10);
  assert.equal(quantize(s, -5), 0);
  assert.equal(quantize(s, 1000), 100);
});

test('quantize：小数步长不产生浮点尾差', () => {
  const s = spec({ min: 0, max: 1, step: 0.1 });
  assert.ok(Math.abs(quantize(s, 0.34) - 0.3) < 1e-9);
});

test('repairConstraints：已满足的约束不改动', () => {
  const params = [spec({ key: 'a' }), spec({ key: 'b' })];
  const out = repairConstraints({ a: 2, b: 8 }, params, [
    { id: 'c', left: 'a', right: 'b', label: 'a<=b' },
  ]);
  assert.deepEqual(out.values, { a: 2, b: 8 });
  assert.deepEqual(out.repaired, []);
});

test('repairConstraints：违反时优先压低左侧', () => {
  const params = [spec({ key: 'a' }), spec({ key: 'b' })];
  const out = repairConstraints({ a: 8, b: 3 }, params, [
    { id: 'c', left: 'a', right: 'b', label: 'a<=b' },
  ]);
  assert.ok(out.values.a <= out.values.b);
  assert.equal(out.values.b, 3);
  assert.ok(out.repaired.includes('a'));
});

test('repairConstraints：左侧压到下限仍不满足时抬右侧', () => {
  // a 最小只能到 2，而 b=0：左侧压到 2 仍 > 0，必须把 b 抬到 3
  const params = [spec({ key: 'a', min: 2, max: 3 }), spec({ key: 'b', min: 0, max: 10 })];
  const out = repairConstraints({ a: 3, b: 0 }, params, [
    { id: 'c', left: 'a', right: 'b', label: 'a<=b' },
  ]);
  assert.equal(out.values.a, 2);
  assert.equal(out.values.b, 3);
  assert.ok(out.repaired.includes('b'));
});

test('repairConstraints：未知参数键的约束被跳过', () => {
  const out = repairConstraints({ a: 5 }, [spec({ key: 'a' })], [
    { id: 'c', left: 'a', right: 'missing', label: 'x' },
  ]);
  assert.deepEqual(out.values, { a: 5 });
  assert.deepEqual(out.repaired, []);
});

test('repairConstraints：不修改入参对象', () => {
  const params = [spec({ key: 'a' }), spec({ key: 'b' })];
  const input = { a: 9, b: 1 };
  repairConstraints(input, params, [{ id: 'c', left: 'a', right: 'b', label: 'a<=b' }]);
  assert.deepEqual(input, { a: 9, b: 1 });
});

test('repairConstraints：多条约束最终全部满足', () => {
  const params = [spec({ key: 'a', min: 0, max: 10 }), spec({ key: 'b', min: 0, max: 10 }), spec({ key: 'c', min: 0, max: 10 })];
  const out = repairConstraints({ a: 9, b: 2, c: 5 }, params, [
    { id: '1', left: 'a', right: 'b', label: 'a<=b' },
    { id: '2', left: 'b', right: 'c', label: 'b<=c' },
  ]);
  const { a, b, c } = out.values;
  assert.ok(a <= b && b <= c, `修复后应满足链式约束，实际 a=${a} b=${b} c=${c}`);
});
