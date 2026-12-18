/**
 * 复用实验环境时按名字合并的单测（node:test，零依赖）
 *
 * 规则：AI 只描述「要改的部分」，没提到的参数/监控命令沿用源任务，
 * 提到的新定义覆盖同名字段；源任务没有的项追加在后面。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { fillParamDefaults, mergeByName } from '../src/server/ai/experimentMerge.ts';

const srcParams = [
  { id: 'p1', name: 'c-state', mode: 'range', start: 0, end: 1, step: 1, values: [] },
  { id: 'p2', name: 'cpus', mode: 'range', start: 1, end: 8, step: 1, values: [] },
];

test('patch 为空或缺失时原样返回源任务', () => {
  assert.equal(mergeByName(srcParams, undefined), srcParams);
  assert.equal(mergeByName(srcParams, []), srcParams);
});

test('源任务缺失时直接用 patch', () => {
  const patch = [{ name: 'cpus', start: 4, end: 6 }];
  assert.deepEqual(mergeByName(undefined, patch), patch);
});

test('只改一个参数：其余参数保留，同名字段覆盖、缺省字段回退源值', () => {
  const merged = mergeByName(srcParams, [{ name: 'cpus', end: 16 }]);
  assert.equal(merged.length, 2);
  assert.deepEqual(merged[1], { id: 'p2', name: 'cpus', mode: 'range', start: 1, end: 16, step: 1, values: [] });
  assert.equal(merged[0], srcParams[0]);
});

test('源任务没有的项追加在后面', () => {
  const merged = mergeByName(srcParams, [{ name: 'threads', values: ['1', '2'] }]);
  assert.equal(merged.length, 3);
  assert.equal(merged[2].name, 'threads');
});

test('按名字而不是按位置合并（顺序不同也能对上）', () => {
  const merged = mergeByName(srcParams, [{ name: 'c-state', start: 1 }]);
  assert.equal(merged[0].name, 'c-state');
  assert.equal(merged[0].start, 1);
  assert.equal(merged[0].end, 1, '未给出的字段保留源值');
});

test('监控命令同样按名字合并（command 被替换）', () => {
  const src = [{ id: 'm1', name: '功耗', command: 'old', target: 'host', interval: 5, enabled: true }];
  const merged = mergeByName(src, [{ name: '功耗', command: 'new' }]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].command, 'new');
  assert.equal(merged[0].interval, 5);
  assert.equal(merged[0].target, 'host');
});

test('fillParamDefaults：缺省数值字段补 0/0/1，非正值 step 归一为 1', () => {
  const filled = fillParamDefaults([{ name: 'cpus', end: 8 }, { name: 'x', start: 1, end: 2, step: 0 }]);
  assert.equal(filled[0].start, 0);
  assert.equal(filled[0].end, 8);
  assert.equal(filled[0].step, 1);
  assert.equal(filled[1].step, 1, 'step<=0 会让 generateIterations 产出空集，必须归一');
});

test('fillParamDefaults：缺失数组原样返回', () => {
  assert.equal(fillParamDefaults(undefined), undefined);
});

test('只改 end 的新参数经合并+补齐后，start/step 沿用源任务', () => {
  const merged = fillParamDefaults(mergeByName(srcParams, [{ name: 'cpus', end: 16 }]));
  assert.deepEqual(merged[1], { id: 'p2', name: 'cpus', mode: 'range', start: 1, end: 16, step: 1, values: [] });
});
