/** 测试报告合并 API - 将两个采样字段相同的报告合并为一个 */
import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { buildScoreSeries } from '../../../../../src/utils/scoreParsing';
import { yieldToEventLoop } from '../../../../../src/server/storage/asyncIo';

import {
  DEFAULT_FOLDER_ID,
  REPORTS_DATA_DIR,
  getReportById,
  putReport,
  summarizeReportForList,
} from '../../../../../src/server/storage/reportStore';

interface MonitorResult {
  commandId: string;
  commandName: string;
  dataPoints: Array<{ timestamp: string; value: number; raw: string }>;
  dataPointsCount?: number;
  averageValue: number;
}

interface TestResult {
  iteration: number;
  power: number;
  score: number;
  /** 命名多分数：分数名 → 数值 */
  scores?: Record<string, number>;
  status: string;
  message?: string;
  timestamp: string;
  iterationValues?: Record<string, string>;
  iterationLabel?: string;
  monitorResults?: Record<string, MonitorResult>;
  logArchivePath?: string;
}

interface TestReportData {
  id: string;
  name: string;
  description?: string;
  folderId?: string;
  createdAt: string;
  config: {
    host: string;
    iterationParams?: Array<{ id: string; name: string; mode: 'range' | 'custom'; start: number; end: number; step: number; values: string[] }>;
    adjustmentCommands?: Array<{ id: string; name: string; target: string; sessionId: string | null; command: string; parameterName: string }>;
    startPower?: number;
    endPower?: number;
    step?: number;
  };
  results: TestResult[];
  jobId?: string;
  chartData?: { powerData: number[]; scoreData: number[] };
  monitorResults?: Record<string, MonitorResult>;
  environment?: Record<string, string>;
  stageId?: string;
  stageName?: string;
}



function getCommandIds(report: TestReportData): string[] {
  const ids = new Set<string>();
  for (const result of report.results) {
    if (result.monitorResults) {
      Object.keys(result.monitorResults).forEach((key) => ids.add(key));
    }
  }
  return Array.from(ids).sort();
}

async function copyDataPointsWithRename(
  sourceDataDir: string,
  destDataDir: string,
  iterationOffset: number
) {
  if (!fs.existsSync(sourceDataDir)) return;

  await fs.promises.mkdir(destDataDir, { recursive: true });

  // 异步读目录：报告采样文件可能上万（每轮 × 每监控列），同步 readdir 会阻塞其他请求
  const files = await fs.promises.readdir(sourceDataDir);
  for (const file of files) {
    const match = file.match(/^iteration-(\d+)-(.+)\.json$/);
    if (match) {
      const oldIteration = parseInt(match[1], 10);
      const commandId = match[2];
      const newIteration = oldIteration + iterationOffset;
      const srcPath = path.join(sourceDataDir, file);
      const destPath = path.join(destDataDir, `iteration-${newIteration}-${commandId}.json`);
      // 异步复制，避免大量采样文件同步拷贝阻塞事件循环
      await fs.promises.copyFile(srcPath, destPath);
      await yieldToEventLoop();
    }
  }
}

/** POST /api/test/reports/merge */
export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { report1Id, report2Id } = body;

    if (!report1Id || !report2Id) {
      return NextResponse.json({ success: false, message: '缺少报告ID' }, { status: 400 });
    }

    if (report1Id === report2Id) {
      return NextResponse.json({ success: false, message: '不能合并同一个报告' }, { status: 400 });
    }

    const report1 = getReportById(report1Id);
    const report2 = getReportById(report2Id);

    if (!report1) {
      return NextResponse.json({ success: false, message: '第一个报告不存在' }, { status: 404 });
    }
    if (!report2) {
      return NextResponse.json({ success: false, message: '第二个报告不存在' }, { status: 404 });
    }

    const commandIds1 = getCommandIds(report1);
    const commandIds2 = getCommandIds(report2);

    if (commandIds1.length !== commandIds2.length || !commandIds1.every((id, idx) => id === commandIds2[idx])) {
      return NextResponse.json({ success: false, message: '两个报告的采样字段不一致，无法合并' }, { status: 400 });
    }

    // 不能用 Math.max(...数组)：报告轮数很多时展开会撞函数参数个数上限
    const maxIteration1 = report1.results.reduce((m, r) => (r.iteration > m ? r.iteration : m), 0);
    const newReportId = `report-${Date.now()}`;
    const newReportDataDir = path.join(REPORTS_DATA_DIR, newReportId, 'dataPoints');

    if (!fs.existsSync(newReportDataDir)) {
      fs.mkdirSync(newReportDataDir, { recursive: true });
    }

    const newResults: TestResult[] = [];

    for (const result of report1.results) {
      newResults.push({ ...result });
    }

    for (let i = 0; i < report2.results.length; i++) {
      const result = report2.results[i];
      const newIteration = maxIteration1 + 1 + i;
      const newResult = { ...result, iteration: newIteration };
      newResults.push(newResult);
    }

    const source1DataDir = path.join(REPORTS_DATA_DIR, report1Id, 'dataPoints');
    const source2DataDir = path.join(REPORTS_DATA_DIR, report2Id, 'dataPoints');

    await copyDataPointsWithRename(source1DataDir, newReportDataDir, 0);
    await copyDataPointsWithRename(source2DataDir, newReportDataDir, maxIteration1);

    const mergedScoreSeries = buildScoreSeries(newResults);
    const mergedReport: TestReportData = {
      id: newReportId,
      name: `${report1.name} + ${report2.name}`,
      description: `由 "${report1.name}" 和 "${report2.name}" 合并生成`,
      folderId: report1.folderId || DEFAULT_FOLDER_ID,
      createdAt: new Date().toISOString(),
      config: report1.config,
      results: newResults,
      jobId: report1.jobId,
      chartData: {
        powerData: newResults.map((r) => r.power),
        scoreData: newResults.map((r) => r.score),
        ...(mergedScoreSeries ? { scoreSeries: mergedScoreSeries } : {}),
      },
      environment: { ...report1.environment, ...report2.environment },
      stageId: report1.stageId,
      stageName: report1.stageName,
    };

    putReport(mergedReport);

    console.log('[Report Merge] Merged successfully:', {
      newReportId,
      report1Id,
      report2Id,
      report1Iterations: report1.results.length,
      report2Iterations: report2.results.length,
      newIterationCount: newResults.length,
      iterationOffset: maxIteration1,
    });

    // 只回摘要：合并出的报告含全部轮次明细（大报告可达数 MB），
    // 前端拿到后只用于提示成功并刷新列表，没必要整份传回。
    return NextResponse.json({ success: true, report: summarizeReportForList(mergedReport) });
  } catch (error) {
    const msg = error instanceof Error ? error.message : '合并失败';
    console.error('[Report Merge] Error:', msg);
    return NextResponse.json({ success: false, message: msg }, { status: 500 });
  }
}