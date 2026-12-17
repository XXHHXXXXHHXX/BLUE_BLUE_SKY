/**
 * 串口模板契约单测（node:test，零依赖）
 *
 * 只覆盖纯函数：默认提示符正则、模板源码提取（代码/DSL 两形态）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SERIAL_PROMPT,
  expectRegExpOf,
  templateSourceOf,
} from '../src/utils/serialTemplateContract.ts';

test('expectRegExpOf：未配置提示符时用默认 LiteOS 提示符', () => {
  const re = expectRegExpOf({ name: 't' });
  assert.ok(re instanceof RegExp);
  assert.equal(re.source, DEFAULT_SERIAL_PROMPT);
  assert.equal(re.test('Huawei LiteOS #'), true);
  assert.equal(re.test('Huawei LiteOS # '), true);
  assert.equal(re.test('random output'), false);
});

test('expectRegExpOf：自定义 expect 覆盖默认', () => {
  const re = expectRegExpOf({ name: 't', expect: '\\$\\s*$' });
  assert.equal(re.test('root@host$'), true);
  assert.equal(re.test('Huawei LiteOS #'), false);
});

test('templateSourceOf：code 形态返回源码', () => {
  const src = 'export const meta = { name: "x" };';
  assert.equal(
    templateSourceOf({ kind: 'code', name: 'x', code: src, meta: { name: 'x' } }),
    src,
  );
});

test('templateSourceOf：dsl 形态返回格式化 JSON', () => {
  const dsl = { sample: { mode: 'line' }, metrics: [] };
  const text = templateSourceOf({ kind: 'dsl', name: 'x', dsl, meta: { name: 'x' } });
  assert.equal(text, JSON.stringify(dsl, null, 2));
  assert.deepEqual(JSON.parse(text), dsl);
});

test('templateSourceOf：dsl 缺失时返回空对象 JSON，code 缺失时返回空串', () => {
  assert.equal(
    templateSourceOf({ kind: 'dsl', name: 'x', meta: { name: 'x' } }),
    JSON.stringify({}, null, 2),
  );
  assert.equal(templateSourceOf({ kind: 'code', name: 'x', meta: { name: 'x' } }), '');
});
