/**
 * 图表导出的纯函数单测（node:test，零依赖）
 *
 * 只覆盖不依赖 DOM 的部分：文件名清洗、从 ECharts 实例取 dataURL 的容错。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeFilename, getChartDataUrl } from '../src/utils/chartExport.ts';

test('sanitizeFilename：替换 Windows 非法字符', () => {
  assert.equal(sanitizeFilename('a/b\\c:d*e?f"g<h>i|j'), 'a_b_c_d_e_f_g_h_i_j');
});

test('sanitizeFilename：空值与全空返回 chart', () => {
  assert.equal(sanitizeFilename(''), 'chart');
  assert.equal(sanitizeFilename(undefined), 'chart');
  assert.equal(sanitizeFilename('   '), 'chart');
  assert.equal(sanitizeFilename('///'), '___');
});

test('sanitizeFilename：正常文件名原样保留（含中文与空格）', () => {
  assert.equal(sanitizeFilename('性能 趋势图'), '性能 趋势图');
});

test('getChartDataUrl：实例缺失返回 null', () => {
  assert.equal(getChartDataUrl(null), null);
  assert.equal(getChartDataUrl(undefined), null);
});

test('getChartDataUrl：实例已销毁返回 null', () => {
  assert.equal(getChartDataUrl({ getDataURL: () => 'data:x', isDisposed: () => true }), null);
});

test('getChartDataUrl：正常取 PNG dataURL（2 倍像素、白底）', () => {
  let opts;
  const url = getChartDataUrl({
    getDataURL: (o) => {
      opts = o;
      return 'data:image/png;base64,AAA';
    },
  });
  assert.equal(url, 'data:image/png;base64,AAA');
  assert.deepEqual(opts, { type: 'png', pixelRatio: 2, backgroundColor: '#fff' });
});

test('getChartDataUrl：getDataURL 抛错时返回 null', () => {
  assert.equal(getChartDataUrl({ getDataURL: () => { throw new Error('boom'); } }), null);
});
