/** 把测试报告导出成可分析的表格文件（写入 AI 工作目录）
 *
 * 产出三种文件：
 * - `<report>.csv`：每轮一行，列为 iteration、power、score、命名分数、迭代参数及监控项平均值
 * - `<report>.samples.csv`：原始采样点长表（每点一行：iteration / 监控列 / 时间 / 数值 / 原始文本），
 *   用于查看每个监控列的详细采样，而不是只能看到均值
 * - `<report>.json`：完整 report 对象（含 config、environment），供需要细节时读取
 *
 * 采样点存在 `REPORTS_DATA_DIR/<reportId>/dataPoints/iteration-<n>-<commandId>.json`；
 * 报告对象里只保留平均与计数，所以这里按需从磁盘读取并拼成长表。
 *
 * AI 拿到这些文件后可用 readFile / 数据分析工具直接剖析。
 */
import fs from 'fs';
import path from 'path';
import { REPORTS_DATA_DIR, type TestReportData } from '../storage/reportStore';
import { ensureOwnedFile, writeFileCoW } from '../storage/workspaceCow';
import { sampleStride } from '../../utils/csvSampling';
import { assignReportFileStem } from '../../utils/reportFileNames';

/** 剥离报告里内联的原始采样点数组（老报告/导入报告可能仍内联在 monitorResults[].dataPoints），
 *  换成空数组 + dataPointsCount（逐点数据另有 .samples.csv 与 dataPoints 文件，不需要塞进 JSON）。
 *
 *  背景：真实报告最大 1000 万采样点，若内联在 report 对象里，整份 JSON.stringify 会超过
 *  V8 单字符串上限（约 512MB）直接抛 `RangeError: Invalid string length`——
 *  表现为「报告很大时创建/追加分析树失败」。 */
function stripInlineDataPoints(report: TestReportData): TestReportData {
  const stripMonitors = (
    monitors?: Record<string, {
      commandId: string;
      commandName: string;
      averageValue: number;
      dataPoints: Array<{ timestamp: string; value: number; raw: string }>;
      dataPointsCount?: number;
    }>,
  ) => {
    if (!monitors) return monitors;
    const out: typeof monitors = {};
    for (const [key, mr] of Object.entries(monitors)) {
      if (!mr) { out[key] = mr; continue; }
      out[key] = {
        ...mr,
        dataPoints: [],
        dataPointsCount: Math.max(mr.dataPointsCount ?? 0, mr.dataPoints?.length ?? 0),
      };
    }
    return out;
  };
  const results = Array.isArray(report.results) ? report.results : [];
  return {
    ...report,
    results: results.map((r) => ({
      ...r,
      monitorResults: stripMonitors(r.monitorResults),
    })),
    // 旧版顶层 monitorResults（每列一个 dataPoints 数组）同样剥离，防止旧报告把整份撑爆
    monitorResults: report.monitorResults
      ? stripMonitors(report.monitorResults as unknown as Parameters<typeof stripMonitors>[0]) as unknown as TestReportData['monitorResults']
      : report.monitorResults,
  };
}

/** 分块写 JSON 文件（CoW）：顶层对象按字段逐块、results 按行逐块序列化写出。
 *  不把整份对象拼成一个字符串，杜绝大报告 JSON.stringify 超过 V8 单字符串上限。 */
function writeJsonCoW(absPath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  ensureOwnedFile(absPath);
  const fd = fs.openSync(absPath, 'w');
  try {
    const write = (s: string) => { if (s) fs.writeSync(fd, s); };
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const obj = value as Record<string, unknown>;
      write('{');
      let first = true;
      for (const [k, v] of Object.entries(obj)) {
        if (!first) write(',');
        first = false;
        write(`${JSON.stringify(k)}:`);
        if (k === 'results' && Array.isArray(v)) {
          write('[');
          for (let i = 0; i < v.length; i += 1) {
            if (i > 0) write(',');
            write(JSON.stringify(v[i]) ?? 'null');
          }
          write(']');
        } else {
          write(JSON.stringify(v) ?? 'null');
        }
      }
      write('}');
    } else {
      write(JSON.stringify(value) ?? 'null');
    }
  } finally {
    fs.closeSync(fd);
  }
}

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

/** 读取报告某一轮某个监控命令的原始采样点
 *
 * 报告对象里只保留 averageValue / dataPointsCount，采样点单独落在
 * `.data/reports/<reportId>/dataPoints/iteration-<iteration>-<commandId>.json`。
 * 老数据可能仍内联在 mr.dataPoints 里，优先用内存里的。
 */
function readReportDataPoints(
  reportId: string,
  iteration: number,
  commandId: string,
  inline?: Array<{ timestamp: string; value: number; raw: string }>,
): Array<{ timestamp: string; value: number; raw: string }> {
  if (inline && inline.length > 0) return inline;
  const file = path.join(REPORTS_DATA_DIR, reportId, 'dataPoints', `iteration-${iteration}-${commandId}.json`);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as Array<{ timestamp: string; value: number; raw: string }>;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** 原始采样点长表：每个采样点一行
 *
 * 列：iteration, commandId, commandName, index, timestamp, value, raw, averageValue
 * - index 是该监控列在本轮内的采样序号，便于按时间顺序看图；
 * - averageValue 是该轮该列的均值，方便和逐点值对照。
 *
 * 为什么单独一个文件：主 CSV 是「每轮一行」，只能看到均值；
 * 想看每个监控列的详细采样必须逐点展开，否则模型只能拿到均值。
 */
/** 长表行数上限：真实报告最大 1000 万采样点，拼完整字符串约 800MB，
 *  既撑爆内存也超过文件工具 1MB 的读取上限（读了也没用）。
 *  超过上限时按等间距抽样，保留整体形状。 */
const MAX_SAMPLE_ROWS = 200_000;
/** 长表字符预算（约 48MB）：即使行数未超上限，单行 raw 很长时总字符数仍可能撞 V8
 *  单字符串上限（~512MB）导致 join 抛 Invalid string length。达到预算即停止累积。 */
const MAX_SAMPLE_CHARS = 48 * 1024 * 1024;

export function buildReportSamplesCsv(report: TestReportData): {
  csv: string;
  rows: number;
  totalRows: number;
  downsampled: boolean;
} {
  const headers = ['iteration', 'commandId', 'commandName', 'index', 'timestamp', 'value', 'raw', 'averageValue'];
  const lines = [headers.map(csvCell).join(',')];
  const results = Array.isArray(report.results) ? report.results : [];
  const countOf = (mr: { dataPointsCount?: number; dataPoints?: unknown[] } | undefined) =>
    mr ? Math.max(mr.dataPointsCount ?? 0, mr.dataPoints?.length ?? 0) : 0;
  // 先粗算总量，决定抽样步长（避免先拼完再截断）；dataPointsCount 与内联点数取大者
  let totalRows = 0;
  for (const r of results) {
    for (const mr of Object.values(r.monitorResults || {})) {
      totalRows += countOf(mr);
    }
  }
  const stride = sampleStride(totalRows, MAX_SAMPLE_ROWS);
  let seen = 0;
  let chars = lines[0].length;
  let truncated = false;
  for (const r of results) {
    if (truncated) break;
    if (!r.monitorResults) continue;
    for (const [commandId, mr] of Object.entries(r.monitorResults)) {
      if (!mr || truncated) continue;
      if (!countOf(mr)) continue;
      const points = readReportDataPoints(report.id, r.iteration, commandId, mr.dataPoints);
      if (points.length === 0) continue;
      for (let i = 0; i < points.length; i += 1) {
        const p = points[i];
        const keep = stride === 1 || seen % stride === 0;
        seen += 1;
        if (!keep) continue;
        const line = [
          r.iteration,
          commandId,
          mr.commandName || commandId,
          i,
          p.timestamp,
          p.value,
          p.raw,
          mr.averageValue,
        ]
          .map(csvCell)
          .join(',');
        if (chars + line.length + 1 > MAX_SAMPLE_CHARS) {
          truncated = true;
          break;
        }
        lines.push(line);
        chars += line.length + 1;
      }
    }
  }
  return {
    csv: lines.join('\n'),
    rows: lines.length - 1,
    totalRows,
    downsampled: stride > 1 || truncated,
  };
}

/** 给已有工作目录补生成原始采样点长表
 *
 * 早期版本只写了汇总 CSV，老分析树的目录里没有 `.samples.csv`。
 * 这里按 reports-index.json 补写一次（已存在的跳过），让老树也能看到逐点采样。
 * 返回补写数量；任何失败都静默跳过，不影响正常分析。
 */
export function ensureSamplesFiles(
  dir: string,
  loadReport: (id: string) => TestReportData | undefined,
): number {
  const indexPath = path.join(dir, 'reports-index.json');
  if (!fs.existsSync(indexPath)) return 0;
  type IndexEntry = { id?: string; csv?: string; samples?: string; samplesRows?: number; samplesDownsampledFrom?: number };
  let parsed: { reports?: IndexEntry[] };
  try {
    parsed = JSON.parse(fs.readFileSync(indexPath, 'utf-8')) as { reports?: IndexEntry[] };
  } catch {
    return 0;
  }
  const entries = Array.isArray(parsed.reports) ? parsed.reports : [];
  let written = 0;
  for (const entry of entries) {
    if (!entry.id || entry.samples) continue;
    const samplesFile = `${String(entry.csv || entry.id).replace(/\.csv$/i, '')}.samples.csv`;
    const samplesPath = path.join(dir, samplesFile);
    if (fs.existsSync(samplesPath)) {
      entry.samples = samplesFile;
      continue;
    }
    const report = loadReport(entry.id);
    if (!report) continue;
    const samples = buildReportSamplesCsv(report);
    if (samples.rows === 0) continue;
    try {
      writeFileCoW(samplesPath, samples.csv, 'utf-8');
      entry.samples = samplesFile;
      entry.samplesRows = samples.rows;
      written++;
    } catch {
      /* 磁盘/权限问题跳过 */
    }
  }
  if (written > 0) {
    try {
      writeFileCoW(
        indexPath,
        JSON.stringify({ generatedAt: new Date().toISOString(), reports: entries }, null, 2),
        'utf-8',
      );
    } catch {
      /* 索引写失败不影响已生成的文件 */
    }
  }
  return written;
}

export interface WrittenReportFile {
  reportId: string;
  reportName: string;
  csvFile: string;
  /** 原始采样点长表（每点一行）；没有采样点时为 undefined */
  samplesFile?: string;
  samplesRows?: number;
  /** 采样点过多被等间距抽样时，记录原始总点数（提示 AI 看到的是抽样后的形状） */
  samplesDownsampledFrom?: number;
  jsonFile: string;
  rows: number;
  columns: string[];
}

/** 把报告写到指定工作目录下，返回文件清单（用于展示与提示词） */
export function writeReportsToDir(reports: TestReportData[], dir: string): WrittenReportFile[] {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const out: WrittenReportFile[] = [];
  // 先读索引：同名的不同报告会算出同一个文件名，第二个会把第一个的数据覆盖掉，
  // 而索引按文件名去重，用户/AI 会以为只写进了一份。冲突时用报告 id 后缀区分。
  const indexPath = path.join(dir, 'reports-index.json');
  type IndexEntry = {
    name: string;
    id: string;
    csv: string;
    samples?: string;
    samplesRows?: number;
    json: string;
    rows: number;
    columns: string[];
  };
  let previous: IndexEntry[] = [];
  try {
    if (fs.existsSync(indexPath)) {
      const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf-8')) as { reports?: IndexEntry[] };
      if (Array.isArray(parsed.reports)) previous = parsed.reports;
    }
  } catch {
    previous = [];
  }
  /** 本批次内分配过的文件名 */
  const taken = new Set<string>();
  for (const report of reports) {
    const stem = assignReportFileStem(report, previous, taken);
    const csvFile = `${stem}.csv`;
    const samplesFile = `${stem}.samples.csv`;
    const jsonFile = `${stem}.json`;
    taken.add(csvFile);
    const csv = buildReportCsv(report);
    // CoW 写入：这些文件名可能已被其他分支硬链接共享，直接覆盖会改穿对方
    writeFileCoW(path.join(dir, csvFile), csv, 'utf-8');
    // 原始采样点长表：让 AI 能看到每个监控列的逐点数据，而不是只有均值。
    // 必须在剥离内联采样点之前算——老报告可能只有内联数据、没有 dataPoints 文件。
    const samples = buildReportSamplesCsv(report);
    if (samples.rows > 0) writeFileCoW(path.join(dir, samplesFile), samples.csv, 'utf-8');
    // 报告 JSON 剥离内联采样点并分块写出：整份 report 一次性 JSON.stringify
    // 在大报告（旧数据/导入数据内联数百万采样点）上会撞 V8 单字符串上限，
    // 抛 `RangeError: Invalid string length`，导致创建/追加分析树失败。
    writeJsonCoW(path.join(dir, jsonFile), stripInlineDataPoints(report));
    const header = csv.split('\n')[0] || '';
    out.push({
      reportId: report.id,
      reportName: report.name,
      csvFile,
      jsonFile,
      rows: Math.max(0, (report.results?.length || 0)),
      columns: header ? header.split(',') : [],
      ...(samples.rows > 0 ? { samplesFile, samplesRows: samples.rows } : {}),
      ...(samples.downsampled ? { samplesDownsampledFrom: samples.totalRows } : {}),
    });
  }
  // 索引与已有内容合并（往同一节点追加报告时不能冲掉前面报告的索引）
  const merged = new Map<string, IndexEntry>();
  // 同一份报告重写时可能换了文件名（例如加了冲突后缀），旧的索引项要去掉，
  // 否则索引里会同时挂着两个名字、指向同一份（或已被覆盖的）数据。
  const rewritten = new Set(out.map((r) => r.reportId));
  for (const e of previous) if (!rewritten.has(String(e.id || ''))) merged.set(e.csv, e);
  for (const r of out) {
    merged.set(r.csvFile, {
      name: r.reportName,
      id: r.reportId,
      csv: r.csvFile,
      json: r.jsonFile,
      rows: r.rows,
      columns: r.columns,
      ...(r.samplesFile ? { samples: r.samplesFile, samplesRows: r.samplesRows } : {}),
      ...(r.samplesDownsampledFrom ? { samplesDownsampledFrom: r.samplesDownsampledFrom } : {}),
    });
  }
  const index = {
    generatedAt: new Date().toISOString(),
    reports: Array.from(merged.values()),
  };
  writeFileCoW(indexPath, JSON.stringify(index, null, 2), 'utf-8');
  return out;
}
