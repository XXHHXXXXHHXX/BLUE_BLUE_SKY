/** BMC Sensor 表达式求值单测（node:test，零依赖） */
import test from 'node:test';
import assert from 'node:assert/strict';

test('buildSensorLookup：名称规范化 + 同名取第一条 + 空名跳过', async () => {
  const { buildSensorLookup } = await import('../src/utils/bmcExpression.ts');
  const lookup = buildSensorLookup([
    { sensorName: ' CPU0 PWR ', value: 100 },
    { sensorName: 'cpu0 pwr', value: 999 },
    { sensorName: '', value: 5 },
    { sensorName: 'FAN1', value: null },
  ]);
  assert.equal(lookup.get('cpu0 pwr'), 100);
  assert.equal(lookup.get('fan1'), null);
  assert.equal(lookup.has(''), false);
});

test('evaluateBmcExpression：单名称查表，空表达式/不存在/NaN 返回 null', async () => {
  const { buildSensorLookup, evaluateBmcExpression } = await import('../src/utils/bmcExpression.ts');
  const lookup = buildSensorLookup([
    { sensorName: 'CPU0 PWR', value: 120 },
    { sensorName: 'BAD', value: Number('abc') },
  ]);
  assert.equal(evaluateBmcExpression('cpu0 pwr', lookup), 120);
  assert.equal(evaluateBmcExpression('   ', lookup), null);
  assert.equal(evaluateBmcExpression('MISSING', lookup), null);
  assert.equal(evaluateBmcExpression('BAD', lookup), null);
});

test('evaluateBmcExpression：四则运算与除零/缺值返回 null', async () => {
  const { buildSensorLookup, evaluateBmcExpression } = await import('../src/utils/bmcExpression.ts');
  const lookup = buildSensorLookup([
    { sensorName: 'A', value: 100 },
    { sensorName: 'B', value: 4 },
    { sensorName: 'ZERO', value: 0 },
  ]);
  assert.equal(evaluateBmcExpression('A+B', lookup), 104);
  assert.equal(evaluateBmcExpression('A - B', lookup), 96);
  assert.equal(evaluateBmcExpression('A*B', lookup), 400);
  assert.equal(evaluateBmcExpression('A/B', lookup), 25);
  assert.equal(evaluateBmcExpression('A/ZERO', lookup), null);
  assert.equal(evaluateBmcExpression('A/MISSING', lookup), null);
});
