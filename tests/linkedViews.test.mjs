/**
 * 关联查看组件收集单测（node:test，零依赖）
 *
 * 规则：只统计「查看组件 ↔ 其他组件」的连线（双向），
 * 控制关系边与查看组件之间的连线都不计入；折叠 id 为所有关联值的并集。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { collectLinkedViews, collectFoldedViewIds } from '../src/utils/linkedViews.ts';

const node = (id, nodeType) => ({ id, data: { nodeType } });
const edge = (source, target, type) => ({ id: `${source}-${target}`, source, target, ...(type ? { type } : {}) });

test('无查看组件时返回空 Map', () => {
  const map = collectLinkedViews([node('a', 'cpu'), node('b', 'psu')], [edge('a', 'b')]);
  assert.equal(map.size, 0);
});

test('查看组件 → 其他组件：建立关联', () => {
  const map = collectLinkedViews([node('v', 'view'), node('a', 'cpu')], [edge('v', 'a')]);
  assert.deepEqual(map.get('a').map((n) => n.id), ['v']);
  assert.equal(map.has('v'), false);
});

test('其他组件 → 查看组件：建立关联', () => {
  const map = collectLinkedViews([node('v', 'view'), node('a', 'cpu')], [edge('a', 'v')]);
  assert.deepEqual(map.get('a').map((n) => n.id), ['v']);
});

test('查看组件之间连线不计入', () => {
  const map = collectLinkedViews([node('v1', 'view'), node('v2', 'view')], [edge('v1', 'v2')]);
  assert.equal(map.size, 0);
});

test('控制关系边不计入', () => {
  const map = collectLinkedViews(
    [node('v', 'view'), node('c', 'control')],
    [edge('v', 'c', 'controlEdge')],
  );
  assert.equal(map.size, 0);
});

test('同一对组件多条连线时关联去重', () => {
  const map = collectLinkedViews(
    [node('v', 'view'), node('a', 'cpu')],
    [edge('v', 'a'), edge('a', 'v')],
  );
  assert.deepEqual(map.get('a').map((n) => n.id), ['v']);
});

test('一个宿主挂多个查看组件，顺序按边遍历', () => {
  const map = collectLinkedViews(
    [node('a', 'cpu'), node('v1', 'view'), node('v2', 'view')],
    [edge('v2', 'a'), edge('v1', 'a')],
  );
  assert.deepEqual(map.get('a').map((n) => n.id), ['v2', 'v1']);
});

test('节点 data 缺失时按非查看组件处理', () => {
  const map = collectLinkedViews(
    [{ id: 'x' }, node('v', 'view')],
    [edge('v', 'x')],
  );
  assert.deepEqual(map.get('x').map((n) => n.id), ['v']);
});

test('collectFoldedViewIds：合并所有关联查看组件并去重', () => {
  const map = collectLinkedViews(
    [node('a', 'cpu'), node('b', 'psu'), node('v1', 'view'), node('v2', 'view')],
    [edge('v1', 'a'), edge('v2', 'a'), edge('v1', 'b')],
  );
  const folded = collectFoldedViewIds(map);
  assert.deepEqual([...folded].sort(), ['v1', 'v2']);
});

test('collectFoldedViewIds：空 Map 返回空集合', () => {
  assert.equal(collectFoldedViewIds(new Map()).size, 0);
});
