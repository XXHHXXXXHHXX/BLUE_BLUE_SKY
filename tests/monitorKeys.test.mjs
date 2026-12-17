/**
 * 监控结果 key 单测（node:test，零依赖）
 *
 * key 结构：`${cmdId}__col__<i>`（list 模式）或 `${cmdId}__serial__<metric>`（串口模式）。
 * 分组展示依赖剥离后缀还原命令 id，这里锁住解析行为。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { stripMonitorSeriesSuffix, monitorSeriesLabel } from '../src/utils/monitorKeys.ts';

test('list 模式：剥离列序号', () => {
  assert.equal(stripMonitorSeriesSuffix('cmd1__col__0'), 'cmd1');
  assert.equal(stripMonitorSeriesSuffix('cmd1__col__12'), 'cmd1');
});

test('list 模式：取序列标签', () => {
  assert.equal(monitorSeriesLabel('cmd1__col__0'), 'col__0');
  assert.equal(monitorSeriesLabel('cmd1__col__12'), 'col__12');
});

test('串口模式：剥离 metric 名（含下划线与点号）', () => {
  assert.equal(stripMonitorSeriesSuffix('cmd2__serial__cpu_freq.mhz'), 'cmd2');
  assert.equal(monitorSeriesLabel('cmd2__serial__cpu_freq.mhz'), 'serial__cpu_freq.mhz');
});

test('无后缀 key 原样返回，标签为空串', () => {
  assert.equal(stripMonitorSeriesSuffix('cmd3'), 'cmd3');
  assert.equal(monitorSeriesLabel('cmd3'), '');
});

test('命令 id 本身含下划线不影响剥离（只匹配末尾后缀）', () => {
  assert.equal(stripMonitorSeriesSuffix('my_cmd_id__col__3'), 'my_cmd_id');
  assert.equal(stripMonitorSeriesSuffix('my_cmd__serial__x'), 'my_cmd');
});

test('非标准后缀不被误剥离', () => {
  assert.equal(stripMonitorSeriesSuffix('cmd__col__abc'), 'cmd__col__abc');
  assert.equal(stripMonitorSeriesSuffix('cmd__foo__1'), 'cmd__foo__1');
  assert.equal(monitorSeriesLabel('cmd__col__abc'), '');
});

test('空串安全', () => {
  assert.equal(stripMonitorSeriesSuffix(''), '');
  assert.equal(monitorSeriesLabel(''), '');
});
