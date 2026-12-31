/** 报告相关工具的实现（从 analyze 路由抽出，便于插件化与单测） */
import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { readJsonArrayAsync } from '../storage/asyncIo';
import {
  getReportById,
  loadFolders,
  REPORTS_DATA_DIR,
  type TestReportData,
  type ReportFolderData,
} from '../storage/reportStore';

export { loadReportSummaries } from '../storage/reportStore';

const PYTHON_SCRIPT = path.join(process.cwd(), 'src', 'utils', 'analysis_engine.py');

/** 解析可用的 Python 解释器
 *
 * Windows 上 `python` / `python3` 常指向 Microsoft Store 的占位程序，或干脆不在 PATH
 * （本机实测：node 里 spawn('python') 直接 ENOENT，只有 `py` 能用）。
 * 这里按优先级探测一次并缓存：环境变量 AI_PYTHON_CMD → python3 → python → py → 常见安装路径。
 */
let cachedPython: string | null = null;

function resolvePythonCmd(): string {
  if (cachedPython) return cachedPython;
  if (process.env.AI_PYTHON_CMD) {
    cachedPython = process.env.AI_PYTHON_CMD;
    return cachedPython;
  }

  const candidates = process.platform === 'win32'
    ? ['python3', 'python', 'py']
    : ['python3', 'python'];
  for (const cmd of candidates) {
    const probe = spawnSync(cmd, ['--version'], { encoding: 'utf8', timeout: 10_000 });
    if (!probe.error && probe.status === 0) {
      cachedPython = cmd;
      return cmd;
    }
  }

  // PATH 不可用：按常见安装位置兜底
  if (process.platform === 'win32') {
    const roots = [
      process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Python', 'bin', 'python.exe'),
      process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Python'),
      'C:/Python313/python.exe',
      'C:/Python312/python.exe',
      'C:/Python311/python.exe',
    ].filter(Boolean) as string[];
    for (const root of roots) {
      if (root.endsWith('.exe') && fs.existsSync(root)) {
        cachedPython = root;
        return root;
      }
      if (!fs.existsSync(root)) continue;
      // 目录形式：扫 python3xx 子目录
      for (const sub of fs.readdirSync(root)) {
        const exe = path.join(root, sub, 'python.exe');
        if (fs.existsSync(exe)) {
          cachedPython = exe;
          return exe;
        }
      }
    }
  }

  cachedPython = process.platform === 'win32' ? 'py' : 'python3';
  return cachedPython;
}

export function buildFolderTree(
  folders: ReportFolderData[],
  parentId: string | null = null,
): Array<{ id: string; name: string; children: ReturnType<typeof buildFolderTree> }> {
  return folders
    .filter((f) => f.parentId === parentId)
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
    .map((f) => ({
      id: f.id,
      name: f.name,
      children: buildFolderTree(folders, f.id),
    }));
}

export function summarizeReport(report: TestReportData & {
  resultSummary?: { count: number; scoreNames: string[]; bestScores: Record<string, number>; bestScore?: number };
}) {
  // 索引摘要模式：results 为空但带 resultSummary，直接用统计值，避免读取正文
  if (report.resultSummary && (report.results?.length ?? 0) === 0) {
    const s = report.resultSummary;
    return {
      id: report.id,
      name: report.name,
      description: report.description,
      host: report.config?.host,
      folderId: report.folderId || 'uncategorized',
      createdAt: report.createdAt,
      resultCount: s.count,
      iterationParams: report.config?.iterationParams?.map((p) => p.name) || [],
      monitorCommands: [],
      scoreRange: s.count
        ? { min: s.bestScore ?? 0, max: s.bestScore ?? 0, avg: s.bestScore ?? 0 }
        : null,
      namedScoreRanges: Object.keys(s.bestScores).length
        ? Object.fromEntries(Object.entries(s.bestScores).map(([n, v]) => [n, { min: v, max: v, avg: v }]))
        : undefined,
    };
  }
  const scores = report.results?.map((r) => r.score) || [];
  const namedScores: Record<string, { min: number; max: number; avg: number }> = {};
  const scoreNames: string[] = [];
  (report.results || []).forEach((r) => {
    Object.keys(r.scores || {}).forEach((name) => {
      if (!scoreNames.includes(name)) scoreNames.push(name);
    });
  });
  scoreNames.forEach((name) => {
    const values = (report.results || [])
      .map((r) => r.scores?.[name])
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    if (values.length) {
      // 单次遍历求 min/max/sum：大报告（数千轮）用 Math.min(...values) 展开会撞参数个数上限
      let min = Infinity;
      let max = -Infinity;
      let sum = 0;
      for (const v of values) {
        if (v < min) min = v;
        if (v > max) max = v;
        sum += v;
      }
      namedScores[name] = { min, max, avg: sum / values.length };
    }
  });
  return {
    id: report.id,
    name: report.name,
    description: report.description,
    host: report.config?.host,
    folderId: report.folderId || 'uncategorized',
    createdAt: report.createdAt,
    resultCount: report.results?.length || 0,
    iterationParams: report.config?.iterationParams?.map((p) => p.name) || [],
    monitorCommands: report.results?.[0]?.monitorResults
      ? Object.values(report.results[0].monitorResults).map((mr) => mr.commandName)
      : [],
    // 只统计有限数值：损坏数据里的 NaN 会让 Math.min/max 整体变 NaN
    scoreRange: (() => {
      let min = Infinity;
      let max = -Infinity;
      let sum = 0;
      let count = 0;
      for (const v of scores) {
        if (!Number.isFinite(v)) continue;
        if (v < min) min = v;
        if (v > max) max = v;
        sum += v;
        count += 1;
      }
      if (count === 0) return null;
      return { min, max, avg: sum / count };
    })(),
    namedScoreRanges: Object.keys(namedScores).length ? namedScores : undefined,
  };
}

/** 报告详情：按轮结果 + 监控列均值矩阵，避免 token 过长
 *
 * 旧实现把每轮每列都展开成对象：真实数据单份报告 64 轮 × 134 个监控列，
 * 序列化后 1.5MB，远超模型上下文。这里改为：
 * - results 只保留每轮的分数/参数等标量字段（不再嵌套 monitorResults）；
 * - 监控数据压成 `monitorSeries`：commandId → {commandName, averages: 每轮均值}，
 *   数值矩阵体积小得多且不丢趋势；
 * - 逐点原始采样仍走 getReportDataPoints。
 */
export function getReportDetail(reportId: string): Record<string, unknown> | null {
  const report = getReportById(reportId);
  if (!report) return null;
  const results = Array.isArray(report.results) ? report.results : [];

  // 监控列 → 每轮均值（与 results 下标一一对齐，缺失为 null）
  const monitorSeries: Record<string, { commandName: string; averages: Array<number | null> }> = {};
  results.forEach((r, i) => {
    Object.entries(r.monitorResults || {}).forEach(([key, mr]) => {
      if (!mr) return;
      if (!monitorSeries[key]) {
        monitorSeries[key] = { commandName: mr.commandName, averages: new Array(results.length).fill(null) };
      }
      monitorSeries[key].averages[i] = mr.averageValue;
    });
  });

  return {
    ...report,
    results: results.map(({ monitorResults: _mr, ...rest }) => rest),
    monitorSeries,
  } as Record<string, unknown>;
}

/** 读取报告某一轮某个监控列的原始采样点
 *
 * 报告对象里只保留平均值与计数，逐点数据在
 * `.data/reports/<reportId>/dataPoints/iteration-<iteration>-<commandId>.json`。
 * 这里按需读取，并可做等间距抽样，避免一次把几十万点塞给模型。
 */
export async function getReportDataPoints(
  reportId: string,
  iteration: number,
  commandId: string,
  limit = 200,
): Promise<{
  reportId: string;
  iteration: number;
  commandId: string;
  commandName?: string;
  averageValue?: number;
  total: number;
  returned: number;
  downsampled: boolean;
  points: Array<{ index: number; timestamp: string; value: number; raw: string }>;
} | { error: string }> {
  const report = getReportById(reportId);
  if (!report) return { error: '报告不存在' };
  const result = (report.results || []).find((r) => r.iteration === iteration);
  if (!result) return { error: `第 ${iteration} 轮不存在` };
  const mr = result.monitorResults?.[commandId];
  if (!mr) {
    const names = Object.values(result.monitorResults || {}).map((m) => `${m.commandId}(${m.commandName})`);
    return { error: `监控列 ${commandId} 不存在；可选：${names.join('、') || '无'}` };
  }

  let points: Array<{ timestamp: string; value: number; raw: string }> = mr.dataPoints || [];
  if (points.length === 0) {
    const file = path.join(
      REPORTS_DATA_DIR,
      report.id,
      'dataPoints',
      `iteration-${iteration}-${commandId}.json`,
    );
    // 异步读取：采样点文件可能有几十万点，同步读取会卡住其他请求
    const parsed = await readJsonArrayAsync<{ timestamp: string; value: number; raw: string }>(file);
    if (parsed.length > 0) points = parsed;
  }

  const total = points.length;
  const max = Math.max(1, Math.min(1000, Math.floor(limit) || 200));
  let picked = points.map((p, i) => ({ index: i, timestamp: p.timestamp, value: p.value, raw: p.raw }));
  if (total > max) {
    // 等间距抽样，保留首尾，避免丢趋势
    const step = (total - 1) / (max - 1);
    picked = Array.from({ length: max }, (_, i) => {
      const idx = Math.round(i * step);
      const p = points[idx];
      return { index: idx, timestamp: p.timestamp, value: p.value, raw: p.raw };
    });
  }

  return {
    reportId: report.id,
    iteration,
    commandId,
    commandName: mr.commandName,
    averageValue: mr.averageValue,
    total,
    returned: picked.length,
    downsampled: total > max,
    points: picked,
  };
}

/** 调用 Python 智能分析引擎（XGBoost + SHAP） */
export async function runSmartAnalysis(
  reportId: string,
  target: string,
  direction: 'max' | 'min',
  rank: number,
): Promise<Record<string, unknown>> {
  const report = getReportById(reportId);
  if (!report) return { error: '报告不存在' };

  const inputData = JSON.stringify({
    report,
    target: target || 'score',
    direction: direction || 'max',
    rank: rank ?? 0,
  });

  return new Promise((resolve, reject) => {
    const python = spawn(resolvePythonCmd(), [PYTHON_SCRIPT], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    });

    let stdout = '';
    let stderr = '';
    // Python 若在读完 stdin 前就退出（缺依赖/语法错），写入会触发 EPIPE；
    // 无监听时是未捕获的 'error' 事件 → 直接崩掉整个服务进程。这里吞掉，交给 close 分支报错。
    python.stdin.on('error', () => { /* EPIPE：进程已退出，close 回调会给出 stderr */ });
    try {
      python.stdin.write(inputData);
      python.stdin.end();
    } catch {
      /* 同步写入异常：同上，等 close/error 事件 */
    }
    python.stdout.on('data', (data) => {
      stdout += data.toString();
    });
    python.stderr.on('data', (data) => {
      stderr += data.toString();
    });
    python.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`Python 进程退出码 ${code}: ${stderr || stdout}`));
        return;
      }
      const lines = stdout.trim().split('\n');
      const jsonLine = lines.find((l) => l.trim().startsWith('{')) || lines[lines.length - 1];
      try {
        resolve(JSON.parse(jsonLine));
      } catch {
        resolve({ rawOutput: stdout.trim() });
      }
    });
    python.on('error', (err) => {
      clearTimeout(timer);
      // 解释器缺失时给出可操作的提示，而不是裸 ENOENT
      const msg =
        (err as NodeJS.ErrnoException).code === 'ENOENT'
          ? '未找到 Python 解释器（智能分析引擎需要 Python 3）。请安装 Python 或设置环境变量 AI_PYTHON_CMD 指向解释器路径。'
          : err.message;
      reject(new Error(msg));
    });
    const timer = setTimeout(() => {
      python.kill('SIGTERM');
      // 宽限期后强杀，避免个别 Python 忽略 SIGTERM 一直占着
      setTimeout(() => { try { python.kill('SIGKILL'); } catch { /* 已退出 */ } }, 2000);
      reject(new Error('Python 分析引擎超时'));
    }, 30_000);
    python.on('close', () => clearTimeout(timer));
  });
}

export { loadFolders };
