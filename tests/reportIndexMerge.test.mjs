/**
 * 合并分支目录时报告索引合并规则单测（node:test，零依赖）
 *
 * 规则：重名数据文件改名后，索引引用必须跟着改名，否则目录里有数据、
 * AI 按索引却看不到（等于丢数据）；同一份报告（同 id）不重复列出。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeReportIndexEntries } from '../src/utils/reportIndexMerge.ts';

const entry = (id, csv, extra = {}) => ({ id, name: id, csv, json: csv.replace(/\.csv$/, '.json'), rows: 1, columns: [], ...extra });

test('两边不重名：全部保留', () => {
  const merged = mergeReportIndexEntries([entry('r1', 'a.csv')], [entry('r2', 'b.csv')]);
  assert.deepEqual(merged.map((e) => e.csv).sort(), ['a.csv', 'b.csv']);
});

test('同一份报告（同 id）只保留一条', () => {
  const merged = mergeReportIndexEntries([entry('r1', 'a.csv')], [entry('r1', 'a.csv')]);
  assert.equal(merged.length, 1);
});

test('来源文件被改名：索引 csv/json/samples 跟着改名', () => {
  const src = [entry('r2', 'a.csv', { samples: 'a.samples.csv' })];
  const renames = new Map([
    ['a.csv', 'a.csv.merged-abcd'],
    ['a.samples.csv', 'a.samples.csv.merged-abcd'],
    ['a.json', 'a.json.merged-abcd'],
  ]);
  const merged = mergeReportIndexEntries([entry('r1', 'a.csv')], src, renames);
  assert.equal(merged.length, 2);
  const moved = merged.find((e) => e.id === 'r2');
  assert.equal(moved.csv, 'a.csv.merged-abcd');
  assert.equal(moved.samples, 'a.samples.csv.merged-abcd');
  assert.equal(moved.json, 'a.json.merged-abcd');
});

test('未改名的文件保持原名', () => {
  const merged = mergeReportIndexEntries([], [entry('r2', 'b.csv')], new Map());
  assert.equal(merged[0].csv, 'b.csv');
});

test('最终文件名仍冲突时先到先得', () => {
  const merged = mergeReportIndexEntries([entry('r1', 'a.csv')], [entry('r2', 'a.csv')]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].id, 'r1');
});
