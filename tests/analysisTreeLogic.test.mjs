/**
 * 分析树纯逻辑单测（node:test，零依赖）
 *
 * 覆盖祖先收集去重与拓扑序、子节点/叶子、分支末端（含环保护）、
 * 祖先上下文渲染、建根/追加/fork 节点结构。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  collectAncestors,
  parentChain,
  childrenOf,
  leavesOf,
  branchTip,
  buildAncestorContext,
  makeRootNode,
  makeTurnNode,
  forkNode,
  collectSubtreeIds,
} from '../src/server/ai/analysisTreeLogic.ts';

/** 构造节点 */
function node(id, parents, extra = {}) {
  return {
    id,
    parents,
    kind: parents.length === 0 ? 'root' : parents.length > 1 ? 'merge' : 'turn',
    title: id,
    turns: [],
    canvas: [],
    createdAt: 1,
    ...extra,
  };
}

const tree = {
  id: 't',
  title: 'T',
  reportIds: [],
  createdAt: 0,
  updatedAt: 0,
  nodes: [
    node('a', [], { createdAt: 1 }),
    node('b', ['a'], { createdAt: 2 }),
    node('c', ['b'], { createdAt: 3 }),
    node('d', ['a'], { createdAt: 4 }),
    node('m', ['c', 'd'], { createdAt: 5 }),
  ],
};

test('collectAncestors：按拓扑序收集祖先链，自身在最后', () => {
  assert.deepEqual(collectAncestors(tree, 'c').map((n) => n.id), ['a', 'b', 'c']);
});

test('collectAncestors：合并节点按去重拓扑序返回全部祖先', () => {
  assert.deepEqual(collectAncestors(tree, 'm').map((n) => n.id), ['a', 'b', 'c', 'd', 'm']);
});

test('collectAncestors：未知节点返回空数组', () => {
  assert.deepEqual(collectAncestors(tree, 'nope'), []);
});

test('parentChain 不含自身', () => {
  assert.deepEqual(parentChain(tree, 'c').map((n) => n.id), ['a', 'b']);
  assert.deepEqual(parentChain(tree, 'a'), []);
});

test('childrenOf / leavesOf', () => {
  assert.deepEqual(childrenOf(tree, 'a').map((n) => n.id).sort(), ['b', 'd']);
  assert.deepEqual(leavesOf(tree).map((n) => n.id), ['m']);
});

test('branchTip：沿最新子节点走到叶子', () => {
  // a 的两个孩子 b(2)/d(4)，取最新的 d，再沿 d 的唯一子节点 m 走到叶子
  assert.equal(branchTip(tree, 'a').id, 'm');
  // b 分支（b→c）也汇入 m
  assert.equal(branchTip(tree, 'b').id, 'm');
  assert.equal(branchTip(tree, 'm').id, 'm');
  assert.equal(branchTip(tree, 'missing'), undefined);
});

test('branchTip：环数据不死循环', () => {
  const cyclic = {
    ...tree,
    nodes: [node('x', ['y']), node('y', ['x'])],
  };
  const tip = branchTip(cyclic, 'x');
  assert.ok(tip && ['x', 'y'].includes(tip.id));
});

test('buildAncestorContext：渲染标签与说话人', () => {
  const t = {
    ...tree,
    nodes: [
      node('a', [], { kind: 'root', title: '起点', turns: [{ role: 'assistant', content: '报告摘要' }] }),
      node('b', ['a'], { title: '第一步', turns: [{ role: 'user', content: '看看温度' }] }),
    ],
  };
  const text = buildAncestorContext(t, 'b');
  assert.match(text, /【起点 · 起点】/);
  assert.match(text, /助手：报告摘要/);
  assert.match(text, /用户：看看温度/);
  assert.equal(buildAncestorContext(t, 'nope'), '');
});

test('makeRootNode：空父链 + 报告摘要作为助手轮次', () => {
  const n = makeRootNode('摘要内容');
  assert.deepEqual(n.parents, []);
  assert.equal(n.kind, 'root');
  assert.equal(n.turns.length, 1);
  assert.equal(n.turns[0].role, 'assistant');
  assert.equal(n.turns[0].content, '摘要内容');
});

test('makeTurnNode：普通与合并节点 kind 正确', () => {
  const turn = makeTurnNode(['p'], '标题', [], []);
  assert.equal(turn.kind, 'turn');
  assert.deepEqual(turn.parents, ['p']);
  const merge = makeTurnNode(['p1', 'p2'], '合并', [], [], 'merge');
  assert.equal(merge.kind, 'merge');
});

test('forkNode：挂到源节点下并继承画布', () => {
  const canvas = [{ id: 'c1', type: 'chart', revision: 1, createdAt: 1 }];
  const t = { ...tree, nodes: [node('src', ['root'], { canvas, title: '源' })] };
  const f = forkNode(t, 'src');
  assert.deepEqual(f.parents, ['src']);
  assert.equal(f.kind, 'turn');
  assert.equal(f.turns.length, 0);
  assert.equal(f.title, '源 · 分支');
  assert.equal(f.canvas, canvas);
});

test('newId 生成稳定前缀且互不重复', () => {
  const a = makeRootNode('x').id;
  const b = makeRootNode('x').id;
  assert.match(a, /^n-/);
  assert.notEqual(a, b);
});

test('collectSubtreeIds：含自身与全部后代，多父合并节点一并算入', () => {
  const t = {
    ...tree,
    nodes: [
      node('a', []),
      node('b', ['a']),
      node('c', ['b']),
      node('d', ['a']),
      node('m', ['c', 'd']), // 合并节点：一条父链在子树里即算入
      node('x', ['d']),      // 只挂在未删除分支上的兄弟节点
    ],
  };
  assert.deepEqual(collectSubtreeIds(t, 'b').sort(), ['b', 'c', 'm']);
  assert.deepEqual(collectSubtreeIds(t, 'a').sort(), ['a', 'b', 'c', 'd', 'm', 'x']);
  assert.deepEqual(collectSubtreeIds(t, 'x'), ['x']);
});

test('collectSubtreeIds：环引用不会死循环', () => {
  const t = {
    ...tree,
    nodes: [node('a', ['b']), node('b', ['a'])],
  };
  assert.deepEqual(collectSubtreeIds(t, 'a').sort(), ['a', 'b']);
});
