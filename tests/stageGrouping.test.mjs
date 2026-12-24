/**
 * 流水线结果按阶段分组单测（node:test，零依赖）
 *
 * 规则：各阶段 iteration 都从 1 重新编号，落报告必须按 stageId 分组，
 * 否则跨阶段轮次混排、采样点文件互相覆盖。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { groupResultsByStage } from '../src/utils/stageGrouping.ts';

test('非流水线任务全部归入同一组', () => {
  const groups = groupResultsByStage([{ iteration: 1 }, { iteration: 2 }], false);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].stageId, '');
  assert.equal(groups[0].results.length, 2);
});

test('流水线按 stageId 分组并保持出现顺序与组内顺序', () => {
  const results = [
    { stageId: 's1', iteration: 1 },
    { stageId: 's2', iteration: 1 },
    { stageId: 's1', iteration: 2 },
  ];
  const groups = groupResultsByStage(results, true);
  assert.deepEqual(groups.map((g) => g.stageId), ['s1', 's2']);
  assert.deepEqual(groups[0].results.map((r) => r.iteration), [1, 2]);
  assert.deepEqual(groups[1].results.map((r) => r.iteration), [1]);
});

test('stageId 缺失时归入空分组（旧数据兼容）', () => {
  const groups = groupResultsByStage([{ iteration: 1 }, { stageId: 's1', iteration: 1 }], true);
  assert.deepEqual(groups.map((g) => g.stageId), ['', 's1']);
});

test('空结果返回空数组', () => {
  assert.deepEqual(groupResultsByStage([], true), []);
});
