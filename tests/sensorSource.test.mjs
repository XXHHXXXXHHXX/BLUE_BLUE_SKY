/** BMC sensor 输出解析单测（node:test，零依赖） */
import test from 'node:test';
import assert from 'node:assert/strict';

const HEADER = 'sensor id | sensor name | value | unit | status | lnr | lc | lnc | unc | uc | unr | phys | nhys';

test('parseSensorOutput：表头前跳过、分隔线跳过、正常行解析', async () => {
  const { parseSensorOutput } = await import('../src/server/bmc/sensorSource.ts');
  const output = [
    'some banner line',
    HEADER,
    '|-- ...',
    '0x5 | 1712 Core Temp | 37.000 | degrees C | ok | na | na | na | 105.000 | na | na | 2.000 | 2.000',
  ].join('\n');
  const sensors = parseSensorOutput(output);
  assert.equal(sensors.length, 1);
  assert.deepEqual(
    { id: sensors[0].sensorId, name: sensors[0].sensorName, value: sensors[0].value, unit: sensors[0].unit },
    { id: '0x5', name: '1712 Core Temp', value: 37, unit: 'degrees C' },
  );
  // 缺省列统一补 null（本行有 13 列，第 6 列是 na 原样保留；第 14 列起缺省为 null）
  assert.equal(sensors[0].lc, 'na');
  assert.equal(sensors[0].nhys, '2.000');
});

test('parseSensorOutput：na/非数字值为 null，非 0x 行忽略，空输出返回空数组', async () => {
  const { parseSensorOutput } = await import('../src/server/bmc/sensorSource.ts');
  const output = [HEADER, '0x1 | PWR | na | W | ok', '0x2 | TEMP | abc | C | ok', 'x9 | BAD | 1 | W | ok'].join('\n');
  const sensors = parseSensorOutput(output);
  assert.equal(sensors.length, 2);
  assert.equal(sensors[0].value, null);
  assert.equal(sensors[1].value, null);
  assert.equal(parseSensorOutput('').length, 0);
});

test('parseSensorOutput：列数不足 5 的数据行被丢弃', async () => {
  const { parseSensorOutput } = await import('../src/server/bmc/sensorSource.ts');
  const output = [HEADER, '0x1 | PWR | 12'].join('\n');
  assert.equal(parseSensorOutput(output).length, 0);
});
