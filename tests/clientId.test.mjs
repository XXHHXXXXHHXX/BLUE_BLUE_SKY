/**
 * 浏览器 clientId 单测（node:test，零依赖）
 *
 * 无登录体系下，任务/会话归属全靠这个 ID 隔离（多人共用后台不能串任务）。
 * 这里用假的 window/localStorage 锁住三条规则：
 * - 有则复用（同一浏览器刷新仍是同一个 ID）
 * - 没有则生成并落 localStorage
 * - localStorage 不可用（隐私模式/SSR）时退回临时 ID，且不抛错
 */
import test from 'node:test';
import assert from 'node:assert/strict';

function makeStorage(initial) {
  const map = new Map(Object.entries(initial || {}));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    _map: map,
  };
}

async function withGlobal(globals, fn) {
  const previous = {};
  for (const key of Object.keys(globals)) previous[key] = globalThis[key];
  for (const [key, value] of Object.entries(globals)) globalThis[key] = value;
  try {
    return await fn();
  } finally {
    for (const key of Object.keys(globals)) {
      if (previous[key] === undefined) delete globalThis[key];
      else globalThis[key] = previous[key];
    }
  }
}

test('SSR（无 window）返回空串', async () => {
  const { getClientId } = await import('../src/utils/clientId.ts');
  await withGlobal({ window: undefined }, () => {
    assert.equal(getClientId(), '');
  });
});

test('首次调用生成并写入 localStorage，之后复用同一个值', async () => {
  const { getClientId } = await import('../src/utils/clientId.ts');
  const storage = makeStorage();
  await withGlobal({ window: {}, localStorage: storage }, () => {
    const first = getClientId();
    assert.match(first, /^client-\d+-[a-z0-9]+$/);
    assert.equal(storage.getItem('blue_sky_client_id'), first);
    assert.equal(getClientId(), first);
  });
});

test('已有 ID 时直接复用，不覆盖', async () => {
  const { getClientId } = await import('../src/utils/clientId.ts');
  const storage = makeStorage({ blue_sky_client_id: 'client-existing-abc' });
  await withGlobal({ window: {}, localStorage: storage }, () => {
    assert.equal(getClientId(), 'client-existing-abc');
    assert.equal(storage.getItem('blue_sky_client_id'), 'client-existing-abc');
  });
});

test('localStorage 读抛错时退回临时 ID 且不抛错', async () => {
  const { getClientId } = await import('../src/utils/clientId.ts');
  const broken = {
    getItem: () => { throw new Error('SecurityError'); },
    setItem: () => { throw new Error('SecurityError'); },
  };
  await withGlobal({ window: {}, localStorage: broken }, () => {
    const id = getClientId();
    assert.match(id, /^client-\d+-[a-z0-9]+$/);
  });
});

test('localStorage 写入抛错（配额满）时仍返回可用 ID', async () => {
  const { getClientId } = await import('../src/utils/clientId.ts');
  const storage = {
    getItem: () => null,
    setItem: () => { throw new Error('QuotaExceededError'); },
  };
  await withGlobal({ window: {}, localStorage: storage }, () => {
    assert.match(getClientId(), /^client-\d+-[a-z0-9]+$/);
  });
});

test('两次临时 ID 互不相同（回退路径仍能区分会话）', async () => {
  const { getClientId } = await import('../src/utils/clientId.ts');
  const broken = { getItem: () => { throw new Error('x'); }, setItem: () => { throw new Error('x'); } };
  await withGlobal({ window: {}, localStorage: broken }, () => {
    assert.notEqual(getClientId(), getClientId());
  });
});
