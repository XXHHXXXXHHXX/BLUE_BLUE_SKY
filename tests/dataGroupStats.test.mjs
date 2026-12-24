/** 分组效应分析单测（node:test，零依赖）：验证 η² 能正确识别哪个分组列决定目标 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeGroupEffects, analyzeGroupEffectsWithinBlocks } from '../src/server/ai/dataGroupStats.ts';

function csv(headers, rows) {
  return [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
}

test('主导因素：目标几乎完全由某列决定，η² 接近 1 且排第一', () => {
  // number 决定 score：不同 number 分数差距巨大；ceiling 三列在组内几乎无差异
  const rows = [];
  for (const number of ['500', '548']) {
    const base = number === '548' ? 3000 : 1000;
    for (const l2 of ['0', '4', '7']) {
      for (const l1 of ['0', '4', '7']) {
        rows.push([String(1000 + base + Number(l2) * 0.5 + Number(l1) * 0.3), number, l2, l1]);
      }
    }
  }
  const text = csv(['score', 'number', 'l2', 'l1'], rows);
  const res = analyzeGroupEffects('t.csv', text, 'score');
  assert.ok(!('error' in res));
  assert.equal(res.groups[0].groupBy, 'number');
  assert.ok(res.groups[0].etaSquared > 0.9, `η² 应接近1，实际 ${res.groups[0].etaSquared}`);
  assert.equal(res.groups[0].verdict, 'strong');
  // l2 / l1 的 η² 应很小
  const l2 = res.groups.find((g) => g.groupBy === 'l2');
  assert.ok(l2.etaSquared < 0.05);
});

test('无主导因素：目标在分组内均匀波动，η² 都很小', () => {
  const rows = [];
  for (let i = 0; i < 60; i++) rows.push([String(100 + (i % 3)), 'a', String(i % 2)]);
  const text = csv(['score', 'g1', 'g2'], rows);
  const res = analyzeGroupEffects('t.csv', text, 'score');
  assert.ok(!('error' in res));
  assert.ok(res.groups.every((g) => g.etaSquared < 0.2));
});

test('组内方差大而组间均值接近时 verdict 不是 strong', () => {
  const rows = [];
  // 两组各 10 个样本，均值都≈100，但组内交替 ±50 大波动
  for (let i = 0; i < 20; i++) {
    const jitter = i % 2 === 0 ? 50 : -50;
    rows.push([String(100 + jitter), i < 10 ? 'A' : 'B']);
  }
  const text = csv(['score', 'grp'], rows);
  const res = analyzeGroupEffects('t.csv', text, 'score');
  assert.ok(!('error' in res));
  assert.notEqual(res.groups[0].verdict, 'strong');
});

test('目标列不存在返回 error，且列出可选列', () => {
  const res = analyzeGroupEffects('t.csv', csv(['a', 'b'], [[1, 2]]), 'missing');
  assert.ok('error' in res);
  assert.match(res.error, /a/);
});

test('levels 统计每组 count/mean/std/min/max', () => {
  const rows = [[10, 'x'], [12, 'x'], [20, 'y'], [22, 'y']].map((r) => r.map(String));
  const res = analyzeGroupEffects('t.csv', csv(['score', 'g'], rows), 'score');
  assert.ok(!('error' in res));
  const x = res.groups[0].levels.find((l) => l.value === 'x');
  assert.equal(x.count, 2);
  assert.equal(x.mean, 11);
  assert.equal(x.min, 10);
  assert.equal(x.max, 12);
});

test('块内效应：主导列淹没全局 η²，块内才发现局部强效应', () => {
  // number 决定基准分（全局 η²≈1），l2 只在 number=502 块内有效
  const rows = [];
  for (const number of ['500', '502', '520']) {
    const base = number === '502' ? 1000 : number === '520' ? 5000 : 3000;
    for (const l2 of ['0', '4', '7']) {
      // 502 块：l2 每档 +50；其他块：l2 完全无影响
      const lift = number === '502' ? Number(l2) * 50 : 0;
      for (const rep of [0, 1]) rows.push([String(base + lift + rep), number, l2]);
    }
  }
  const text = csv(['score', 'number', 'l2'], rows);
  // 全局：number η² 极高，l2 η² 很低
  const global = analyzeGroupEffects('t.csv', text, 'score');
  assert.ok(!('error' in global));
  assert.equal(global.groups[0].groupBy, 'number');
  assert.ok(global.groups.find((g) => g.groupBy === 'l2').etaSquared < 0.05);
  // 块内：number=502 处 l2 强效应，排在最前
  const block = analyzeGroupEffectsWithinBlocks('t.csv', text, 'score', 'number');
  assert.ok(!('error' in block));
  assert.equal(block.blockBy, 'number');
  const first = block.blocks[0];
  assert.equal(first.blockValue, '502');
  assert.equal(first.groups[0].groupBy, 'l2');
  assert.equal(first.groups[0].verdict, 'strong');
  assert.match(block.note, /502/);
});

test('块内效应：所有块内都无强效应时如实说明参数真无效', () => {
  const rows = [];
  for (const number of ['1', '2', '3']) {
    for (const p of ['a', 'b', 'c']) {
      for (let rep = 0; rep < 3; rep++) rows.push([String(Number(number) * 1000 + rep % 2), number, p]);
    }
  }
  const text = csv(['score', 'number', 'p'], rows);
  const block = analyzeGroupEffectsWithinBlocks('t.csv', text, 'score', 'number');
  assert.ok(!('error' in block));
  assert.ok(block.blocks.every((b) => !b.groups[0] || b.groups[0].verdict !== 'strong'));
  assert.match(block.note, /真无效|没有强效应/);
});

test('块内效应：块列不存在/取值过多返回 error', () => {
  const r1 = analyzeGroupEffectsWithinBlocks('t.csv', csv(['score', 'g'], [[1, 'x']]), 'score', 'missing');
  assert.ok('error' in r1);
  assert.match(r1.error, /missing/);
  const many = [];
  for (let i = 0; i < 40; i++) many.push([String(i), String(i), 'a']);
  const r2 = analyzeGroupEffectsWithinBlocks('t.csv', csv(['score', 'id'], many), 'score', 'id', { maxBlockLevels: 10 });
  assert.ok('error' in r2);
  assert.match(r2.error, /取值过多/);
});
