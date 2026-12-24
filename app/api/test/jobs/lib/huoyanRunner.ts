/** 火眼自动化平台执行模式
 *
 * 流程：
 *  1. 按迭代参数生成组合（笛卡尔积）；无参数时只有一轮
 *  2. 每轮先执行调整命令（支持 host/bmc，替换 {{参数名}} 占位符），再启动日志监控
 *  3. 通过 prepare/commit 把用例追加到指定的 bluesky 队列
 *  4. 轮询队列 item 状态；一旦变为 running，立即启动监控命令采集
 *  5. 等待 item 进入终态（completed / failed / cancelled / interrupted / skipped）
 *  6. completed 时拉取 run 结果，把 metrics 作为分数，连同监控采样一起落为一条结果
 *  7. 每轮结束后停止监控、打包日志，记录带 iteration/iterationValues 的结果
 *
 * 支持两种用法：
 *  - 单阶段任务：`runHuoyanJob(jobId)`，自行维护任务整体状态
 *  - 流水线阶段：`runHuoyanStage(jobId, config, stage, stageIndex)`，只返回阶段结果，
 *    整体状态由 jobRunner 的阶段循环维护
 */
import path from 'path';
import { NodeSSH } from 'node-ssh';
import {
  addJobLog,
  appendJobResult,
  getJob,
  registerJobRunner,
  unregisterJobRunner,
  updateJob,
  type Job,
  type JobConfig,
  type JobResult,
  type PipelineStage,
} from './jobStore';
import { appendQueueItem, cancelRun, fetchQueue, fetchRun, skipQueueItem, HuoyanError } from './huoyanClient';
import { MonitorCollector } from './monitorCollector';
import { LogMonitor, type LogMonitorConfig } from './logMonitor';
import { applyIterationValues, buildIterationLabel, generateIterations } from '../../../../../src/utils/iterationPlan';
import { resolveHuoyanTimeoutMs, type HuoyanJobConfig } from '../../../../../src/types/huoyan';

/** 轮询队列状态的间隔（毫秒） */
const POLL_INTERVAL_MS = 5000;

const ACTIVE_STATUSES = new Set(['queued', 'prechecking', 'waiting_for_targets', 'running']);
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'interrupted', 'skipped']);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label}超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`));
    }, timeoutMs);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

/** 把火眼 run 的 metrics 转成蓝天分数：主分数优先取 intrate/score，其余作为命名分数 */
function metricsToScore(metrics: Record<string, number> | undefined): {
  score: number;
  scores?: Record<string, number>;
} {
  if (!metrics) return { score: 0 };
  const numeric: Record<string, number> = {};
  for (const [key, value] of Object.entries(metrics)) {
    if (typeof value === 'number' && Number.isFinite(value)) numeric[key] = value;
  }
  const entries = Object.entries(numeric);
  if (entries.length === 0) return { score: 0 };

  const primaryKey = ['intrate', 'score', 'basemean'].find((k) => k in numeric);
  const score = primaryKey ? numeric[primaryKey] : entries[0][1];
  return { score, scores: numeric };
}

/** 运行中的火眼任务 → 通知平台取消的回调（供流水线中止时调用） */
const activeHuoyanCancels = new Map<string, () => void>();

/** 通知该任务当前进行中的火眼用例取消/跳过；返回是否命中 */
export function cancelActiveHuoyan(jobId: string): boolean {
  const fn = activeHuoyanCancels.get(jobId);
  if (!fn) return false;
  fn();
  return true;
}

export interface HuoyanStageOutcome {
  success: boolean;
  results: JobResult[];
  errorMessage?: string;
}

interface ExecuteOptions {
  /** 流水线阶段（提供时结果带 stageId/stageName，且不修改任务整体状态） */
  stage?: PipelineStage;
  stageIndex?: number;
}

/** 本轮迭代上下文：迭代参数 / 调整命令 / 监控命令 / 日志监控 */
interface IterationContext {
  iterationParams: JobConfig['iterationParams'];
  adjustmentCommands: JobConfig['adjustmentCommands'];
  monitorCommands: NonNullable<JobConfig['monitorCommands']>;
  logMonitorConfig: LogMonitorConfig | undefined;
  envVars: JobConfig['envVars'];
}

/** 解析迭代上下文：流水线阶段用阶段配置；单阶段任务用任务整体配置 */
function resolveIterationContext(job: Job, stage?: PipelineStage): IterationContext {
  return {
    iterationParams: stage?.iterationParams ?? job.config.iterationParams ?? [],
    adjustmentCommands: stage?.adjustmentCommands ?? job.config.adjustmentCommands ?? [],
    monitorCommands: stage?.monitorCommands ?? job.config.monitorCommands ?? [],
    logMonitorConfig: (stage?.logMonitorConfig ?? job.config.logMonitorConfig) as LogMonitorConfig | undefined,
    envVars: stage?.envVars ?? job.config.envVars ?? [],
  };
}

/** 执行本轮全部调整命令（占位符替换后通过 SSH 下发） */
async function runAdjustmentCommands(
  jobId: string,
  job: Job,
  commands: JobConfig['adjustmentCommands'],
  paramNames: string[],
  currentValues: Record<string, string>,
  stagePrefix: string,
  isAborted: () => boolean,
): Promise<string | null> {
  const { host, port, username, password } = job.config;

  for (const adjCmd of commands || []) {
    if (isAborted()) return '测试已中止';
    addJobLog(jobId, 'info', `${stagePrefix}正在执行调整命令 [${adjCmd.name}]...`);

    const adjSsh = new NodeSSH();
    try {
      if (adjCmd.target === 'host') {
        await withTimeout(adjSsh.connect({
          host,
          port: port || 22,
          username,
          password,
          readyTimeout: 30000,
        }), 45000, `调整命令 [${adjCmd.name}] SSH 连接`);
      } else if (adjCmd.target === 'bmc' && adjCmd.bmcConfig) {
        await withTimeout(adjSsh.connect({
          host: adjCmd.bmcConfig.host,
          port: adjCmd.bmcConfig.port || 22,
          username: adjCmd.bmcConfig.username,
          password: adjCmd.bmcConfig.password,
          readyTimeout: 30000,
        }), 45000, `调整命令 [${adjCmd.name}] SSH 连接`);
      } else {
        addJobLog(jobId, 'info', `${stagePrefix}调整命令 [${adjCmd.name}] 配置不完整，跳过`);
        continue;
      }

      const replacedCommand = applyIterationValues(adjCmd.command, paramNames, currentValues);
      addJobLog(jobId, 'info', `${stagePrefix}[${adjCmd.name}] 命令: ${replacedCommand.substring(0, 100)}...`);

      const adjResult = await withTimeout(adjSsh.execCommand(replacedCommand), 60000, `调整命令 [${adjCmd.name}] 执行`);

      if (isAborted()) return '测试已中止';

      if (adjResult.stdout) {
        addJobLog(jobId, 'stdout', `${stagePrefix}[${adjCmd.name}] 输出: ${adjResult.stdout.trim()}`);
      }
      if (adjResult.stderr) {
        addJobLog(jobId, 'stderr', `${stagePrefix}[${adjCmd.name}] 错误输出: ${adjResult.stderr.trim()}`);
      }
      if (adjResult.code !== 0) {
        throw new Error(`调整命令 [${adjCmd.name}] 执行失败，退出码: ${adjResult.code}`);
      }
      addJobLog(jobId, 'info', `${stagePrefix}调整命令 [${adjCmd.name}] 完成`);
    } catch (adjError) {
      if (isAborted()) return '测试已中止';
      const adjErrorMsg = adjError instanceof Error ? adjError.message : String(adjError);
      addJobLog(jobId, 'error', `${stagePrefix}调整命令 [${adjCmd.name}] 失败: ${adjErrorMsg}`);
      return adjErrorMsg;
    } finally {
      adjSsh.dispose();
    }
  }
  return null;
}

/** 执行一轮火眼用例（提交 → 轮询 → 采监控 → 拉结果），不含迭代循环 */
async function executeHuoyanAttempt(
  jobId: string,
  job: Job,
  config: HuoyanJobConfig,
  options: ExecuteOptions,
  iteration: number,
  totalIterations: number,
  currentValues: Record<string, string>,
  paramNames: string[],
  ctx: IterationContext,
  isAborted: () => boolean,
  logMonitor: LogMonitor,
): Promise<{ resultItem: JobResult; success: boolean }> {
  const { stage } = options;
  const stagePrefix = stage ? `阶段 [${stage.name}] ` : '';
  const iterationPrefix = totalIterations > 1 ? `${stagePrefix}第 ${iteration}/${totalIterations} 轮 ` : stagePrefix;
  const timeoutMs = resolveHuoyanTimeoutMs(config.timeoutHours);
  const timeoutHours = timeoutMs / (60 * 60 * 1000);

  // 空值参数必须省略而不是传空串：火眼的可选参数（如 _cpu_bind_seq / _use_existing_chroot）
  // 收到 '' 会被当成真实取值，直接报「绑核序列解析出错」之类的实例化错误
  const args = (config.arguments || []).filter((arg) => {
    const v = arg.value;
    if (v === null || v === undefined) return false;
    if (typeof v === 'string') return v.trim() !== '';
    if (Array.isArray(v)) return v.length > 0;
    return true;
  });
  const clientOptions = { baseUrl: config.baseUrl, clientId: `blue-sky-${jobId}` };

  let itemId: string | undefined;
  let runId: string | undefined;

  const baseLogDir = stage
    ? path.join(process.cwd(), '.data', 'logs', jobId, stage.id)
    : path.join(process.cwd(), '.data', 'logs', jobId);
  const logDir = path.join(baseLogDir, 'huoyan', `iteration-${iteration}`);

  const monitor = new MonitorCollector({
    jobId,
    host: job.config.host,
    port: job.config.port,
    username: job.config.username,
    password: job.config.password,
    logDir,
    suppressMonitorLogs: false,
    onLog: (type, message) => addJobLog(jobId, type, message),
  });

  /** 中止时通知火眼平台：已产生 run 则取消运行，仅排队则跳过队列项 */
  const notifyPlatformOnAbort = () => {
    addJobLog(jobId, 'info', `${iterationPrefix}正在中止火眼任务...`);
    monitor.abort().catch(() => { /* ignore */ });

    if (runId) {
      cancelRun(clientOptions, runId)
        .then(() => addJobLog(jobId, 'info', `${iterationPrefix}已请求火眼平台取消运行 ${runId}`))
        .catch((err) => {
          addJobLog(jobId, 'warning', `${iterationPrefix}取消火眼运行失败: ${err instanceof Error ? err.message : String(err)}`);
        });
      return;
    }

    if (itemId) {
      skipQueueItem(clientOptions, config.queueId, itemId)
        .then(() => addJobLog(jobId, 'info', `${iterationPrefix}已请求火眼平台跳过队列项 ${itemId}`))
        .catch((err) => {
          addJobLog(jobId, 'warning', `${iterationPrefix}跳过火眼队列项失败: ${err instanceof Error ? err.message : String(err)}`);
        });
      return;
    }

    addJobLog(jobId, 'info', `${iterationPrefix}用例尚未提交到火眼队列，无需通知平台`);
  };

  activeHuoyanCancels.set(jobId, notifyPlatformOnAbort);

  const makeResult = (fields: {
    success: boolean;
    score: number;
    scores?: Record<string, number>;
    message?: string;
    monitorResults?: JobResult['monitorResults'];
    logArchivePath?: string;
  }): JobResult => {
    const iterationLabel = paramNames.length > 0
      ? buildIterationLabel(paramNames, currentValues)
      : (config.definitionName || config.definitionId);
    return {
      iteration,
      power: paramNames.length > 0 ? (parseFloat(currentValues[paramNames[0]] ?? '0') || 0) : 0,
      score: fields.success ? fields.score : 0,
      ...(fields.success && fields.scores ? { scores: fields.scores } : {}),
      status: fields.success ? 'success' : 'error',
      iterationLabel,
      ...(paramNames.length > 0 ? { iterationValues: currentValues } : {}),
      ...(fields.message ? { message: fields.message } : {}),
      monitorResults: fields.monitorResults && Object.keys(fields.monitorResults).length > 0
        ? fields.monitorResults
        : undefined,
      ...(fields.logArchivePath ? { logArchivePath: fields.logArchivePath } : {}),
      timestamp: new Date().toISOString(),
      ...(stage ? { stageId: stage.id, stageName: stage.name } : {}),
    };
  };

  const monitorResults: JobResult['monitorResults'] = {};
  let monitorStarted = false;
  // 本轮结果对象（finally 里归档日志后补 logArchivePath）
  let finalResult: JobResult | null = null;
  const finish = (resultItem: JobResult, success: boolean) => {
    finalResult = resultItem;
    return { resultItem, success };
  };

  try {
    addJobLog(jobId, 'info', `${iterationPrefix}任务开始执行（火眼模式）`);
    addJobLog(jobId, 'info', `${iterationPrefix}火眼平台: ${config.baseUrl || '默认地址'}，队列: ${config.queueId}`);
    addJobLog(jobId, 'info', `${iterationPrefix}用例: ${config.definitionName || config.definitionId}`);
    addJobLog(
      jobId,
      'info',
      `${iterationPrefix}参数: ${args.map((a) => `${a.name}=${String(a.value)}`).join(', ') || '(无)'}`,
    );
    addJobLog(
      jobId,
      'info',
      `${iterationPrefix}目标机: ${config.bindings.map((b) => `${b.role}->${b.target_name}`).join(', ') || '(无)'}`,
    );
    addJobLog(jobId, 'info', `${iterationPrefix}超时时间: ${timeoutHours} 小时`);

    // ===== 1. 追加用例到队列 =====
    addJobLog(jobId, 'info', `${iterationPrefix}正在提交用例到火眼队列（prepare → commit）...`);
    const appended = await appendQueueItem(clientOptions, config.queueId, {
      definitionId: config.definitionId,
      arguments: args,
      bindings: config.bindings,
      comment: `蓝天系统任务 ${job.name}${stage ? ` - ${stage.name}` : ''}${totalIterations > 1 ? ` - 第${iteration}轮` : ''}`,
    });
    itemId = appended.itemId;
    for (const warning of appended.warnings) {
      addJobLog(jobId, 'warning', `${iterationPrefix}火眼预检警告 [${warning.code}] ${warning.message}`);
    }
    addJobLog(jobId, 'info', `${iterationPrefix}用例已提交，队列 item_id=${itemId}，队列状态=${appended.queue.status}`);

    // 提交期间被中止：abortHandler 当时还拿不到 itemId，这里补发跳过
    if (isAborted()) {
      addJobLog(jobId, 'info', `${iterationPrefix}提交过程中收到中止请求，正在跳过刚提交的队列项...`);
      await skipQueueItem(clientOptions, config.queueId, itemId).catch((err) => {
        addJobLog(jobId, 'warning', `${iterationPrefix}跳过火眼队列项失败: ${err instanceof Error ? err.message : String(err)}`);
      });
      await monitor.abort();
      return finish(makeResult({ success: false, score: 0, message: '测试已中止' }), false);
    }

    updateJob(jobId, {
      huoyanState: {
        queueId: config.queueId,
        itemId,
        itemStatus: 'queued',
        updatedAt: new Date().toISOString(),
      },
    });

    // ===== 2. 等待 item 进入终态（受手动超时约束） =====
    const waitDeadline = Date.now() + timeoutMs;
    let itemStatus = 'queued';
    let lastLoggedStatus = '';

    while (Date.now() < waitDeadline) {
      if (isAborted()) {
        addJobLog(jobId, 'info', `${iterationPrefix}测试已中止`);
        await monitor.abort();
        return finish(makeResult({ success: false, score: 0, message: '测试已中止' }), false);
      }

      const queue = await fetchQueue(clientOptions, config.queueId);
      const item = queue.items.find((it) => it.item_id === itemId);
      if (!item) {
        throw new HuoyanError(`队列中找不到 item ${itemId}（可能被删除）`);
      }
      itemStatus = item.status;
      runId = item.run_id || runId;

      if (itemStatus !== lastLoggedStatus) {
        addJobLog(jobId, 'info', `${iterationPrefix}火眼用例状态: ${itemStatus}${runId ? `（run_id=${runId}）` : ''}`);
        lastLoggedStatus = itemStatus;
        updateJob(jobId, {
          huoyanState: {
            queueId: config.queueId,
            itemId,
            runId,
            itemStatus,
            updatedAt: new Date().toISOString(),
          },
        });
      }

      // 一进入 running 就启动监控采集
      if (!monitorStarted && itemStatus === 'running') {
        monitorStarted = true;
        addJobLog(jobId, 'info', `${iterationPrefix}火眼用例已开始运行，启动监控命令采集...`);
        await monitor.start(ctx.monitorCommands);
      }

      if (TERMINAL_STATUSES.has(itemStatus)) break;
      if (!ACTIVE_STATUSES.has(itemStatus)) break;

      await sleep(POLL_INTERVAL_MS);
    }

    if (isAborted()) {
      addJobLog(jobId, 'info', `${iterationPrefix}测试已中止`);
      await monitor.abort();
      return finish(makeResult({ success: false, score: 0, message: '测试已中止' }), false);
    }

    if (!TERMINAL_STATUSES.has(itemStatus)) {
      // 超时：先尝试取消火眼运行，避免平台继续占用队列
      if (runId) {
        await cancelRun(clientOptions, runId).catch((err) => {
          addJobLog(jobId, 'warning', `${iterationPrefix}超时后取消火眼运行失败: ${err instanceof Error ? err.message : String(err)}`);
        });
      } else if (itemId) {
        await skipQueueItem(clientOptions, config.queueId, itemId).catch((err) => {
          addJobLog(jobId, 'warning', `${iterationPrefix}超时后跳过火眼队列项失败: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
      throw new HuoyanError(
        `等待火眼用例运行超时（已等待 ${timeoutHours} 小时，最后状态: ${itemStatus}）`,
      );
    }

    // ===== 3. 汇总监控采样 =====
    if (monitorStarted) {
      Object.assign(monitorResults, await monitor.stop());
    } else {
      addJobLog(jobId, 'warning', `${iterationPrefix}用例未进入 running 状态，未采集监控数据`);
    }

    // ===== 4. 拉取运行结果 =====
    let score = 0;
    let scores: Record<string, number> | undefined;
    let runStatus = itemStatus;
    let errorMessage: string | undefined;

    if (runId) {
      try {
        const run = await fetchRun(clientOptions, runId);
        runStatus = run.status;
        const converted = metricsToScore(run.metrics);
        score = converted.score;
        scores = converted.scores;
        if (run.error) errorMessage = run.error;
        if (run.failures && run.failures.length > 0) {
          for (const failure of run.failures) {
            addJobLog(jobId, 'error', `${iterationPrefix}火眼失败 [${failure.phase || '-'}/${failure.owner || '-'}] ${failure.message || ''}`);
          }
        }
        addJobLog(
          jobId,
          'info',
          `${iterationPrefix}火眼运行结果: status=${run.status}，metrics=${JSON.stringify(run.metrics || {})}`,
        );
      } catch (err) {
        addJobLog(jobId, 'warning', `${iterationPrefix}获取火眼运行结果失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const success = itemStatus === 'completed' && (!runStatus || runStatus === 'succeeded');
    if (!success && !errorMessage) {
      errorMessage = `火眼用例结束状态: ${itemStatus}${runStatus && runStatus !== itemStatus ? ` / run=${runStatus}` : ''}`;
    }

    updateJob(jobId, {
      huoyanState: {
        queueId: config.queueId,
        itemId,
        runId,
        itemStatus,
        runStatus,
        metrics: scores,
        error: success ? undefined : errorMessage,
        updatedAt: new Date().toISOString(),
      },
    });

    if (success) {
      addJobLog(jobId, 'complete', `${iterationPrefix}火眼用例执行完成，分数: ${score}`);
    } else {
      addJobLog(jobId, 'error', `${iterationPrefix}火眼用例执行失败: ${errorMessage}`);
    }

    return finish(makeResult({
      success,
      score,
      ...(scores ? { scores } : {}),
      message: errorMessage,
      monitorResults,
    }), success);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    addJobLog(jobId, 'error', `${iterationPrefix}火眼任务执行失败: ${message}`);
    await monitor.abort().catch(() => { /* ignore */ });
    return finish(makeResult({ success: false, score: 0, message }), false);
  } finally {
    activeHuoyanCancels.delete(jobId);
    // 停止日志监控并打包本轮日志（无论成功失败都打包）
    try {
      const logArchivePath = await logMonitor.stopAndArchive(iteration, ctx.logMonitorConfig);
      if (logArchivePath) {
        if (finalResult) (finalResult as JobResult).logArchivePath = logArchivePath;
        addJobLog(jobId, 'info', `${iterationPrefix}日志已归档: ${logArchivePath}`);
      }
    } catch (err) {
      addJobLog(jobId, 'warning', `${iterationPrefix}日志归档失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/** 执行火眼用例（单阶段与流水线阶段共用）：按迭代参数逐组合执行 */
async function executeHuoyan(
  jobId: string,
  job: Job,
  config: HuoyanJobConfig,
  options: ExecuteOptions = {},
): Promise<HuoyanStageOutcome> {
  const { stage } = options;
  const stagePrefix = stage ? `阶段 [${stage.name}] ` : '';
  const ctx = resolveIterationContext(job, stage);
  const paramNames = ctx.iterationParams.map((p) => p.name);
  const iterations = generateIterations(ctx.iterationParams);
  // 无迭代参数时只跑一轮（保持原有单次火眼语义）
  const plans: Array<Record<string, string>> = iterations.length > 0 ? iterations : [{}];
  const totalIterations = plans.length;
  const isAborted = () => !!getJob(jobId)?.abortRequested;
  const results: JobResult[] = [];

  if (totalIterations > 1) {
    addJobLog(jobId, 'start', `${stagePrefix}开始火眼迭代测试，总迭代次数: ${totalIterations}`);
  }
  if (ctx.envVars && ctx.envVars.length > 0) {
    addJobLog(jobId, 'info', `${stagePrefix}火眼模式由平台运行用例，环境变量不注入用例进程（仅调整命令生效）`);
  }

  const baseLogDir = stage
    ? path.join(process.cwd(), '.data', 'logs', jobId, stage.id)
    : path.join(process.cwd(), '.data', 'logs', jobId);

  let allSuccess = true;
  let lastError: string | undefined;

  for (let i = 0; i < totalIterations; i++) {
    const iteration = i + 1;
    const currentValues = plans[i];
    const iterationLabel = paramNames.length > 0
      ? buildIterationLabel(paramNames, currentValues)
      : '';

    if (isAborted()) {
      addJobLog(jobId, 'info', '测试已中止');
      return { success: false, results, errorMessage: '测试已中止' };
    }

    if (!stage) {
      updateJob(jobId, {
        progress: { currentIteration: iteration, totalIterations, currentLabel: iterationLabel || '火眼用例' },
      });
    } else {
      const currentProgress = getJob(jobId)?.progress;
      updateJob(jobId, {
        progress: {
          currentIteration: iteration,
          totalIterations,
          currentLabel: iterationLabel || (currentProgress?.currentLabel ?? ''),
        },
      });
    }
    if (totalIterations > 1) {
      addJobLog(jobId, 'iteration_start', `${stagePrefix}第 ${iteration}/${totalIterations} 轮测试 - ${iterationLabel}`);
    }

    // ========== 执行调整命令 ==========
    const adjError = await runAdjustmentCommands(
      jobId, job, ctx.adjustmentCommands, paramNames, currentValues, stagePrefix, isAborted,
    );
    if (adjError) {
      const message = adjError === '测试已中止' ? adjError : `调整命令失败: ${adjError}`;
      return { success: false, results, errorMessage: message };
    }

    // ========== 启动日志监控 ==========
    const logMonitor = new LogMonitor({
      jobId,
      host: job.config.host,
      port: job.config.port,
      username: job.config.username,
      password: job.config.password,
      baseDir: baseLogDir,
      onLog: (type, message) => addJobLog(jobId, type, message),
    });
    await logMonitor.start(iteration, ctx.logMonitorConfig);

    // ========== 执行本轮火眼用例 ==========
    const attempt = await executeHuoyanAttempt(
      jobId, job, config, options, iteration, totalIterations, currentValues, paramNames, ctx, isAborted, logMonitor,
    );

    if (isAborted()) {
      return { success: false, results, errorMessage: '测试已中止' };
    }

    results.push(attempt.resultItem);
    await appendJobResult(jobId, attempt.resultItem);

    if (!attempt.success) {
      allSuccess = false;
      lastError = attempt.resultItem.message;
      if (totalIterations === 1) {
        // 单轮失败：保持原有语义，直接返回错误
        return { success: false, results, ...(lastError ? { errorMessage: lastError } : {}) };
      }
      // 多轮：记录失败但继续跑完其余组合（与本地迭代一致）
      addJobLog(jobId, 'iteration_error', `${stagePrefix}第 ${iteration}/${totalIterations} 轮火眼用例失败: ${lastError || '未知错误'}`);
    } else if (totalIterations > 1) {
      addJobLog(jobId, 'iteration_end', `${stagePrefix}第 ${iteration}/${totalIterations} 轮火眼用例完成 - Score: ${attempt.resultItem.score}`);
    }
  }

  if (totalIterations > 1) {
    const successCount = results.filter((r) => r.status === 'success').length;
    addJobLog(
      jobId,
      allSuccess ? 'complete' : 'info',
      `${stagePrefix}火眼迭代测试结束：${successCount}/${totalIterations} 轮成功`,
    );
  }

  return {
    success: allSuccess,
    results,
    ...(allSuccess ? {} : { errorMessage: lastError || '部分火眼迭代轮次失败' }),
  };
}

/** 单阶段火眼任务：自行维护任务整体状态 */
export async function runHuoyanJob(jobId: string): Promise<void> {
  const job = getJob(jobId);
  if (!job || !job.config.huoyan) {
    addJobLog(jobId, 'error', '缺少火眼执行配置');
    updateJob(jobId, { status: 'error', errorMessage: '缺少火眼执行配置' });
    return;
  }

  const config = job.config.huoyan;
  const totalIterations = generateIterations(job.config.iterationParams || []).length || 1;

  updateJob(jobId, {
    status: 'running',
    progress: { currentIteration: 0, totalIterations, currentLabel: '' },
    huoyanState: { queueId: config.queueId, itemStatus: 'queued', updatedAt: new Date().toISOString() },
  });

  const abortHandler = () => {
    cancelActiveHuoyan(jobId);
  };
  registerJobRunner(jobId, abortHandler);

  try {
    const outcome = await executeHuoyan(jobId, job, config);
    if (getJob(jobId)?.abortRequested) {
      updateJob(jobId, { status: 'aborted' });
      return;
    }
    if (outcome.success) {
      updateJob(jobId, {
        status: 'completed',
        progress: { currentIteration: totalIterations, totalIterations, currentLabel: '已完成' },
      });
    } else {
      updateJob(jobId, { status: 'error', errorMessage: outcome.errorMessage });
    }
  } finally {
    unregisterJobRunner(jobId);
    // 火眼任务结束：启动同主机队列中的下一个任务
    const hook = (globalThis as Record<string, unknown>)['__blue_sky_job_finished_hook__'] as
      | ((id: string) => void)
      | undefined;
    hook?.(jobId);
  }
}

/** 流水线中的火眼阶段：只返回阶段结果，整体状态由 jobRunner 维护 */
export async function runHuoyanStage(
  jobId: string,
  config: HuoyanJobConfig,
  stage: PipelineStage,
  stageIndex: number,
): Promise<HuoyanStageOutcome> {
  const job = getJob(jobId);
  if (!job) return { success: false, results: [], errorMessage: '任务不存在' };
  return executeHuoyan(jobId, job, config, { stage, stageIndex });
}
