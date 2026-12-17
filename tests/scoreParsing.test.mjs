/**
 * 分数解析单测（node:test，零依赖）
 *
 * 运行：npm test
 * 覆盖 run.sh 分数输出的两种形态、主分数回退、无效行跳过等边界。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseScoreFromOutput,
  collectScoreNames,
  buildScoreSeries,
  scoreEntries,
} from '../src/utils/scoreParsing.ts';

test('单分数：{"score": 1234}', () => {
  const r = parseScoreFromOutput('running...\n{"score": 1234}');
  assert.equal(r.score, 1234);
  assert.deepEqual(r.scores, {});
});

test('命名多分数：取第一个作为主分数', () => {
  const r = parseScoreFromOutput('{"scores": {"CPU性能": 1234, "内存带宽": 980}}');
  assert.equal(r.score, 1234);
  assert.deepEqual(r.scores, { CPU性能: 1234, 内存带宽: 980 });
});

test('主分数与明细同时存在：score 优先', () => {
  const r = parseScoreFromOutput('{"score": 999, "scores": {"a": 1}}');
  assert.equal(r.score, 999);
  assert.deepEqual(r.scores, { a: 1 });
});

test('自下而上取最后一行有效 JSON', () => {
  const out = '{"score": 1}\nsomething\n{"score": 2}\ntrailing text';
  assert.equal(parseScoreFromOutput(out).score, 2);
});

test('跳过损坏与无效的 JSON 行', () => {
  const out = '{"score": 7}\n{"broken": \nnot json\n{"foo": "bar"}';
  const r = parseScoreFromOutput(out);
  assert.equal(r.score, 7);
});

test('非数字分数串与空值被忽略', () => {
  const r = parseScoreFromOutput('{"scores": {"bad": "abc", "empty": "", "null": null, "ok": 5}}');
  assert.deepEqual(r.scores, { ok: 5 });
  assert.equal(r.score, 5);
});

test('空输出与无分数对象返回 0 / 空对象', () => {
  assert.deepEqual(parseScoreFromOutput(''), { score: 0, scores: {} });
  assert.deepEqual(parseScoreFromOutput('no json here'), { score: 0, scores: {} });
});

test('数组 JSON 不被当作分数对象', () => {
  const r = parseScoreFromOutput('[{"score": 5}]');
  assert.deepEqual(r, { score: 0, scores: {} });
});

test('collectScoreNames 按首次出现顺序去重', () => {
  const names = collectScoreNames([
    { scores: { a: 1, b: 2 } },
    { scores: { b: 3, c: 4 } },
    {},
  ]);
  assert.deepEqual(names, ['a', 'b', 'c']);
});

test('buildScoreSeries：缺失值补 null，无命名分数返回 undefined', () => {
  assert.equal(buildScoreSeries([{ scores: undefined }, {}]), undefined);
  const series = buildScoreSeries([{ scores: { a: 1 } }, {}, { scores: { a: 3 } }]);
  assert.deepEqual(series, { a: [1, null, 3] });
});

test('scoreEntries 保留插入顺序', () => {
  assert.deepEqual(scoreEntries({ x: 1, y: 2 }), [
    { name: 'x', value: 1 },
    { name: 'y', value: 2 },
  ]);
  assert.deepEqual(scoreEntries(undefined), []);
});
