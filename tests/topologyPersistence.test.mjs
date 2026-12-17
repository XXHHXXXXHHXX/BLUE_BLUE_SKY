/**
 * 前端拓扑版本持久化（localStorage）单测（node:test，零依赖）
 *
 * 锁住：版本上限 50、自动保存覆盖最新自动版本而不是无限新增、元信息更新/删除/清空、
 * localStorage 读失败时安全降级。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

function makeStorage(initial) {
  const map = new Map(Object.entries(initial || {}));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    _map: map,
  };
}

/** 每次拿一份全新的模块实例，避免模块级常量受其他用例影响 */
async function fresh() {
  const url = new URL('../src/services/topologyPersistence.ts', import.meta.url);
  url.search = `?t=${Math.random()}`;
  return import(url.href);
}

async function withStorage(storage, fn) {
  const previous = globalThis.localStorage;
  globalThis.localStorage = storage;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previous;
  }
}

const topo = (n) => ({ version: '1', exportTime: '', nodes: new Array(n).fill({}), edges: [], nodeScales: {} });

test('无历史时 loadVersions 返回空数组', async () => {
  const m = await fresh();
  await withStorage(makeStorage(), () => {
    assert.deepEqual(m.loadVersions(), []);
  });
});

test('saveVersion 后置顶，且 isAutoSave=false', async () => {
  const m = await fresh();
  await withStorage(makeStorage(), () => {
    m.saveVersion(topo(1), '版本一');
    m.saveVersion(topo(2), '版本二');
    const versions = m.loadVersions();
    assert.equal(versions.length, 2);
    assert.equal(versions[0].label, '版本二');
    assert.equal(versions[0].isAutoSave, false);
  });
});

test('saveVersion 超过 50 条时只保留最新 50 条', async () => {
  const m = await fresh();
  await withStorage(makeStorage(), () => {
    for (let i = 0; i < 55; i += 1) m.saveVersion(topo(i), `v${i}`);
    const versions = m.loadVersions();
    assert.equal(versions.length, 50);
    assert.equal(versions[0].label, 'v54');
    assert.equal(versions[49].label, 'v5');
  });
});

test('saveAutoVersion：首条为自动保存时覆盖而非新增', async () => {
  const m = await fresh();
  await withStorage(makeStorage(), () => {
    m.saveAutoVersion(topo(1));
    m.saveAutoVersion(topo(9));
    const versions = m.loadVersions();
    assert.equal(versions.length, 1);
    assert.equal(versions[0].isAutoSave, true);
    assert.equal(versions[0].label, '自动保存');
    assert.equal(versions[0].data.nodes.length, 9);
  });
});

test('saveAutoVersion：最新是手动版本时新建一条自动保存', async () => {
  const m = await fresh();
  await withStorage(makeStorage(), () => {
    m.saveVersion(topo(1), '手动');
    m.saveAutoVersion(topo(2));
    const versions = m.loadVersions();
    assert.equal(versions.length, 2);
    assert.equal(versions[0].isAutoSave, true);
    assert.equal(versions[1].label, '手动');
  });
});

test('updateVersionMeta：存在则更新，不存在返回 false', async () => {
  const m = await fresh();
  await withStorage(makeStorage(), () => {
    const v = m.saveVersion(topo(1), '旧名');
    assert.equal(m.updateVersionMeta(v.id, '新名', '备注'), true);
    const updated = m.loadVersions()[0];
    assert.equal(updated.label, '新名');
    assert.equal(updated.notes, '备注');
    assert.equal(m.updateVersionMeta('missing', 'x'), false);
  });
});

test('deleteVersion / clearVersions', async () => {
  const m = await fresh();
  await withStorage(makeStorage(), () => {
    const a = m.saveVersion(topo(1), 'a');
    m.saveVersion(topo(2), 'b');
    m.deleteVersion(a.id);
    assert.deepEqual(m.loadVersions().map((v) => v.label), ['b']);
    m.clearVersions();
    assert.deepEqual(m.loadVersions(), []);
  });
});

test('localStorage 内容损坏时 loadVersions 返回空数组而不是抛错', async () => {
  const m = await fresh();
  await withStorage(makeStorage({ topology_versions: '{bad json' }), () => {
    assert.deepEqual(m.loadVersions(), []);
  });
});

test('saveCurrentTopology / loadCurrentTopology 往返', async () => {
  const m = await fresh();
  await withStorage(makeStorage(), () => {
    m.saveCurrentTopology(topo(3));
    assert.equal(m.loadCurrentTopology().nodes.length, 3);
  });
});
