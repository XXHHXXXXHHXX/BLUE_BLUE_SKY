import fs from 'fs';
import path from 'path';
import ExcelJS from 'exceljs';
import PptxGenJS from 'pptxgenjs';
import { collectScoreNames } from './scoreParsing';
import { getReportById } from '../server/storage/reportStore';

const PUBLIC_DIR = path.join(process.cwd(), 'public');
const GENERATED_DIR = path.join(PUBLIC_DIR, 'generated');

export interface ReportSummary {
  id: string;
  name: string;
  host: string;
  resultCount: number;
  avgScore: number;
  maxScore: number;
  minScore: number;
  createdAt: string;
}

export interface ReportDetail {
  id: string;
  name: string;
  host: string;
  createdAt: string;
  results: Array<{
    iteration: number;
    score: number;
    /** 命名多分数：分数名 → 数值 */
    scores?: Record<string, number>;
    power: number;
    iterationLabel?: string;
    monitorValues: Record<string, number>;
  }>;
  monitors: string[];
  /** 该报告出现过的命名分数名（按首次出现顺序） */
  scoreNames: string[];
}

function ensureGeneratedDir() {
  if (!fs.existsSync(GENERATED_DIR)) {
    fs.mkdirSync(GENERATED_DIR, { recursive: true });
  }
}

/** 按 id 读取报告（只读选中的单条记录）
 *
 * 旧实现每次生成都解析整份 test-reports.json（真实数据 137MB / 710 份，约 1 秒、
 * 额外 1GB 峰值内存），且摘要与明细各解析一次。
 * 现在走记录存储按 id 直读，只加载调用方点名的报告。
 */
function loadReportsByIds(reportIds: string[]): any[] {
  const out: any[] = [];
  for (const id of reportIds) {
    try {
      const report = getReportById(id);
      if (report) out.push(report);
    } catch {
      // 跳过读取失败的单条报告
    }
  }
  return out;
}

function summarizeReports(reports: any[]): ReportSummary[] {
  return reports.map((r) => {
    const scores = r.results?.map((res: any) => res.score ?? 0) || [];
    // 均值/max/min 一次遍历：报告轮数很多时 Math.max(...scores) 展开会撞参数个数上限
    let sum = 0;
    let maxScore = -Infinity;
    let minScore = Infinity;
    for (const s of scores) {
      sum += s;
      if (s > maxScore) maxScore = s;
      if (s < minScore) minScore = s;
    }
    const avg = scores.length ? sum / scores.length : 0;
    return {
      id: r.id,
      name: r.name || '未命名',
      host: r.config?.host || '-',
      resultCount: r.results?.length || 0,
      avgScore: Number(avg.toFixed(4)),
      maxScore: scores.length ? maxScore : 0,
      minScore: scores.length ? minScore : 0,
      createdAt: r.createdAt || '-',
    };
  });
}

function buildReportDetails(reports: any[]): ReportDetail[] {
  return reports.map((r) => {
    const monitorIds = new Set<string>();
    r.results?.forEach((res: any) => {
      Object.keys(res.monitorResults || {}).forEach((id) => monitorIds.add(id));
    });
    const monitors = Array.from(monitorIds);
    const scoreNames = collectScoreNames(r.results || []);
    return {
      id: r.id,
      name: r.name || '未命名',
      host: r.config?.host || '-',
      createdAt: r.createdAt || '-',
      results: r.results?.map((res: any) => ({
        iteration: res.iteration,
        score: res.score ?? 0,
        ...(res.scores ? { scores: res.scores } : {}),
        power: res.power ?? 0,
        iterationLabel: res.iterationLabel,
        monitorValues: monitors.reduce((acc: Record<string, number>, id) => {
          acc[id] = res.monitorResults?.[id]?.averageValue ?? 0;
          return acc;
        }, {}),
      })) || [],
      monitors,
      scoreNames,
    };
  });
}

export async function generateExcelReport(reportIds: string[], title?: string): Promise<{ url: string; fileName: string; error?: string }> {
  try {
    ensureGeneratedDir();
    // 只解析一次选中的报告，摘要与明细共用，避免重复读取大文件
    const reports = loadReportsByIds(reportIds);
    if (!reports.length) {
      return { error: '未找到指定的报告', url: '', fileName: '' };
    }
    const summary = summarizeReports(reports);
    const details = buildReportDetails(reports);

    const workbook = new ExcelJS.Workbook();
    workbook.creator = '蓝天 AI 分析助手';
    workbook.created = new Date();

    // 摘要 sheet
    const summarySheet = workbook.addWorksheet('报告摘要');
    summarySheet.addRow([title || 'AI 分析报告']);
    summarySheet.addRow(['生成时间', new Date().toLocaleString()]);
    summarySheet.addRow([]);
    summarySheet.addRow(['报告名称', '主机', '样本数', '平均分数', '最高分数', '最低分数', '创建时间']);
    summary.forEach((r) => {
      summarySheet.addRow([r.name, r.host, r.resultCount, r.avgScore, r.maxScore, r.minScore, r.createdAt]);
    });

    // 每个报告的数据 sheet
    details.forEach((detail) => {
      const sheet = workbook.addWorksheet(detail.name.slice(0, 31)); // Excel sheet 名最大 31 字符
      sheet.addRow([`报告: ${detail.name}`, `主机: ${detail.host}`, `生成时间: ${detail.createdAt}`]);
      const header = ['迭代', '参数', '功耗', '分数', ...detail.scoreNames, ...detail.monitors];
      sheet.addRow(header);
      detail.results.forEach((r) => {
        sheet.addRow([
          r.iteration,
          r.iterationLabel || `${r.power}`,
          r.power,
          r.score,
          ...detail.scoreNames.map((name) => r.scores?.[name] ?? ''),
          ...detail.monitors.map((m) => r.monitorValues[m] ?? 0),
        ]);
      });
    });

    const fileName = `ai-report-${Date.now()}.xlsx`;
    const filePath = path.join(GENERATED_DIR, fileName);
    await workbook.xlsx.writeFile(filePath);

    return { url: `/generated/${fileName}`, fileName };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Excel 生成失败';
    console.error('[AI Report Generator] Excel error:', msg);
    return { error: msg, url: '', fileName: '' };
  }
}

export async function generatePPTReport(reportIds: string[], title?: string): Promise<{ url: string; fileName: string; error?: string }> {
  try {
    ensureGeneratedDir();
    const reports = loadReportsByIds(reportIds);
    if (!reports.length) {
      return { error: '未找到指定的报告', url: '', fileName: '' };
    }
    const summary = summarizeReports(reports);

    const pptx = new PptxGenJS();
    pptx.author = '蓝天 AI 分析助手';
    pptx.company = '蓝天系统';
    pptx.title = title || 'AI 分析报告';

    // 标题页
    const slideTitle = pptx.addSlide();
    slideTitle.addText(title || 'AI 分析报告', { x: 0.5, y: 1.5, w: 9, h: 1, fontSize: 32, bold: true, align: 'center' });
    slideTitle.addText(`生成时间: ${new Date().toLocaleString()}`, { x: 0.5, y: 3, w: 9, h: 0.5, fontSize: 14, align: 'center', color: '666666' });

    // 摘要页
    const slideSummary = pptx.addSlide();
    slideSummary.addText('报告摘要', { x: 0.5, y: 0.3, w: 9, h: 0.5, fontSize: 20, bold: true });
    const summaryRows = summary.map((r, idx) =>
      [`${idx + 1}`, r.name, r.host, String(r.resultCount), String(r.avgScore), String(r.maxScore), String(r.minScore)].map((text) => ({ text }))
    );
    slideSummary.addTable(
      [
        ['序号', '报告名称', '主机', '样本数', '平均分数', '最高分数', '最低分数'].map((text) => ({ text })),
        ...summaryRows,
      ],
      { x: 0.5, y: 1, w: 9, h: 4, fontSize: 12, border: { pt: 1, color: 'CCCCCC' } }
    );

    // 每个报告一页
    const details = buildReportDetails(reports);
    details.forEach((detail) => {
      const slide = pptx.addSlide();
      slide.addText(detail.name, { x: 0.5, y: 0.3, w: 9, h: 0.5, fontSize: 18, bold: true });
      slide.addText(`主机: ${detail.host} | 样本数: ${detail.results.length}`, { x: 0.5, y: 0.9, w: 9, h: 0.3, fontSize: 12, color: '666666' });

      // 取前 10 行数据展示
      const rows = detail.results.slice(0, 10).map((r) =>
        [
          String(r.iteration),
          r.iterationLabel || `${r.power}`,
          String(r.power),
          String(r.score),
          ...detail.scoreNames.map((name) => String(r.scores?.[name] ?? '-')),
          ...detail.monitors.map((m) => String(r.monitorValues[m] ?? 0)),
        ].map((text) => ({ text }))
      );
      slide.addTable(
        [
          ['迭代', '参数', '功耗', '分数', ...detail.scoreNames, ...detail.monitors].map((text) => ({ text })),
          ...rows,
        ],
        { x: 0.5, y: 1.4, w: 9, h: 4, fontSize: 10, border: { pt: 1, color: 'CCCCCC' } }
      );
    });

    const fileName = `ai-report-${Date.now()}.pptx`;
    const filePath = path.join(GENERATED_DIR, fileName);
    await pptx.writeFile({ fileName: filePath });

    return { url: `/generated/${fileName}`, fileName };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'PPT 生成失败';
    console.error('[AI Report Generator] PPT error:', msg);
    return { error: msg, url: '', fileName: '' };
  }
}
