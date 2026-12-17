/**
 * 分析图表配置构造单测（node:test，零依赖）
 *
 * 锁住「数据 → ECharts option」的映射关系（名称/数值/分类顺序），
 * 这类纯函数一旦漂移，智能分析页与 AI 画布会各画一套。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildImpactPieOption,
  buildImpactBarOption,
  buildEffectLineOption,
  buildWaterfallOption,
} from '../src/utils/analysisCharts.ts';

const features = [
  { feature: 'freq', shap_importance: 0.6, xgb_importance: 0.5, correlation: 0.4, impact_ratio: 60 },
  { feature: 'prefetch', shap_importance: 0.4, xgb_importance: 0.3, correlation: 0.2, impact_ratio: 40 },
];

test('影响比重饼图：空数据显示 null', () => {
  assert.equal(buildImpactPieOption(undefined), null);
  assert.equal(buildImpactPieOption([]), null);
});

test('影响比重饼图：名称与数值来自 impact_ratio', () => {
  const opt = buildImpactPieOption(features);
  assert.equal(opt.series[0].type, 'pie');
  assert.deepEqual(opt.series[0].data, [
    { name: 'freq', value: 60 },
    { name: 'prefetch', value: 40 },
  ]);
});

test('SHAP 柱图：类别与数值一一对应', () => {
  const opt = buildImpactBarOption(features);
  assert.deepEqual(opt.xAxis.data, ['freq', 'prefetch']);
  assert.deepEqual(opt.series[0].data, [0.6, 0.4]);
  assert.equal(opt.yAxis.name, 'SHAP 重要性');
});

test('SHAP 柱图：空数据返回 null', () => {
  assert.equal(buildImpactBarOption(undefined), null);
});

test('单参数曲线：双轴各自取 actual_y / shap', () => {
  const data = [
    { x: 1, shap: 0.1, actual_y: 100 },
    { x: 2, shap: -0.2, actual_y: 120 },
  ];
  const opt = buildEffectLineOption('freq', data);
  assert.deepEqual(opt.xAxis.data, [1, 2]);
  assert.equal(opt.xAxis.name, 'freq');
  assert.deepEqual(opt.series[0].data, [100, 120]);
  assert.deepEqual(opt.series[1].data, [0.1, -0.2]);
  assert.equal(opt.series[1].yAxisIndex, 1);
});

test('单参数曲线：空数组也能构造（不抛错）', () => {
  const opt = buildEffectLineOption('x', []);
  assert.deepEqual(opt.xAxis.data, []);
  assert.deepEqual(opt.series[0].data, []);
});

test('瀑布图：空数据显示 null', () => {
  assert.equal(buildWaterfallOption(null), null);
  assert.equal(buildWaterfallOption(undefined), null);
});

test('瀑布图：分类顺序为基础值 + 特征 + 预测值', () => {
  const opt = buildWaterfallOption({
    base_value: 100,
    features: [
      { feature: 'freq', value: 3, shap: 20 },
      { feature: 'pf', value: 1, shap: -10 },
    ],
    final_prediction: 110,
  });
  assert.deepEqual(opt.xAxis.data, ['基础值', 'freq', 'pf', '预测值']);
  // 第一个 series 为透明占位，第二个为可见柱
  assert.equal(opt.series[1].data.length, 4);
  assert.equal(opt.series[1].data[0].value, 100); // 基础值
});

test('瀑布图：透明占位柱按累计值计算（正贡献从累计起点画）', () => {
  const opt = buildWaterfallOption({
    base_value: 100,
    features: [{ feature: 'freq', value: 3, shap: 20 }],
    final_prediction: 120,
  });
  const invisible = opt.series[0].data;
  // 基础值 0、正贡献从累计起点 100 开始画、末柱 0
  assert.deepEqual(invisible, [0, 100, 0]);
});

test('瀑布图：负贡献的透明柱起点 = 累计 + shap', () => {
  const opt = buildWaterfallOption({
    base_value: 100,
    features: [{ feature: 'x', value: 1, shap: -30 }],
    final_prediction: 70,
  });
  // cumulative: [100, 70]; 负贡献 invisible = prev + curr = 70
  assert.deepEqual(opt.series[0].data, [0, 70, 0]);
});

test('瀑布图：tooltip formatter 输出基础值/特征/预测值文案', () => {
  const opt = buildWaterfallOption({
    base_value: 100,
    features: [{ feature: 'freq', value: 3, shap: 20 }],
    final_prediction: 120,
  });
  const fmt = opt.tooltip.formatter;
  assert.equal(fmt([{ dataIndex: 0 }]), '基础值: 100.00');
  assert.equal(fmt([{ dataIndex: 2 }]), '最终预测: 120.00');
  assert.match(fmt([{ dataIndex: 1 }]), /freq=3/);
  assert.match(fmt([{ dataIndex: 1 }]), /SHAP: \+20\.00/);
});

test('瀑布图：柱子颜色按基础/正负贡献/预测区分', () => {
  const opt = buildWaterfallOption({
    base_value: 100,
    features: [
      { feature: 'up', value: 1, shap: 5 },
      { feature: 'down', value: 1, shap: -5 },
    ],
    final_prediction: 100,
  });
  const colors = opt.series[1].data.map((d) => d.itemStyle.color);
  assert.equal(colors[0], '#8c8c8c');
  assert.equal(colors[1], '#52c41a');
  assert.equal(colors[2], '#ff4d4f');
  assert.equal(colors[3], '#1890ff');
});
