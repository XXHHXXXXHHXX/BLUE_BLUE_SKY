/**
 * 监控图表 tooltip 格式化单测（node:test，零依赖）
 *
 * formatAxisTooltip 决定监控曲线悬浮框内容（迭代/参数 + 多列数值），
 * 列数分档与数值精度一旦漂移，图表可读性会明显下降。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getScrollLegend,
  tooltipBase,
  formatAxisTooltip,
} from '../src/utils/monitorChartFormat.ts';

test('getScrollLegend：可滚动图例，底部、小字号', () => {
  const legend = getScrollLegend(['a', 'b']);
  assert.deepEqual(legend.data, ['a', 'b']);
  assert.equal(legend.type, 'scroll');
  assert.equal(legend.bottom, 0);
  assert.deepEqual(legend.textStyle, { fontSize: 11 });
});

test('tooltipBase：轴触发 + confine', () => {
  assert.equal(tooltipBase.trigger, 'axis');
  assert.equal(tooltipBase.confine, true);
});

test('formatAxisTooltip：空参数返回空串', () => {
  assert.equal(formatAxisTooltip([], () => undefined), '');
});

test('formatAxisTooltip：输出迭代与参数行', () => {
  const html = formatAxisTooltip(
    [{ dataIndex: 0, value: 1.5, marker: '<b>●</b>', seriesName: '功耗' }],
    () => ({ iteration: 3, iterationLabel: '3.0GHz' }),
  );
  assert.match(html, /迭代: 3/);
  assert.match(html, /参数: 3\.0GHz/);
  assert.match(html, /功耗: 1\.5000/);
});

test('formatAxisTooltip：缺失上下文时显示 - 与空参数', () => {
  const html = formatAxisTooltip([{ dataIndex: 9, value: 2, marker: '', seriesName: 'x' }], () => undefined);
  assert.match(html, /迭代: -/);
  assert.match(html, /参数: <br\/>/);
});

test('formatAxisTooltip：空/缺失值显示 -', () => {
  const html = formatAxisTooltip(
    [
      { dataIndex: 0, value: undefined, marker: '', seriesName: 'a' },
      { dataIndex: 0, value: null, marker: '', seriesName: 'b' },
    ],
    () => ({ iteration: 1 }),
  );
  assert.match(html, /a: -/);
  assert.match(html, /b: -/);
});

test('formatAxisTooltip：列数分档 1/2/3', () => {
  const ctx = () => ({ iteration: 1 });
  const one = formatAxisTooltip([{ dataIndex: 0, value: 1, marker: '', seriesName: 'a' }], ctx);
  assert.match(one, /repeat\(1,1fr\)/);
  const six = formatAxisTooltip(
    Array.from({ length: 6 }, (_, i) => ({ dataIndex: 0, value: i, marker: '', seriesName: `s${i}` })),
    ctx,
  );
  assert.match(six, /repeat\(2,1fr\)/);
  const eleven = formatAxisTooltip(
    Array.from({ length: 11 }, (_, i) => ({ dataIndex: 0, value: i, marker: '', seriesName: `s${i}` })),
    ctx,
  );
  assert.match(eleven, /repeat\(3,1fr\)/);
});

test('formatAxisTooltip：headerExtra 插入在参数行之后', () => {
  const html = formatAxisTooltip(
    [{ dataIndex: 0, value: 1, marker: '', seriesName: 'a' }],
    () => ({ iteration: 2 }),
    (ctx) => `分数: ${ctx?.score ?? '-'}<br/>`,
  );
  assert.match(html, /参数: <br\/>分数: -<br\/>/);
});
