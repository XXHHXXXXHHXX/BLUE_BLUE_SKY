/**
 * 后台测试任务 Store - 管理服务器端后台任务的创建、查询和中止
 */
import { create } from 'zustand';
import type { SerialMonitorConfig } from '../types/serial';
import type { HuoyanJobConfig, HuoyanRunState } from '../types/huoyan';
import type { FactorMiningResult } from '../utils/factorMining';

export interface JobLog {
  type: string;
  message: string;
  timestamp: string;
  /** 单调递增序号（服务端生成，用于增量拉取日志） */
  seq?: number;
}

export interface JobResult {
  iteration: number;
  power: number;
  /** 主分数（兼容旧数据；多分数时取 scores 的第一个值） */
  score: number;
  /** 命名多分数：分数名 → 数值 */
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
  /** 组合目标明细：目标项显示名 → 原始值（监控均值/用例分数） */
  objectiveValues?: Record<string, number>;
  monitorResults?: Record<string, {
    commandId: string;
    commandName: string;
    dataPoints: Array<{ timestamp: string; value: number; raw: string }>;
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
  // 火眼自动化平台执行模式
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
  candidates?: number[];
  deps?: Array<{ key: string; equals: number }>;
}

/** 因子挖掘任务配置 */
export interface FactorMiningJobConfig {
  design: 'sobol' | 'lhs' | 'plackett-burman';
  samples: number;
  shortlistSize: number;
  interactionPairs: number;
  interactionPoolSize: number;
  seed: number;
  surrogate: 'rf' | 'et' | 'gbdt' | 'tree';
  params: FactorMiningParam[];
  scoreName?: string;
  onInvalid?: 'skip' | 'abort';
}

/** 寻优任务配置：参数空间 + 约束 + 算法超参 */
export interface OptimizationJobConfig {
  /** bayes=单目标贝叶斯；multi=多目标（ModelListGP + qLogNEHVI） */
  algorithm: 'bayes' | 'multi';
  /** 多目标设置（algorithm='multi' 时使用） */
  multi?: MultiObjectiveJobConfig;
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
    /** 冷启动局部采样比例 0~1（0/缺省=全域均匀）；>0 时前一部分冷启动点围绕 default 局部采样 */
    initLocalFraction?: number;
    /** 局部冷启动归一化半径（默认 0.25） */
    initLocalRadius?: number;
  };
  /** 目标分数名（多分数时选一个最大化；为空取主分数） */
  scoreName?: string;
  /** 评估失败时的处理：skip=跳过该点，abort=中止任务 */
  onInvalid?: 'skip' | 'abort';
  /** 优化目标组合：把用例分数与监控均值组合成单一优化目标 */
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
  terms: Array<{
    key: string;
    label: string;
    source: 'score' | 'monitor';
    monitorKey?: string;
    direction: 'max' | 'min';
  }>;
  maxIterations: number;
  initSamples: number;
  noise: number;
  seed: number;
  q?: number;
  categoricalKernel?: boolean;
  mcSamples?: number;
  /** 每个目标 GP 是否用边际似然自动拟合超参数（默认 true） */
  fitHyper?: boolean;
  /** 选点策略：nehvi（默认，qLogNEHVI）/ hebo（HEBO 风格 Pareto 探索） */
  strategy?: 'nehvi' | 'hebo';
}

/** 流水线阶段配置 */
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
  /** 火眼模式下的阶段火眼配置 */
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
  stageResults?: Record<string, {
    stageId: string;
    stageName: string;
    status: 'pending' | 'running' | 'completed' | 'error' | 'skipped';
    results: JobResult[];
    errorMessage?: string;
  }>;
  customAvgRanges?: Record<string, { avgStart?: number; avgEnd?: number }>;
  /** 火眼任务运行态 */
  huoyanState?: HuoyanRunState;
  /** 因子挖掘三阶段分析结果 */
  factorMiningResult?: FactorMiningResult;
  /** 列表摘要（summary 模式返回，不含 results 明细） */
  resultSummary?: JobResultSummary;
}

/** 任务结果统计摘要（列表页展示用，避免拉取每轮结果明细） */
export interface JobResultSummary {
  totalCount: number;
  successCount: number;
  errorCount: number;
  scoreNames: string[];
  bestScores: Record<string, number>;
  bestScore: number;
}

/** 任务归档分类（按创建月份） */
export interface JobArchive {
  /** 归档键：YYYY-MM；当月为当前月份 */
  key: string;
  /** 展示名：当月显示「YYYY-MM（当月）」 */
  label: string;
  count: number;
  /** 是否为当月 */
  current: boolean;
}

export interface FetchJobsOptions {
  includeLogs?: boolean;
  includeDataPoints?: boolean;
  /** 摘要模式：只返回统计值，不返回 results 明细（任务列表页使用） */
  summary?: boolean;
  /** 服务端分页：返回条数 */
  limit?: number;
  /** 服务端分页：起始偏移 */
  offset?: number;
  /** 任务分类：test=用例测试，optimize=自动寻优（贝叶斯寻优 + 因子挖掘） */
  category?: 'test' | 'optimize';
  /** 归档范围：current=当月（默认），all=全部，YYYY-MM=指定月份 */
  archive?: string;
  /** 关键字：匹配任务名 / 任务 ID / 目标主机 */
  keyword?: string;
  /** 目标主机 IP（子串匹配） */
  host?: string;
  /** 创建时间下界（ISO 字符串） */
  startDate?: string;
  /** 创建时间上界（ISO 字符串） */
  endDate?: string;
}

interface TestJobState {
  jobs: Job[];
  /** 服务端任务总数（分页时使用） */
  totalJobs: number;
  /** 当前分类下的月度归档清单 */
  archives: JobArchive[];
  isLoading: boolean;

  fetchJobs: (opts?: FetchJobsOptions) => Promise<void>;
  /** 按当前筛选范围批量删除（归档整月一键删除），避免把海量 ID 拼进 URL */
  deleteJobsByFilter: (opts: Omit<FetchJobsOptions, 'limit' | 'offset'>) => Promise<{ deleted: string[]; skipped: number }>;
  startJob: (payload: {
    name: string;
    tabId: string;
    clientId: string;
    config: JobConfig;
    /** 定时启动时间（ISO 字符串）；为空表示立即启动 */
    scheduledStartAt?: string;
  }) => Promise<Job | null>;
  abortJob: (id: string) => Promise<void>;
  resumeJob: (id: string) => Promise<void>;
  deleteJob: (id: string) => Promise<void>;
  batchDeleteJobs: (ids: string[]) => Promise<{ deleted: string[]; failed: string[] }>;
  deleteJobsByStatus: (statuses: string[], category?: 'test' | 'optimize') => Promise<{ deleted: string[] }>;
  updateJobCustomAvgRanges: (id: string, ranges: Record<string, { avgStart?: number; avgEnd?: number }>) => Promise<{ success: boolean; message: string }>;
  getJobById: (id: string) => Job | undefined;
  getRunningJobForTab: (tabId: string) => Job | undefined;
}

/** 把筛选条件拼成查询参数（列表查询 / 取全部 ID / 按范围删除共用同一套参数名） */
function buildFilterParams(opts: Omit<FetchJobsOptions, 'limit' | 'offset'>): URLSearchParams {
  const params = new URLSearchParams();
  if (opts.category) params.set('category', opts.category);
  if (opts.archive) params.set('archive', opts.archive);
  if (opts.keyword) params.set('keyword', opts.keyword);
  if (opts.host) params.set('host', opts.host);
  if (opts.startDate) params.set('startDate', opts.startDate);
  if (opts.endDate) params.set('endDate', opts.endDate);
  return params;
}

export const useTestJobStore = create<TestJobState>((set, get) => ({
  jobs: [],
  totalJobs: 0,
  archives: [],
  isLoading: false,

  fetchJobs: async (opts = {}) => {
    set({ isLoading: true });
    try {
      const params = new URLSearchParams();
      if (opts.includeLogs === false) params.set('includeLogs', 'false');
      if (opts.includeDataPoints === false) params.set('includeDataPoints', 'false');
      if (opts.summary) params.set('summary', 'true');
      if (opts.limit !== undefined) params.set('limit', String(opts.limit));
      if (opts.offset !== undefined) params.set('offset', String(opts.offset));
      if (opts.category) params.set('category', opts.category);
      if (opts.archive) params.set('archive', opts.archive);
      if (opts.keyword) params.set('keyword', opts.keyword);
      if (opts.host) params.set('host', opts.host);
      if (opts.startDate) params.set('startDate', opts.startDate);
      if (opts.endDate) params.set('endDate', opts.endDate);
      const query = params.toString();
      const res = await fetch(`/api/test/jobs${query ? `?${query}` : ''}`);
      const data = await res.json();
      if (data.success) {
        set({
          jobs: data.jobs || [],
          totalJobs: typeof data.total === 'number' ? data.total : (data.jobs || []).length,
          archives: Array.isArray(data.archives) ? data.archives : [],
        });
      }
    } catch (err) {
      console.error('[testJobStore] fetchJobs failed:', err);
    } finally {
      set({ isLoading: false });
    }
  },

  deleteJobsByFilter: async (opts) => {
    try {
      const params = buildFilterParams(opts);
      params.set('byFilter', 'true');
      const res = await fetch(`/api/test/jobs?${params.toString()}`, { method: 'DELETE' });
      const data = await res.json();
      if (!data.success) {
        throw new Error(data.message || '删除失败');
      }
      const deleted: string[] = data.deleted || [];
      const deletedSet = new Set(deleted);
      set((state) => ({ jobs: state.jobs.filter((j) => !deletedSet.has(j.id)) }));
      return { deleted, skipped: typeof data.skipped === 'number' ? data.skipped : 0 };
    } catch (err) {
      console.error('[testJobStore] deleteJobsByFilter failed:', err);
      throw err;
    }
  },

  startJob: async ({ name, tabId, clientId, config, scheduledStartAt }) => {
    try {
      const res = await fetch('/api/test/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, tabId, clientId, config, scheduledStartAt }),
      });
      const data = await res.json();
      if (data.success && data.job) {
        set((state) => ({
          jobs: [data.job, ...state.jobs],
        }));
        return data.job as Job;
      }
      if (data.message) {
        throw new Error(data.message);
      }
    } catch (err) {
      console.error('[testJobStore] startJob failed:', err);
      throw err;
    }
    return null;
  },

  abortJob: async (id) => {
    try {
      // 立即更新本地状态，不需要等轮询
      set((state) => ({
        jobs: state.jobs.map((j) =>
          j.id === id ? { ...j, status: 'aborted' as const } : j
        ),
      }));
      await fetch(`/api/test/jobs/${id}/abort`, { method: 'POST' });
    } catch (err) {
      console.error('[testJobStore] abortJob failed:', err);
    }
  },

  resumeJob: async (id) => {
    try {
      const res = await fetch(`/api/test/jobs/${id}/resume`, { method: 'POST' });
      const data = await res.json();
      if (data.success && data.job) {
        set((state) => ({
          jobs: state.jobs.map((j) =>
            j.id === id ? (data.job as Job) : j
          ),
        }));
        return;
      }
      throw new Error(data.message || '恢复任务失败');
    } catch (err) {
      console.error('[testJobStore] resumeJob failed:', err);
      throw err;
    }
  },

  deleteJob: async (id) => {
    try {
      await fetch(`/api/test/jobs?id=${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      set((state) => ({
        jobs: state.jobs.filter((j) => j.id !== id),
      }));
    } catch (err) {
      console.error('[testJobStore] deleteJob failed:', err);
    }
  },

  batchDeleteJobs: async (ids) => {
    try {
      const res = await fetch(`/api/test/jobs?ids=${ids.join(',')}`, {
        method: 'DELETE',
      });
      const data = await res.json();
      if (data.success) {
        set((state) => ({
          jobs: state.jobs.filter((j) => !ids.includes(j.id)),
        }));
      }
      return { deleted: data.deleted || [], failed: data.failed || [] };
    } catch (err) {
      console.error('[testJobStore] batchDeleteJobs failed:', err);
      return { deleted: [], failed: ids };
    }
  },

  deleteJobsByStatus: async (statuses, category) => {
    try {
      const categoryQuery = category ? `&category=${category}` : '';
      const res = await fetch(`/api/test/jobs?status=${statuses.join(',')}${categoryQuery}`, {
        method: 'DELETE',
      });
      const data = await res.json();
      if (data.success) {
        set((state) => ({
          jobs: state.jobs.filter((j) => !statuses.includes(j.status)),
        }));
      }
      return { deleted: data.deleted || [] };
    } catch (err) {
      console.error('[testJobStore] deleteJobsByStatus failed:', err);
      return { deleted: [] };
    }
  },

  updateJobCustomAvgRanges: async (id, ranges) => {
    try {
      const res = await fetch(`/api/test/jobs/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ customAvgRanges: ranges }),
      });
      const data = await res.json();
      if (data.success) {
        set((state) => ({
          jobs: state.jobs.map((j) =>
            j.id === id && data.job ? { ...j, ...data.job, customAvgRanges: data.customAvgRanges } : j
          ),
        }));
      }
      return { success: data.success, message: data.message };
    } catch (err) {
      console.error('[testJobStore] updateJobCustomAvgRanges failed:', err);
      return { success: false, message: '更新失败' };
    }
  },

  getJobById: (id) => {
    return get().jobs.find((j) => j.id === id);
  },

  getRunningJobForTab: (tabId) => {
    return get().jobs.find(
      (j) =>
        j.tabId === tabId &&
        (j.status === 'running' || j.status === 'pending' || j.status === 'queued')
    );
  },
}));

// 注意：不再在模块加载时自动拉取全量任务列表。
// 历史任务很多时，任何页面只要 import 该 store 就会触发一次全量拉取并常驻内存，
// 导致浏览器内存暴涨。需要任务数据的页面自行按需调用 fetchJobs（列表页使用 summary + limit）。
