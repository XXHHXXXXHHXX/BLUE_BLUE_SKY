/** 后台测试任务状态管理 - 内存 + 单条记录持久化（快照兼容旧版本） */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import type { SerialMonitorConfig } from '../../../../../src/types/serial';
import { normalizeSerialMonitorCommands } from '../../../../../src/server/storage/serialTemplateStore';
import type { HuoyanJobConfig, HuoyanRunState } from '../../../../../src/types/huoyan';
import type { FactorMiningResult } from '../../../../../src/utils/factorMining';
import {
  yieldToEventLoop,
  readJsonArrayAsync,
  writeJsonArrayAsync,
} from '../../../../../src/server/storage/asyncIo';

const DATA_DIR = path.join(process.cwd(), '.data');
const JOBS_FILE = path.join(DATA_DIR, 'test-jobs.json');
const JOB_DATA_POINTS_DIR = path.join(DATA_DIR, 'job-data-points');

export interface JobLog {
  type: string;
  message: string;
  timestamp: string;
  /** 单调递增序号（用于详情页增量拉取日志；旧数据加载时补齐） */
  seq?: number;
}

export interface JobResult {
  iteration: number;
  power: number;
  /** 主分数（兼容旧数据；多分数时取 scores 的第一个值） */
  score: number;
  /** 命名多分数：分数名 → 数值（run.sh 输出 {"scores": {...}} 时填充） */
  scores?: Record<string, number>;
  status: 'success' | 'error';
  message?: string;
  timestamp: string;
  iterationValues?: Record<string, string>;
  iterationLabel?: string;
  /** 寻优轮次来源：default=默认值基准，random=冷启动采样，model=模型建议 */
  source?: 'default' | 'random' | 'model';
  /** 模型对本轮参数点的预测均值/标准差（仅模型阶段有） */
  predictedMean?: number;
  predictedStd?: number;
  /** 本轮模型诊断快照（GP 超参数/噪声），供寻优过程可视化；冷启动阶段无 */
  diagnostics?: {
    surrogate: string;
    paramKeys?: string[];
    lengthscales: number[];
    catCorr: number;
    /** 逐维类别相关系数（categorical ARD），低=该维重要 */
    catCorrs?: number[];
    signalVar: number;
    noiseVar: number;
    noiseSd: number;
    relNoise: number;
    trainSize: number;
    trRadius?: number;
  };
  /** 组合目标明细：目标项显示名 → 原始值（监控均值/用例分数），用于展示与复算 */
  objectiveValues?: Record<string, number>;
  monitorResults?: Record<string, {
    commandId: string;
    commandName: string;
    dataPoints: Array<{ timestamp: string; value: number; raw: string }>;
    dataPointsCount?: number;
    averageValue: number;
  }>;
  /** 本轮迭代的日志压缩包本地路径 */
  logArchivePath?: string;
  /** 所属流水线阶段 */
  stageId?: string;
  stageName?: string;
}

export interface JobConfig {
  host: string;
  port: number;
  username: string;
  password: string;
  iterationParams: Array<{
    id: string;
    name: string;
    mode: 'range' | 'custom';
    start: number;
    end: number;
    step: number;
    values: string[];
  }>;
  adjustmentCommands: Array<{
    id: string;
    name: string;
    target: 'host' | 'bmc';
    sessionId?: string;
    bmcConfig?: {
      host: string;
      port: number;
      username: string;
      password: string;
    };
    command: string;
    parameterName: string;
  }>;
  envVars?: Array<{ key: string; value: string }>;
  monitorCommands?: Array<{
    id: string;
    name: string;
    command: string;
    target: 'host' | 'bmc';
    bmcConfig?: {
      host: string;
      port: number;
      username: string;
      password: string;
    };
    interval: number;
    enabled: boolean;
    mode?: 'single' | 'list';
    columns?: string[];
    jumpThreshold?: number;
    jumpThresholdType?: 'percent' | 'absolute';
    skipJumps?: number;
    skipFirst?: number;
    takeLast?: number;
    skipLast?: number;
    excludeZero?: boolean;
    continuous?: boolean;
    startCommand?: string;
    fetchCommand?: string;
    /** 串口（BMC SOL）监控配置；设置后该条命令走串口采集 */
    serial?: SerialMonitorConfig;
  }>;
  // 心跳检测配置
  heartbeatEnabled?: boolean;
  heartbeatInterval?: number;
  heartbeatMaxFailures?: number;
  // 告警配置
  alertWebhook?: string;
  // 日志监控配置
  logMonitorConfig?: {
    enabled: boolean;
    command: string;
    interval: number;
    target: 'host' | 'bmc';
    bmcConfig?: {
      host: string;
      port: number;
      username: string;
      password: string;
    };
    /** 日志监控模式：interval=按间隔轮询（默认），continuous=持续模式 */
    mode?: 'interval' | 'continuous';
    /** 持续模式：迭代开始前执行的启动命令（可长时间运行） */
    startCommand?: string;
    /** 持续模式：迭代结束后执行的获取命令 */
    fetchCommand?: string;
  };
  // 统一 BMC 会话选择
  globalBmcSessionId?: string | null;
  // 已部署的远程测试包路径（流水线/多阶段任务使用）
  remotePath?: string;
  // 用例包来源：恢复任务时若远程目录已被清理，据此重新部署
  packageLibraryId?: string;
  packageArchivePath?: string;
  packageFileName?: string;
  // 当前正在运行的测试脚本目录（用于中止时执行 stop.sh）
  activeScriptDir?: string;
  // 流水线阶段（多阶段顺序执行）
  stages?: PipelineStage[];
  currentStageIndex?: number;
  // 火眼自动化平台执行模式（设置后不再本地部署/执行 run.sh）
  huoyan?: HuoyanJobConfig;
  /** 任务类型：默认 test（遍历迭代），optimization（贝叶斯寻优），factor-mining（因子挖掘） */
  kind?: 'test' | 'optimization' | 'factor-mining';
  /** 寻优配置（kind === 'optimization' 时使用） */
  optimization?: OptimizationJobConfig;
  /** 因子挖掘配置（kind === 'factor-mining' 时使用） */
  factorMining?: FactorMiningJobConfig;
}

/** 因子挖掘参数定义：即一个可调的迭代参数（范围或自定义列表） */
export interface FactorMiningParam {
  key: string;
  label: string;
  group: 'hardware' | 'software';
  min: number;
  max: number;
  step: number;
  default: number;
  unit?: string;
  /** 自定义列表模式：只允许取这些值 */
  candidates?: number[];
  /** 联动约束：本参数仅在 deps 中所有参数满足条件时生效 */
  deps?: Array<{ key: string; equals: number }>;
}

/** 因子挖掘任务配置：DoE 设计 + 三阶段分析参数 */
export interface FactorMiningJobConfig {
  design: 'sobol' | 'lhs' | 'plackett-burman';
  /** 第一阶段实验次数 */
  samples: number;
  /** 主效应筛选保留数量 */
  shortlistSize: number;
  /** 交互筛选保留对数 */
  interactionPairs: number;
  /** 交互搜索候选池上限 */
  interactionPoolSize: number;
  seed: number;
  surrogate: 'rf' | 'et' | 'gbdt' | 'tree';
  /** 参数空间（每个参数通过同名调整命令的 {{name}} 占位符下发） */
  params: FactorMiningParam[];
  /** 目标分数名（多分数时选一个最大化；为空取主分数） */
  scoreName?: string;
  /** 评估失败时的处理：skip=跳过该点，abort=中止任务 */
  onInvalid?: 'skip' | 'abort';
}

/** 寻优任务配置：参数空间 + 约束 + 算法超参 */
export interface OptimizationJobConfig {
  /** bayes=单目标贝叶斯；multi=多目标（ModelListGP + qLogNEHVI） */
  algorithm: 'bayes' | 'multi';
  /** 多目标设置（algorithm='multi' 时使用） */
  multi?: MultiObjectiveJobConfig;
  /** 参数空间（每个参数通过同名调整命令的 {{name}} 占位符下发） */
  params: Array<{
    key: string;
    label: string;
    group: 'hardware' | 'software';
    min: number;
    max: number;
    step: number;
    default: number;
    unit?: string;
    /** 自定义列表模式：只允许取这些值 */
    candidates?: number[];
    /** 维度类型：continuous（默认）/ ordinal 有序 / categorical 无序离散 */
    kind?: 'continuous' | 'ordinal' | 'categorical';
    /** 仅 categorical：true=拆成单 bit 维度搜索，false=整列作为一个类别维度 */
    splitBits?: boolean;
  }>;
  constraints: Array<{ id: string; left: string; right: string; label: string }>;
  bayes: {
    maxIterations: number;
    initSamples: number;
    kappa: number;
    /** 采集函数；ai=由大模型每轮自主选择 */
    acquisition: 'ei' | 'pi' | 'ucb' | 'lognei' | 'ai';
    noise: number;
    seed: number;
    /** 代理模型：gp / turbo / saasbo / spbopt / tree / rf / et / gbdt；ai=由大模型每轮自主选择 */
    surrogate?: 'gp' | 'hebo' | 'turbo' | 'saasbo' | 'spbopt' | 'tree' | 'rf' | 'et' | 'gbdt' | 'ai';
    /** 冷启动采样：halton / lhs / sobol / stratified */
    initSampler?: 'halton' | 'lhs' | 'sobol' | 'stratified';
    /** 局部信赖域参数（仅 turbo 使用） */
    trustRegion?: { initRadius?: number; minRadius?: number; maxRadius?: number };
    /** GP 是否用边际似然自动拟合超参数（默认 true） */
    fitHyper?: boolean;
    /** 收敛早停：最优连续这么多轮不再提升即提前结束；0/缺省表示跑满 maxIterations */
    convergencePatience?: number;
    /** 收敛判定阈值：最近 patience 轮的去噪最优相对提升低于该比例即视为收敛（默认 0.002） */
    convergenceTol?: number;
    /** 冷启动局部采样比例 0~1（0/缺省=全域均匀）；>0 时前一部分冷启动点围绕 default 局部采样 */
    initLocalFraction?: number;
    /** 局部冷启动归一化半径（默认 0.25） */
    initLocalRadius?: number;
  };
  /** 目标分数名（多分数时选一个最大化；为空取主分数） */
  scoreName?: string;
  /** 评估失败（脚本退出码非 0 或分数 <= 0）时的处理：skip=跳过该点，abort=中止任务 */
  onInvalid?: 'skip' | 'abort';
  /**
   * 单轮评估超时（分钟）。启用后超时即终止远程评估进程（run.sh/runcpu/...）并按无效点跳过，
   * 避免病态参数组合（如某些 lsu 寄存器配置令内存密集负载病态变慢）令整条寻优永久挂起。
   * 0/缺省表示不超时（保持旧行为）。
   */
  iterationTimeoutMinutes?: number;
  /**
   * 优化目标组合：把用例分数与监控均值组合成单一优化目标。
   * - mode='score'（默认）：只用用例包返回的分数
   * - mode='weighted'：各目标项加权求和（监控均值 + 用例分数）
   * 目标值统一按「越大越好」处理，direction='min' 的项取负号后再参与加权。
   */
  objective?: OptimizationObjective;
}

/** 优化目标中的一项：用例分数或某条监控命令的均值 */
export interface OptimizationObjectiveTerm {
  /** 来源：score=用例包分数；monitor=监控命令均值 */
  source: 'score' | 'monitor';
  /** source='monitor' 时的监控结果 key（commandId 或 commandId__col__i / __serial__metric） */
  monitorKey?: string;
  /** 显示名 */
  label: string;
  /** 权重（加权求和时使用） */
  weight: number;
  /** 优化方向：max=越大越好，min=越小越好 */
  direction: 'max' | 'min';
  /** 量纲缩放除数（默认 1）：让分数与监控值落在同一数量级，如功耗设 100 */
  scale?: number;
}

export interface OptimizationObjective {
  mode: 'score' | 'weighted';
  terms: OptimizationObjectiveTerm[];
}

/** 多目标配置：无权重，各目标独立建模，qLogNEHVI 推进帕累托前沿 */
export interface MultiObjectiveJobConfig {
  /** 目标项：每个都是独立维度（无权重） */
  terms: Array<{
    /** 唯一键：score 目标用 'score'，监控目标用监控结果 key */
    key: string;
    label: string;
    source: 'score' | 'monitor';
    /** source='monitor' 时的监控结果 key */
    monitorKey?: string;
    direction: 'max' | 'min';
  }>;
  maxIterations: number;
  initSamples: number;
  noise: number;
  seed: number;
  /** 批量并行候选数 q（默认 1） */
  q?: number;
  /** 离散参数用分类核（默认 true） */
  categoricalKernel?: boolean;
  /** 蒙特卡洛采样数（默认 64） */
  mcSamples?: number;
  /** 每个目标 GP 是否用边际似然自动拟合超参数（默认 true） */
  fitHyper?: boolean;
  /** 选点策略：nehvi（默认，qLogNEHVI）/ hebo（HEBO 风格 Pareto 探索） */
  strategy?: 'nehvi' | 'hebo';
}

/** 流水线阶段配置（复用 JobConfig 的大部分字段，去掉主机连接信息） */
export interface PipelineStage {
  id: string;
  name: string;
  order: number;
  remotePath: string;
  /** 该阶段用例包来源：恢复时若远程目录已丢失，据此重新部署 */
  packageLibraryId?: string;
  packageArchivePath?: string;
  packageFileName?: string;
  iterationParams: JobConfig['iterationParams'];
  adjustmentCommands: JobConfig['adjustmentCommands'];
  monitorCommands?: JobConfig['monitorCommands'];
  envVars?: JobConfig['envVars'];
  heartbeatEnabled?: boolean;
  heartbeatInterval?: number;
  heartbeatMaxFailures?: number;
  alertWebhook?: string;
  logMonitorConfig?: JobConfig['logMonitorConfig'];
  globalBmcSessionId?: string | null;
  /** 屏蔽监控采样日志输出（节省内存+终端输出） */
  suppressMonitorLogs?: boolean;
  /** 该阶段执行模式：local=本地用例包（默认），huoyan=提交到火眼平台 */
  packageMode?: 'local' | 'huoyan';
  /** 火眼模式下的阶段火眼配置（packageMode==='huoyan' 时必填） */
  huoyan?: HuoyanJobConfig;
}

export interface Job {
  id: string;
  tabId?: string;
  /** 创建任务的浏览器客户端 ID，用于多人共用时区分任务归属 */
  clientId?: string;
  name: string;
  status: 'pending' | 'queued' | 'running' | 'completed' | 'aborted' | 'error';
  /** 定时启动时间（ISO 字符串）；设置后任务保持 pending，到点自动开始执行 */
  scheduledStartAt?: string;
  /** 进入目标主机排队的时间（ISO 字符串）；status === 'queued' 时有值 */
  queuedAt?: string;
  config: JobConfig;
  progress: {
    currentIteration: number;
    totalIterations: number;
    currentLabel: string;
  };
  logs: JobLog[];
  results: JobResult[];
  errorMessage?: string;
  createdAt: string;
  updatedAt: string;
  abortRequested?: boolean;
  stageResults?: Record<string, {
    stageId: string;
    stageName: string;
    status: 'pending' | 'running' | 'completed' | 'error' | 'skipped';
    results: JobResult[];
    errorMessage?: string;
  }>;
  /** 自定义平均值计算范围覆盖，key 为 commandId，value 为范围（1-based 索引） */
  customAvgRanges?: Record<string, { avgStart?: number; avgEnd?: number }>;
  /** 恢复任务时：从被中止阶段的第几轮继续（1-based，由 resumeJob 计算） */
  resumeFromIteration?: number;
  /** 火眼任务运行态（item_id / run_id / 队列状态） */
  huoyanState?: HuoyanRunState;
  /** 因子挖掘三阶段分析结果（任务完成后写入） */
  factorMiningResult?: FactorMiningResult;
  /** 列表摘要（仅 summary 视图返回，不落盘） */
  resultSummary?: {
    totalCount: number;
    successCount: number;
    errorCount: number;
    scoreNames: string[];
    bestScores: Record<string, number>;
    bestScore: number;
  };
}

// 使用 globalThis 保持跨模块热重载的内存共享
const GLOBAL_KEY = '__blue_sky_jobs__';
const globalJobs = (globalThis as Record<string, unknown>)[GLOBAL_KEY] as Map<string, Job> | undefined;
const jobs = globalJobs || new Map<string, Job>();
(globalThis as Record<string, unknown>)[GLOBAL_KEY] = jobs;

const MAX_LOGS_PER_JOB = 5000;

const JOB_RECORDS_DIR = path.join(DATA_DIR, 'records', 'jobs');

/** 递归读取 records/jobs 下的所有任务记录文件 */
function readJobRecordFiles(): Job[] {
  const result: Job[] = [];
  if (!fs.existsSync(JOB_RECORDS_DIR)) return result;
  const walk = (dir: string) => {
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const full = path.join(dir, name);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        walk(full);
        continue;
      }
      if (!name.endsWith('.json')) continue;
      try {
        result.push(JSON.parse(fs.readFileSync(full, 'utf-8')) as Job);
      } catch {
        // 跳过损坏记录
      }
    }
  };
  walk(JOB_RECORDS_DIR);
  return result;
}

function loadJobs(): void {
  // 如果 globalThis 中已有数据，说明是模块热重载，不需要重新加载文件
  if (globalJobs && jobs.size > 0) {
    console.log('[JobStore] loadJobs: using global shared jobs, count:', jobs.size);
    return;
  }
  try {
    // 优先使用单条记录（更新更及时）；不存在时回退到聚合快照（旧版本数据）
    const recordJobs = readJobRecordFiles();
    let data: Job[] | null = null;
    let source = '';
    if (recordJobs.length > 0) {
      data = recordJobs;
      source = 'records';
    } else if (fs.existsSync(JOBS_FILE)) {
      const raw = fs.readFileSync(JOBS_FILE, 'utf-8');
      if (!raw.trim()) {
        console.log('[JobStore] loadJobs: empty file at', JOBS_FILE);
        return;
      }
      data = JSON.parse(raw) as Job[];
      source = 'snapshot';
    }

    if (!data) {
      console.log('[JobStore] loadJobs: no file at', JOBS_FILE);
      return;
    }

    console.log('[JobStore] loadJobs: loaded', data.length, 'jobs from', source);
    for (const job of data) {
      // 定时任务：仍处于 pending 且计划时间未到，保留 pending 由调度器重新挂起；
      // 计划时间已过的定时任务同样保留 pending，由调度器立即启动
      const isScheduled = job.status === 'pending' && !!job.scheduledStartAt;
      // 排队中的任务保留 queued，由 hostQueue.restoreQueuedJobs 重新派发
      const isQueued = job.status === 'queued';
      // 恢复时，正在运行或等待中的任务标记为中断（因为服务器可能已重启）
      if (!isScheduled && !isQueued && (job.status === 'running' || job.status === 'pending')) {
        job.status = 'aborted';
        job.errorMessage = '服务器重启，任务已中止';
        if (job.logs.length >= MAX_LOGS_PER_JOB) {
          job.logs.shift();
        }
        job.logs.push({
          type: 'info',
          message: '服务器重启，任务已中止',
          timestamp: new Date().toISOString(),
        });
      }
      // 兼容旧数据：串口 kind → templateId，并内联模板快照
      if (normalizeSerialMonitorCommands(job.config?.monitorCommands)) {
        try {
          writeJobRecord(job);
        } catch (err) {
          console.error('[JobStore] Failed to normalize serial config:', job.id, err);
        }
      }
      // 兼容旧数据：补齐日志单调序号（详情页增量拉取依赖 seq）
      let seq = 0;
      for (const log of job.logs) {
        if (typeof log.seq !== 'number') log.seq = seq;
        seq = log.seq + 1;
      }
      // 兼容去重后的持久化：阶段结果行落在 job.results 里，加载时按 stageId 补回
      if (job.stageResults && job.results.length > 0) {
        for (const sr of Object.values(job.stageResults)) {
          if (sr.results.length > 0) continue; // 旧数据已完整保存，直接用
          const restored = job.results.filter((r) => r.stageId === sr.stageId);
          if (restored.length > 0) sr.results = restored;
        }
      }
      jobs.set(job.id, job);
    }

    // 从旧快照迁移：把任务拆分为单条记录，后续只增量写入
    if (source === 'snapshot') {
      for (const job of jobs.values()) {
        try {
          writeJobRecord(job);
        } catch (err) {
          console.error('[JobStore] Failed to migrate job record:', job.id, err);
        }
      }
      console.log('[JobStore] Migrated', jobs.size, 'jobs to record files');
    }
  } catch (err) {
    console.error('[JobStore] Failed to load jobs:', err);
    // 文件损坏时备份，避免持续解析失败
    try {
      if (fs.existsSync(JOBS_FILE)) {
        const backupPath = `${JOBS_FILE}.bak.${Date.now()}`;
        fs.renameSync(JOBS_FILE, backupPath);
        console.log('[JobStore] Backed up corrupted jobs file to', backupPath);
      }
    } catch (backupErr) {
      console.error('[JobStore] Failed to backup corrupted jobs file:', backupErr);
    }
  }
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;
let pendingSave = false;

/** 结果中是否还有未剔除的采样点（内存里的采样点通常已落盘并清空） */
function hasInlineDataPoints(results: JobResult[]): boolean {
  for (const r of results) {
    if (!r.monitorResults) continue;
    for (const mr of Object.values(r.monitorResults)) {
      if (mr.dataPoints && mr.dataPoints.length > 0) return true;
    }
  }
  return false;
}

function stripResultDataPoints(r: JobResult): JobResult {
  if (!r.monitorResults) return r;
  // 内存中的结果在落盘后已清空 dataPoints 且带 dataPointsCount，此时无需重建
  // （大任务 900+ 轮 × 134 列，详情轮询每次都重建一遍对象纯属浪费）。
  const alreadyStripped = Object.values(r.monitorResults).every(
    (mr) => (!mr.dataPoints || mr.dataPoints.length === 0) && mr.dataPointsCount !== undefined,
  );
  if (alreadyStripped) return r;
  const monitorResults: Record<string, {
    commandId: string;
    commandName: string;
    dataPoints: Array<{ timestamp: string; value: number; raw: string }>;
    dataPointsCount?: number;
    averageValue: number;
  }> = {};
  for (const [key, mr] of Object.entries(r.monitorResults)) {
    monitorResults[key] = {
      commandId: mr.commandId,
      commandName: mr.commandName,
      averageValue: mr.averageValue,
      dataPoints: [],
      dataPointsCount: mr.dataPointsCount ?? mr.dataPoints.length,
    };
  }
  return { ...r, monitorResults };
}

/** 落盘时剔除 monitorResults.dataPoints 大数组和 shell 终端 stdout/stderr 日志，
 *  避免 JSON 序列化导致栈溢出/文件过大。
 *  内存中仍保留完整 dataPoints 和日志，供运行中查询；持久化只保留统计与关键日志。 */
const PERSIST_LOG_TYPES = new Set([
  'info',
  'start',
  'complete',
  'iteration_start',
  'iteration_end',
  'iteration_error',
  'error',
  'warning',
  'monitor_sample',
  'stdout_summary',
  'stderr_summary',
]);

/** 结果行去重键：同一轮同一阶段同一时间戳视为同一行 */
function resultKey(r: JobResult): string {
  return `${r.iteration}|${r.stageId || ''}|${r.timestamp}|${r.status}`;
}

/** 生成可落盘的任务副本（剔除大数组与非关键日志）
 *
 * 流水线任务的 `stageResults[*].results` 与 `job.results` 是同一批结果行的两份引用，
 * 整份落盘会凭空翻倍：单条记录 48MB 里有 24MB 是重复数据。
 * 落盘时把与 job.results 重复的阶段结果行剔除，只保留 job.results 里没有的
 * （正常情况下一行都不剩）；加载时再按 stageId 补回，运行时内存结构不变。
 */
function getJobsForSaveOf(list: Job[]): Job[] {
  return list.map((job) => {
    const topKeys = new Set(job.results.map(resultKey));
    const strippedStageResults = job.stageResults
      ? Object.fromEntries(
          Object.entries(job.stageResults).map(([key, sr]) => [
            key,
            {
              ...sr,
              // 只保留顶层结果里没有的行（历史脏数据/阶段独有行），避免重复存
              results: sr.results
                .filter((r) => !topKeys.has(resultKey(r)))
                .map(stripResultDataPoints),
            },
          ])
        )
      : undefined;
    return {
      ...job,
      results: job.results.map(stripResultDataPoints),
      stageResults: strippedStageResults,
      logs: job.logs.filter((log) => PERSIST_LOG_TYPES.has(log.type)),
    };
  });
}

function getJobsForSave(): Job[] {
  return getJobsForSaveOf(Array.from(jobs.values()));
}

/** 待写入单条记录文件的任务 ID（只写脏任务，避免每次全量重写） */
const dirtyJobIds = new Set<string>();
/** 快照重建防抖计时器（快照仍写 test-jobs.json，供旧版本读取）
 *
 * 历史任务多时快照可达数百 MB，重建一次要秒级。真实数据早已按单条记录落盘，
 * 快照只是给旧版本兜底，因此：
 * - 间隔拉长到 5 分钟，且同时间只允许一个重建任务；
 * - 逐条序列化并定期让出事件循环，避免一次性 JSON.stringify 卡住所有请求；
 * - 用紧凑 JSON（不缩进），体积与写盘时间都更小。
 */
let snapshotTimer: ReturnType<typeof setTimeout> | null = null;
let snapshotRunning = false;
const SNAPSHOT_DEBOUNCE_MS = 5 * 60 * 1000;

/** 单条任务记录的落盘路径（与记录存储引擎的目录约定一致） */
function jobRecordPath(id: string): string {
  const hash = crypto.createHash('sha1').update(id).digest('hex').slice(0, 16);
  return path.join(DATA_DIR, 'records', 'jobs', hash.slice(0, 2), `${hash}.json`);
}

/** 落盘单条任务（剔除大数组，与快照口径一致） */
function writeJobRecord(job: Job): void {
  const [persisted] = getJobsForSaveOf([job]);
  const filePath = jobRecordPath(job.id);
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tempFile = `${filePath}.tmp`;
  fs.writeFileSync(tempFile, JSON.stringify(persisted));
  fs.renameSync(tempFile, filePath);
}

function removeJobRecord(id: string): void {
  try {
    const filePath = jobRecordPath(id);
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // ignore
  }
}

/** 重建聚合快照（test-jobs.json），兼容旧版本读取
 *
 * 流式序列化：逐条任务 stringify 并直接写入临时文件，每条之间让出事件循环。
 * 相比一次性 JSON.stringify(几亿字符)，最长同步停顿从 ~1.4s 降到单条任务量级，
 * 列表轮询等请求不会被快照重建卡住。
 */
async function writeJobsSnapshot(): Promise<void> {
  snapshotTimer = null;
  if (snapshotRunning) return;
  snapshotRunning = true;
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    const tempFile = `${JOBS_FILE}.tmp`;
    const stream = fs.createWriteStream(tempFile);
    const write = (chunk: string) =>
      new Promise<void>((resolve, reject) => {
        stream.write(chunk, (err) => (err ? reject(err) : resolve()));
      });
    try {
      await write('[');
      let i = 0;
      for (const job of jobs.values()) {
        const [persisted] = getJobsForSaveOf([job]);
        if (i > 0) await write(',');
        await write(JSON.stringify(persisted));
        i += 1;
        await yieldToEventLoop();
      }
      await write(']');
    } finally {
      await new Promise<void>((resolve) => stream.end(resolve));
    }
    await fs.promises.rename(tempFile, JOBS_FILE);
    console.log('[JobStore] Saved snapshot:', jobs.size, 'jobs to', JOBS_FILE);
  } catch (err) {
    console.error('[JobStore] Failed to save jobs snapshot:', err);
  } finally {
    snapshotRunning = false;
  }
}

function scheduleSnapshot(): void {
  if (snapshotTimer) return;
  snapshotTimer = setTimeout(() => { void writeJobsSnapshot(); }, SNAPSHOT_DEBOUNCE_MS);
  if (typeof snapshotTimer.unref === 'function') snapshotTimer.unref();
}

/** 把 dirtyJobIds 里的任务逐条落盘，再按防抖调度快照重建。
 *  flushSaveJobs 与 forceSaveJobs 共用（两者原本是逐字重复的循环）。 */
function writeDirtyJobRecordsAndScheduleSnapshot(): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  for (const id of dirtyJobIds) {
    const job = jobs.get(id);
    if (!job) {
      removeJobRecord(id);
      continue;
    }
    try {
      writeJobRecord(job);
    } catch (err) {
      console.error('[JobStore] Failed to write job record:', id, err);
    }
  }
  dirtyJobIds.clear();
  scheduleSnapshot();
}

/** 只写脏任务的单条记录文件，快照按较长间隔重建 */
function flushSaveJobs(): void {
  saveTimer = null;
  if (!pendingSave) return;
  pendingSave = false;
  try {
    writeDirtyJobRecordsAndScheduleSnapshot();
  } catch (err) {
    console.error('[JobStore] Failed to save jobs:', err);
  }
}

function saveJobs(id?: string): void {
  if (id) dirtyJobIds.add(id);
  pendingSave = true;
  if (saveTimer) return; // 已在等待中，合并为一次保存
  saveTimer = setTimeout(flushSaveJobs, 1000); // 1 秒后落盘，合并高频日志/采样变更
}

/** 强制立即保存：写入脏任务记录（快照仍走防抖）
 *
 * 单条记录是权威数据，快照只给旧版本兜底。迭代结束会高频调用本函数，
 * 不能每次都重建 200MB+ 快照（真实大任务 972 轮 = 972 次全量序列化）。
 */
export function forceSaveJobs(): void {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (!pendingSave) return;
  pendingSave = false;
  try {
    writeDirtyJobRecordsAndScheduleSnapshot();
  } catch (err) {
    console.error('[JobStore] Force save failed:', err);
  }
}

export function getAllJobs(): Job[] {
  // 先缓存时间戳，避免排序比较中反复解析 createdAt 字符串
  const all = Array.from(jobs.values());
  const createdTime = new Map<string, number>();
  for (const job of all) createdTime.set(job.id, new Date(job.createdAt).getTime());
  all.sort((a, b) => (createdTime.get(b.id) ?? 0) - (createdTime.get(a.id) ?? 0));
  // 不逐次打印：队列恢复/派发会频繁调用，日志刷屏且拖慢请求
  return all;
}

/** 未排序的任务列表（O(n) 复制，不排序）
 *
 * 筛选（filterJobs）与队列/调度恢复自己会排序或只需遍历，
 * 用 getAllJobs 会先白白付一次 O(n log n) 排序成本。 */
export function listAllJobsUnsorted(): Job[] {
  return Array.from(jobs.values());
}

// ==================== 按月度归档 + 全局筛选 ====================

export type JobCategory = 'test' | 'optimize';

export function isOptimizeKind(kind?: string): boolean {
  return kind === 'optimization' || kind === 'factor-mining';
}

export function jobCategoryOf(job: Job): JobCategory {
  return isOptimizeKind(job.config.kind) ? 'optimize' : 'test';
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** 归档键：按任务创建时间（本地时区）归入 YYYY-MM */
export function archiveKeyOf(job: Job): string {
  const d = new Date(job.createdAt);
  if (Number.isNaN(d.getTime())) return 'unknown';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
}

/** 按任务对象缓存归档键：列表每 3 秒轮询都要对全部任务算一次归档，
 *  createdAt 不可变，任务对象只在更新时被 Object.assign 原地修改，缓存值仍然有效。 */
const archiveKeyCache = new WeakMap<Job, string>();
function archiveKeyOfCached(job: Job): string {
  let key = archiveKeyCache.get(job);
  if (key === undefined) {
    key = archiveKeyOf(job);
    archiveKeyCache.set(job, key);
  }
  return key;
}

/** 归档清单：按月份倒序，统计各月任务数（不受筛选条件影响） */
function buildJobArchives(categoryJobs: Job[], current: string): JobArchive[] {
  const counts = new Map<string, number>();
  for (const job of categoryJobs) {
    const key = archiveKeyOfCached(job);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return Array.from(counts.entries())
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([key, count]) => ({
      key,
      label: key === current ? `${key}（当月）` : key,
      count,
      current: key === current,
    }));
}

/** 当前月份归档键；当月任务不归档，单独作为「当月」分类 */
export function currentArchiveKey(): string {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
}

export interface JobArchive {
  /** 归档键：YYYY-MM；当月为 currentArchiveKey() */
  key: string;
  /** 展示名：当月显示「YYYY-MM（当月）」 */
  label: string;
  count: number;
  /** 是否为当月 */
  current: boolean;
}

export interface JobQueryOptions {
  category?: JobCategory;
  /** 归档范围：'current'=当月（默认），'all'=全部，'YYYY-MM'=指定月份 */
  archive?: string;
  /** 关键字：匹配任务名 / 任务 ID / 目标主机 */
  keyword?: string;
  /** 目标主机 IP（子串匹配） */
  host?: string;
  /** 创建时间下界（ISO 字符串或毫秒时间戳） */
  startDate?: string;
  /** 创建时间上界（ISO 字符串或毫秒时间戳） */
  endDate?: string;
  offset?: number;
  limit?: number;
}

export interface JobQueryResult {
  jobs: Job[];
  total: number;
  offset: number;
  limit: number;
  archives: JobArchive[];
}

function toTimestamp(value?: string): number | undefined {
  if (!value) return undefined;
  const t = new Date(value).getTime();
  return Number.isFinite(t) ? t : undefined;
}

/**
 * 筛选匹配（不含分页）：分类 → 归档 → 关键字/IP/日期筛选 → 排序。
 *
 * 列表查询与「全选当前筛选范围 → 批量删除」共用这一处逻辑，
 * 保证前端看到的 total 与按范围删除命中的集合完全一致。
 */
export function filterJobs(options: JobQueryOptions = {}): { jobs: Job[]; archives: JobArchive[] } {
  const current = currentArchiveKey();
  // 不需要预排序：本函数末尾会按创建时间重新排序
  const categoryJobs = listAllJobsUnsorted().filter(
    (job) => !options.category || jobCategoryOf(job) === options.category,
  );
  // 归档计数依赖整份 categoryJobs，与分页/filterJobs 的调用方共用缓存
  const archives = buildJobArchives(categoryJobs, current);

  // 归档范围（归档键按任务缓存，避免每条任务每次都重新解析 createdAt）
  const archive = options.archive || 'current';
  let scoped = categoryJobs;
  if (archive !== 'all') {
    const target = archive === 'current' ? current : archive;
    scoped = scoped.filter((job) => archiveKeyOfCached(job) === target);
  }

  // 关键字：任务名 / ID / 目标主机
  const keyword = (options.keyword || '').trim().toLowerCase();
  if (keyword) {
    scoped = scoped.filter((job) =>
      job.name.toLowerCase().includes(keyword)
      || job.id.toLowerCase().includes(keyword)
      || (job.config.host || '').toLowerCase().includes(keyword),
    );
  }

  // 目标主机 IP
  const host = (options.host || '').trim().toLowerCase();
  if (host) {
    scoped = scoped.filter((job) => (job.config.host || '').toLowerCase().includes(host));
  }

  // 创建时间戳只解析一次：区间过滤与排序都复用它
  //（原实现过滤时解析一次、排序比较中又反复解析，任务多时是 O(n log n) 次 Date 解析）。
  const createdTime = new Map<string, number>();
  for (const job of scoped) createdTime.set(job.id, new Date(job.createdAt).getTime());

  // 创建时间范围
  const startTs = toTimestamp(options.startDate);
  const endTs = toTimestamp(options.endDate);
  if (startTs !== undefined) {
    scoped = scoped.filter((job) => (createdTime.get(job.id) ?? 0) >= startTs);
  }
  if (endTs !== undefined) {
    scoped = scoped.filter((job) => (createdTime.get(job.id) ?? 0) <= endTs);
  }

  scoped.sort((a, b) => (createdTime.get(b.id) ?? 0) - (createdTime.get(a.id) ?? 0));
  return { jobs: scoped, archives };
}

/**
 * 任务列表查询：筛选（与 filterJobs 同一套条件）→ 分页。
 *
 * 归档用于把历史月份任务独立分类，避免任务总量膨胀后列表与搜索变慢；
 * 筛选在归档范围内做全局匹配（不是只筛当前页），再按分页返回。
 */
export function queryJobs(options: JobQueryOptions = {}): JobQueryResult {
  const { jobs: scoped, archives } = filterJobs(options);

  const total = scoped.length;
  const offset = Number.isFinite(options.offset) && (options.offset as number) > 0
    ? Math.floor(options.offset as number)
    : 0;
  const limit = Number.isFinite(options.limit) && (options.limit as number) > 0
    ? Math.floor(options.limit as number)
    : undefined;
  const pageJobs = limit !== undefined
    ? scoped.slice(offset, offset + limit)
    : scoped.slice(offset);

  return { jobs: pageJobs, total, offset, limit: limit ?? total, archives };
}

/**
 * 按筛选范围批量删除（「一键删除整月任务」）。
 *
 * 「全选范围」是粗粒度操作，必须跳过运行中的任务（running/pending/queued），
 * 否则会误删正在跑的任务；被跳过的数量通过 skipped 返回，前端提示用户。
 */
export function deleteJobsByQuery(options: JobQueryOptions = {}): { deleted: string[]; skipped: number } {
  const active = new Set(['running', 'pending', 'queued']);
  const scopedJobs = filterJobs(options).jobs;
  const ids = scopedJobs.filter((job) => !active.has(job.status)).map((job) => job.id);
  const result = batchDeleteJobs(ids);
  return { deleted: result.deleted, skipped: scopedJobs.length - ids.length };
}

export function getJob(id: string): Job | undefined {
  return jobs.get(id);
}

export function createJob(config: JobConfig, name: string, tabId?: string, clientId?: string): Job {
  // 串口监控：把模板内联进任务快照，保证历史任务重放结果不随模板库变更漂移
  normalizeSerialMonitorCommands(config.monitorCommands);
  const job: Job = {
    id: `job-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    tabId,
    clientId,
    name,
    status: 'pending',
    config,
    progress: { currentIteration: 0, totalIterations: 0, currentLabel: '' },
    logs: [],
    results: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  jobs.set(job.id, job);
  console.log('[JobStore] createJob:', job.id, 'total jobs:', jobs.size);
  saveJobs(job.id);
  return job;
}

export function updateJob(id: string, updates: Partial<Omit<Job, 'id'>>): Job | undefined {
  const job = jobs.get(id);
  if (!job) return undefined;
  Object.assign(job, updates, { updatedAt: new Date().toISOString() });
  saveJobs(id);
  return job;
}

export function addJobLog(id: string, type: string, message: string): void {
  const job = jobs.get(id);
  if (!job) return;
  if (job.logs.length >= MAX_LOGS_PER_JOB) {
    job.logs.shift();
  }
  const lastSeq = job.logs.length > 0 ? job.logs[job.logs.length - 1].seq : undefined;
  job.logs.push({
    type,
    message,
    timestamp: new Date().toISOString(),
    seq: typeof lastSeq === 'number' ? lastSeq + 1 : job.logs.length,
  });
  job.updatedAt = new Date().toISOString();
  saveJobs(id);
}

export async function appendJobResult(id: string, result: JobResult): Promise<void> {
  const job = jobs.get(id);
  if (!job) return;
  job.results.push(result);
  job.updatedAt = new Date().toISOString();

  if (result.monitorResults) {
    await persistIterationMonitorDataPoints(id, result.iteration, result.monitorResults, result.stageId);
    clearIterationMonitorDataPointsFromMemory(id, result.iteration, result.stageId);
  }

  saveJobs(id);
}

// ========== 监控采样点分页查询 ==========
function getJobDataPointsDir(jobId: string): string {
  return path.join(JOB_DATA_POINTS_DIR, jobId);
}

function getIterationDataPointsFile(jobId: string, iteration: number, commandId: string, stageId?: string): string {
  if (stageId) {
    return path.join(getJobDataPointsDir(jobId), `stage-${stageId}`, `iteration-${iteration}-${commandId}.json`);
  }
  return path.join(getJobDataPointsDir(jobId), `iteration-${iteration}-${commandId}.json`);
}

export interface MonitorDataPoint {
  timestamp: string;
  value: number;
  raw: string;
}

export interface MonitorDataQueryResult {
  commandId: string;
  commandName: string;
  iteration: number;
  total: number;
  dataPoints: MonitorDataPoint[];
}

export async function getMonitorDataPoints(
  id: string,
  iteration: number,
  commandId: string,
  offset: number,
  limit: number,
  stageId?: string
): Promise<MonitorDataQueryResult | undefined> {
  const job = jobs.get(id);
  if (!job) return undefined;

  let result: JobResult | undefined;
  if (stageId) {
    const stageResults = job.stageResults?.[stageId];
    // 优先查阶段结果；阶段未结束（任务运行中）时阶段结果为空，
    // 回退到实时更新的 job.results，保证每轮完成后立即可查看采样详情。
    // 回退也必须带 stageId：各阶段都从第 1 轮编号，只按 iteration 找会读到别的阶段。
    result = stageResults?.results.find((r) => r.iteration === iteration)
      || job.results.find((r) => r.iteration === iteration && r.stageId === stageId)
      // 旧数据可能没写 stageId，此时才允许无阶段匹配
      || job.results.find((r) => r.iteration === iteration && r.stageId === undefined);
  } else {
    result = job.results.find((r) => r.iteration === iteration);
  }
  if (!result) return undefined;

  const monitorResult = result.monitorResults?.[commandId];
  if (!monitorResult) return undefined;

  let all: Array<{ timestamp: string; value: number; raw: string }> = [];
  let total = 0;

  if (monitorResult.dataPoints && monitorResult.dataPoints.length > 0) {
    all = monitorResult.dataPoints;
    total = all.length;
  } else {
    total = monitorResult.dataPointsCount ?? 0;
    if (total > 0) {
      // 异步读取采样点文件，避免大文件阻塞事件循环
      try {
        const raw = await fs.promises.readFile(
          getIterationDataPointsFile(id, iteration, commandId, stageId),
          'utf-8',
        );
        all = JSON.parse(raw);
      } catch {
        all = [];
      }
    }
  }

  const safeOffset = Math.max(0, offset);
  const safeLimit = Math.max(1, limit);

  return {
    commandId,
    commandName: monitorResult.commandName,
    iteration,
    total,
    dataPoints: all.slice(safeOffset, safeOffset + safeLimit),
  };
}

export type MonitorResultsForPersist = Record<string, {
  commandId: string;
  commandName: string;
  dataPoints: Array<{ timestamp: string; value: number; raw: string }>;
  averageValue: number;
}>;

export async function persistIterationMonitorDataPoints(
  jobId: string,
  iteration: number,
  monitorResults: MonitorResultsForPersist,
  stageId?: string
): Promise<void> {
  const jobDir = stageId
    ? path.join(getJobDataPointsDir(jobId), `stage-${stageId}`)
    : getJobDataPointsDir(jobId);
  await fs.promises.mkdir(jobDir, { recursive: true });

  for (const [key, mr] of Object.entries(monitorResults)) {
    if (mr.dataPoints && mr.dataPoints.length > 0) {
      const filePath = getIterationDataPointsFile(jobId, iteration, key, stageId);
      // 异步流式写入，避免大采样点数组同步落盘阻塞事件循环
      await writeJsonArrayAsync(filePath, mr.dataPoints);
    }
  }
}

export function clearIterationMonitorDataPointsFromMemory(
  jobId: string,
  iteration: number,
  stageId?: string,
): void {
  const job = jobs.get(jobId);
  if (!job) return;

  // 流水线各阶段都从第 1 轮开始，必须同时按 stageId 定位，
  // 否则后续阶段会匹配到前阶段同号结果，导致本阶段采样点永不清除、内存持续膨胀
  const result = stageId
    ? job.results.find((r) => r.iteration === iteration && r.stageId === stageId)
    : job.results.find((r) => r.iteration === iteration);
  if (!result || !result.monitorResults) return;

  for (const [, mr] of Object.entries(result.monitorResults)) {
    if (mr.dataPoints && mr.dataPoints.length > 0) {
      mr.dataPointsCount = mr.dataPoints.length;
      mr.dataPoints = [];
    }
  }
}

// ========== 活跃任务运行器管理（用于立即中止）==========
const activeJobRunners = new Map<string, { abort: () => void }>();

export function registerJobRunner(id: string, abortFn: () => void): void {
  activeJobRunners.set(id, { abort: abortFn });
}

export function unregisterJobRunner(id: string): void {
  activeJobRunners.delete(id);
}

/** 该任务的运行器是否仍在收尾（用于恢复前判断） */
export function isJobRunnerActive(id: string): boolean {
  return activeJobRunners.has(id);
}

export function requestAbortJob(id: string): boolean {
  const job = jobs.get(id);
  if (!job || (job.status !== 'running' && job.status !== 'pending' && job.status !== 'queued')) {
    return false;
  }

  // 排队中的任务没有运行器，直接移出队列
  if (job.status === 'queued') {
    job.status = 'aborted';
    job.queuedAt = undefined;
    job.updatedAt = new Date().toISOString();
    job.logs.push({
      type: 'info',
      message: '排队中的任务已取消',
      timestamp: new Date().toISOString(),
    });
    saveJobs(id);
    return true;
  }
  job.abortRequested = true;
  job.updatedAt = new Date().toISOString();
  saveJobs(id);

  // 立即触发运行器清理（停止监控、断开 SSH、远程 kill）
  const runner = activeJobRunners.get(id);
  if (runner) {
    try {
      runner.abort();
    } catch (err) {
      console.error(`[JobStore] Abort handler error for ${id}:`, err);
    }
  }

  // 20秒后如果任务还在running，强制改为aborted。
  // 必须同时确认 abortRequested 仍为 true：任务可能已在中止后立即恢复，
  // 此时 abortRequested 被清空，不能再把它强制中止
  setTimeout(() => {
    const currentJob = jobs.get(id);
    if (currentJob && currentJob.status === 'running' && currentJob.abortRequested) {
      console.warn(`[JobStore] Job ${id} abort timeout (20s), forcing aborted status`);
      currentJob.status = 'aborted';
      currentJob.updatedAt = new Date().toISOString();
      currentJob.logs.push({
        type: 'error',
        message: '中止超时（20秒），已强制中止',
        timestamp: new Date().toISOString(),
      });
      saveJobs(id);
      activeJobRunners.delete(id);
    }
  }, 20000);

  return true;
}

/**
 * 恢复已中止的任务：从中止处继续，不重跑已完成的数据。
 *
 * 语义：
 *  - 定位被中止的阶段（流水线取 config.currentStageIndex，单阶段视为唯一阶段）；
 *  - **保留**该阶段已完成的轮次结果与磁盘采样点/日志，只从「最后一个已完成轮次 + 1」继续；
 *  - 已完成的更早阶段结果原样保留；
 *  - 清除中止阶段之后（理论上没有）的残留阶段结果。
 */
export function resumeJob(id: string): Job | undefined {
  const job = jobs.get(id);
  if (!job || job.status !== 'aborted') return undefined;

  const stages = (job.config.stages || []).slice().sort((a, b) => a.order - b.order);
  const isPipeline = stages.length > 0;
  const stageIndex = Math.min(
    Math.max(0, job.config.currentStageIndex ?? 0),
    Math.max(0, stages.length - 1),
  );
  const abortedStage = isPipeline ? stages[stageIndex] : undefined;
  const abortedStageId = abortedStage?.id;

  // 该阶段已完成的轮次（单阶段任务的结果没有 stageId，全部算作当前阶段）
  const stageResults = job.results.filter((r) =>
    abortedStageId ? r.stageId === abortedStageId : true,
  );
  const completedIterations = stageResults
    .filter((r) => r.status === 'success' || r.status === 'error')
    .map((r) => r.iteration)
    .filter((n) => typeof n === 'number' && n > 0);
  // 单次遍历求最大轮次（轮数很多时 Math.max(...arr) 展开会撞参数个数上限）
  const lastCompleted = completedIterations.reduce((m, n) => (n > m ? n : m), 0);
  const resumeFromIteration = lastCompleted + 1;

  // 清除中止阶段之后（理论上不会有）的残留阶段结果，保留已完成的更早阶段
  if (isPipeline) {
    const laterStageIds = new Set(stages.slice(stageIndex + 1).map((s) => s.id));
    if (laterStageIds.size > 0) {
      job.results = job.results.filter((r) => !r.stageId || !laterStageIds.has(r.stageId));
      if (job.stageResults) {
        job.stageResults = Object.fromEntries(
          Object.entries(job.stageResults).filter(([key]) => !laterStageIds.has(key)),
        );
      }
    }
  }

  // 不清除磁盘采样点/日志：已完成的轮次数据要保留

  job.progress = { currentIteration: lastCompleted, totalIterations: 0, currentLabel: '' };
  job.config = { ...job.config, currentStageIndex: isPipeline ? stageIndex : 0 };
  job.resumeFromIteration = resumeFromIteration;
  job.status = 'pending';
  job.abortRequested = false;
  job.errorMessage = undefined;
  job.logs.push({
    type: 'info',
    message: abortedStage
      ? `恢复任务：保留阶段 [${abortedStage.name}] 已完成的 ${lastCompleted} 轮，从第 ${resumeFromIteration} 轮继续`
      : `恢复任务：保留已完成的 ${lastCompleted} 轮，从第 ${resumeFromIteration} 轮继续`,
    timestamp: new Date().toISOString(),
  });
  job.updatedAt = new Date().toISOString();
  saveJobs(job.id);
  return job;
}

/** 任务结果摘要：列表页只需要统计值，避免把每轮结果明细全部传输/驻留内存 */
export interface JobResultSummary {
  totalCount: number;
  successCount: number;
  errorCount: number;
  scoreNames: string[];
  bestScores: Record<string, number>;
  bestScore: number;
}

export interface JobViewOptions {
  includeLogs?: boolean;
  includeDataPoints?: boolean;
  /** 摘要模式：不返回 results / stageResults 明细，只返回 resultSummary（任务列表专用） */
  summary?: boolean;
  /** 增量拉取：只返回 seq 大于该值的日志（避免每秒传输全量日志） */
  logsAfterSeq?: number;
  /** 仅返回最近 N 条日志（未指定 logsAfterSeq 时的兜底上限） */
  logsLimit?: number;
  /** 是否返回结果明细；详情页每秒轮询时置 false，只在迭代推进时再拉完整结果 */
  includeResults?: boolean;
  /** 是否返回完整 config；详情页每秒轮询时置 false（流水线 stages 可达上百 KB），前端保留首帧配置 */
  includeConfig?: boolean;
  /** 结果明细分段返回：只返回前 offset 条之后的结果（详情页按迭代增量补拉，避免每次重传几十 MB） */
  resultsOffset?: number;
}

/** 结果摘要缓存：结果行只追加，按数组引用 + 长度缓存，避免列表每 3 秒重扫全部轮次
 *  （真实大任务 900+ 轮 × 20 行/页，摘要模式每次轮询要扫上万行） */
const resultSummaryCache = new WeakMap<JobResult[], { length: number; summary: JobResultSummary }>();

/** 由结果数组计算列表页所需的统计摘要 */
export function buildResultSummary(results: JobResult[]): JobResultSummary {
  if (results.length > 0) {
    const cached = resultSummaryCache.get(results);
    if (cached && cached.length === results.length) return cached.summary;
  }
  const summary = computeResultSummary(results);
  if (results.length > 0) resultSummaryCache.set(results, { length: results.length, summary });
  return summary;
}

function computeResultSummary(results: JobResult[]): JobResultSummary {
  // 单次遍历：原实现按分数名再扫一遍成功结果（名字多 × 轮数多），
  // 且 Math.max(...数组) 在超长结果集上会撞参数个数上限。
  // 分数名仍收录所有出现过的名字（沿用旧语义），bestScores 只保留有限数值。
  const scoreNames: string[] = [];
  const seenNames = new Set<string>();
  const bestScores: Record<string, number> = {};
  let successCount = 0;
  let errorCount = 0;
  let bestScore = -Infinity;

  for (const r of results) {
    if (r.status === 'error') errorCount += 1;
    if (r.status !== 'success') continue;
    successCount += 1;
    if (Number.isFinite(r.score) && r.score > bestScore) bestScore = r.score;
    for (const [name, value] of Object.entries(r.scores || {})) {
      if (!seenNames.has(name)) {
        seenNames.add(name);
        scoreNames.push(name);
      }
      if (typeof value !== 'number' || !Number.isFinite(value)) continue;
      const prev = bestScores[name];
      if (prev === undefined || value > prev) bestScores[name] = value;
    }
  }

  return {
    totalCount: results.length,
    successCount,
    errorCount,
    scoreNames,
    bestScores,
    bestScore: Number.isFinite(bestScore) ? bestScore : 0,
  };
}

/** 轻量 config：列表摘要与高频轮询只保留 host/kind/阶段索引等字段
 *
 * 真实数据里 stages/monitorCommands/adjustmentCommands 占摘要载荷绝大部分
 *（525 个任务约 4.4MB，其中 stages 2.7MB、monitorCommands 0.87MB；
 * 单条流水线任务 stages 可达 122KB）。完整配置由详情「首帧」请求返回。
 */
function lightJobConfig(config: JobConfig): JobConfig {
  return {
    ...config,
    iterationParams: [],
    adjustmentCommands: [],
    monitorCommands: [],
    envVars: [],
    stages: config.stages?.map((s) => ({
      ...s,
      iterationParams: [],
      adjustmentCommands: [],
      monitorCommands: [],
      envVars: [],
      logMonitorConfig: undefined,
    })),
  } as JobConfig;
}

/** 按视图选项返回任务的轻量副本，避免把大日志/采样点一次性序列化到前端 */
export function toJobView(job: Job, options: JobViewOptions = {}): Job {
  const {
    includeLogs = true,
    includeDataPoints = true,
    summary = false,
    logsAfterSeq,
    logsLimit,
    includeResults = true,
    includeConfig = true,
    resultsOffset = 0,
  } = options;
  const needsLogWindow = logsAfterSeq !== undefined || logsLimit !== undefined;
  const hasResultsOffset = includeResults && Number.isFinite(resultsOffset) && resultsOffset > 0;
  if (includeLogs && includeDataPoints && !summary && !needsLogWindow && includeResults && includeConfig && !hasResultsOffset) return job;

  // 只要结果明细：详情页高频轮询用（大任务结果可达数十 MB，避免每秒重复传输）
  if (!includeResults && !summary) {
    const clone: Job = { ...job };
    clone.results = [];
    clone.stageResults = job.stageResults
      ? Object.fromEntries(
        Object.entries(job.stageResults).map(([key, sr]) => [key, { ...sr, results: [] }]),
      )
      : undefined;
    if (!includeConfig) clone.config = lightJobConfig(job.config);
    if (!includeLogs) clone.logs = [];
    else if (needsLogWindow) {
      let logs = job.logs;
      if (logsAfterSeq !== undefined) logs = logs.filter((l) => (l.seq ?? 0) > logsAfterSeq);
      if (logsLimit !== undefined && logs.length > logsLimit) logs = logs.slice(-logsLimit);
      clone.logs = logs;
    }
    return clone;
  }

  const clone: Job = { ...job };

  // 结果行只追加，详情页可按已收到的条数增量补拉（大任务 972 轮约 25MB，
  // 每推进一轮就重传一遍既慢又占浏览器内存）
  if (hasResultsOffset) {
    clone.results = job.results.slice(Math.floor(resultsOffset));
  }

  // 日志：支持增量窗口，避免详情页每秒拉取全量（最多 5000 条）日志
  if (!includeLogs) {
    clone.logs = [];
  } else if (needsLogWindow) {
    let logs = job.logs;
    if (logsAfterSeq !== undefined) {
      logs = logs.filter((l) => (l.seq ?? 0) > logsAfterSeq);
    }
    if (logsLimit !== undefined && logs.length > logsLimit) {
      logs = logs.slice(-logsLimit);
    }
    clone.logs = logs;
  }

  // 摘要模式：剔除结果明细（可能是数千轮 × 多个监控命令的元数据）
  if (summary) {
    const allResults = job.results.length > 0
      ? job.results
      : (job.stageResults
        ? Object.values(job.stageResults).flatMap((sr) => sr.results)
        : []);
    clone.results = [];
    clone.stageResults = job.stageResults
      ? Object.fromEntries(
        Object.entries(job.stageResults).map(([key, sr]) => [key, { ...sr, results: [] }])
      )
      : undefined;
    clone.resultSummary = buildResultSummary(allResults);
    // 摘要视图的 config 只保留列表/恢复关联真正读到的字段。
    clone.config = lightJobConfig(job.config);
  } else if (!includeDataPoints) {
    // 内存中的采样点通常已落盘并清空，此时无需逐条复制结果对象（历史任务多时开销很大）
    const stripDataPoints = job.results.length > 0 && hasInlineDataPoints(job.results);
    if (stripDataPoints) {
      clone.results = clone.results.map(stripResultDataPoints);
    }
    if (job.stageResults) {
      const stageEntries = Object.entries(job.stageResults);
      // 与落盘口径一致：阶段结果里与 job.results 重复的行不再重复传输。
      // 大任务（972 轮）详情里 results 与 stageResults 各 24MB 是同一批数据，
      // 剔除后载荷减半；消费方按 stageId 从 job.results 回退取阶段明细。
      const topKeys = job.results.length > 0
        ? new Set(job.results.map(resultKey))
        : null;
      const stageChanged = topKeys !== null || stageEntries.some(([, sr]) => hasInlineDataPoints(sr.results));
      if (stageChanged) {
        clone.stageResults = Object.fromEntries(
          stageEntries.map(([key, sr]) => {
            const deduped = topKeys
              ? sr.results.filter((r) => !topKeys.has(resultKey(r)))
              : sr.results;
            return [
              key,
              {
                ...sr,
                results: stripDataPoints || hasInlineDataPoints(deduped)
                  ? deduped.map(stripResultDataPoints)
                  : deduped,
              },
            ];
          })
        );
      }
    }
  }

  return clone;
}

/** 清理任务归档的用例包（上传包在服务端留了一份副本，供恢复时重新部署） */
function cleanJobPackageArchives(job: Job | undefined): void {
  if (!job) return;
  const archives = new Set<string>();
  if (job.config.packageArchivePath) archives.add(job.config.packageArchivePath);
  for (const stage of job.config.stages || []) {
    if (stage.packageArchivePath) archives.add(stage.packageArchivePath);
  }
  for (const archivePath of archives) {
    try {
      if (fs.existsSync(archivePath)) {
        fs.rmSync(path.dirname(archivePath), { recursive: true, force: true });
        console.log('[JobStore] Cleaned package archive:', archivePath);
      }
    } catch (err) {
      console.error('[JobStore] Failed to clean package archive:', archivePath, err);
    }
  }
}

function cleanJobRelatedFiles(id: string): void {
  const dirsToClean = [
    path.join(process.cwd(), '.data', 'logs', id),
    path.join(JOB_DATA_POINTS_DIR, id),
  ];
  for (const dir of dirsToClean) {
    try {
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
        console.log('[JobStore] Cleaned directory for job:', id, dir);
      }
    } catch (err) {
      console.error('[JobStore] Failed to clean directory for job:', id, dir, err);
    }
  }
}

export function deleteJob(id: string): boolean {
  const job = jobs.get(id);
  const deleted = jobs.delete(id);
  if (deleted) {
    saveJobs(id);
    cleanJobRelatedFiles(id);
    cleanJobPackageArchives(job);
  }
  return deleted;
}

export function batchDeleteJobs(ids: string[]): { deleted: string[]; failed: string[] } {
  const deleted: string[] = [];
  const failed: string[] = [];
  for (const id of ids) {
    const job = jobs.get(id);
    if (job) {
      jobs.delete(id);
      deleted.push(id);
      cleanJobRelatedFiles(id);
      cleanJobPackageArchives(job);
    } else {
      failed.push(id);
    }
  }
  if (deleted.length > 0) {
    for (const id of deleted) saveJobs(id);
  }
  return { deleted, failed };
}

export function deleteJobsByStatus(
  statuses: Array<'pending' | 'queued' | 'running' | 'completed' | 'aborted' | 'error'>,
  category?: 'test' | 'optimize',
): { deleted: string[] } {
  const isOptimizeKind = (kind?: string) => kind === 'optimization' || kind === 'factor-mining';
  const toDelete: string[] = [];
  for (const [id, job] of jobs) {
    if (!statuses.includes(job.status)) continue;
    if (category === 'optimize' && !isOptimizeKind(job.config.kind)) continue;
    if (category === 'test' && isOptimizeKind(job.config.kind)) continue;
    toDelete.push(id);
  }
  for (const id of toDelete) {
    const job = jobs.get(id);
    jobs.delete(id);
    cleanJobRelatedFiles(id);
    cleanJobPackageArchives(job);
  }
  if (toDelete.length > 0) {
    for (const id of toDelete) saveJobs(id);
  }
  return { deleted: toDelete };
}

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

export async function updateJobCustomAvgRanges(
  jobId: string,
  ranges: Record<string, { avgStart?: number; avgEnd?: number }>
): Promise<{ success: boolean; message: string }> {
  const job = jobs.get(jobId);
  if (!job) {
    return { success: false, message: '任务不存在' };
  }

  job.customAvgRanges = { ...job.customAvgRanges, ...ranges };
  job.updatedAt = new Date().toISOString();

  // 流水线任务的 stageResults[*].results 与 job.results 是同一批结果对象的引用，
  // 处理过一次的结果不再重复读文件（原实现会对同一条结果读两遍采样点）。
  const handled = new Set<object>();
  const applyRanges = async (result: JobResult, stageId?: string) => {
    if (!result.monitorResults || handled.has(result)) return;
    handled.add(result);
    for (const [commandId, range] of Object.entries(ranges)) {
      const mr = result.monitorResults[commandId];
      if (!mr) continue;

      let points = mr.dataPoints;
      if ((!points || points.length === 0) && mr.dataPointsCount && mr.dataPointsCount > 0) {
        // 必须带 stageId：流水线各阶段独立落盘在 stage-<id>/ 子目录，
        // 不带会读到别的阶段同号轮次的文件（原实现漏传）。
        points = await readJsonArrayAsync(
          getIterationDataPointsFile(jobId, result.iteration, commandId, stageId),
        );
      }

      if (points && points.length > 0) {
        mr.averageValue = calculateAverageFromPoints(points, range.avgStart, range.avgEnd);
      }
    }
  };

  for (const result of job.results) {
    await applyRanges(result, result.stageId);
    await yieldToEventLoop();
  }

  if (job.stageResults) {
    for (const stageResult of Object.values(job.stageResults)) {
      for (const result of stageResult.results) {
        await applyRanges(result, result.stageId ?? stageResult.stageId);
        await yieldToEventLoop();
      }
    }
  }

  saveJobs(jobId);
  return { success: true, message: `已更新 ${Object.keys(ranges).length} 个监控命令的平均值计算范围` };
}

export function getJobCustomAvgRanges(jobId: string): Record<string, { avgStart?: number; avgEnd?: number }> | undefined {
  const job = jobs.get(jobId);
  return job?.customAvgRanges;
}

/** 阶段是否还能修改：只有尚未开始的阶段（索引 > 当前阶段索引）允许改配/删除 */
export function isStageEditable(job: Job, stageId: string): { editable: boolean; reason?: string } {
  const stages = job.config.stages;
  if (!stages || stages.length === 0) return { editable: false, reason: '该任务不是流水线模式' };
  if (job.status !== 'running' && job.status !== 'pending') {
    return { editable: false, reason: `任务已结束（${job.status}），无法修改阶段` };
  }
  const sorted = stages.slice().sort((a, b) => a.order - b.order);
  const idx = sorted.findIndex((s) => s.id === stageId);
  if (idx === -1) return { editable: false, reason: '阶段不存在' };
  const current = job.config.currentStageIndex ?? 0;
  if (idx <= current) {
    return { editable: false, reason: `阶段 [${sorted[idx].name}] 已开始或已完成，不能再修改` };
  }
  return { editable: true };
}

export interface StagePatch {
  stageId: string;
  /** 可改字段：阶段名、迭代参数、监控命令、环境变量、心跳/告警、日志监控、火眼配置 */
  patch: Partial<Pick<PipelineStage,
    | 'name'
    | 'iterationParams'
    | 'monitorCommands'
    | 'envVars'
    | 'heartbeatEnabled'
    | 'heartbeatInterval'
    | 'heartbeatMaxFailures'
    | 'alertWebhook'
    | 'logMonitorConfig'
    | 'globalBmcSessionId'
    | 'suppressMonitorLogs'
    | 'packageMode'
    | 'huoyan'
    | 'packageLibraryId'
  >>;
}

/** 改配尚未开始的阶段；已开始/已结束的阶段拒绝修改 */
export function updatePendingStage(jobId: string, input: StagePatch): {
  success: boolean;
  message: string;
  stage?: PipelineStage;
} {
  const job = jobs.get(jobId);
  if (!job) return { success: false, message: '任务不存在' };
  const check = isStageEditable(job, input.stageId);
  if (!check.editable) return { success: false, message: check.reason || '该阶段不可修改' };

  const stages = job.config.stages!;
  const idx = stages.findIndex((s) => s.id === input.stageId);
  if (idx === -1) return { success: false, message: '阶段不存在' };

  // 只覆盖显式传入的字段，避免把未提供的字段置空
  const nextStage: PipelineStage = { ...stages[idx] };
  for (const [key, value] of Object.entries(input.patch)) {
    if (value === undefined) continue;
    (nextStage as unknown as Record<string, unknown>)[key] = value;
  }
  const nextStages = [...stages];
  nextStages[idx] = nextStage;

  job.config = { ...job.config, stages: nextStages };
  job.updatedAt = new Date().toISOString();
  saveJobs(jobId);
  return { success: true, message: `阶段 [${nextStage.name}] 已更新`, stage: nextStage };
}

/** 为运行中的流水线追加阶段（排在现有阶段之后） */
export function appendPipelineStage(jobId: string, stage: PipelineStage): {
  success: boolean;
  message: string;
  stage?: PipelineStage;
} {
  const job = jobs.get(jobId);
  if (!job) return { success: false, message: '任务不存在' };
  if (job.status !== 'running' && job.status !== 'pending') {
    return { success: false, message: `任务已结束（${job.status}），无法追加阶段` };
  }
  const stages = job.config.stages;
  if (!stages || stages.length === 0) {
    return { success: false, message: '该任务不是流水线模式，无法追加阶段' };
  }

  const maxOrder = stages.reduce((acc, s) => (s.order > acc ? s.order : acc), 0);
  const newStage: PipelineStage = {
    ...stage,
    id: stage.id || `stage-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    order: maxOrder + 1,
    remotePath: stage.remotePath || '',
    adjustmentCommands: stage.adjustmentCommands || [],
  };

  job.config = { ...job.config, stages: [...stages, newStage] };
  job.updatedAt = new Date().toISOString();
  saveJobs(jobId);
  return { success: true, message: `已追加阶段 [${newStage.name}]`, stage: newStage };
}

// 初始化加载
loadJobs();
