/** 实验编排工具实现：让「侦探」能让「助理」去跑任务并把数据拿回来
 *
 * 数据分析 Agent 的职责是提出假设、指出数据缺口；
 * 真正下发实验（迭代测试/流水线/火眼）与取回数据由这里的工具完成。
 *
 * 设计取舍：
 * - 不在一次工具调用里死等几小时（会把 SSE 流挂满），而是「派发 → 有界等待 → 未完成就再等」；
 * - 实验必须能复用已有任务的真实环境（host/用例包/监控命令），否则 AI 只能瞎猜密码；
 * - 结果落成正式报告后再写进分支工作目录，与用户手动保存报告的产物完全一致。
 */
import fs from 'fs';
import net from 'net';
import path from 'path';
import { createTestJob, getJobDetail, type CreateJobInput } from './testTools';
import { getAllJobs, getJob, type JobConfig, type JobResult } from '../../../app/api/test/jobs/lib/jobStore';
import { putReport, getReportById, getReportStore, JOB_DATA_POINTS_DIR, type TestReportData } from '../storage/reportStore';
import { writeJsonArrayAsync } from '../storage/asyncIo';
import { writeReportsToDir } from './reportToCsv';
import { addReportsToNode, TreeOpError } from './treeOps';
import { fillParamDefaults, mergeByName } from './experimentMerge';
import { groupResultsByStage } from '../../utils/stageGrouping';

const DATA_DIR = path.join(process.cwd(), '.data');
const REPORTS_DIR = path.join(DATA_DIR, 'reports');

/** 可复用的实验环境：从历史任务里提取（脱敏，不含密码） */
export interface ExperimentPreset {
  jobId: string;
  name: string;
  host: string;
  mode: 'iteration' | 'pipeline' | 'huoyan';
  packageLibraryId?: string;
  packageFileName?: string;
  iterationParams: string[];
  monitorCommands: string[];
  stageCount: number;
  /** 流水线阶段名（按执行顺序）；runExperiment 的 stageName 要填这里的值 */
  stageNames: string[];
  lastStatus: string;
  updatedAt: string;
  /**
   * 目标机 22 端口是否可达（探测失败/超时=false）。
   * 历史任务的主机可能早已下线：AI 若照旧复用会握手超时、白跑一次实验，
   * 所以这里给出在线状态，让它优先挑可达的主机或在结论里说明阻塞。
   */
  reachable?: boolean;
}

/** 探测 host:22 是否可达（短超时，避免拖慢 presets 返回） */
function probeHost(host: string, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    if (!host) return resolve(false);
    // 只探测 IP/主机名，去掉可能带的端口或协议前缀
    const target = host.replace(/^\w+:\/\//, '').split(':')[0];
    const socket = new net.Socket();
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      try { socket.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    try {
      socket.connect(22, target);
    } catch {
      finish(false);
    }
  });
}

/** 列出最近可复用的实验环境（按 host/用例包/参数组合去重），并标注主机可达性 */
export async function listExperimentPresets(limit = 10): Promise<ExperimentPreset[]> {
  const seen = new Set<string>();
  const out: ExperimentPreset[] = [];
  for (const job of getAllJobs()) {
    const cfg = job.config;
    if (!cfg?.host && !cfg?.huoyan) continue;
    // 寻优/因子挖掘任务的参数空间不在 iterationParams 里，复用其环境时会派成普通迭代任务，
    // 对 AI 毫无意义，直接跳过。
    if (cfg.kind === 'optimization' || cfg.kind === 'factor-mining') continue;
    const mode = cfg.huoyan ? 'huoyan' : cfg.stages?.length ? 'pipeline' : 'iteration';
    const packageLibraryId = cfg.packageLibraryId || cfg.stages?.[0]?.packageLibraryId;
    // 流水线任务的参数与监控命令在 stages 里（顶层通常为空），必须一并取出来，
    // 否则 AI 看到 presets 里全是空数组，无法判断这个环境能跑什么。
    const paramNames = Array.from(new Set([
      ...(cfg.iterationParams || []).map((p) => p.name),
      ...(cfg.stages || []).flatMap((s) => (s.iterationParams || []).map((p) => p.name)),
    ])).filter(Boolean);
    const monitorNames = Array.from(new Set([
      ...(cfg.monitorCommands || []).map((c) => c.name),
      ...(cfg.stages || []).flatMap((s) => (s.monitorCommands || []).map((c) => c.name)),
    ])).filter(Boolean);
    const key = [cfg.host, packageLibraryId, paramNames.join('|'), monitorNames.join('|'), mode].join('::');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      jobId: job.id,
      name: job.name,
      host: cfg.host || cfg.huoyan?.baseUrl || '',
      mode,
      packageLibraryId,
      packageFileName: cfg.packageFileName,
      iterationParams: paramNames,
      monitorCommands: monitorNames,
      stageCount: cfg.stages?.length ?? 0,
      stageNames: (cfg.stages || []).slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).map((s) => s.name),
      lastStatus: job.status,
      updatedAt: job.updatedAt,
    });
    if (out.length >= limit) break;
  }
  // 并行探测每个环境主机的 22 端口（火眼环境没有本地 SSH 主机，标记 undefined）
  await Promise.all(
    out.map(async (preset) => {
      if (preset.mode === 'huoyan' && !preset.host.match(/^\d+\.\d+\.\d+\.\d+$/)) {
        preset.reachable = undefined;
        return;
      }
      preset.reachable = await probeHost(preset.host);
    }),
  );
  return out;
}

export interface RunExperimentInput {
  name: string;
  /** 复用某个历史任务的环境（host/用例包/参数/监控命令） */
  sourceJobId?: string;
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  packageLibraryId?: string;
  /** AI 给出的迭代参数：数值字段可缺省（合并时回落源任务/默认值） */
  iterationParams?: Array<
    Omit<JobConfig['iterationParams'][number], 'start' | 'end' | 'step'> &
      Partial<Pick<JobConfig['iterationParams'][number], 'start' | 'end' | 'step'>>
  >;
  monitorCommands?: JobConfig['monitorCommands'];
  /** 调整命令：不传则沿用源任务（参数要真正下发到目标机就靠它） */
  adjustmentCommands?: JobConfig['adjustmentCommands'];
  envVars?: JobConfig['envVars'];
  logMonitorConfig?: JobConfig['logMonitorConfig'];
  stages?: JobConfig['stages'];
  /** 复用流水线时改哪个阶段：顶层 iterationParams/monitorCommands 合并进该阶段 */
  stageName?: string;
  clientId?: string;
  /** 派发后最多等多少秒（默认 60，上限 300）：未完成返回 running，稍后再用 waitForJob */
  waitSeconds?: number;
}

function terminal(status: string): boolean {
  return status === 'completed' || status === 'error' || status === 'aborted';
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 把任务结果整理成「实验结论」摘要，避免把整份明细推给模型 */
export function summarizeExperiment(jobId: string): Record<string, unknown> | null {
  const job = getJob(jobId);
  if (!job) return null;
  const view = getJobDetail(jobId, false, 10);
  return {
    jobId: job.id,
    name: job.name,
    status: job.status,
    progress: job.progress,
    errorMessage: job.errorMessage,
    resultCount: job.results.length,
    resultSummary: view?.resultSummary,
    recentResults: view?.results,
    stageStatus: job.stageResults
      ? Object.fromEntries(Object.entries(job.stageResults).map(([k, v]) => [k, { name: v.stageName, status: v.status, results: v.results.length }]))
      : undefined,
  };
}

/** 创建并启动实验，随后有界等待；返回终态摘要或「仍在运行」 */
export async function runExperiment(input: RunExperimentInput): Promise<Record<string, unknown>> {
  const source = input.sourceJobId ? getJob(input.sourceJobId) : undefined;
  if (input.sourceJobId && !source) return { error: `源任务不存在: ${input.sourceJobId}` };

  // 参数/监控命令按名字合并：AI 只描述要改的部分，其余沿用源任务。
  // 整组替换会让「只改 end」变成「只剩一个参数」，实验跑的不是它以为的配置。
  const iterationParams = fillParamDefaults(
    input.iterationParams
      ? (mergeByName(source?.config.iterationParams, input.iterationParams) as JobConfig['iterationParams'])
      : source?.config.iterationParams,
  );
  const monitorCommands = input.monitorCommands
    ? (mergeByName(source?.config.monitorCommands, input.monitorCommands) as JobConfig['monitorCommands'])
    : source?.config.monitorCommands;
  // 调整命令同样按 name 合并、缺省沿用源任务。丢掉它会让 iterationParams 只变成
  // 结果里的记录值，目标机上参数根本没被设置——实验「跑了但配置没变」，结论无效。
  const adjustmentCommands = input.adjustmentCommands
    ? (mergeByName(source?.config.adjustmentCommands, input.adjustmentCommands) as JobConfig['adjustmentCommands'])
    : source?.config.adjustmentCommands;

  // 复用源任务环境：host/凭证/用例包/参数/调整命令/监控命令
  const base: CreateJobInput = {
    name: input.name,
    host: input.host ?? source?.config.host,
    port: input.port ?? source?.config.port,
    username: input.username ?? source?.config.username,
    password: input.password ?? source?.config.password,
    packageLibraryId: input.packageLibraryId ?? source?.config.packageLibraryId,
    iterationParams,
    adjustmentCommands,
    envVars: input.envVars ?? source?.config.envVars,
    logMonitorConfig: input.logMonitorConfig ?? source?.config.logMonitorConfig,
    monitorCommands,
    stages: input.stages,
    clientId: input.clientId,
    huoyan: source?.config.huoyan,
  };

  // 预检目标机可达性：复用历史任务环境时主机可能早已下线，直接建任务会握手超时、
  // 白占一次排队与一轮 Agent。先探测 22 端口，不通就直接返回可操作的错误，
  // 让模型改挑在线环境或在结论里说明阻塞，而不是派一个注定失败的任务。
  const targetHost = base.huoyan ? '' : base.host;
  if (targetHost && !/^(127\.0\.0\.1|localhost)$/.test(targetHost)) {
    const reachable = await probeHost(targetHost, 2000);
    if (!reachable) {
      return {
        error: `目标机 ${targetHost}:22 不可达（无法建立 SSH 连接），未派发实验。` +
          `请改用在线主机（可用 listExperimentPresets 查看各环境 reachable 状态），` +
          `或在结论里说明需要该主机上线。`,
        unreachableHost: targetHost,
      };
    }
  }

  if (source?.config.stages?.length && !input.stages) {
    // 复用流水线：只保留阶段名/顺序/包/参数/监控，运行时字段由 createTestJob 补齐。
    // AI 给的顶层参数/监控命令是「要改的部分」，合并到指定阶段（默认最后一个阶段，
    // 也就是通常真正在跑的那一段），否则会落进顶层、对流水线毫无作用。
    const target = input.stageName
      ? source.config.stages.find((s) => s.name === input.stageName)
      : source.config.stages[source.config.stages.length - 1];
    if (input.stageName && !target) {
      // 静默落到「不改任何阶段」会让 AI 以为配置生效了，实际跑的还是源任务
      return {
        error: `源任务的流水线里没有阶段「${input.stageName}」，可选：${source.config.stages.map((s) => s.name).join('、')}`,
      };
    }
    base.stages = source.config.stages.map((s) => ({
      name: s.name,
      order: s.order,
      packageMode: s.packageMode,
      packageLibraryId: s.packageLibraryId,
      iterationParams:
        s === target && input.iterationParams
          ? (fillParamDefaults(mergeByName(s.iterationParams, input.iterationParams)) as JobConfig['iterationParams'])
          : s.iterationParams,
      monitorCommands:
        s === target && input.monitorCommands
          ? (mergeByName(s.monitorCommands, input.monitorCommands) as JobConfig['monitorCommands'])
          : s.monitorCommands,
      // 阶段自带调整命令：丢了它阶段参数同样不会真正下发
      adjustmentCommands:
        s === target && input.adjustmentCommands
          ? (mergeByName(s.adjustmentCommands, input.adjustmentCommands) as JobConfig['adjustmentCommands'])
          : s.adjustmentCommands,
      ...(s.envVars ? { envVars: s.envVars } : {}),
      ...(s.logMonitorConfig ? { logMonitorConfig: s.logMonitorConfig } : {}),
      huoyan: s.huoyan,
    })) as CreateJobInput['stages'];
  }

  const created = createTestJob(base);
  if (created.error || !created.job) return { error: created.error || '创建任务失败' };
  const jobId = String(created.job.id);
  const waitSeconds = Math.min(Math.max(input.waitSeconds ?? 60, 0), 300);
  const deadline = Date.now() + waitSeconds * 1000;
  while (Date.now() < deadline) {
    const job = getJob(jobId);
    if (job && terminal(job.status)) return { ...(summarizeExperiment(jobId) || {}), done: true };
    await sleep(3000);
  }
  const queued = getJob(jobId)?.status === 'queued';
  return {
    jobId,
    done: false,
    status: getJob(jobId)?.status || 'pending',
    // 排队中与运行中是两种不同的等待：目标机上还有别人的任务，
    // 告诉模型「在排队」它才不会反复 waitForJob 干等、或误判实验环境不可用。
    message: queued
      ? `任务已加入同主机排队（目标机上已有任务在跑），尚未开始；可稍后用 waitForJob 再看，或先处理其他分支。`
      : `任务已派发，${waitSeconds}s 内未结束；稍后用 waitForJob 继续等待，或先做别的方向。`,
  };
}

/** 等待已有任务到终态（有界），未完成返回当前进度 */
export async function waitForJob(jobId: string, waitSeconds = 120): Promise<Record<string, unknown>> {
  const job = getJob(jobId);
  if (!job) return { error: `任务不存在: ${jobId}` };
  const seconds = Math.min(Math.max(waitSeconds, 0), 300);
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    const cur = getJob(jobId);
    if (cur && terminal(cur.status)) return { ...(summarizeExperiment(jobId) || {}), done: true };
    await sleep(3000);
  }
  return {
    jobId,
    done: false,
    status: getJob(jobId)?.status || 'unknown',
    progress: getJob(jobId)?.progress,
    message:
      getJob(jobId)?.status === 'queued'
        ? `目标机上还有任务在跑，本任务仍在排队（已等待 ${seconds}s）；可继续 waitForJob 或先处理其他分支。`
        : `仍在运行，已等待 ${seconds}s；可继续 waitForJob 或先处理其他分支。`,
  };
}

// ==================== 结果落成报告并写进分支 ====================

function jobDataPointsFile(jobId: string, iteration: number, commandId: string, stageId?: string): string {
  const base = path.join(JOB_DATA_POINTS_DIR, jobId);
  return stageId
    ? path.join(base, `stage-${stageId}`, `iteration-${iteration}-${commandId}.json`)
    : path.join(base, `iteration-${iteration}-${commandId}.json`);
}

async function readPoints(file: string): Promise<Array<{ timestamp: string; value: number; raw: string }>> {
  try {
    const parsed = JSON.parse(await fs.promises.readFile(file, 'utf-8')) as unknown;
    return Array.isArray(parsed) ? (parsed as Array<{ timestamp: string; value: number; raw: string }>) : [];
  } catch {
    return [];
  }
}

/** 由任务结果构建报告并落库（采样点写入报告目录，正文只保留统计）
 *
 * 流水线任务按阶段拆成多份报告：页面上保存时也是一阶段一份，报告的
 * `stageId/stageName` 是报告级字段；混在一份里会把「阶段 A 第 1 轮」和
 * 「阶段 B 第 1 轮」画成相邻点，且采样点文件名只带 iteration 会互相覆盖。
 */
export async function createReportsFromJob(
  jobId: string,
  name: string,
): Promise<{ reportIds: string[] } | { error: string }> {
  const job = getJob(jobId);
  if (!job) return { error: `任务不存在: ${jobId}` };
  const all: JobResult[] = job.results.length > 0
    ? job.results
    : job.stageResults
      ? Object.values(job.stageResults).flatMap((sr) => sr.results)
      : [];
  if (all.length === 0) return { error: '任务没有任何结果，无法生成报告' };

  // 有阶段信息就按阶段分组（保持结果出现顺序）；纯迭代任务只有一组
  const groups = groupResultsByStage(all, Boolean(job.config.stages?.length));
  const multi = groups.length > 1;

  const reportIds: string[] = [];
  let seq = 0;
  for (const group of groups) {
    seq += 1;
    const first = group.results[0];
    const reportName = multi ? `${name}（${first?.stageName || `阶段 ${seq}`}）` : name;
    const reportId = await writeReport(job, group.results, reportName, jobId);
    reportIds.push(reportId);
  }
  return { reportIds };
}

/** 写一份报告（采样点单独落盘，正文只保留统计） */
async function writeReport(
  job: NonNullable<ReturnType<typeof getJob>>,
  results: JobResult[],
  name: string,
  jobId: string,
): Promise<string> {
  const reportId = `report-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const dataDir = path.join(REPORTS_DIR, reportId, 'dataPoints');
  const trimmed: TestReportData['results'] = [];
  for (const r of results) {
    const monitorResults: NonNullable<TestReportData['results'][number]['monitorResults']> = {};
    for (const [key, mr] of Object.entries(r.monitorResults || {})) {
      const points = await readPoints(jobDataPointsFile(jobId, r.iteration, key, r.stageId));
      const count = points.length || mr.dataPointsCount || 0;
      monitorResults[key] = {
        commandId: mr.commandId || key,
        commandName: mr.commandName || key,
        averageValue: typeof mr.averageValue === 'number' ? mr.averageValue : 0,
        dataPoints: [],
        dataPointsCount: count,
      };
      if (points.length > 0) {
        await writeJsonArrayAsync(path.join(dataDir, `iteration-${r.iteration}-${key}.json`), points);
      }
    }
    trimmed.push({
      iteration: r.iteration,
      power: r.power,
      score: r.score,
      scores: r.scores,
      status: r.status,
      message: r.message,
      timestamp: r.timestamp,
      iterationValues: r.iterationValues,
      iterationLabel: r.iterationLabel,
      monitorResults: Object.keys(monitorResults).length > 0 ? monitorResults : undefined,
    });
  }

  const report: TestReportData = {
    id: reportId,
    createdAt: new Date().toISOString(),
    name,
    folderId: 'uncategorized',
    config: {
      host: job.config.host,
      iterationParams: job.config.iterationParams,
      // 报告类型要求 sessionId 显式为 null（任务里可能缺省）
      adjustmentCommands: (job.config.adjustmentCommands || []).map((cmd) => ({
        ...cmd,
        sessionId: cmd.sessionId ?? null,
      })),
    },
    results: trimmed,
    environment: {},
    chartData: {
      powerData: trimmed.map((r) => r.power),
      scoreData: trimmed.map((r) => r.score),
    },
    jobId,
    // 流水线任务的结果可能只在 stageResults 里：用实际写入的结果行取阶段信息，
    // 直接读 job.results[0] 会得到 undefined（报告丢掉阶段归属）。
    stageId: job.config.stages?.length ? results[0]?.stageId : undefined,
    stageName: job.config.stages?.length ? results[0]?.stageName : undefined,
  };
  putReport(report);
  return reportId;
}

/** 把任务结果落成报告并写进分析分支工作目录（供该分支后续分析） */
export async function saveJobResultToBranch(
  jobId: string,
  treeId: string,
  nodeId: string,
  name?: string,
  clientId?: string,
): Promise<Record<string, unknown>> {
  if (!treeId) return { error: '缺少 treeId（当前不在任何分析树中）' };
  if (!nodeId) return { error: '缺少 nodeId（当前没有选中节点）' };
  const job = getJob(jobId);
  if (!job) return { error: `任务不存在: ${jobId}` };

  // 同一任务重复回灌会生成多份同名报告，先按 jobId 在索引里查。
  // 流水线任务一个任务对应多份报告（一阶段一份），必须全部写进分支，
  // 只取第一条会让分支里缺掉其余阶段的数据。
  const existing = getReportStore().queryIndex({ filter: { jobId: new Set([jobId]) } });
  const existingIds = existing.entries
    .map((e) => (e.summary as { id?: string } | undefined)?.id)
    .filter((id): id is string => Boolean(id));
  if (existingIds.length > 0) {
    try {
      const result = addReportsToNode(treeId, nodeId, existingIds);
      return {
        success: true,
        reportIds: existingIds,
        added: result.added,
        skipped: result.skipped,
        message: `该任务已有 ${existingIds.length} 份报告，已直接写入分支 ${nodeId}（未重复生成）`,
      };
    } catch {
      return { success: true, reportIds: existingIds, message: `该任务已有 ${existingIds.length} 份报告，但写入分支失败` };
    }
  }

  const created = await createReportsFromJob(jobId, name || `${job.name}（分析补充实验）`);
  if ('error' in created) return created;
  for (const id of created.reportIds) {
    if (!getReportById(id)) return { error: `报告 ${id} 保存后读取失败` };
  }
  try {
    const result = addReportsToNode(treeId, nodeId, created.reportIds);
    return {
      success: true,
      reportIds: created.reportIds,
      added: result.added,
      skipped: result.skipped,
      message:
        `实验数据已落成 ${created.reportIds.length} 份报告并写入分支 ${nodeId}` +
        (result.added.length ? `，可直接读取 ${result.added.join('、')}` : ''),
      clientId,
    };
  } catch (err) {
    if (err instanceof TreeOpError) return { success: true, reportIds: created.reportIds, warning: err.message };
    throw err;
  }
}
