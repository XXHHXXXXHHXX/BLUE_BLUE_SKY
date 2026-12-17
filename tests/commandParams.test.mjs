/**
 * 命令占位符工具单测（node:test，零依赖）
 *
 * 占位符 `{name}` 用于查看/控制命令的参数替换；提取时按出现顺序去重，
 * 替换时未提供的参数保留原占位符便于排查。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { extractCommandParams, renderCommand } from '../src/utils/commandParams.ts';

test('提取占位符：按出现顺序去重并 trim', () => {
  assert.deepEqual(
    extractCommandParams('ssh {user}@{ip}:{password} {user}'),
    ['user', 'ip', 'password'],
  );
  assert.deepEqual(extractCommandParams('cmd { a } {b }'), ['a', 'b']);
});

test('提取占位符：空命令与无占位符返回空数组', () => {
  assert.deepEqual(extractCommandParams(''), []);
  assert.deepEqual(extractCommandParams(undefined), []);
  assert.deepEqual(extractCommandParams('no params here'), []);
});

test('提取占位符：空名与非花括号内容被忽略', () => {
  assert.deepEqual(extractCommandParams('{} {  } {x}'), ['x']);
  // 正则不允许嵌套花括号：`{a{b}c}` 只匹配内部最内层 `{b}`
  assert.deepEqual(extractCommandParams('{a{b}c}'), ['b']);
});

test('替换占位符：提供值则替换', () => {
  assert.equal(
    renderCommand('ssh {user}@{ip}', { user: 'root', ip: '10.0.0.1' }),
    'ssh root@10.0.0.1',
  );
});

test('替换占位符：未提供的参数保留原占位符', () => {
  assert.equal(renderCommand('echo {a} {b}', { a: '1' }), 'echo 1 {b}');
});

test('替换占位符：数字与空串按值替换', () => {
  assert.equal(renderCommand('x={a}', { a: 0 }), 'x=0');
  assert.equal(renderCommand('x={a}', { a: '' }), 'x=');
});

test('替换占位符：占位符名 trim 后匹配', () => {
  assert.equal(renderCommand('{ a }', { a: 'v' }), 'v');
});

test('替换占位符：同一占位符多次出现全部替换', () => {
  assert.equal(renderCommand('{a}-{a}', { a: 'z' }), 'z-z');
});

test('替换占位符：值中的特殊字符按字面插入（不触发二次替换）', () => {
  assert.equal(renderCommand('{a}', { a: '$&{b}' }), '$&{b}');
});
