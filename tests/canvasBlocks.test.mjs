/**
 * 服务端画布块构建单测（node:test，零依赖）
 *
 * 锁住「render* 工具入参 → 画布块」的纯逻辑：这是生成式 UI 的唯一真源，
 * 服务端与浏览器共用，任何漂移都会让落库的图与实际展示不一致。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCanvasBlocks, mergeCanvasBlock, normalizeFormula } from '../src/utils/canvasBlocks.ts';

test('renderMetrics：产出单块，id/title/metrics 透传', () => {
  const r = buildCanvasBlocks('renderMetrics', {
    id: 'm1',
    title: '核心指标',
    metrics: [{ label: 'R²', value: 0.9 }],
  });
  assert.equal(r.ok, true);
  assert.equal(r.blocks.length, 1);
  assert.equal(r.blocks[0].id, 'm1');
  assert.equal(r.blocks[0].type, 'metrics');
  assert.deepEqual(r.blocks[0].metrics, [{ label: 'R²', value: 0.9 }]);
});

test('renderMetrics：空 metrics 返回 ok:false 且无块', () => {
  const r = buildCanvasBlocks('renderMetrics', { id: 'm', metrics: [] });
  assert.equal(r.ok, false);
  assert.equal(r.blocks.length, 0);
});

test('renderChart 简单模式：自动推断数值字段生成 bar option', () => {
  const r = buildCanvasBlocks('renderChart', {
    id: 'c1',
    chartType: 'bar',
    xField: 'name',
    data: [
      { name: 'a', v: 1 },
      { name: 'b', v: 2 },
    ],
  });
  assert.equal(r.ok, true);
  const block = r.blocks[0];
  assert.equal(block.type, 'chart');
  const opt = block.echartsOption;
  assert.deepEqual(opt.xAxis.data, ['a', 'b']);
  assert.equal(opt.series[0].type, 'bar');
  assert.deepEqual(opt.series[0].data, [1, 2]);
});

test('renderChart：无 data 且无 option 返回 ok:false', () => {
  const r = buildCanvasBlocks('renderChart', { id: 'c', chartType: 'bar' });
  assert.equal(r.ok, false);
});

test('renderTable：超过 500 行截断', () => {
  const rows = Array.from({ length: 600 }, (_, i) => ({ i }));
  const r = buildCanvasBlocks('renderTable', { id: 't', columns: [{ key: 'i', title: 'i' }], rows });
  assert.equal(r.ok, true);
  assert.equal(r.blocks[0].rows.length, 500);
});

test('renderFormula：LaTeX 片段被转成可读文本', () => {
  const r = buildCanvasBlocks('renderFormula', { id: 'f', formula: '\\frac{a}{b}' });
  assert.equal(r.ok, true);
  assert.equal(r.blocks[0].type, 'formula');
  assert.match(String(r.blocks[0].formula), /a/);
  assert.match(String(r.blocks[0].formula), /b/);
});

test('renderAnalysisResult：一次产出多个块（指标+表格+说明）', () => {
  const r = buildCanvasBlocks('renderAnalysisResult', {
    idPrefix: 'an',
    result: {
      model_type: 'xgboost',
      model_r2: 0.85,
      samples: 100,
      features: ['a', 'b'],
      optimal_point: { values: { a: 1 }, predicted_score: 99 },
      algorithm_note: '说明文本',
    },
  });
  assert.equal(r.ok, true);
  assert.ok(r.blocks.length >= 3);
  const ids = r.blocks.map((b) => b.id);
  assert.ok(ids.includes('an-metrics'));
  assert.ok(ids.includes('an-optimal'));
  assert.ok(ids.includes('an-notes'));
});

test('setCanvasTitle / clearCanvas：不产出块，返回 canvasAction', () => {
  const t = buildCanvasBlocks('setCanvasTitle', { title: '标题' });
  assert.deepEqual(t.canvasAction, { type: 'setTitle', title: '标题' });
  assert.equal(t.blocks.length, 0);
  const c = buildCanvasBlocks('clearCanvas', {});
  assert.deepEqual(c.canvasAction, { type: 'clear' });
});

test('未知工具返回 ok:false', () => {
  const r = buildCanvasBlocks('nope', {});
  assert.equal(r.ok, false);
});

test('mergeCanvasBlock：同 id 覆盖并递增 revision，保留 createdAt', () => {
  let list = mergeCanvasBlock([], { id: 'x', type: 'markdown', content: 'v1' });
  assert.equal(list[0].revision, 1);
  const created = list[0].createdAt;
  list = mergeCanvasBlock(list, { id: 'x', type: 'markdown', content: 'v2' });
  assert.equal(list.length, 1);
  assert.equal(list[0].revision, 2);
  assert.equal(list[0].content, 'v2');
  assert.equal(list[0].createdAt, created);
});

test('mergeCanvasBlock：不同 id 追加', () => {
  let list = mergeCanvasBlock([], { id: 'a', type: 'metrics', metrics: [] });
  list = mergeCanvasBlock(list, { id: 'b', type: 'markdown', content: 'x' });
  assert.equal(list.length, 2);
});

test('normalizeFormula：\\sum 带上下标', () => {
  const s = normalizeFormula('\\sum_{i=1}^{n} x_i');
  assert.match(s, /Σ/);
  assert.match(s, /n/);
});
