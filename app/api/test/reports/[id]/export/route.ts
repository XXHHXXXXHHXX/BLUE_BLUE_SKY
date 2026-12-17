/** 服务端流式导出测试报告为 Excel */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import ExcelJS from 'exceljs';
import { randomUUID } from 'crypto';
import { Readable } from 'stream';
import type { TestReport } from '../../../../../../src/stores/testReportStore';
import { getReportById } from '../../../../../../src/server/storage/reportStore';
import { yieldToEventLoop } from '../../../../../../src/server/storage/asyncIo';

const REPORTS_DATA_DIR = path.join(process.cwd(), '.data', 'reports');
const EXPORTS_DIR = path.join(process.cwd(), '.data', 'exports');
/** 导出临时文件保留时长（1 小时），超时清理，避免磁盘与内存泄漏 */
const EXPORT_TTL_MS = 60 * 60 * 1000;

interface ExportJob {
  filePath: string;
  createdAt: number;
}

const exportJobs = new Map<string, ExportJob>();

function sanitizeFilename(name: string) {
  return name.replace(/[\\/:*?"<>|]/g, '_');
}

/** 清理过期导出任务（临时文件 + Map 条目）
 *
 * Map 只记录本进程生成的文件，进程重启后会丢失条目，
 * 旧 xlsx（单份可达数百 MB）就会永久残留在 exports/ 里。
 * 因此同时按目录内文件的 mtime 扫描清理，兜住跨重启的残留。
 */
function cleanupStaleExports() {
  const now = Date.now();
  for (const [token, job] of exportJobs.entries()) {
    if (now - job.createdAt < EXPORT_TTL_MS) continue;
    try {
      if (fs.existsSync(job.filePath)) fs.unlinkSync(job.filePath);
    } catch {
      // ignore
    }
    exportJobs.delete(token);
  }
  try {
    if (!fs.existsSync(EXPORTS_DIR)) return;
    for (const name of fs.readdirSync(EXPORTS_DIR)) {
      const full = path.join(EXPORTS_DIR, name);
      try {
        const stat = fs.statSync(full);
        if (stat.isFile() && now - stat.mtimeMs >= EXPORT_TTL_MS) fs.unlinkSync(full);
      } catch {
        // 单个文件失败跳过
      }
    }
  } catch {
    // 目录不可读时忽略
  }
}

/** 按 ID 读取单条报告（走记录存储引擎，只读一条记录，避免全量解析快照） */
async function loadReport(id: string): Promise<TestReport | undefined> {
  try {
    return getReportById(id) as TestReport | undefined;
  } catch (err) {
    console.error('[Report Export] Failed to load report:', err);
    return undefined;
  }
}

function sendEvent(
  controller: ReadableStreamDefaultController<Uint8Array>,
  event: string,
  data: unknown
) {
  const text = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  controller.enqueue(new TextEncoder().encode(text));
}

async function buildExcel(
  reportId: string,
  report: TestReport,
  filePath: string,
  controller: ReadableStreamDefaultController<Uint8Array>
) {
  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({
    stream: fs.createWriteStream(filePath),
    useStyles: true,
    useSharedStrings: false,
  });

  // 估算总行数（采样点行），用于进度条
  let totalRows = 0;
  report.results.forEach((r) => {
    if (!r.monitorResults) return;
    Object.values(r.monitorResults).forEach((mr) => {
      totalRows += mr.dataPointsCount ?? mr.dataPoints?.length ?? 0;
    });
  });
  if (totalRows === 0) totalRows = 1;

  let processed = 0;
  let lastPercent = -1;
  const reportProgress = (increment = 1) => {
    processed += increment;
    const percent = Math.min(100, Math.floor((processed / totalRows) * 100));
    if (percent !== lastPercent) {
      sendEvent(controller, 'progress', { percent, processed, totalRows });
      lastPercent = percent;
    }
  };

  sendEvent(controller, 'progress', { percent: 0, processed: 0, totalRows });

  // ===== Sheet 1: 报告概览 =====
  const overviewSheet = workbook.addWorksheet('报告概览');
  overviewSheet.addRow(['报告名称', report.name]).commit();
  overviewSheet.addRow(['测试主机', report.config.host]).commit();
  overviewSheet.addRow(['创建时间', report.createdAt]).commit();
  overviewSheet.addRow(['描述', report.description || '-']).commit();
  overviewSheet.addRow([]).commit();

  if (report.config.iterationParams?.length) {
    overviewSheet.addRow(['迭代参数配置']).commit();
    overviewSheet.addRow(['参数名', '起始值', '结束值', '步长']).commit();
    report.config.iterationParams.forEach((p) => {
      overviewSheet.addRow([p.name, p.start, p.end, p.step]).commit();
    });
    overviewSheet.addRow([]).commit();
  }

  // 命名分数列（每条结果可能带多个命名分数，按首次出现顺序展开为独立列）
  const scoreNames: string[] = [];
  report.results.forEach((r) => {
    const scores = (r as { scores?: Record<string, number> }).scores;
    Object.keys(scores || {}).forEach((name) => {
      if (!scoreNames.includes(name)) scoreNames.push(name);
    });
  });

  overviewSheet.addRow(['迭代结果']).commit();
  const resultHeader = overviewSheet.addRow([
    '迭代', '参数', '分数', ...scoreNames, '状态', '迭代标签',
  ]);
  resultHeader.font = { bold: true };
  resultHeader.commit();
  for (let i = 0; i < report.results.length; i += 1) {
    const r = report.results[i];
    const scores = (r as { scores?: Record<string, number> }).scores;
    const row = overviewSheet.addRow([
      r.iteration,
      r.iterationLabel || `${r.power}`,
      r.score,
      ...scoreNames.map((name) => scores?.[name] ?? ''),
      r.status,
      r.iterationLabel || '-',
    ]);
    row.commit();
    if (i % 100 === 99) await yieldToEventLoop();
  }
  overviewSheet.commit();

  // 收集所有监控命令ID
  const monitorIds = report.results
    .flatMap((r) => (r.monitorResults ? Object.keys(r.monitorResults) : []))
    .filter((v, i, a) => a.indexOf(v) === i);

  // ===== Sheet 2: 监控命令汇总 =====
  if (monitorIds.length > 0) {
    const monitorSheet = workbook.addWorksheet('监控命令汇总');
    for (const cmdId of monitorIds) {
      const firstResult = report.results.find((r) => r.monitorResults?.[cmdId]);
      const cmdName = firstResult?.monitorResults?.[cmdId].commandName || cmdId;

      const titleRow = monitorSheet.addRow([`${cmdName} - 跨迭代数据`]);
      titleRow.font = { bold: true, size: 12 };
      titleRow.commit();

      const headerRow = monitorSheet.addRow(['迭代', '参数', '平均值', '分数', '分数/平均值']);
      headerRow.font = { bold: true };
      headerRow.commit();

      for (let i = 0; i < report.results.length; i += 1) {
        const r = report.results[i];
        const mr = r.monitorResults?.[cmdId];
        if (mr) {
          const ratio = mr.averageValue > 0 && r.score > 0 ? r.score / mr.averageValue : 0;
          monitorSheet
            .addRow([r.iteration, r.iterationLabel || `${r.power}`, mr.averageValue, r.score, ratio])
            .commit();
        }
        if (i % 100 === 99) await yieldToEventLoop();
      }
      monitorSheet.addRow([]).commit();
    }
    monitorSheet.commit();
  }

  // ===== Sheet 3+: 原始采样数据（按监控命令分 sheet） =====
  const usedSheetNames = new Set<string>();
  for (const cmdId of monitorIds) {
    const firstResult = report.results.find((r) => r.monitorResults?.[cmdId]);
    const cmdName = firstResult?.monitorResults?.[cmdId].commandName || cmdId;

    const lastPart = cmdName.split(' - ').pop() || cmdName;
    let sheetName = (lastPart || cmdId || 'Sheet').replace(/[\\\/:*?:\[\]]/g, '_').slice(0, 31);
    let suffix = 1;
    const baseName = sheetName;
    while (usedSheetNames.has(sheetName)) {
      const suffixStr = ` (${suffix})`;
      sheetName = baseName.slice(0, 31 - suffixStr.length) + suffixStr;
      suffix++;
    }
    usedSheetNames.add(sheetName);

    const rawSheet = workbook.addWorksheet(sheetName);
    const rawHeader = rawSheet.addRow(['迭代', '采样序号', '时间戳', '监控值', '原始输出']);
    rawHeader.font = { bold: true };
    rawHeader.commit();

    for (const r of report.results) {
      const mr = r.monitorResults?.[cmdId];
      if (!mr) continue;

      const expectedCount = mr.dataPointsCount ?? mr.dataPoints?.length ?? 0;
      if (expectedCount === 0) continue;

      const dataFile = path.join(
        REPORTS_DATA_DIR,
        reportId,
        'dataPoints',
        `iteration-${r.iteration}-${cmdId}.json`
      );
      // 异步读取，避免大采样文件阻塞事件循环
      let points: Array<{ timestamp: string; value: number; raw: string }> = [];
      try {
        const raw = await fs.promises.readFile(dataFile, 'utf-8');
        points = JSON.parse(raw);
      } catch {
        continue;
      }

      for (let idx = 0; idx < points.length; idx += 1) {
        const dp = points[idx];
        rawSheet
          .addRow([r.iteration, idx + 1, dp.timestamp, isNaN(dp.value) ? '-' : dp.value, dp.raw])
          .commit();
        // 每 500 行让出一次事件循环，保证导出期间其他请求不被卡住
        if (idx % 500 === 499) await yieldToEventLoop();
      }

      reportProgress(points.length);
      await yieldToEventLoop();
    }

    rawSheet.commit();
  }

  await workbook.commit();
  sendEvent(controller, 'progress', { percent: 100, processed: totalRows, totalRows });
}

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { searchParams } = new URL(request.url);
  const downloadToken = searchParams.get('download');

  // 每次进入导出/下载都顺带清理过期临时文件（含跨进程重启的残留）
  cleanupStaleExports();

  if (downloadToken) {
    const job = exportJobs.get(downloadToken);
    if (!job || !fs.existsSync(job.filePath)) {
      return NextResponse.json({ success: false, message: '下载链接已失效' }, { status: 404 });
    }

    const report = await loadReport(id);
    const baseName = sanitizeFilename(
      `test-report-${report?.name || id}-${(report?.createdAt || new Date().toISOString()).split('T')[0]}`
    );
    // HTTP 头要求 ASCII，用 ASCII 兜底 + UTF-8 filename* 保证中文文件名
    const asciiFilename = `${baseName.replace(/[^\x00-\x7F]/g, '_')}.xlsx`;
    const utf8Filename = `${encodeURIComponent(baseName)}.xlsx`;

    const fileStream = fs.createReadStream(job.filePath);
    const headers = new Headers();
    headers.set(
      'Content-Disposition',
      `attachment; filename="${asciiFilename}"; filename*=UTF-8''${utf8Filename}`
    );
    headers.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');

    // 发送后清理临时文件
    fileStream.on('close', () => {
      try {
        fs.unlinkSync(job.filePath);
      } catch {
        // ignore
      }
      exportJobs.delete(downloadToken);
    });

    return new Response(Readable.toWeb(fileStream) as ReadableStream, { headers });
  }

  const report = await loadReport(id);
  if (!report) {
    return NextResponse.json({ success: false, message: '报告不存在' }, { status: 404 });
  }

  if (!fs.existsSync(EXPORTS_DIR)) {
    fs.mkdirSync(EXPORTS_DIR, { recursive: true });
  }

  cleanupStaleExports();
  const token = randomUUID();
  const filePath = path.join(EXPORTS_DIR, `${token}.xlsx`);
  exportJobs.set(token, { filePath, createdAt: Date.now() });

  const stream = new ReadableStream({
    start(controller) {
      buildExcel(id, report, filePath, controller)
        .then(() => {
          const downloadUrl = `/api/test/reports/${id}/export?download=${token}`;
          sendEvent(controller, 'done', { downloadUrl });
          controller.close();
        })
        .catch((error) => {
          const msg = error instanceof Error ? error.message : '导出失败';
          console.error('[Report Export] Error:', error);
          sendEvent(controller, 'error', { message: msg });
          controller.close();
          try {
            fs.unlinkSync(filePath);
          } catch {
            // ignore
          }
          exportJobs.delete(token);
        });
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    },
  });
}
