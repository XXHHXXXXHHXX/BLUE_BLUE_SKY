/**
 * 命令输出解析单测（node:test，零依赖）
 *
 * 真实场景：命令前面打印执行过程，真正的结果在最后一行。
 * 旧实现直接拆整段 stdout 会把日志里的数字当成结果，这里锁住正确行为。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCommandValues } from '../src/utils/commandOutput.ts';

test('空输出返回空数组', () => {
  assert.deepEqual(parseCommandValues(''), []);
  assert.deepEqual(parseCommandValues('   \n  '), []);
  assert.deepEqual(parseCommandValues(undefined), []);
});

test('剔除 ANSI 转义序列后再解析', () => {
  const out = 'mdbctl start\r\n\x1b[32m0.00,3.25,12.00\x1b[0m';
  assert.deepEqual(parseCommandValues(out), [0, 3.25, 12]);
});

test('取最后一个多值逗号序列，忽略前面日志里的数字', () => {
  const out = 'iter 1, 2, 3 done\n0.00,3.25,12.00,26.50';
  assert.deepEqual(parseCommandValues(out), [0, 3.25, 12, 26.5]);
});

test('expectedCount 命中时优先取最后一个长度匹配的序列', () => {
  const out = 'log 1,2\n0.5,1.5\n9,8,7,6';
  assert.deepEqual(parseCommandValues(out, 2), [0.5, 1.5]);
  assert.deepEqual(parseCommandValues(out, 4), [9, 8, 7, 6]);
});

test('expectedCount 无匹配时回退到最后一个多值序列', () => {
  const out = '0.5,1.5\n9,8,7,6';
  assert.deepEqual(parseCommandValues(out, 3), [9, 8, 7, 6]);
});

test('支持中文逗号与空白分隔', () => {
  assert.deepEqual(parseCommandValues('1，2，3'), [1, 2, 3]);
  assert.deepEqual(parseCommandValues('4 5 6'), [4, 5, 6]);
});

test('无逗号序列时回退到最后一条纯数字行', () => {
  assert.deepEqual(parseCommandValues('hello\n1 2 3'), [1, 2, 3]);
});

test('单值结果退化为最后一条含数字的行，非数字词保留 null 占位', () => {
  assert.deepEqual(parseCommandValues('start\n42'), [42]);
  assert.deepEqual(parseCommandValues('start\nload average 42'), [null, null, 42]);
  assert.deepEqual(parseCommandValues('hello\n1 2 3\nworld 9'), [1, 2, 3]);
});

test('非数字项保留 null 以维持位置对应', () => {
  assert.deepEqual(parseCommandValues('1,abc,3'), [1, null, 3]);
});

test('负数与小数被正确解析', () => {
  assert.deepEqual(parseCommandValues('-1.5, 2.25'), [-1.5, 2.25]);
});
