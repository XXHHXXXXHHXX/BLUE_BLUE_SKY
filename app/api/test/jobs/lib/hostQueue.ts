/** 按目标主机排队执行
 *
 * 同一台目标主机同一时刻只允许一个任务运行：后来的任务进入 queued 状态排队，
 * 等前面的任务（单阶段或整条流水线）结束后自动启动队列中最早的一个。
 * 不同主机互不影响，可并行。
 */
import { listAllJobsUnsorted, getJob, updateJob, addJobLog } from './jobStore';
import { runJob } from './jobRunner';
import { runOptimizationJob } from './optimizationRunner';
import { runFactorMiningJob } from './factorMiningRunner';

/** 按任务类型选择执行器 */
function launch(jobId: string, options?: RunOptions): void {
  const job = getJob(jobId);
  const kind = job?.config.kind;
  const runner = kind === 'optimization'
    ? runOptimizationJob
    : kind === 'factor-mining'
      ? runFactorMiningJob
      : runJob;
  runner(jobId, options).catch((err) => {
    console.error(`[HostQueue] Job ${jobId} crashed:`, err);
  });
}

/** 任务结束回调挂在 globalThis 上，供 jobRunner 调用（避免与 jobRunner 循环依赖） */
const FINISHED_HOOK_KEY = '__blue_sky_job_finished_hook__';

interface RunOptions {
  resumeFromIteration?: number;
}

function hostOf(job: { config?: { host?: string } }): string {
  return job.config?.host || '';
}

/** 该主机是否已有任务在运行（排除指定任务自身） */
function isHostBusy(host: string, excludeJobId?: string): boolean {
  return listAllJobsUnsorted().some(
    (j) => j.id !== excludeJobId && j.status === 'running' && hostOf(j) === host,
  );
}

/** 该主机排队中的任务，按创建时间升序 */
function queuedJobsForHost(host: string) {
  return listAllJobsUnsorted()
    .filter((j) => j.status === 'queued' && hostOf(j) === host)
    .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
}

/** 排队位置（1-based）；不在排队返回 null */
export function getQueuePosition(jobId: string): number | null {
  const job = getJob(jobId);
  if (!job || job.status !== 'queued') return null;
  const queue = queuedJobsForHost(hostOf(job));
  const idx = queue.findIndex((j) => j.id === jobId);
  return idx >= 0 ? idx + 1 : null;
}

/**
 * 启动任务；若同主机已有任务在运行则进入排队。
 * 所有「立即启动」的入口（新建任务、定时到点、恢复）都应调用它。
 */
export function enqueueOrRun(jobId: string, options?: RunOptions): void {
  const job = getJob(jobId);
  if (!job) return;

  const host = hostOf(job);
  if (isHostBusy(host, jobId)) {
    const position = queuedJobsForHost(host).length + 1;
    updateJob(jobId, { status: 'queued', queuedAt: new Date().toISOString() });
    addJobLog(
      jobId,
      'info',
      `目标主机 ${host || '(未指定)'} 正在执行其他任务，已进入排队（第 ${position} 位）`,
    );
    return;
  }

  // 从排队转为执行前清掉排队标记
  updateJob(jobId, { queuedAt: undefined });
  launch(jobId, options);
}

/** 某个任务结束后，启动该主机队列中的下一个任务 */
export function dispatchNextForHost(host: string): void {
  if (isHostBusy(host)) return;
  const next = queuedJobsForHost(host)[0];
  if (!next) return;

  updateJob(next.id, { status: 'pending', queuedAt: undefined });
  addJobLog(next.id, 'info', '前面的任务已完成，开始执行排队任务');
  launch(next.id);
}

/** 任务结束回调：异步派发同主机下一个排队任务，避免在运行器 finally 中重入 */
function onJobFinished(jobId: string): void {
  const job = getJob(jobId);
  const host = job ? hostOf(job) : '';
  // 延后一拍：此时运行器已从活跃表移除，避免被 isHostBusy 误判
  setTimeout(() => {
    try {
      dispatchNextForHost(host);
    } catch (err) {
      console.error('[HostQueue] dispatch failed:', err);
    }
  }, 0);
}

// 注册到 globalThis，供 jobRunner 在任务结束时调用（避免 jobRunner ↔ hostQueue 循环依赖）
(globalThis as Record<string, unknown>)[FINISHED_HOOK_KEY] = onJobFinished;

/** 服务器重启后恢复排队：为每个有排队任务且主机空闲的队列派发下一位
 *
 * 列表接口每次 GET 都会调用（轮询场景下每秒一次）。重复执行只会反复全量遍历任务，
 * 排队状态的变化只发生在 enqueueOrRun 与任务结束回调里，因此启动后恢复一次即可。
 */
const QUEUE_RESTORED_KEY = '__blue_sky_queue_restored__';

export function restoreQueuedJobs(): void {
  const g = globalThis as Record<string, unknown>;
  if (g[QUEUE_RESTORED_KEY]) return;
  g[QUEUE_RESTORED_KEY] = true;

  const hosts = new Set(
    listAllJobsUnsorted().filter((j) => j.status === 'queued').map((j) => hostOf(j)),
  );
  for (const host of hosts) {
    dispatchNextForHost(host);
  }
}
