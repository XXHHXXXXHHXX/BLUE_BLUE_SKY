/**
 * 服务端异步 IO 小工具单测（node:test，零依赖）
 *
 * 任务/报告的采样点都走这里，写入必须是完整合法 JSON、读失败要返回安全默认值。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  yieldToEventLoop,
  readJsonFileAsync,
  readJsonArrayAsync,
  writeJsonArrayAsync,
} from '../src/server/storage/asyncIo.ts';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'async-io-'));
}

test('yieldToEventLoop 返回 Promise 且可 await', async () => {
  const p = yieldToEventLoop();
  assert.ok(p instanceof Promise);
  await p;
});

test('readJsonFileAsync：正常 JSON 返回对象', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'a.json');
  fs.writeFileSync(file, JSON.stringify({ x: 1, s: '中文' }));
  assert.deepEqual(await readJsonFileAsync(file), { x: 1, s: '中文' });
});

test('readJsonFileAsync：文件不存在 / 空文件 / 坏 JSON 都返回 null', async () => {
  const dir = tmpDir();
  assert.equal(await readJsonFileAsync(path.join(dir, 'missing.json')), null);
  const empty = path.join(dir, 'empty.json');
  fs.writeFileSync(empty, '   \n');
  assert.equal(await readJsonFileAsync(empty), null);
  const bad = path.join(dir, 'bad.json');
  fs.writeFileSync(bad, '{oops');
  assert.equal(await readJsonFileAsync(bad), null);
});

test('readJsonArrayAsync：数组原样返回，非数组返回空数组', async () => {
  const dir = tmpDir();
  const arr = path.join(dir, 'arr.json');
  fs.writeFileSync(arr, JSON.stringify([{ v: 1 }, { v: 2 }]));
  assert.deepEqual(await readJsonArrayAsync(arr), [{ v: 1 }, { v: 2 }]);

  const obj = path.join(dir, 'obj.json');
  fs.writeFileSync(obj, JSON.stringify({ v: 1 }));
  assert.deepEqual(await readJsonArrayAsync(obj), []);
  assert.deepEqual(await readJsonArrayAsync(path.join(dir, 'nope.json')), []);
});

test('writeJsonArrayAsync：自动建父目录，写出合法数组，可回读', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'deep', 'nested', 'points.json');
  const items = [{ timestamp: 't1', value: 1 }, { timestamp: 't2', value: 2 }];
  await writeJsonArrayAsync(file, items, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf-8')), items);
});

test('writeJsonArrayAsync：空数组写出 []，可回读为空数组', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'empty.json');
  await writeJsonArrayAsync(file, []);
  assert.equal(fs.readFileSync(file, 'utf-8'), '[]');
  assert.deepEqual(await readJsonArrayAsync(file), []);
});

test('writeJsonArrayAsync：大数组分片让出事件循环后仍完整', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'big.json');
  const items = Array.from({ length: 37 }, (_, i) => ({ i, raw: `第 ${i} 行` }));
  await writeJsonArrayAsync(file, items, 5);
  assert.deepEqual(await readJsonArrayAsync(file), items);
});

test('writeJsonArrayAsync 覆盖已有文件（不追加）', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'overwrite.json');
  await writeJsonArrayAsync(file, [1, 2, 3]);
  await writeJsonArrayAsync(file, [9]);
  assert.deepEqual(await readJsonArrayAsync(file), [9]);
});
