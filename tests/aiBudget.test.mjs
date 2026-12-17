/**
 * 前端模型输入预算单测（node:test，零依赖）
 *
 * 规则：成功一次后缓存不再请求；并发调用复用同一个请求；失败降级到兜底预算且不抛错。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

/** 每次 import 都需要一份全新的模块（模块内有 cache/inflight 状态） */
async function freshModule() {
  const url = new URL('../src/utils/aiBudget.ts', import.meta.url);
  url.search = `?t=${Math.random()}`;
  return import(url.href);
}

function stubFetch(impl) {
  const previous = globalThis.fetch;
  globalThis.fetch = impl;
  return () => {
    if (previous === undefined) delete globalThis.fetch;
    else globalThis.fetch = previous;
  };
}

test('成功响应写入缓存，第二次调用不再发请求', async () => {
  const m = await freshModule();
  let calls = 0;
  const restore = stubFetch(async () => {
    calls += 1;
    return {
      json: async () => ({
        success: true,
        capabilities: {
          contextWindow: 900000,
          maxOutputTokens: 32000,
          reserveTokens: 20000,
          inputBudget: 800000,
          source: 'probe',
          modelName: 'dsv41',
        },
      }),
    };
  });
  try {
    const first = await m.getModelCapabilities();
    const second = await m.getModelCapabilities();
    assert.equal(calls, 1);
    assert.equal(first.inputBudget, 800000);
    assert.equal(second.modelName, 'dsv41');
    // 缓存后同步访问器也拿到同一份预算
    assert.equal(m.currentInputBudget(), 800000);
  } finally {
    restore();
  }
});

test('并发调用只发一次请求（inflight 复用）', async () => {
  const m = await freshModule();
  let calls = 0;
  let resolveJson;
  const restore = stubFetch(() => {
    calls += 1;
    return new Promise((resolve) => {
      resolveJson = () => resolve({ json: async () => ({ success: true, capabilities: { inputBudget: 123 } }) });
    });
  });
  try {
    const p1 = m.getModelCapabilities();
    const p2 = m.getModelCapabilities();
    assert.equal(calls, 1);
    resolveJson();
    const [a, b] = await Promise.all([p1, p2]);
    assert.equal(a.inputBudget, 123);
    assert.equal(b.inputBudget, 123);
  } finally {
    restore();
  }
});

test('请求抛错时降级到兜底预算且不抛错', async () => {
  const m = await freshModule();
  const restore = stubFetch(async () => { throw new Error('network down'); });
  try {
    const caps = await m.getModelCapabilities();
    assert.equal(caps.source, 'default');
    assert.equal(caps.inputBudget, m.FALLBACK_INPUT_BUDGET);
    assert.equal(caps.contextWindow, m.FALLBACK_INPUT_BUDGET * 2);
    assert.equal(m.currentInputBudget(), m.FALLBACK_INPUT_BUDGET);
  } finally {
    restore();
  }
});

test('success=false 也降级到兜底预算', async () => {
  const m = await freshModule();
  const restore = stubFetch(async () => ({ json: async () => ({ success: false }) }));
  try {
    const caps = await m.getModelCapabilities();
    assert.equal(caps.source, 'default');
    assert.equal(caps.inputBudget, m.FALLBACK_INPUT_BUDGET);
  } finally {
    restore();
  }
});

test('未拉取前 currentInputBudget 返回兜底值', async () => {
  const m = await freshModule();
  assert.equal(m.currentInputBudget(), m.FALLBACK_INPUT_BUDGET);
});
