/**
 * CPU 电源域构建单测（node:test，零依赖）
 *
 * buildCPUPowerDomains 只返回「用户配置了且取到实际值」的域与测量项，
 * 未配置时返回空数组（详情弹窗显示暂无数据）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCPUPowerDomains,
  CPU_POWER_DOMAINS,
  CPU_POWER_DOMAIN_FIELD_DEFS,
} from '../src/types/power.ts';

const keyOf = (domain, measure) =>
  CPU_POWER_DOMAIN_FIELD_DEFS.find((d) => d.domain === domain && d.measure === measure).fieldKey;

test('未配置任何电源域字段时返回空数组', () => {
  assert.deepEqual(buildCPUPowerDomains({}, undefined), []);
  assert.deepEqual(buildCPUPowerDomains({ power: 100 }, undefined), []);
});

test('只配置单域时只返回该域', () => {
  const mapped = {
    [keyOf('TA_CORE_DVFS', 'voltage')]: 0.85,
    [keyOf('TA_CORE_DVFS', 'power')]: 12.5,
  };
  const out = buildCPUPowerDomains(mapped, undefined);
  assert.equal(out.length, 1);
  assert.deepEqual(out[0], { name: 'TA_CORE_DVFS', voltage: 0.85, power: 12.5 });
});

test('多域按定义顺序返回', () => {
  const mapped = {
    [keyOf('SERDES', 'current')]: 2,
    [keyOf('DDRIO', 'voltage')]: 1.1,
  };
  const out = buildCPUPowerDomains(mapped, undefined);
  assert.deepEqual(out.map((d) => d.name), ['DDRIO', 'SERDES']);
});

test('null / 空串 / 非数字不产生测量项，整域无有效值则不返回', () => {
  const mapped = {
    [keyOf('DDRIO', 'voltage')]: null,
    [keyOf('DDRIO', 'current')]: '',
    [keyOf('DDRIO', 'power')]: 'abc',
    [keyOf('SERDES', 'voltage')]: 0.9,
  };
  const out = buildCPUPowerDomains(mapped, undefined);
  assert.deepEqual(out, [{ name: 'SERDES', voltage: 0.9 }]);
});

test('字符串数字会被转成 number', () => {
  const mapped = { [keyOf('UNCORE_DVFS', 'power')]: '7.5' };
  const out = buildCPUPowerDomains(mapped, undefined);
  assert.equal(out[0].power, 7.5);
  assert.equal(typeof out[0].power, 'number');
});

test('0 是有效值（不能被当假值丢掉）', () => {
  const mapped = { [keyOf('IO_NB_AVS', 'current')]: 0 };
  const out = buildCPUPowerDomains(mapped, undefined);
  assert.deepEqual(out, [{ name: 'IO_NB_AVS', current: 0 }]);
});

test('不读取未在 mapped 中出现的字段（不继承 existing）', () => {
  const mapped = { [keyOf('IO_NA_AVS', 'power')]: 3 };
  const out = buildCPUPowerDomains(mapped, [{ name: 'IO_NA_AVS', voltage: 9 }]);
  assert.deepEqual(out, [{ name: 'IO_NA_AVS', power: 3 }]);
});

test('CPU_POWER_DOMAINS 与字段定义一致（7 个域，去重有序）', () => {
  assert.equal(CPU_POWER_DOMAINS.length, 7);
  assert.equal(new Set(CPU_POWER_DOMAINS).size, 7);
  assert.deepEqual(CPU_POWER_DOMAINS, [
    'TA_CORE_DVFS', 'DDRIO', 'TB_CORE_DVFS', 'IO_NB_AVS', 'UNCORE_DVFS', 'IO_NA_AVS', 'SERDES',
  ]);
});
