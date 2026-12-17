/**
 * 拓扑数据清洗单测（node:test，零依赖）
 *
 * 覆盖：节点/边 data 运行时字段剔除、顶层 React Flow 字段剔除、
 * 不修改入参、节点/边数组批量清洗。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeNode,
  sanitizeEdge,
  sanitizeTopologyData,
  sanitizeNodes,
  sanitizeEdges,
} from '../src/utils/topologySanitize.ts';

test('sanitizeNode：剔除 data 中的运行时字段，保留业务字段', () => {
  const node = {
    id: 'n1',
    position: { x: 0, y: 0 },
    data: { label: 'A', _mode: 'design', _highlighted: true, _aggregatorStats: {}, _linkedViews: [] },
  };
  const out = sanitizeNode(node);
  assert.deepEqual(out.data, { label: 'A' });
  assert.equal(out.id, 'n1');
});

test('sanitizeNode：剔除顶层 measured/selected/dragging/width/height', () => {
  const node = {
    id: 'n2',
    data: { label: 'B' },
    measured: { width: 10, height: 10 },
    selected: true,
    dragging: true,
    resizing: true,
    width: 100,
    height: 50,
    type: 'view',
  };
  const out = sanitizeNode(node);
  for (const k of ['measured', 'selected', 'dragging', 'resizing', 'width', 'height']) {
    assert.ok(!(k in out), `${k} 应被剔除`);
  }
  assert.equal(out.type, 'view');
});

test('sanitizeNode 不修改入参', () => {
  const node = { id: 'n3', data: { label: 'C', _mode: 'design' }, selected: true };
  const snapshot = JSON.parse(JSON.stringify(node));
  sanitizeNode(node);
  assert.deepEqual(node, snapshot);
  assert.equal(node.data._mode, 'design');
});

test('sanitizeEdge：剔除 data 与顶层运行时字段', () => {
  const edge = {
    id: 'e1',
    source: 'a',
    target: 'b',
    data: { loss: 1.5, _mode: 'design', _highlighted: true, _aggregatedLoss: 3 },
    selected: true,
    measured: { width: 1 },
  };
  const out = sanitizeEdge(edge);
  assert.deepEqual(out.data, { loss: 1.5 });
  assert.ok(!('selected' in out));
  assert.ok(!('measured' in out));
});

test('sanitizeNode 容忍缺失 data（不抛错）', () => {
  const out = sanitizeNode({ id: 'n4', selected: true });
  assert.deepEqual(out.data, {});
  assert.ok(!('selected' in out));
});

test('sanitizeTopologyData：批量清洗节点与边并保留其它字段', () => {
  const data = {
    version: '1.2',
    nodes: [
      { id: 'a', data: { _mode: 'design', label: 'A' } },
      { id: 'b', selected: true, data: { label: 'B' } },
    ],
    edges: [{ id: 'e', source: 'a', target: 'b', data: { _highlighted: true } }],
  };
  const out = sanitizeTopologyData(data);
  assert.equal(out.version, '1.2');
  assert.equal(out.nodes.length, 2);
  assert.deepEqual(out.nodes[0].data, { label: 'A' });
  assert.ok(!('selected' in out.nodes[1]));
  assert.deepEqual(out.edges[0].data, {});
});

test('sanitizeTopologyData 容忍缺失 nodes/edges', () => {
  const out = sanitizeTopologyData({ version: '1' });
  assert.deepEqual(out.nodes, []);
  assert.deepEqual(out.edges, []);
});

test('sanitizeNodes / sanitizeEdges 批量入口', () => {
  assert.deepEqual(
    sanitizeNodes([{ id: 'n', data: { _mode: 'design', label: 'X' } }]),
    [{ id: 'n', data: { label: 'X' } }],
  );
  assert.deepEqual(
    sanitizeEdges([{ id: 'e', data: { _aggregatedLoss: 1 } }]),
    [{ id: 'e', data: {} }],
  );
  assert.deepEqual(sanitizeNodes([]), []);
  assert.deepEqual(sanitizeEdges([]), []);
});
