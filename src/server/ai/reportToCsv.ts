/** 把测试报告导出成可分析的表格文件（写入 AI 工作目录）
 *
 * 产出两种文件：
 * - `<report>.csv`：每轮一行，列为 iteration、power、score、命名分数、迭代参数及监控项平均值
 * - `<report>.json`：完整 report 对象（含 config、environment），供需要细节时读取
 *
 * AI 拿到这些文件后可用 readFile / 数据分析工具直接剖析。
 */
import fs from 'fs';
import path from 'path';
import type { TestReportData } from '../storage/reportStore';

function csvCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  const s = String(v);
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

/** 生成单份报告的 CSV 文本 */
export function buildReportCsv(report: TestReportData): string {
  const rows = Array.isArray(report.results) ? report.results : [];
  // 收集所有列名
  const scoreNames = new Set<string>();
  const paramNames = new Set<string>();
  const monitorNames = new Set<string>();
  for (const r of rows) {
    Object.keys(r.scores || {}).forEach((k) => scoreNames.add(k));
    Object.keys(r.iterationValues || {}).forEach((k) => paramNames.add(k));
    Object.keys(r.monitorResults || {}).forEach((k) => monitorNames.add(k));
  }
  const headers = [
    'iteration',
    'power',
    'score',
    ...[...scoreNames].map((n) => `score.${n}`),
    ...[...paramNames],
    ...[...monitorNames].map((m) => `monitor.${m}`),
    'status',
    'timestamp',
  ];

  const lines = [headers.map(csvCell).join(',')];
  for (const r of rows) {
    const cells: unknown[] = [
      r.iteration,
      r.power,
      r.score,
      ...[...scoreNames].map((n) => r.scores?.[n] ?? ''),
      ...[...paramNames].map((p) => r.iterationValues?.[p] ?? ''),
      ...[...monitorNames].map((m) => r.monitorResults?.[m]?.averageValue ?? ''),
      r.status,
      r.timestamp,
    ];
    lines.push(cells.map(csvCell).join(','));
  }
  return lines.join('\n');
}

/** 文件名安全化 */
function safeName(name: string): string {
  return (name || 'report').replace(/[\\/:*?"<>|]/g, '_').slice(0, 80);
}

export interface WrittenReportFile {
  reportId: string;
  reportName: string;
  csvFile: string;
  jsonFile: string;
  rows: number;
  columns: string[];
}

/** 把报告写到指定工作目录下，返回文件清单（用于展示与提示词） */
export function writeReportsToDir(reports: TestReportData[], dir: string): WrittenReportFile[] {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const out: WrittenReportFile[] = [];
  for (const report of reports) {
    const base = safeName(report.name);
    const csvFile = `${base}.csv`;
    const jsonFile = `${base}.json`;
    const csv = buildReportCsv(report);
    fs.writeFileSync(path.join(dir, csvFile), csv, 'utf-8');
    fs.writeFileSync(path.join(dir, jsonFile), JSON.stringify(report, null, 2), 'utf-8');
    const header = csv.split('\n')[0] || '';
    out.push({
      reportId: report.id,
      reportName: report.name,
      csvFile,
      jsonFile,
      rows: Math.max(0, (report.results?.length || 0)),
      columns: header ? header.split(',') : [],
    });
  }
  // 索引与已有内容合并（往同一节点追加报告时不能冲掉前面报告的索引）
  const indexPath = path.join(dir, 'reports-index.json');
  type IndexEntry = { name: string; id: string; csv: string; json: string; rows: number; columns: string[] };
  let previous: IndexEntry[] = [];
  try {
    if (fs.existsSync(indexPath)) {
      const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf-8')) as { reports?: IndexEntry[] };
      if (Array.isArray(parsed.reports)) previous = parsed.reports;
    }
  } catch {
    previous = [];
  }
  const merged = new Map<string, IndexEntry>();
  for (const e of previous) merged.set(e.csv, e);
  for (const r of out) {
    merged.set(r.csvFile, {
      name: r.reportName,
      id: r.reportId,
      csv: r.csvFile,
      json: r.jsonFile,
      rows: r.rows,
      columns: r.columns,
    });
  }
  const index = {
    generatedAt: new Date().toISOString(),
    reports: Array.from(merged.values()),
  };
  fs.writeFileSync(indexPath, JSON.stringify(index, null, 2), 'utf-8');
  return out;
}
