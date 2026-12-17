/**
 * 校验失败定位（滚动 + 闪烁）单测（node:test，零依赖）
 *
 * 用假的 document/window 锁住：找不到元素静默返回、找到则滚动并重新触发动画、
 * 多个字段时第一个立即执行、其余错开。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

function makeTarget() {
  const classes = new Set();
  return {
    offsetWidth: 10,
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      has: (c) => classes.has(c),
    },
    scrollIntoView() {},
    _classes: classes,
  };
}

test('无 fieldKey 或非浏览器环境时静默返回', async () => {
  const { highlightField } = await import('../src/utils/highlightField.ts');
  assert.doesNotThrow(() => highlightField(null));
  assert.doesNotThrow(() => highlightField(''));
  assert.doesNotThrow(() => highlightField(undefined));
});

test('找到元素时滚动并加动画类，超时后移除', async () => {
  const { highlightField } = await import('../src/utils/highlightField.ts');
  const target = makeTarget();
  const previousDoc = globalThis.document;
  const previousWin = globalThis.window;
  const timers = [];
  globalThis.document = {
    querySelector: (sel) => (sel === '[data-field-key="monitor"]' ? target : null),
  };
  globalThis.window = {
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
  };
  try {
    // scrollIntoView 记录调用参数
    target.scrollIntoView = (opts) => { target.scrollOpts = opts; };
    highlightField('monitor');
    assert.equal(target._classes.has('field-highlight-flash'), true);
    assert.deepEqual(target.scrollOpts, { behavior: 'smooth', block: 'center' });
    // 到点后移除闪烁类
    timers[0]();
    assert.equal(target._classes.has('field-highlight-flash'), false);
  } finally {
    if (previousDoc === undefined) delete globalThis.document; else globalThis.document = previousDoc;
    if (previousWin === undefined) delete globalThis.window; else globalThis.window = previousWin;
  }
});

test('元素不存在时静默忽略', async () => {
  const { highlightField } = await import('../src/utils/highlightField.ts');
  const previousDoc = globalThis.document;
  globalThis.document = { querySelector: () => null };
  try {
    assert.doesNotThrow(() => highlightField('missing'));
  } finally {
    if (previousDoc === undefined) delete globalThis.document; else globalThis.document = previousDoc;
  }
});

test('highlightFields：第一个立即执行，其余错开', async () => {
  const { highlightFields } = await import('../src/utils/highlightField.ts');
  const previousDoc = globalThis.document;
  const previousWin = globalThis.window;
  const called = [];
  const timers = [];
  globalThis.document = {
    querySelector: (sel) => {
      const m = sel.match(/data-field-key="([^"]+)"/);
      return m ? makeTargetWithScroll(called, m[1]) : null;
    },
  };
  globalThis.window = { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; } };
  try {
    highlightFields(['a', 'b', null, undefined, 'c']);
    // 第一个立即
    assert.deepEqual(called, ['a']);
    // 第一个的「移除动画类」计时器不传延时；其余两个错开 120ms / 240ms
    const stagger = timers.filter((t) => t.ms === 120 || t.ms === 240);
    assert.deepEqual(stagger.map((t) => t.ms), [120, 240]);
    stagger.forEach((t) => t.fn());
    assert.deepEqual(called, ['a', 'b', 'c']);
  } finally {
    if (previousDoc === undefined) delete globalThis.document; else globalThis.document = previousDoc;
    if (previousWin === undefined) delete globalThis.window; else globalThis.window = previousWin;
  }
});

test('highlightFields：空数组不做任何事', async () => {
  const { highlightFields } = await import('../src/utils/highlightField.ts');
  const previousDoc = globalThis.document;
  globalThis.document = { querySelector: () => { throw new Error('should not query'); } };
  try {
    assert.doesNotThrow(() => highlightFields([]));
    assert.doesNotThrow(() => highlightFields([null, undefined]));
  } finally {
    if (previousDoc === undefined) delete globalThis.document; else globalThis.document = previousDoc;
  }
});

function makeTargetWithScroll(called, key) {
  return {
    offsetWidth: 10,
    classList: { add() {}, remove() {} },
    scrollIntoView() { called.push(key); },
  };
}
