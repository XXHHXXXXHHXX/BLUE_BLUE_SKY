/** 测试报告 API - 服务器端存储（记录存储引擎 + 聚合快照兼容） */
import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { getJob } from '../jobs/lib/jobStore';
import { buildScoreSeries } from '../../../../src/utils/scoreParsing';
import { yieldToEventLoop } from '../../../../src/server/storage/asyncIo';
import {
  DEFAULT_FOLDER_ID,
  REPORTS_DATA_DIR,
  JOB_DATA_POINTS_DIR,
  getReportStore,
  putReport,
  getReportById,
  removeReport,
  loadFolders,
  saveFolders,
  collectFolderIds,
  buildFolderCounts,
  stripReportForList,
  summarizeReportForList,
  type TestReportData,
} from '../../../../src/server/storage/reportStore';

// ========== 数据目录配置 ==========
const DATA_DIR = path.join(process.cwd(), '.data');

function calculateAverageFromPoints(
  points: Array<{ timestamp: string; value: number; raw: string }>,
  avgStart?: number,
  avgEnd?: number
): number {
  if (!points || points.length === 0) return 0;
  const start = avgStart !== undefined ? Math.max(0, avgStart - 1) : 0;
  const end = avgEnd !== undefined ? Math.min(points.length, avgEnd) : points.length;
  if (start >= end) return 0;
  const subset = points.slice(start, end);
  const validValues = subset.map((p) => p.value).filter((v) => !isNaN(v));
  return validValues.length > 0 ? validValues.reduce((a, b) => a + b, 0) / validValues.length : 0;
}

function getReportDataPointsFile(reportId: string, iteration: number, commandId: string): string {
  return path.join(REPORTS_DATA_DIR, reportId, 'dataPoints', `iteration-${iteration}-${commandId}.json`);
}

function getJobDataPointsFile(jobId: string, iteration: number, commandId: string, stageId?: string): string {
  if (stageId) {
    return path.join(JOB_DATA_POINTS_DIR, jobId, `stage-${stageId}`, `iteration-${iteration}-${commandId}.json`);
  }
  return path.join(JOB_DATA_POINTS_DIR, jobId, `iteration-${iteration}-${commandId}.json`);
}

async function readJsonArray<T>(filePath: string): Promise<T[]> {
  try {
    const raw = await fs.promises.readFile(filePath, 'utf-8');
    return JSON.parse(raw) as T[];
  } catch {
    return [];
  }
}

async function updateReportCustomAvgRanges(
  reportId: string,
  ranges: Record<string, { avgStart?: number; avgEnd?: number }>
): Promise<{ success: boolean; message: string }> {
  const report = getReportById(reportId);
  if (!report) {
    return { success: false, message: '报告不存在' };
  }

  report.customAvgRanges = { ...report.customAvgRanges, ...ranges };

  for (const result of report.results) {
    if (!result.monitorResults) continue;
    for (const [commandId, range] of Object.entries(ranges)) {
      const mr = result.monitorResults[commandId];
      if (!mr) continue;

      let points = mr.dataPoints;
      if ((!points || points.length === 0) && mr.dataPointsCount && mr.dataPointsCount > 0) {
        points = await readJsonArray(getReportDataPointsFile(reportId, result.iteration, commandId));
      }

      if (points && points.length > 0) {
        mr.averageValue = calculateAverageFromPoints(points, range.avgStart, range.avgEnd);
      }
    }
    await yieldToEventLoop();
  }

  putReport(report);
  return { success: true, message: `已更新 ${Object.keys(ranges).length} 个监控命令的平均值计算范围` };
}

// 目录相关辅助
function ensureDefaultFolder() {
  const folders = loadFolders();
  if (!folders.some((f) => f.id === DEFAULT_FOLDER_ID)) {
    const now = new Date().toISOString();
    folders.push({
      id: DEFAULT_FOLDER_ID,
      name: '未分类',
      parentId: null,
      createdAt: now,
      updatedAt: now,
    });
    saveFolders(folders);
  }
}

/** 迁移旧目录数据：统一默认目录 ID、删除 testSuite 字段（报告侧由存储层归一化） */
function migrateData() {
  let folders = loadFolders();
  let foldersChanged = false;
  const oldDefaultIds = new Set<string>();

  for (const folder of folders) {
    if (folder.id && folder.id.startsWith('uncategorized-') && folder.id !== DEFAULT_FOLDER_ID) {
      oldDefaultIds.add(folder.id);
    }
  }

  if (oldDefaultIds.size > 0) {
    foldersChanged = true;
    for (const folder of folders) {
      if (folder.id.startsWith('uncategorized-')) {
        folder.id = DEFAULT_FOLDER_ID;
      }
      if (folder.parentId && folder.parentId.startsWith('uncategorized-')) {
        folder.parentId = DEFAULT_FOLDER_ID;
      }
    }
  }

  for (const folder of folders) {
    if ('testSuite' in folder) {
      delete (folder as { testSuite?: string }).testSuite;
      foldersChanged = true;
    }
  }

  if (foldersChanged) {
    // 去重：可能存在多个旧测试套的默认目录被合并
    const seen = new Set<string>();
    folders = folders.filter((f) => {
      if (seen.has(f.id)) return false;
      seen.add(f.id);
      return true;
    });
    saveFolders(folders);
  }
}

/** 确保目录数据已完成迁移
 *
 * 列表接口每次请求（含 60s 轮询）都会调用它，而迁移与默认目录创建是幂等的。
 * 原实现每次要读 3 遍 test-report-folders.json 并可能触发写盘；改为进程内只做一次。
 */
const FOLDERS_NORMALIZED_KEY = '__blue_sky_report_folders_normalized__';

function normalizeReportFolders(): void {
  const g = globalThis as Record<string, unknown>;
  if (g[FOLDERS_NORMALIZED_KEY]) return;
  g[FOLDERS_NORMALIZED_KEY] = true;
  migrateData();
  ensureDefaultFolder();
}

/**
 * GET /api/test/reports - 获取报告列表
 *
 * 支持按目录分页：folderId（含子目录）+ keyword + limit/offset。
 * 同时返回 folderCounts，使目录树计数无需拉取全量报告。
 */
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const folderId = searchParams.get('folderId');
  const keyword = (searchParams.get('keyword') || '').trim().toLowerCase();
  const limitParam = Number(searchParams.get('limit'));
  const offsetParam = Number(searchParams.get('offset'));

  normalizeReportFolders();
  const store = getReportStore();
  const folders = loadFolders();
  const folderCounts = buildFolderCounts(store, folders);

  // 单条查询：直接按 ID 读取单条记录文件（用于详情页刷新，避免拉取全量列表）
  const singleId = searchParams.get('id');
  if (singleId) {
    const report = getReportById(singleId);
    if (!report) {
      return NextResponse.json({ success: false, message: '报告不存在' }, { status: 404 });
    }
    return NextResponse.json({
      success: true,
      report: stripReportForList(report),
      folderCounts,
    });
  }

  // 目录过滤：含子目录，用索引里的 folderId 集合做过滤
  let filter: Record<string, Set<string>> | undefined;
  if (folderId) {
    filter = { folderId: collectFolderIds(folderId, folders) };
  }

  const offset = Number.isFinite(offsetParam) && offsetParam > 0 ? Math.floor(offsetParam) : 0;
  const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.floor(limitParam) : undefined;

  // 摘要模式：只回选择器/列表需要的字段 + 统计值。
  // 分析页/报告列表都只用摘要，且摘要已随索引落盘，直接走索引查询，
  // 不必读取任何记录正文（真实数据下 710 份报告正文约 92MB）。
  const summary = searchParams.get('summary') === 'true';
  if (summary) {
    const indexed = store.queryIndex({ filter, keyword, offset, limit });
    // 老索引没有摘要字段时回退到读记录正文，保证接口语义不缺失
    const hasAllSummaries = indexed.entries.every((e) => e.summary);
    const reports = hasAllSummaries
      ? indexed.entries.map((e) => e.summary)
      : store.query({ filter, keyword, offset, limit }).items.map(summarizeReportForList);
    return NextResponse.json({
      success: true,
      reports,
      total: indexed.total,
      offset,
      limit: limit ?? indexed.total,
      folderCounts,
    });
  }

  // 索引过滤 + 搜索 + 排序 + 分页，只读取当前页的记录文件
  const result = store.query({ filter, keyword, offset, limit });

  return NextResponse.json({
    success: true,
    reports: result.items.map(stripReportForList),
    total: result.total,
    offset: result.offset,
    limit: result.limit,
    folderCounts,
  });
}

/** 安全 JSON 序列化，超大对象返回占位符而非抛异常 */
function safeStringify(value: any, fallback = '[too large to stringify]'): string {
  try {
    return JSON.stringify(value);
  } catch {
    return fallback;
  }
}

/** 流式写入 JSON 数组（异步），避免单次 JSON.stringify 超长并让出事件循环 */
async function writeJsonArray(filePath: string, items: unknown[]) {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  const stream = fs.createWriteStream(filePath);
  const write = (chunk: string) =>
    new Promise<void>((resolve, reject) => {
      stream.write(chunk, (err) => (err ? reject(err) : resolve()));
    });
  try {
    await write('[');
    for (let i = 0; i < items.length; i += 1) {
      if (i > 0) await write(',');
      await write(JSON.stringify(items[i]));
      if (i % 200 === 199) await yieldToEventLoop();
    }
    await write(']');
  } finally {
    await new Promise<void>((resolve) => stream.end(resolve));
  }
}

/** POST /api/test/reports - 保存报告 */
export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { name, description, folderId, config, results, environment, jobId, stageId, stageName } = body;

    console.log('[Reports API] Save report request:', {
      name,
      jobId,
      stageId,
      stageName,
      resultsCount: Array.isArray(results) ? results.length : 'invalid',
      configHost: config?.host,
      bodySize: safeStringify(body).length,
    });

    if (!name || !results) {
      return NextResponse.json({ success: false, message: '缺少必要参数' }, { status: 400 });
    }
    if (!Array.isArray(results)) {
      return NextResponse.json({ success: false, message: 'results 必须是数组' }, { status: 400 });
    }

    normalizeReportFolders();
    const targetFolderId = folderId || DEFAULT_FOLDER_ID;

    const reportId = `report-${Date.now()}`;
    const reportDataDir = path.join(REPORTS_DATA_DIR, reportId, 'dataPoints');
    const sourceJob = jobId ? getJob(jobId) : undefined;
    console.log('[Reports API] sourceJob found:', !!sourceJob, sourceJob ? `results=${sourceJob.results.length}` : '');

    // 保存报告时剔除原始采样点，避免大任务（尤其 list 模式长参数）导致 JSON.stringify 超限
    // 详细采样点写入报告专属文件，后续可按需读取
    const trimmedResults: any[] = [];
    for (let index = 0; index < results.length; index += 1) {
      const r: any = results[index];
      try {
        if (!r || typeof r !== 'object') {
          console.warn(`[Reports API] Invalid result at index ${index}:`, r);
          trimmedResults.push(r);
          continue;
        }
        if (!r.monitorResults) {
          trimmedResults.push(r);
          continue;
        }

        const sourceResult = sourceJob?.results.find((sr) => {
          if (sr.iteration !== r.iteration) return false;
          // stageId 可能来自旧数据为 undefined，优先按 stageId 匹配，否则只按 iteration 匹配
          if (sr.stageId === r.stageId) return true;
          if (r.stageId === undefined || sr.stageId === undefined) return true;
          return false;
        });
        if (sourceJob && !sourceResult) {
          console.warn(`[Reports API] sourceResult not found for iteration=${r.iteration}, stageId=${r.stageId}`);
        }

        const monitorResults: Record<string, {
          commandId: string;
          commandName: string;
          dataPoints: Array<{ timestamp: string; value: number; raw: string }>;
          dataPointsCount?: number;
          averageValue: number;
        }> = {};
        for (const [key, mr] of Object.entries(r.monitorResults as Record<string, {
          commandId: string;
          commandName: string;
          dataPoints: Array<{ timestamp: string; value: number; raw: string }>;
          averageValue: number;
        }>)) {
          if (!mr || typeof mr !== 'object') {
            console.warn(`[Reports API] Invalid monitorResult entry at index ${index}, key=${key}:`, mr);
            continue;
          }
          let allPoints: Array<{ timestamp: string; value: number; raw: string }> = [];
          if (jobId) {
            if (r.stageId) {
              const newFilePath = getJobDataPointsFile(jobId, r.iteration, key, r.stageId);
              allPoints = await readJsonArray(newFilePath);
              if (allPoints.length === 0) {
                const oldFilePath = getJobDataPointsFile(jobId, r.iteration, key);
                allPoints = await readJsonArray(oldFilePath);
              }
            } else {
              const jobDataPointsFile = getJobDataPointsFile(jobId, r.iteration, key);
              allPoints = await readJsonArray(jobDataPointsFile);
            }
          }
          if (allPoints.length === 0) {
            allPoints = mr?.dataPoints || [];
          }
          monitorResults[key] = {
            commandId: mr?.commandId || key,
            commandName: mr?.commandName || key,
            averageValue: typeof mr?.averageValue === 'number' ? mr.averageValue : 0,
            dataPoints: [],
            dataPointsCount: allPoints.length,
          };
          if (allPoints.length > 0) {
            try {
              const filePath = path.join(reportDataDir, `iteration-${r.iteration}-${key}.json`);
              await writeJsonArray(filePath, allPoints);
            } catch (err) {
              console.error(`[Reports API] Failed to save dataPoints for iteration ${r.iteration} command ${key}:`, err);
            }
          }
          await yieldToEventLoop();
        }
        trimmedResults.push({ ...r, monitorResults });
      } catch (resultError) {
        console.error(`[Reports API] Failed to process result at index ${index}:`, resultError, r);
        throw resultError;
      }
      if (index % 20 === 19) await yieldToEventLoop();
    }

    const scoreSeries = buildScoreSeries(trimmedResults);
    const newReport: TestReportData = {
      id: reportId,
      createdAt: new Date().toISOString(),
      name,
      description,
      folderId: targetFolderId,
      config: config || { host: '' },
      results: trimmedResults,
      environment: environment || {},
      chartData: {
        powerData: trimmedResults.map((r: { power: number }) => r.power),
        scoreData: trimmedResults.map((r: { score: number }) => r.score),
        ...(scoreSeries ? { scoreSeries } : {}),
      },
      // 保留迭代参数信息到报告
      monitorResults: trimmedResults[0]?.monitorResults ? {} : undefined,
      jobId,
      stageId,
      stageName,
    };

    // 复制日志文件到报告专属目录（异步复制，避免大日志包同步拷贝阻塞事件循环）
    if (jobId && Array.isArray(results)) {
      const reportLogsDir = path.join(DATA_DIR, 'reports', newReport.id, 'logs');
      let hasLogs = false;
      for (const result of results) {
        if (result?.logArchivePath && typeof result.logArchivePath === 'string') {
          try {
            const stat = await fs.promises.stat(result.logArchivePath).catch(() => null);
            if (stat?.isFile()) {
              if (!hasLogs) {
                await fs.promises.mkdir(reportLogsDir, { recursive: true });
                hasLogs = true;
              }
              // 保留原始扩展名（.tar.gz 或 .zip）
              const srcExt = result.logArchivePath.endsWith('.tar.gz') ? '.tar.gz' : '.zip';
              const destPath = path.join(reportLogsDir, `iteration-${result.iteration}${srcExt}`);
              await fs.promises.copyFile(result.logArchivePath, destPath);
              result.logArchivePath = destPath;
            }
          } catch (err) {
            console.error(`[Reports API] Failed to copy log for iteration ${result?.iteration}:`, err);
          }
          await yieldToEventLoop();
        }
      }
    }

    putReport(newReport);
    console.log('[Reports API] Report saved successfully:', reportId, 'total reports:', getReportStore().count());

    return NextResponse.json({ success: true, report: newReport });
  } catch (error) {
    const msg = error instanceof Error ? error.message : '保存失败';
    const stack = error instanceof Error ? error.stack : '';
    console.error('[Reports API] Save error:', msg, stack);
    return NextResponse.json({ success: false, message: msg, stack: process.env.NODE_ENV === 'development' ? stack : undefined }, { status: 500 });
  }
}

/** DELETE /api/test/reports - 删除报告 */
export async function DELETE(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const id = searchParams.get('id');

  if (!id) {
    return NextResponse.json({ success: false, message: '缺少报告ID' }, { status: 400 });
  }

  if (!removeReport(id)) {
    return NextResponse.json({ success: false, message: '报告不存在' }, { status: 404 });
  }

  // 清理报告关联的日志文件
  try {
    const reportLogsDir = path.join(DATA_DIR, 'reports', id);
    if (fs.existsSync(reportLogsDir)) {
      fs.rmSync(reportLogsDir, { recursive: true, force: true });
    }
  } catch (err) {
    console.error('[Reports API] Failed to clean report logs:', err);
  }

  return NextResponse.json({ success: true, message: '已删除' });
}

/** PATCH /api/test/reports - 更新报告（重命名、移动目录、自定义平均值范围等） */
export async function PATCH(request: NextRequest) {
  try {
    const body = await request.json();
    const { id, name, description, folderId, environment, customAvgRanges } = body;

    if (!id) {
      return NextResponse.json({ success: false, message: '缺少报告ID' }, { status: 400 });
    }

    if (customAvgRanges) {
      const result = await updateReportCustomAvgRanges(id, customAvgRanges);
      if (!result.success) {
        return NextResponse.json({ success: false, message: result.message }, { status: 404 });
      }
      const report = getReportById(id);
      return NextResponse.json({ success: true, message: result.message, report, customAvgRanges: report?.customAvgRanges });
    }

    normalizeReportFolders();
    const report = getReportById(id);
    if (!report) {
      return NextResponse.json({ success: false, message: '报告不存在' }, { status: 404 });
    }

    if (name !== undefined) report.name = name;
    if (description !== undefined) report.description = description;
    if (folderId !== undefined) report.folderId = folderId;
    if (environment !== undefined) report.environment = environment;
    putReport(report);

    return NextResponse.json({ success: true, report });
  } catch (error) {
    const msg = error instanceof Error ? error.message : '更新失败';
    console.error('[Reports API] Update error:', msg);
    return NextResponse.json({ success: false, message: msg }, { status: 500 });
  }
}
