/**
 * 工作目录写时拷贝（CoW）单测（node:test，零依赖）
 *
 * 在系统临时目录里建真实文件验证硬链接语义：
 * - cloneFile / cloneWorkspaceDir 只建硬链接（共享 inode）
 * - writeFileCoW 写入前断链，不影响源文件（父子节点互不污染）
 * - breakAllHardlinks 把共享 inode 全部复制成独立文件
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ensureOwnedFile,
  writeFileCoW,
  cloneFile,
  cloneWorkspaceDir,
  replaceWorkspaceDir,
  breakAllHardlinks,
} from '../src/server/storage/workspaceCow.ts';

function tmpDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `cow-${name}-`));
}

test('cloneFile：硬链接共享 inode（同一文件系统）', () => {
  const dir = tmpDir('clone');
  const src = path.join(dir, 'a.txt');
  const dst = path.join(dir, 'b.txt');
  fs.writeFileSync(src, 'hello');
  assert.equal(cloneFile(src, dst), true);
  assert.equal(fs.readFileSync(dst, 'utf-8'), 'hello');
  // 同一分区应建立硬链接：nlink 为 2
  assert.equal(fs.statSync(src).nlink, 2);
  assert.equal(fs.statSync(dst).ino, fs.statSync(src).ino);
});

test('cloneFile：目标已存在时先移除再建链', () => {
  const dir = tmpDir('overwrite');
  const src = path.join(dir, 'a.txt');
  const dst = path.join(dir, 'b.txt');
  fs.writeFileSync(src, 'new');
  fs.writeFileSync(dst, 'old');
  assert.equal(cloneFile(src, dst), true);
  assert.equal(fs.readFileSync(dst, 'utf-8'), 'new');
});

test('writeFileCoW：断链后写入不影响源文件', () => {
  const dir = tmpDir('write');
  const src = path.join(dir, 'a.txt');
  const dst = path.join(dir, 'b.txt');
  fs.writeFileSync(src, 'origin');
  cloneFile(src, dst);
  writeFileCoW(dst, 'changed');
  assert.equal(fs.readFileSync(dst, 'utf-8'), 'changed');
  assert.equal(fs.readFileSync(src, 'utf-8'), 'origin');
  assert.equal(fs.statSync(dst).nlink, 1);
});

test('writeFileCoW：自动创建父目录，无共享时直接写', () => {
  const dir = tmpDir('mkdir');
  const file = path.join(dir, 'nested', 'deep', 'x.json');
  writeFileCoW(file, '{"a":1}');
  assert.equal(fs.readFileSync(file, 'utf-8'), '{"a":1}');
});

test('writeFileCoW：支持 Buffer', () => {
  const dir = tmpDir('buf');
  const file = path.join(dir, 'b.bin');
  writeFileCoW(file, Buffer.from([1, 2, 3]));
  assert.deepEqual([...fs.readFileSync(file)], [1, 2, 3]);
});

test('ensureOwnedFile：单链接文件不处理，多链接文件复制成独立 inode', () => {
  const dir = tmpDir('owned');
  const single = path.join(dir, 's.txt');
  fs.writeFileSync(single, 's');
  ensureOwnedFile(single);
  assert.equal(fs.statSync(single).nlink, 1);

  const src = path.join(dir, 'a.txt');
  const dst = path.join(dir, 'b.txt');
  fs.writeFileSync(src, 'a');
  cloneFile(src, dst);
  ensureOwnedFile(dst);
  assert.equal(fs.statSync(dst).nlink, 1);
  assert.notEqual(fs.statSync(dst).ino, fs.statSync(src).ino);
  assert.equal(fs.readFileSync(dst, 'utf-8'), 'a');
});

test('ensureOwnedFile：不存在的路径静默返回', () => {
  const dir = tmpDir('missing');
  assert.doesNotThrow(() => ensureOwnedFile(path.join(dir, 'nope.txt')));
});

test('cloneWorkspaceDir：递归建目录并硬链接文件，已存在文件跳过', () => {
  const dir = tmpDir('tree');
  const from = path.join(dir, 'from');
  const to = path.join(dir, 'to');
  fs.mkdirSync(path.join(from, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(from, 'a.txt'), 'a');
  fs.writeFileSync(path.join(from, 'sub', 'b.txt'), 'b');

  cloneWorkspaceDir(from, to);
  assert.equal(fs.readFileSync(path.join(to, 'a.txt'), 'utf-8'), 'a');
  assert.equal(fs.readFileSync(path.join(to, 'sub', 'b.txt'), 'utf-8'), 'b');
  assert.equal(fs.statSync(path.join(to, 'a.txt')).nlink, 2);

  // 目标已存在且内容不同：onlyIfMissing 默认 true 时保留目标内容
  fs.writeFileSync(path.join(to, 'a.txt'), 'keep');
  cloneWorkspaceDir(from, to);
  assert.equal(fs.readFileSync(path.join(to, 'a.txt'), 'utf-8'), 'keep');
});

test('cloneWorkspaceDir：源目录不存在时只建目标目录', () => {
  const dir = tmpDir('empty');
  const to = path.join(dir, 'to');
  cloneWorkspaceDir(path.join(dir, 'missing'), to);
  assert.ok(fs.existsSync(to));
  assert.deepEqual(fs.readdirSync(to), []);
});

test('replaceWorkspaceDir：整棵替换，残留文件被清除', () => {
  const dir = tmpDir('replace');
  const from = path.join(dir, 'from');
  const to = path.join(dir, 'to');
  fs.mkdirSync(from, { recursive: true });
  fs.mkdirSync(to, { recursive: true });
  fs.writeFileSync(path.join(from, 'new.txt'), 'n');
  fs.writeFileSync(path.join(to, 'old.txt'), 'o');

  replaceWorkspaceDir(from, to);
  assert.deepEqual(fs.readdirSync(to), ['new.txt']);
  assert.equal(fs.readFileSync(path.join(to, 'new.txt'), 'utf-8'), 'n');
});

test('replaceWorkspaceDir：目标不存在时直接克隆', () => {
  const dir = tmpDir('replace-new');
  const from = path.join(dir, 'from');
  const to = path.join(dir, 'to');
  fs.mkdirSync(from, { recursive: true });
  fs.writeFileSync(path.join(from, 'x.txt'), 'x');
  replaceWorkspaceDir(from, to);
  assert.equal(fs.readFileSync(path.join(to, 'x.txt'), 'utf-8'), 'x');
});

test('breakAllHardlinks：把所有共享 inode 断成独立文件', () => {
  const dir = tmpDir('break');
  const from = path.join(dir, 'from');
  const to = path.join(dir, 'to');
  fs.mkdirSync(from, { recursive: true });
  fs.writeFileSync(path.join(from, 'a.txt'), 'a');
  fs.writeFileSync(path.join(from, 'b.txt'), 'b');
  cloneWorkspaceDir(from, to);

  const n = breakAllHardlinks(to);
  assert.equal(n, 2);
  for (const name of ['a.txt', 'b.txt']) {
    assert.equal(fs.statSync(path.join(to, name)).nlink, 1);
    assert.equal(fs.readFileSync(path.join(to, name), 'utf-8'), name[0]);
  }
  // 源文件内容与链接数不变
  assert.equal(fs.statSync(path.join(from, 'a.txt')).nlink, 1);
  assert.equal(fs.readFileSync(path.join(from, 'a.txt'), 'utf-8'), 'a');
});

test('breakAllHardlinks：root 不存在返回 0，已独立文件不计数', () => {
  const dir = tmpDir('break-none');
  assert.equal(breakAllHardlinks(path.join(dir, 'missing')), 0);
  const file = path.join(dir, 'solo.txt');
  fs.writeFileSync(file, 's');
  assert.equal(breakAllHardlinks(dir), 0);
});
