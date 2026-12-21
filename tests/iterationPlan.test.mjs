/**
 * 迭代组合规划单测（node:test，零依赖）
 *
 * 火眼模式与本地 run.sh 迭代共用同一套语义：参数笛卡尔积、占位符替换、轮次标签。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  generateIterations,
  applyIterationValues,
  buildIterationLabel,
} from '../src/utils/iterationPlan.ts';

const param = (over = {}) => ({
  name: '功耗', mode: 'range', start: 0, end: 0, step: 0, values: [], ...over,
});

test('range 升序生成闭区间取值', () => {
  const iters = generateIterations([param({ start: 100, end: 300, step: 100 })]);
  assert.deepEqual(iters.map((v) => v['功耗']), ['100', '200', '300']);
});

test('range 降序（start > end）按步长递减', () => {
  const iters = generateIterations([param({ start: 3, end: 1, step: 1 })]);
  assert.deepEqual(iters.map((v) => v['功耗']), ['3', '2', '1']);
});

test('custom 过滤空值后使用自定义列表', () => {
  const iters = generateIterations([param({ mode: 'custom', values: ['a', ' ', 'b'] })]);
  assert.deepEqual(iters.map((v) => v['功耗']), ['a', 'b']);
});

test('多参数做笛卡尔积，顺序为外层先变化', () => {
  const iters = generateIterations([
    param({ name: 'a', mode: 'custom', values: ['1', '2'] }),
    param({ name: 'b', mode: 'custom', values: ['x', 'y'] }),
  ]);
  assert.deepEqual(iters, [
    { a: '1', b: 'x' },
    { a: '1', b: 'y' },
    { a: '2', b: 'x' },
    { a: '2', b: 'y' },
  ]);
});

test('step<=0 或 start===end 时该参数无取值，整体为空', () => {
  assert.deepEqual(generateIterations([param({ start: 5, end: 5, step: 1 })]), []);
  assert.deepEqual(generateIterations([param({ start: 1, end: 10, step: 0 })]), []);
});

test('无参数返回空数组（调用方自行处理单轮语义）', () => {
  assert.deepEqual(generateIterations([]), []);
});

test('占位符替换：多个参数全部替换，未知占位符保留', () => {
  const cmd = 'set {{a}} and {{b}}; echo {{未知}}';
  const out = applyIterationValues(cmd, ['a', 'b'], { a: '1', b: '2' });
  assert.equal(out, 'set 1 and 2; echo {{未知}}');
});

test('轮次标签按参数声明顺序拼接', () => {
  assert.equal(
    buildIterationLabel(['a', 'b'], { b: '2', a: '1' }),
    'a=1, b=2',
  );
});
