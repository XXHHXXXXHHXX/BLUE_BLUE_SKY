/** AI 计算工具口径单测（node:test，零依赖） */
import test from 'node:test';
import assert from 'node:assert/strict';

test('calculateTool：基础四则与括号', async () => {
  const { calculateTool } = await import('../src/utils/aiTools.ts');
  assert.equal(calculateTool({ expression: '(100 + 200) / 3' }).result, 100);
  assert.equal(calculateTool({ expression: '2 * 3 - 4' }).result, 2);
  assert.equal(calculateTool({ expression: '7 % 4' }).result, 3);
});

test('calculateTool：^ 作为乘方而非异或', async () => {
  const { calculateTool } = await import('../src/utils/aiTools.ts');
  assert.equal(calculateTool({ expression: '2^3' }).result, 8);
  // JS ** 右结合：2**(3**2) = 512
  assert.equal(calculateTool({ expression: '2^3^2' }).result, 512);
  assert.equal(calculateTool({ expression: '2**10' }).result, 1024);
});

test('calculateTool：非法字符/科学计数法直接报错，不静默剔除', async () => {
  const { calculateTool } = await import('../src/utils/aiTools.ts');
  assert.ok(calculateTool({ expression: '' }).error);
  assert.ok(calculateTool({ expression: '1e3' }).error);
  assert.ok(calculateTool({ expression: 'alert(1)' }).error);
  assert.ok(calculateTool({ expression: '1,000+2' }).error);
});

test('calculateTool：除以 0 / 非有限结果报错', async () => {
  const { calculateTool } = await import('../src/utils/aiTools.ts');
  assert.ok(calculateTool({ expression: '1/0' }).error);
  assert.ok(calculateTool({ expression: '0/0' }).error);
});

test('currentTimeTool：返回 ISO 与本地时区', async () => {
  const { currentTimeTool } = await import('../src/utils/aiTools.ts');
  const t = currentTimeTool();
  assert.ok(!Number.isNaN(new Date(t.iso).getTime()));
  assert.equal(typeof t.timezone, 'string');
  assert.equal(typeof t.locale, 'string');
});
