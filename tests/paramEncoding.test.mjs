/**
 * 参数编码层单测（node:test，零依赖）
 *
 * 覆盖：连续/有序原样透传、类别参数两种搜索形态（整列类别 / 拆单 bit）、
 * encode↔decode 往返、非 2 的幂候选的越界夹取、单一取值不产生维度。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildParamEncoding } from '../src/utils/paramEncoding.ts';

const spec = (over) => ({ key: 'p', label: 'P', group: 'hardware', min: 0, max: 3, step: 1, default: 0, ...over });

test('连续/有序参数原样进入展开空间，按 ordinal 处理', () => {
  const enc = buildParamEncoding([spec({ key: 'freq', min: 1, max: 4, step: 1, default: 2 })]);
  assert.equal(enc.expanded.length, 1);
  assert.equal(enc.expanded[0].key, 'freq');
  assert.equal(enc.expanded[0].kind, 'ordinal');
  assert.deepEqual(enc.encode({ freq: 3 }), { freq: 3 });
  assert.deepEqual(enc.decode({ freq: 3 }), { freq: 3 });
});

test('类别参数不拆：整列一个类别维度，取值为索引', () => {
  const enc = buildParamEncoding([
    spec({ key: 'mode', kind: 'categorical', candidates: [10, 20, 40], default: 20 }),
  ]);
  assert.equal(enc.expanded.length, 1);
  const dim = enc.expanded[0];
  assert.equal(dim.kind, 'categorical');
  assert.deepEqual(dim.candidates, [0, 1, 2]);
  assert.equal(dim.min, 0);
  assert.equal(dim.max, 2);
  assert.equal(dim.default, 1);
  assert.deepEqual(enc.encode({ mode: 40 }), { mode: 2 });
  assert.deepEqual(enc.decode({ mode: 2 }), { mode: 40 });
});

test('类别参数不拆：非候选值按最近候选编码', () => {
  const enc = buildParamEncoding([
    spec({ key: 'mode', kind: 'categorical', candidates: [0, 100], default: 0 }),
  ]);
  assert.deepEqual(enc.encode({ mode: 99 }), { mode: 1 });
  assert.deepEqual(enc.encode({ mode: 49 }), { mode: 0 });
});

test('类别参数拆单 bit：位序低位在前，默认值按位展开', () => {
  const enc = buildParamEncoding([
    spec({ key: 'flags', kind: 'categorical', splitBits: true, candidates: [0, 1, 2, 3], default: 2 }),
  ]);
  assert.equal(enc.expanded.length, 2);
  assert.deepEqual(enc.expanded.map((p) => p.key), ['flags::b0', 'flags::b1']);
  // 默认 2 → 索引 2 → 二进制 10 → b0=0, b1=1
  assert.deepEqual(enc.expanded.map((p) => p.default), [0, 1]);
  assert.equal(enc.isBitKey('flags::b0'), true);
  assert.equal(enc.isBitKey('flags'), false);
});

test('类别参数拆单 bit：encode↔decode 往返', () => {
  const cands = [5, 15, 25, 35];
  const enc = buildParamEncoding([
    spec({ key: 'f', kind: 'categorical', splitBits: true, candidates: cands, default: 5 }),
  ]);
  for (let i = 0; i < cands.length; i += 1) {
    const expanded = enc.encode({ f: cands[i] });
    assert.deepEqual(enc.decode(expanded), { f: cands[i] });
  }
});

test('类别参数拆单 bit：非 2 的幂候选越界时夹到最后一档', () => {
  const enc = buildParamEncoding([
    spec({ key: 'f', kind: 'categorical', splitBits: true, candidates: [1, 2, 3], default: 1 }),
  ]);
  // 3 档 → 2 bit；索引 3 非法 → 夹到 3
  assert.deepEqual(enc.decode({ 'f::b0': 1, 'f::b1': 1 }), { f: 3 });
  // 索引 2 (10) 合法
  assert.deepEqual(enc.decode({ 'f::b0': 0, 'f::b1': 1 }), { f: 3 });
});

test('类别参数拆单 bit：bit 值 0.5 以上视为 1', () => {
  const enc = buildParamEncoding([
    spec({ key: 'f', kind: 'categorical', splitBits: true, candidates: [0, 1, 2, 3], default: 0 }),
  ]);
  assert.deepEqual(enc.decode({ 'f::b0': 0.5, 'f::b1': 0.49 }), { f: 1 });
});

test('单一取值类别：不产生搜索维度，decode 返回该常量', () => {
  const enc = buildParamEncoding([
    spec({ key: 'c', kind: 'categorical', candidates: [7], default: 7 }),
  ]);
  assert.equal(enc.expanded.length, 0);
  assert.equal(enc.isBitKey('c'), false);
  assert.deepEqual(enc.decode({}), { c: 7 });
  assert.deepEqual(enc.encode({ c: 7 }), {});
});

test('候选值去重并升序', () => {
  const enc = buildParamEncoding([
    spec({ key: 'm', kind: 'categorical', candidates: [30, 10, 10, 20], default: 10 }),
  ]);
  assert.deepEqual(enc.expanded[0].candidates, [0, 1, 2]);
  assert.deepEqual(enc.decode({ m: 0 }), { m: 10 });
  assert.deepEqual(enc.decode({ m: 2 }), { m: 30 });
});

test('无候选列表时按 min/max/step 生成档位', () => {
  const enc = buildParamEncoding([
    spec({ key: 'm', kind: 'categorical', min: 0, max: 2, step: 1, default: 1 }),
  ]);
  assert.equal(enc.expanded[0].max, 2);
  assert.deepEqual(enc.decode({ m: 2 }), { m: 2 });
});

test('混合参数：连续 + 拆 bit + 整列类别 同时编码', () => {
  const enc = buildParamEncoding([
    spec({ key: 'freq', min: 1, max: 4, step: 1, default: 2 }),
    spec({ key: 'bits', kind: 'categorical', splitBits: true, candidates: [0, 1, 2, 3], default: 0 }),
    spec({ key: 'mode', kind: 'categorical', candidates: [10, 20], default: 10 }),
  ]);
  const out = enc.encode({ freq: 3, bits: 3, mode: 20 });
  assert.equal(out.freq, 3);
  assert.equal(out['bits::b0'], 1);
  assert.equal(out['bits::b1'], 1);
  assert.equal(out.mode, 1);
  assert.deepEqual(enc.decode(out), { freq: 3, bits: 3, mode: 20 });
});

test('decode：负数/非数字类别索引夹到 0', () => {
  const enc = buildParamEncoding([
    spec({ key: 'm', kind: 'categorical', candidates: [11, 22], default: 11 }),
  ]);
  assert.deepEqual(enc.decode({ m: -5 }), { m: 11 });
  // Math.round(NaN) → NaN，`NaN || 0` 归 0 → 第一档
  assert.deepEqual(enc.decode({ m: NaN }), { m: 11 });
});
