/**
 * 报告文件名分配单测（node:test，零依赖）
 *
 * 规则：同名报告不能算出同一个文件名（会互相覆盖），
 * 同一份报告重写时沿用原名字，不同 id 冲突时追加 id 后缀。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { assignReportFileStem, safeReportName } from '../src/utils/reportFileNames.ts';

test('safeReportName 替换非法字符并限长', () => {
  assert.equal(safeReportName('a/b:c*d'), 'a_b_c_d');
  assert.equal(safeReportName(''), 'report');
  assert.equal(safeReportName('x'.repeat(200)).length, 80);
});

test('目录为空时用报告名', () => {
  assert.equal(assignReportFileStem({ id: 'r1', name: '报告A' }, [], new Set()), '报告A');
});

test('同名不同 id：第二个追加 id 后缀，不覆盖第一个', () => {
  const existing = [{ id: 'r-aaaa1111', csv: '报告A.csv' }];
  const stem = assignReportFileStem({ id: 'r-bbbb2222', name: '报告A' }, existing, new Set());
  assert.notEqual(stem, '报告A');
  assert.match(stem, /^报告A \(bbbb2222\)$/);
});

test('同一份报告重写：沿用原文件名', () => {
  const existing = [{ id: 'r-aaaa1111', csv: '报告A.csv' }];
  assert.equal(assignReportFileStem({ id: 'r-aaaa1111', name: '报告A' }, existing, new Set()), '报告A');
});

test('本批次内同名也避让', () => {
  const taken = new Set(['报告A.csv']);
  const stem = assignReportFileStem({ id: 'r-cccc3333', name: '报告A' }, [], taken);
  assert.match(stem, /^报告A \(cccc3333\)$/);
});

test('后缀仍冲突时继续递增', () => {
  const existing = [
    { id: 'r-1', csv: '报告A.csv' },
    { id: 'r-2', csv: '报告A (dddd4444).csv' },
  ];
  const stem = assignReportFileStem({ id: 'r-dddd4444', name: '报告A' }, existing, new Set());
  assert.match(stem, /^报告A \(dddd4444-2\)$/);
});
