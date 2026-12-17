/**
 * 数值格式化与阈值颜色单测（node:test，零依赖）
 *
 * 这些函数直接决定监控页展示，锁住单位换算边界与阈值分档。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatVoltage,
  formatCurrent,
  formatPower,
  formatEfficiency,
  formatTemperature,
  formatRPM,
  getDefaultFieldUnit,
  formatValueWithUnit,
  getTemperatureColor,
  getEfficiencyColor,
  getLossColor,
  isTemperatureAbnormal,
  isTemperatureWarning,
  getTemperatureLevel,
  isEfficiencyAbnormal,
  isEfficiencyWarning,
  getEfficiencyLevel,
  getNodeDisplayLabel,
  getFieldThresholdColor,
  getThresholdColorForField,
} from '../src/utils/formatters.ts';

test('单位换算：小值转 mV/mA，大值转 kW', () => {
  assert.equal(formatVoltage(0.85), '850mV');
  assert.equal(formatVoltage(12), '12.0V');
  assert.equal(formatCurrent(0.5), '500mA');
  assert.equal(formatCurrent(2), '2.0A');
  assert.equal(formatPower(950), '950.0W');
  assert.equal(formatPower(1500), '1.50kW');
});

test('格式化：null/undefined/NaN 统一返回 NA', () => {
  for (const fn of [formatVoltage, formatCurrent, formatPower, formatEfficiency, formatTemperature]) {
    assert.equal(fn(null), 'NA');
    assert.equal(fn(undefined), 'NA');
    assert.equal(fn(NaN), 'NA');
  }
  assert.equal(formatRPM(undefined), 'NA');
});

test('百分比、温度、转速格式', () => {
  assert.equal(formatEfficiency(92.345), '92.3%');
  assert.equal(formatTemperature(45.67), '45.7°C');
  assert.equal(formatRPM(12000), '12000 RPM');
});

test('按字段名推断默认单位', () => {
  assert.equal(getDefaultFieldUnit('cpu_temp'), '°C');
  assert.equal(getDefaultFieldUnit('inputVoltage'), 'V');
  assert.equal(getDefaultFieldUnit('fan_rpm'), 'RPM');
  assert.equal(getDefaultFieldUnit('linkSpeed'), '');
  assert.equal(getDefaultFieldUnit('cpuUsagePercent'), '%');
  assert.equal(getDefaultFieldUnit('unknown'), '');
});

test('formatValueWithUnit：undefined 走默认单位换算', () => {
  assert.equal(formatValueWithUnit(0.9, 'voltage'), '900mV');
  assert.equal(formatValueWithUnit(45, 'cpu_temp'), '45.0°C');
});

test('formatValueWithUnit：空单位与自定义单位只做两位小数', () => {
  assert.equal(formatValueWithUnit(3.14159, 'x', ''), '3.14');
  assert.equal(formatValueWithUnit(3.14159, 'x', 'W'), '3.14W');
});

test('formatValueWithUnit：非数字字符串原样返回', () => {
  assert.equal(formatValueWithUnit('N/A', 'x', ''), 'N/A');
  assert.equal(formatValueWithUnit('abc', 'x'), 'abc');
  assert.equal(formatValueWithUnit(null, 'x'), 'NA');
});

test('温度颜色分档', () => {
  assert.equal(getTemperatureColor(NaN), '#999');
  assert.equal(getTemperatureColor(39), '#52c41a');
  assert.equal(getTemperatureColor(50), '#faad14');
  assert.equal(getTemperatureColor(70), '#ff7a45');
  assert.equal(getTemperatureColor(85), '#ff4d4f');
});

test('效率颜色分档', () => {
  assert.equal(getEfficiencyColor(NaN), '#999');
  assert.equal(getEfficiencyColor(96), '#52c41a');
  assert.equal(getEfficiencyColor(91), '#73d13d');
  assert.equal(getEfficiencyColor(86), '#faad14');
  assert.equal(getEfficiencyColor(80), '#ff4d4f');
});

test('损耗颜色五档', () => {
  assert.equal(getLossColor(NaN), '#999');
  assert.equal(getLossColor(10), '#52c41a');
  assert.equal(getLossColor(30), '#a0d911');
  assert.equal(getLossColor(60), '#faad14');
  assert.equal(getLossColor(80), '#ff7a45');
  assert.equal(getLossColor(120), '#f5222d');
});

test('温度异常/警告/级别', () => {
  assert.equal(isTemperatureAbnormal(80), true);
  assert.equal(isTemperatureAbnormal(79.9), false);
  assert.equal(isTemperatureAbnormal(null), false);
  assert.equal(isTemperatureWarning(60), true);
  assert.equal(isTemperatureWarning(80), false);
  assert.equal(getTemperatureLevel(undefined), 'normal');
  assert.equal(getTemperatureLevel(65), 'warning');
  assert.equal(getTemperatureLevel(80), 'critical');
});

test('效率异常/警告/级别', () => {
  assert.equal(isEfficiencyAbnormal(84.9), true);
  assert.equal(isEfficiencyAbnormal(85), false);
  assert.equal(isEfficiencyWarning(85), true);
  assert.equal(isEfficiencyWarning(90), false);
  assert.equal(getEfficiencyLevel(null), 'normal');
  assert.equal(getEfficiencyLevel(87), 'warning');
  assert.equal(getEfficiencyLevel(80), 'critical');
});

test('节点显示标签：有别名显示「别名 (类型)」', () => {
  assert.equal(getNodeDisplayLabel({ displayAlias: '主CPU', nodeType: 'cpu' }), '主CPU (CPU)');
  assert.equal(getNodeDisplayLabel({ displayAlias: 'X', nodeType: 'custom_type' }), 'X (CUSTOM_TYPE)');
  assert.equal(getNodeDisplayLabel({ label: '原始' }), '原始');
  assert.equal(getNodeDisplayLabel({ nodeType: 'ac' }), 'ac');
});

test('字段阈值颜色：命中区间返回颜色，边界左闭右开', () => {
  const cfg = [{ fieldKey: 'temp', ranges: [{ min: 0, max: 50, color: 'g' }, { min: 50, max: 100, color: 'r' }] }];
  assert.equal(getFieldThresholdColor(49.9, cfg), 'g');
  assert.equal(getFieldThresholdColor(50, cfg), 'r');
  assert.equal(getFieldThresholdColor(100, cfg), undefined);
  assert.equal(getFieldThresholdColor(null, cfg), undefined);
  assert.equal(getFieldThresholdColor(10, undefined), undefined);
});

test('字段阈值颜色：自定义优先，缺失时回落默认', () => {
  const custom = [{ fieldKey: 'temp', ranges: [{ min: 0, max: 100, color: 'custom' }] }];
  const defaults = { a: [{ fieldKey: 'power', ranges: [{ min: 0, max: 100, color: 'default' }] }] };
  assert.equal(getThresholdColorForField(50, 'temp', custom, defaults), 'custom');
  assert.equal(getThresholdColorForField(50, 'power', custom, defaults), 'default');
  assert.equal(getThresholdColorForField(50, 'other', custom, defaults), undefined);
});
