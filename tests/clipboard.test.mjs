/**
 * 导出文件名生成单测（node:test，零依赖）
 *
 * buildTimestampedFilename 只拼接本地时间字符串，不依赖 DOM。
 * 锁住格式：prefix-YYYY-MM-DD_HH-mm-ss.ext
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTimestampedFilename } from '../src/utils/clipboard.ts';

test('按 prefix-时间戳.ext 格式生成', () => {
  const name = buildTimestampedFilename('shell', 'log');
  assert.match(name, /^shell-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.log$/);
});

test('扩展名与前缀原样使用', () => {
  const name = buildTimestampedFilename('性能导出', 'xlsx');
  assert.ok(name.startsWith('性能导出-'));
  assert.ok(name.endsWith('.xlsx'));
});

test('不含冒号（Windows 文件名非法字符）', () => {
  assert.ok(!buildTimestampedFilename('a', 'b').includes(':'));
});

test('同一秒内多次调用结果一致（精确到秒）', () => {
  assert.equal(buildTimestampedFilename('p', 'e'), buildTimestampedFilename('p', 'e'));
});
