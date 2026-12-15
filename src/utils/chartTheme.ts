/**
 * 图表皮肤：墨色 + 强调黄
 *
 * 终末地风格里图表不用红绿，用墨色梯度区分序列，
 * 黄色只作为“这里 / 需要注意”的填充。
 *
 * 使用：app/layout.tsx 里挂 <ChartTheme />（客户端组件）注册全局默认主题；
 * 需要显式指定调色板的地方复用 EF_PALETTE。
 */
import * as echarts from 'echarts';

/**
 * 序列调色板：保留清晰可区分的彩色（蓝、青、紫、橙、绿、品红），
 * 让图表里不同序列一眼能分开；强调黄只留最后一档给“当前 / 需要看”。
 */
export const EF_PALETTE = [
  '#1677ff',
  '#13c2c2',
  '#722ed1',
  '#fa8c16',
  '#52c41a',
  '#eb2f96',
  '#2f54eb',
  '#8A8A85',
];

/** 语义色：数据本身有正常/异常分级时使用（不用于界面装饰） */
export const EF_STATUS = {
  ok: '#3D7A2E',
  warn: '#8A6D00',
  critical: '#B3261E',
  idle: '#8A8A85',
};

const axisLabel = { color: '#5C5C5C', fontFamily: 'Saira, "Noto Sans SC", sans-serif', fontSize: 11 };
const splitLine = { lineStyle: { color: '#E7E7E4', type: 'solid' } };

/** 全局默认主题：坐标轴细线、眉标字体、无圆角、无渐变 */
export const ENDFIELD_CHART_THEME = {
  color: EF_PALETTE,
  backgroundColor: 'transparent',
  textStyle: {
    fontFamily: 'Saira, "Noto Sans SC", sans-serif',
    color: '#161616',
    fontSize: 12,
  },
  title: {
    textStyle: { color: '#161616', fontFamily: 'Saira, "Noto Sans SC", sans-serif', fontWeight: 700, fontSize: 13 },
    subtextStyle: { color: '#8A8A85', fontSize: 11 },
  },
  legend: {
    textStyle: { color: '#5C5C5C', fontFamily: 'Saira, "Noto Sans SC", sans-serif', fontSize: 11 },
    itemWidth: 10,
    itemHeight: 10,
    icon: 'rect',
  },
  tooltip: {
    backgroundColor: '#FFFFFF',
    borderColor: '#161616',
    borderWidth: 1,
    textStyle: { color: '#161616', fontFamily: 'Saira, "Noto Sans SC", sans-serif', fontSize: 12 },
    extraCssText: 'border-radius:0;box-shadow:none;',
    axisPointer: {
      lineStyle: { color: '#8A8A85', width: 1 },
      crossStyle: { color: '#8A8A85', width: 1 },
      label: { backgroundColor: '#161616', borderRadius: 0, color: '#ffffff' },
    },
  },
  grid: {
    borderColor: '#D9D9D6',
  },
  categoryAxis: {
    axisLine: { show: true, lineStyle: { color: '#D9D9D6' } },
    axisTick: { show: false },
    axisLabel,
    splitLine: { show: false },
    nameTextStyle: axisLabel,
  },
  valueAxis: {
    axisLine: { show: true, lineStyle: { color: '#D9D9D6' } },
    axisTick: { show: false },
    axisLabel,
    splitLine: { lineStyle: { color: '#EFEFEB', type: 'solid' } },
    nameTextStyle: axisLabel,
  },
  timeAxis: {
    axisLine: { show: true, lineStyle: { color: '#D9D9D6' } },
    axisLabel,
    splitLine: { show: false },
  },
  logAxis: {
    axisLine: { show: true, lineStyle: { color: '#D9D9D6' } },
    axisLabel,
    splitLine,
  },
  line: {
    symbol: 'none',
    lineStyle: { width: 2 },
  },
  bar: {
    itemStyle: { barBorderRadius: 0 },
  },
  pie: {
    itemStyle: { borderColor: '#FBFBF9', borderWidth: 1 },
  },
};

let registered = false;

/**
 * 注册全局默认主题；重复调用无副作用。
 * 同时覆盖 echarts 内置的 'default'，这样没有显式传 theme 的图表也会使用这套皮肤。
 * 图表 option 里显式给出的颜色仍然优先（数据语义色保持不变）。
 */
export function registerEndfieldChartTheme(): void {
  if (registered) return;
  echarts.registerTheme('endfield', ENDFIELD_CHART_THEME);
  echarts.registerTheme('default', ENDFIELD_CHART_THEME);
  registered = true;
}
