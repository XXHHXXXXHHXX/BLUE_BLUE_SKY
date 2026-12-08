/** 后台测试任务执行器 - 从 power-test-stream 解耦 */
import { NodeSSH } from 'node-ssh';
import fs from 'fs';
import path from 'path';
import JSZip from 'jszip';
import {
  getJob,
  updateJob,
  addJobLog,
  appendJobResult,
  registerJobRunner,
  unregisterJobRunner,
  isJobRunnerActive,
  requestAbortJob,
  forceSaveJobs,
  type JobConfig,
  type JobResult,
  type PipelineStage,
} from './jobStore';
import { parseScoreFromOutput } from '../../../../../src/utils/scoreParsing';
import { resolvePackage } from '../../lib/packageStore';
import { deployTestPackage } from '../../lib/deployPackage';
import { SerialMonitor } from './serialMonitor';
import { templateSnapshotOf } from '../../../../../src/types/serial';
import { loadUserSerialTemplates } from '../../../../../src/server/storage/serialTemplateStore';
import { compileTemplateSnapshot } from '../../../../../src/server/serialTemplateCompiler';
import type { CompiledSerialTemplate } from '../../../../../src/utils/serialTemplateContract';
import { runHuoyanJob, runHuoyanStage, cancelActiveHuoyan } from './huoyanRunner';

/** 任务结束后通知主机队列派发下一个任务（通过 globalThis 钩子避免循环依赖） */
function notifyHostQueue(jobId: string): void {
  const hook = (globalThis as Record<string, unknown>)['__blue_sky_job_finished_hook__'] as
    | ((id: string) => void)
    | undefined;
  hook?.(jobId);
}

/** 单条监控命令的运行状态（SSH 轮询 / 持续模式 / 串口采集） */
interface MonitorState {
  dataPoints: Array<{ timestamp: string; value: number; raw: string }>;
  columnDataPoints?: Array<Array<{ timestamp: string; value: number; raw: string }>>;
  intervalId: ReturnType<typeof setInterval>;
  ssh?: NodeSSH;
  /** 持续模式：后台启动命令的远程 PID（迭代结束后用于终止） */
  remotePid?: string | null;
  /** 串口（SOL）采集器；设置时 ssh 为空 */
  serialMonitor?: SerialMonitor;
  /** 串口采集的监控命令显示名（用于拼接指标名） */
  serialCommandName?: string;
  /** 串口采集使用的解析模板（用于指标显示名） */
  serialCompiled?: CompiledSerialTemplate;
}

/** 生成笛卡尔积迭代组合（支持从高到低和自定义列表） */
function generateIterations(
  params: JobConfig['iterationParams']
): Array<Record<string, string>> {
  if (params.length === 0) return [];

  const valuesList = params.map((p) => {
    if (p.mode === 'custom') {
      return p.values.filter((v) => v.trim() !== '');
    }
    const values: string[] = [];
    if (p.step <= 0 || p.start === p.end) return values;
    if (p.start < p.end) {
      const count = Math.floor((p.end - p.start) / p.step) + 1;
      for (let i = 0; i < count; i++) {
        values.push(String(p.start + i * p.step));
      }
    } else {
      const count = Math.floor((p.start - p.end) / p.step) + 1;
      for (let i = 0; i < count; i++) {
        values.push(String(p.start - i * p.step));
      }
    }
    return values;
  });

  const result: Array<Record<string, string>> = [];
  function cartesian(index: number, current: Record<string, string>) {
    if (index === params.length) {
      result.push({ ...current });
      return;
    }
    for (const val of valuesList[index]) {
      current[params[index].name] = val;
      cartesian(index + 1, current);
    }
  }
  cartesian(0, {});
  return result;
}

/** 对字符串做单引号包裹，防止 shell 解析空格/特殊字符 */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}


/**
 * 构造持续模式的后台启动命令。
 *
 * 用户填写的启动命令可能包含单引号、分号、管道、循环等 shell 语法，
 * 直接拼进 `bash -c '...'` 会破坏外层引号（如 awk '...' 提前闭合引号，
 * 导致 `substr(c,2)` 的括号被外层 shell 当成语法错误）。
 * 这里统一用 shellQuote 转义整段命令；仅当命令是简单命令（不含 shell
 * 控制符）时才用 exec 让进程替换 bash，使记录的 PID 就是目标进程。
 */
function buildContinuousStartCommand(pidFile: string, startCommand: string): string {
  const trimmed = startCommand.trim();
  const isSimpleCommand = !/[;|&()<>\n]/.test(trimmed);
  // inner 整体再被 shellQuote 包裹，内部路径不能重复加引号
  const inner = isSimpleCommand
    ? `echo $$ > ${pidFile}; exec ${trimmed}`
    : `echo $$ > ${pidFile}; ${trimmed}`;
  return `nohup bash -c ${shellQuote(inner)} > /dev/null 2>&1 &`;
}

/** 给 Promise 添加超时，超时后 reject，避免 SSH 连接/命令无限挂起 */
function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label}超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

/** 解析命令输出中的数字 */
const parseNumericOutput = (stdout: string): { value: number; raw: string } => {
  const raw = stdout.trim().split('\n')[0] || '';
  let value = NaN;
  const numMatch = raw.match(/-?\d+(?:\.\d+)?/);
  if (numMatch) {
    value = parseFloat(numMatch[0]);
  }
  return { value, raw };
};

/** 解析 list 模式命令输出中的多个数字（逗号分隔） */
const parseListOutput = (stdout: string): { values: number[]; raw: string } => {
  const raw = stdout.trim().split('\n')[0] || '';
  const values = raw.split(',').map((s) => {
    const numMatch = s.trim().match(/-?\d+(?:\.\d+)?/);
    return numMatch ? parseFloat(numMatch[0]) : NaN;
  });
  return { values, raw };
};

/** 解析持续模式结束命令的多行输出为采样点。
 * 每行视为一次采样：单值模式每行一个数字；多值模式每行逗号分隔多列。
 * 返回 { points, columnPoints, skippedLines }，columnPoints 仅在多值模式下有值 */
const parseContinuousOutput = (
  stdout: string,
  mode: 'single' | 'list'
): {
  points: Array<{ timestamp: string; value: number; raw: string }>;
  columnPoints: Array<Array<{ timestamp: string; value: number; raw: string }>>;
  skippedLines: number;
} => {
  const points: Array<{ timestamp: string; value: number; raw: string }> = [];
  const columnPoints: Array<Array<{ timestamp: string; value: number; raw: string }>> = [];
  let skippedLines = 0;

  const lines = stdout.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const timestamp = new Date().toISOString();
    if (mode === 'list') {
      // 多值模式：每行逗号分隔多列
      const cells = trimmed.split(',').map((s) => s.trim());
      if (cells.length === 0) { skippedLines++; continue; }
      while (columnPoints.length < cells.length) columnPoints.push([]);
      cells.forEach((cell, ci) => {
        const numMatch = cell.match(/-?\d+(?:\.\d+)?/);
        columnPoints[ci].push({
          timestamp,
          value: numMatch ? parseFloat(numMatch[0]) : NaN,
          raw: trimmed,
        });
      });
    } else {
      // 单值模式：每行一个数字
      const { value, raw } = parseNumericOutput(trimmed);
      points.push({ timestamp, value, raw });
    }
  }

  return { points, columnPoints, skippedLines };
};

/** 固定数量过滤：跳过前 N 个，只保留最后 M 个，再屏蔽最后 K 个 */
const filterByPosition = (
  points: Array<{ timestamp: string; value: number; raw: string }>,
  skipFirst: number,
  takeLast: number,
  skipLast: number
): Array<{ timestamp: string; value: number; raw: string }> => {
  if (skipFirst <= 0 && takeLast <= 0 && skipLast <= 0) return points;
  let result = points;
  if (skipFirst > 0) {
    result = result.slice(skipFirst);
  }
  if (takeLast > 0 && result.length > takeLast) {
    result = result.slice(-takeLast);
  }
  if (skipLast > 0 && result.length > skipLast) {
    result = result.slice(0, result.length - skipLast);
  }
  return result;
};

/** 基于跳变检测过滤采样点 */
const filterByJumps = (
  points: Array<{ timestamp: string; value: number; raw: string }>,
  threshold: number,
  thresholdType: 'percent' | 'absolute',
  skip: number
): Array<{ timestamp: string; value: number; raw: string }> => {
  if (points.length < 2 || threshold <= 0 || skip <= 0) return points;
  let jumpCount = 0;
  let startIndex = 0;
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1].value;
    const curr = points[i].value;
    if (isNaN(prev) || isNaN(curr)) continue;
    let isJump = false;
    if (thresholdType === 'absolute') {
      isJump = Math.abs(curr - prev) >= threshold;
    } else {
      if (prev === 0) {
        isJump = Math.abs(curr) > 0.1;
      } else {
        isJump = Math.abs((curr - prev) / prev) * 100 >= threshold;
      }
    }
    if (isJump) {
      jumpCount++;
      if (jumpCount === skip + 1) {
        startIndex = i;
        break;
      }
    }
  }
  return points.slice(startIndex);
};

interface RunJobOptions {
  resumeFromIteration?: number;
}

/** 将无流水线配置的旧任务 config 归一化为单个 Stage（向后兼容） */
function configToStage(config: JobConfig): PipelineStage {
  return {
    id: 'default',
    name: '默认阶段',
    order: 0,
    remotePath: config.remotePath || '',
    iterationParams: config.iterationParams,
    adjustmentCommands: config.adjustmentCommands,
    monitorCommands: config.monitorCommands,
    envVars: config.envVars,
    heartbeatEnabled: config.heartbeatEnabled,
    heartbeatInterval: config.heartbeatInterval,
    heartbeatMaxFailures: config.heartbeatMaxFailures,
    alertWebhook: config.alertWebhook,
    logMonitorConfig: config.logMonitorConfig,
    globalBmcSessionId: config.globalBmcSessionId,
  };
}

/** 执行后台任务 */
export async function runJob(jobId: string, options?: RunJobOptions): Promise<void> {
  const job = getJob(jobId);
  if (!job) {
    console.error(`[JobRunner] Job ${jobId} not found`);
    return;
  }
  // 恢复起点优先取入参；排队后启动时入参已丢失，回退到任务上保存的恢复点
  const resumeFromIteration = options?.resumeFromIteration ?? job.resumeFromIteration;

  // 同一任务只允许一个运行器：重复调用（页面重复提交/重试）会重复向火眼队列追加用例
  if (isJobRunnerActive(jobId)) {
    console.warn(`[JobRunner] Job ${jobId} 已有运行器，忽略重复启动`);
    return;
  }

  // 火眼模式：不部署用例包、不执行 run.sh，交由火眼平台运行
  if (job.config.huoyan) {
    updateJob(jobId, { resumeFromIteration: undefined });
    await runHuoyanJob(jobId);
    return;
  }

  updateJob(jobId, { status: 'running' });
  // 恢复起点只用一次，避免下次恢复沿用旧的轮次
  updateJob(jobId, { resumeFromIteration: undefined });
  addJobLog(jobId, 'info', '任务开始执行');

  // 确定流水线阶段
  const isPipelineMode = !!(job.config.stages && job.config.stages.length > 0);
  const stages: PipelineStage[] = isPipelineMode
    ? job.config.stages!.slice().sort((a, b) => a.order - b.order)
    : [configToStage(job.config)];

  const startStageIndex = job.config.currentStageIndex || 0;
  if (startStageIndex >= stages.length) {
    addJobLog(jobId, 'info', '所有阶段已执行完毕');
    updateJob(jobId, { status: 'completed' });
    return;
  }

  const { host, port, username, password } = job.config;

  // 监控状态管理
  const monitorStates = new Map<string, MonitorState>();

  const cleanupMonitors = () => {
    for (const state of monitorStates.values()) {
      try { clearInterval(state.intervalId); } catch { /* ignore */ }
      // 串口会话必须优雅关闭（先 deactivate 再释放），只做兜底触发
      if (state.serialMonitor) {
        state.serialMonitor.stop().catch(() => { /* ignore */ });
      }
      try { state.ssh?.dispose(); } catch { /* ignore */ }
    }
    monitorStates.clear();
  };

  /** 等待所有串口监控会话优雅关闭后再释放 SSH（中止/汇总路径使用） */
  const stopSerialMonitors = async () => {
    const monitors = [...monitorStates.values()]
      .map((s) => s.serialMonitor)
      .filter((m): m is SerialMonitor => !!m);
    await Promise.all(monitors.map((m) => m.stop().catch(() => { /* ignore */ })));
  };

  /** 终止持续模式监控的远程后台进程（优先 SIGINT 优雅终止，超时再兜底 SIGKILL） */
  const stopContinuousMonitorRemote = async (
    ssh: NodeSSH,
    remotePid: string | null | undefined,
    startCommand: string
  ) => {
    const buildPidTarget = () => {
      if (remotePid) return remotePid;
      const pattern = (startCommand || '').split(/\s+/)[0];
      return pattern ? `$(pgrep -f "${pattern}" | head -1)` : '';
    };
    const pidTarget = buildPidTarget();
    if (!pidTarget) return;
    try {
      // 先发 SIGINT 让 perf record 等进程正常收尾落盘
      const termCmd = `kill -INT ${pidTarget} 2>/dev/null; pkill -INT -P ${pidTarget} 2>/dev/null; echo done`;
      await withTimeout(ssh.execCommand(termCmd), 20000, '监控终止进程');
      // 等待进程退出，最多 5 秒；仍未退出则强杀兜底
      for (let i = 0; i < 5; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        const alive = await withTimeout(ssh.execCommand(`kill -0 ${pidTarget} 2>/dev/null && echo alive || echo dead`), 15000, '监控进程存活检查');
        if (alive.stdout.trim() !== 'alive') return;
      }
      await withTimeout(ssh.execCommand(`kill -9 ${pidTarget} 2>/dev/null; pkill -9 -P ${pidTarget} 2>/dev/null; echo done`), 20000, '监控终止进程');
      addJobLog(jobId, 'warning', '监控（持续模式）进程未在超时内退出，已强制终止');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      addJobLog(jobId, 'warning', `监控（持续模式）终止进程失败: ${msg}`);
    }
  };

  // ========== 日志监控（数据全部存在服务器本地） ==========
  let logMonitorSsh: NodeSSH | null = null;
  let logMonitorIntervalId: ReturnType<typeof setInterval> | null = null;
  let logMonitorLocalDir = '';
  // 持续模式：后台启动命令的远程 PID（用于迭代结束后终止）
  let logMonitorStartPid: string | null = null;

  const cleanupLogMonitor = () => {
    if (logMonitorIntervalId) {
      clearInterval(logMonitorIntervalId);
      logMonitorIntervalId = null;
    }
    if (logMonitorSsh) {
      try { logMonitorSsh.dispose(); } catch { /* ignore */ }
      logMonitorSsh = null;
    }
    logMonitorStartPid = null;
  };

  /** 终止持续模式远程后台进程（优先 SIGINT 优雅终止让 perf record 正常落盘，超时再兜底 SIGKILL） */
  const stopContinuousRemote = async (logConfig: NonNullable<PipelineStage['logMonitorConfig']>) => {
    if (!logMonitorSsh) return;
    const buildPidTarget = () => {
      if (logMonitorStartPid) return logMonitorStartPid;
      const pattern = (logConfig.startCommand || '').split(/\s+/)[0];
      return pattern ? `$(pgrep -f "${pattern}" | head -1)` : '';
    };
    const pidTarget = buildPidTarget();
    if (!pidTarget) return;
    try {
      // 先发 SIGINT 让 perf record 等进程正常收尾落盘（perf record 对 SIGINT 响应更友好）
      const termCmd = `kill -INT ${pidTarget} 2>/dev/null; pkill -INT -P ${pidTarget} 2>/dev/null; echo done`;
      await withTimeout(logMonitorSsh.execCommand(termCmd), 20000, '日志监控终止进程');
      // 等待进程退出并落盘，最多 5 秒；仍未退出则强杀兜底
      for (let i = 0; i < 5; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        const alive = await withTimeout(logMonitorSsh.execCommand(`kill -0 ${pidTarget} 2>/dev/null && echo alive || echo dead`), 15000, '日志监控进程存活检查');
        if (alive.stdout.trim() !== 'alive') return;
      }
      await withTimeout(logMonitorSsh.execCommand(`kill -9 ${pidTarget} 2>/dev/null; pkill -9 -P ${pidTarget} 2>/dev/null; echo done`), 20000, '日志监控终止进程');
      addJobLog(jobId, 'warning', '日志监控（持续模式）进程未在超时内退出，已强制终止');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      addJobLog(jobId, 'warning', `日志监控（持续模式）终止进程失败: ${msg}`);
    }
  };

  const getLogBaseDir = (stage: PipelineStage) =>
    isPipelineMode
      ? path.join(process.cwd(), '.data', 'logs', jobId, stage.id)
      : path.join(process.cwd(), '.data', 'logs', jobId);

  const startLogMonitor = async (iteration: number, stage: PipelineStage) => {
    const logConfig = stage.logMonitorConfig;
    const isContinuous = (logConfig?.mode || 'interval') === 'continuous';
    if (!logConfig || !logConfig.enabled) return;
    // 间隔模式需要采样命令，持续模式需要启动命令
    const requiredCmd = isContinuous ? logConfig.startCommand : logConfig.command;
    if (!requiredCmd || !requiredCmd.trim()) return;

    // 重置状态
    logMonitorLocalDir = '';
    logMonitorStartPid = null;
    logMonitorSsh = new NodeSSH();
    try {
      if (logConfig.target === 'host') {
        await withTimeout(logMonitorSsh.connect({
          host,
          port: port || 22,
          username,
          password,
          readyTimeout: 30000,
        }), 45000, '日志监控 SSH 连接');
      } else if (logConfig.target === 'bmc' && logConfig.bmcConfig) {
        await withTimeout(logMonitorSsh.connect({
          host: logConfig.bmcConfig.host,
          port: logConfig.bmcConfig.port || 22,
          username: logConfig.bmcConfig.username,
          password: logConfig.bmcConfig.password,
          readyTimeout: 30000,
        }), 45000, '日志监控 SSH 连接');
      } else {
        logMonitorSsh.dispose();
        logMonitorSsh = null;
        return;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      addJobLog(jobId, 'warning', `日志监控 SSH 连接失败: ${msg}`);
      try { logMonitorSsh!.dispose(); } catch { /* ignore */ }
      logMonitorSsh = null;
      return;
    }

    // 在服务器本地创建日志目录
    logMonitorLocalDir = path.join(getLogBaseDir(stage), `iteration-${iteration}`);
    try {
      fs.mkdirSync(logMonitorLocalDir, { recursive: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      addJobLog(jobId, 'warning', `日志监控创建本地目录失败: ${msg}`);
      cleanupLogMonitor();
      return;
    }

    const startCommand = isContinuous ? logConfig.startCommand : undefined;
    if (isContinuous && startCommand && startCommand.trim()) {
      // ===== 持续模式：后台启动开始命令（nohup 使其脱离会话持续运行） =====
      try {
        // PID 文件写到远程固定位置（/tmp），因为 logMonitorLocalDir 是服务器本地路径
        const remotePidFile = `/tmp/blue_sky_logmon_${jobId}_${iteration}.pid`;
        // 远程记录 PID，便于迭代结束后终止进程（启动命令可能含引号/分号/管道，需整体转义）
        const startCmd = buildContinuousStartCommand(remotePidFile, startCommand);
        const startResult = await withTimeout(logMonitorSsh!.execCommand(startCmd), 30000, '日志监控启动命令');
        if (startResult.stderr && startResult.code !== 0) {
          throw new Error(startResult.stderr);
        }
        // 读取远程记录的 PID（稍等片刻让 bash 写入）
        const pidRead = await withTimeout(logMonitorSsh!.execCommand(`cat ${remotePidFile} 2>/dev/null`), 15000, '日志监控 PID 读取');
        logMonitorStartPid = pidRead.stdout.trim() || null;
        addJobLog(jobId, 'info', `日志监控（持续模式）启动命令已后台运行${logMonitorStartPid ? `（PID ${logMonitorStartPid}）` : ''}，本地目录: ${logMonitorLocalDir}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        addJobLog(jobId, 'warning', `日志监控（持续模式）启动命令执行失败: ${msg}`);
        cleanupLogMonitor();
      }
      return;
    }

    // ===== 间隔模式：按设定间隔执行采样命令 =====
    const runLogCommand = async () => {
      try {
        const result = await withTimeout(logMonitorSsh!.execCommand(logConfig.command), 30000, '日志监控采样');
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        const filename = `${timestamp}.log`;
        const content = (result.stdout || '') + (result.stderr ? `\n[stderr]\n${result.stderr}` : '');
        const filePath = path.join(logMonitorLocalDir, filename);
        fs.writeFileSync(filePath, content, 'utf-8');
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        addJobLog(jobId, 'warning', `日志监控采样异常: ${msg}`);
      }
    };

    await runLogCommand();
    logMonitorIntervalId = setInterval(runLogCommand, logConfig.interval * 1000);
    addJobLog(jobId, 'info', `日志监控已启动，间隔 ${logConfig.interval} 秒，本地目录: ${logMonitorLocalDir}`);
  };

  const stopAndArchiveLogs = async (iteration: number, stage: PipelineStage): Promise<string | undefined> => {
    // 停止定时器
    if (logMonitorIntervalId) {
      clearInterval(logMonitorIntervalId);
      logMonitorIntervalId = null;
    }

    const logConfig = stage.logMonitorConfig;
    const isContinuous = (logConfig?.mode || 'interval') === 'continuous';
    // 串口监控的解析结果也要打包，因此即使未启用日志监控也继续
    const archiveDir = logConfig?.enabled && logMonitorLocalDir
      ? logMonitorLocalDir
      : path.join(getLogBaseDir(stage), `iteration-${iteration}`);

    try {
      if (logConfig?.enabled && logMonitorLocalDir && isContinuous && logMonitorSsh) {
        // ===== 持续模式：先终止后台启动的进程（确保 perf 等落盘），再执行获取命令 =====
        await stopContinuousRemote(logConfig);
        // 稍等片刻让 perf record 等完成落盘
        await new Promise((r) => setTimeout(r, 1000));

        // 执行获取命令，把结果保存到迭代目录
        if (logConfig.fetchCommand?.trim()) {
          try {
            const fetchResult = await withTimeout(logMonitorSsh.execCommand(logConfig.fetchCommand), 60000, '日志监控获取命令');
            const content = (fetchResult.stdout || '') + (fetchResult.stderr ? `\n[stderr]\n${fetchResult.stderr}` : '');
            fs.writeFileSync(path.join(archiveDir, 'continuous-result.log'), content, 'utf-8');
            addJobLog(jobId, 'info', `日志监控（持续模式）获取结果已保存（${content.length} 字节）`);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            addJobLog(jobId, 'warning', `日志监控（持续模式）获取命令失败: ${msg}`);
          }
        }
      }

      // 释放 SSH 连接（不再需要）
      if (logMonitorSsh) {
        try { logMonitorSsh.dispose(); } catch { /* ignore */ }
        logMonitorSsh = null;
      }

      // 检查本地是否有日志文件
      if (!fs.existsSync(archiveDir)) {
        if (logConfig?.enabled) {
          addJobLog(jobId, 'warning', `日志本地目录不存在，跳过打包: ${archiveDir}`);
        }
        return undefined;
      }
      const files = fs.readdirSync(archiveDir);
      if (files.length === 0) {
        addJobLog(jobId, 'warning', `日志本地目录为空，跳过打包: ${archiveDir}`);
        fs.rmSync(archiveDir, { recursive: true, force: true });
        return undefined;
      }

      // 在服务器本地打包（使用 JSZip，纯 JS 实现，规避 archiver 在 Node 24 下的兼容问题）
      const localDir = getLogBaseDir(stage);
      fs.mkdirSync(localDir, { recursive: true });
      const localPath = path.join(localDir, `iteration-${iteration}.zip`);

      // 异步读取日志文件，避免打包时阻塞事件循环导致其他页面卡住
      const zip = new JSZip();
      for (const file of files) {
        const filePath = path.join(archiveDir, file);
        try {
          const stat = await fs.promises.stat(filePath);
          if (stat.isFile()) {
            zip.file(file, await fs.promises.readFile(filePath));
          }
        } catch {
          // 跳过无法读取的文件
        }
      }
      const zipBuffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
      await fs.promises.writeFile(localPath, zipBuffer);

      // 打包完成后清理本地临时目录
      fs.rmSync(archiveDir, { recursive: true, force: true });

      addJobLog(jobId, 'info', `第 ${iteration} 轮日志已打包: iteration-${iteration}.zip（含 ${files.length} 个文件）`);
      return localPath;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      addJobLog(jobId, 'warning', `日志打包失败: ${msg}`);
      return undefined;
    } finally {
      cleanupLogMonitor();
    }
  };

  // ========== 心跳检测 ==========
  let heartbeatSsh: NodeSSH | null = null;
  let heartbeatIntervalId: ReturnType<typeof setInterval> | null = null;
  let heartbeatFailureCount = 0;

  const cleanupHeartbeat = () => {
    if (heartbeatIntervalId) {
      clearInterval(heartbeatIntervalId);
      heartbeatIntervalId = null;
    }
    if (heartbeatSsh) {
      try { heartbeatSsh.dispose(); } catch { /* ignore */ }
      heartbeatSsh = null;
    }
  };

  const startHeartbeat = async (
    stage: Pick<PipelineStage, 'heartbeatEnabled' | 'heartbeatInterval' | 'heartbeatMaxFailures' | 'alertWebhook'>
  ) => {
    if (!stage.heartbeatEnabled) return;
    const interval = stage.heartbeatInterval || 10;
    const maxFailures = stage.heartbeatMaxFailures || 3;

    heartbeatSsh = new NodeSSH();
    try {
      await withTimeout(heartbeatSsh.connect({
        host,
        port: port || 22,
        username,
        password,
        readyTimeout: 10000,
      }), 20000, '心跳检测 SSH 连接');
    } catch (err) {
      addJobLog(jobId, 'error', `心跳检测 SSH 连接失败: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }

    heartbeatFailureCount = 0;
    heartbeatIntervalId = setInterval(async () => {
      if (isAborted()) {
        cleanupHeartbeat();
        return;
      }
      try {
        const result = await withTimeout(heartbeatSsh!.execCommand('echo blue_sky_heartbeat'), 15000, '心跳检测');
        if (result.code === 0 && result.stdout.trim() === 'blue_sky_heartbeat') {
          heartbeatFailureCount = 0;
        } else {
          heartbeatFailureCount++;
          addJobLog(jobId, 'warning', `心跳检测失败 (${heartbeatFailureCount}/${maxFailures})`);
        }
      } catch {
        heartbeatFailureCount++;
        addJobLog(jobId, 'warning', `心跳检测失败 (${heartbeatFailureCount}/${maxFailures})`);
      }

      if (heartbeatFailureCount >= maxFailures) {
        addJobLog(jobId, 'error', `心跳检测连续失败 ${maxFailures} 次，服务器可能已失联，强制中止测试`);
        if (stage.alertWebhook) {
          addJobLog(jobId, 'warning', `[告警] 将触发告警通知 webhook: ${stage.alertWebhook}（当前为预留功能，未实际发送）`);
        }
        cleanupHeartbeat();
        requestAbortJob(jobId);
      }
    }, interval * 1000);
  };

  const isAborted = () => !!getJob(jobId)?.abortRequested;

  const ssh = new NodeSSH();
  let scriptDir = '';

  // abortPromise：用于立即中断正在执行的 SSH 命令
  let abortRejectFn: (() => void) | null = null;
  const abortPromise = new Promise<never>((_, reject) => {
    abortRejectFn = () => reject(new Error('ABORTED_BY_USER'));
  });

  // 注册立即中止处理器
  const abortHandler = () => {
    addJobLog(jobId, 'info', '正在执行立即中止...');
    // 流水线中若当前阶段正在火眼平台运行，通知平台取消/跳过
    if (cancelActiveHuoyan(jobId)) {
      addJobLog(jobId, 'info', '已通知火眼平台中止当前用例');
    }
    // 先终止持续模式监控的远程后台进程（再释放 SSH 连接），避免残留 perf 等进程
    const curStage = getJob(jobId)?.config;
    const allMonitorCmds = [
      ...(curStage?.monitorCommands ?? []),
      ...(curStage?.stages ?? []).flatMap((st) => st.monitorCommands ?? []),
    ];
    // 串口会话必须先优雅关闭（发 deactivate）再释放连接
    stopSerialMonitors().catch(() => { /* ignore */ });
    for (const [cmdId, state] of monitorStates) {
      const cmd = allMonitorCmds.find((c) => c.id === cmdId);
      if (cmd?.continuous && cmd.startCommand?.trim() && state.ssh) {
        stopContinuousMonitorRemote(state.ssh, state.remotePid, cmd.startCommand).catch(() => {});
      }
    }
    cleanupMonitors();
    cleanupHeartbeat();
    // 终止持续模式远程后台进程（先于 cleanupLogMonitor 释放 SSH）
    const currentStage = getJob(jobId)?.config;
    const currentLogConfig = currentStage?.logMonitorConfig
      ?? (currentStage?.stages?.find((st) => st.logMonitorConfig?.enabled)?.logMonitorConfig)
      ?? null;
    if (currentLogConfig && (currentLogConfig.mode || 'interval') === 'continuous') {
      stopContinuousRemote(currentLogConfig as NonNullable<PipelineStage['logMonitorConfig']>).catch(() => {});
    }
    cleanupLogMonitor();
    try { ssh.dispose(); } catch { /* ignore */ }

    // 触发 abortPromise，让正在执行的 ssh.exec / ssh.execCommand 立即退出
    if (abortRejectFn) {
      abortRejectFn();
      abortRejectFn = null;
    }

    // 通过独立 SSH 连接远程 kill run.sh 进程及其所有子进程，然后执行 stop.sh（如果存在）
    const jobConfig = getJob(jobId)?.config;
    const knownScriptDir = jobConfig?.activeScriptDir || '';
    if (host && username && password) {
      (async () => {
        try {
          addJobLog(jobId, 'info', '正在连接远程主机终止进程...');
          const killSsh = new NodeSSH();
          await withTimeout(killSsh.connect({
            host,
            port: port || 22,
            username,
            password,
            readyTimeout: 10000,
          }), 20000, '终止进程 SSH 连接');

          addJobLog(jobId, 'info', '正在查找并终止 run.sh 进程...');
          const killScript = `pkill -9 -f "run.sh"; sleep 1; pkill -9 -P $(pgrep -f "run.sh" 2>/dev/null || echo ""); echo "run.sh and children killed"`;
          const killResult = await withTimeout(killSsh.execCommand(killScript), 30000, '终止进程');
          if (killResult.stdout) {
            killResult.stdout.split('\n').forEach(line => {
              if (line.trim()) addJobLog(jobId, 'info', `[终止] ${line}`);
            });
          }
          if (killResult.stderr) {
            killResult.stderr.split('\n').forEach(line => {
              if (line.trim()) addJobLog(jobId, 'warning', `[终止-错误] ${line}`);
            });
          }

          addJobLog(jobId, 'info', '正在执行 stop.sh 清理脚本...');
          const targetDir = knownScriptDir || '/tmp/blue_sky_power_test_0';
          const stopShCheck = `test -f "${targetDir}/stop.sh" && echo "found" || echo "not_found"`;
          const checkResult = await withTimeout(killSsh.execCommand(stopShCheck), 15000, 'stop.sh 检查');
          if (checkResult.stdout.trim() === 'found') {
            addJobLog(jobId, 'info', `执行 stop.sh: ${targetDir}/stop.sh`);
            const stopScript = `chmod +x "${targetDir}/stop.sh" && cd "${targetDir}" && ./stop.sh`;
            const stopResult = await withTimeout(killSsh.execCommand(stopScript), 30000, 'stop.sh 执行');
            if (stopResult.stdout) {
              stopResult.stdout.split('\n').forEach(line => {
                if (line.trim()) addJobLog(jobId, 'info', `[stop.sh] ${line}`);
              });
            }
            if (stopResult.stderr) {
              stopResult.stderr.split('\n').forEach(line => {
                if (line.trim()) addJobLog(jobId, 'warning', `[stop.sh-错误] ${line}`);
              });
            }
            addJobLog(jobId, 'info', 'stop.sh 执行完成');
          } else {
            addJobLog(jobId, 'info', '未找到 stop.sh，跳过清理脚本');
          }
          addJobLog(jobId, 'info', '远程进程已终止');
          killSsh.dispose();
        } catch (err) {
          addJobLog(jobId, 'warning', `远程终止失败: ${err instanceof Error ? err.message : String(err)}`);
        }
      })();
    }
  };

  // 执行单个 Stage
  const runStage = async (
    stage: PipelineStage,
    resumeFromIter?: number,
    existingResults?: JobResult[]
  ): Promise<{ success: boolean; results: JobResult[]; errorMessage?: string }> => {
    // 恢复时保留该阶段已完成的轮次，新结果追加在其后
    const stageResults: JobResult[] = existingResults ? [...existingResults] : [];

    const {
      iterationParams,
      adjustmentCommands,
      envVars,
      monitorCommands,
    } = stage;

    // 验证参数
    addJobLog(jobId, 'info', `阶段 [${stage.name}] 验证参数: iterationParams=${JSON.stringify(iterationParams)}`);
    if (!iterationParams || iterationParams.length === 0) {
      addJobLog(jobId, 'error', `缺少必要参数: 阶段 [${stage.name}] 的 iterationParams 为空`);
      return { success: false, results: stageResults, errorMessage: '缺少必要参数: iterationParams为空' };
    }

    // 生成笛卡尔积迭代组合
    const iterations = generateIterations(iterationParams);
    const totalIterations = iterations.length;

    if (totalIterations === 0) {
      addJobLog(jobId, 'error', '没有有效的迭代组合，请检查参数配置');
      return { success: false, results: stageResults, errorMessage: '没有有效的迭代组合' };
    }

    const startIteration = resumeFromIter && resumeFromIter > 0 ? resumeFromIter : 1;
    const startIndex = startIteration - 1;

    if (startIndex > 0) {
      addJobLog(jobId, 'info', `阶段 [${stage.name}] 从第 ${startIteration} 轮恢复执行，总迭代次数: ${totalIterations}`);
    } else {
      addJobLog(jobId, 'start', `阶段 [${stage.name}] 开始迭代测试，总迭代次数: ${totalIterations}`);
    }

    updateJob(jobId, {
      progress: { currentIteration: startIndex, totalIterations, currentLabel: '' },
    });

    // 启动阶段心跳检测
    cleanupHeartbeat();
    await startHeartbeat(stage);

    // 查找测试目录：优先 Stage 配置的远程路径；恢复任务时复用上次实际运行的脚本目录
    // 远程目录位于 /tmp，服务器重启后会被清空 —— 此时按记录的用例包来源自动重新部署
    // 单阶段任务的 remotePath 为空，用上次实际运行的脚本目录兜底
    const jobConfig = getJob(jobId)?.config;
    const fallbackScriptDir = !isPipelineMode ? (jobConfig?.activeScriptDir || '') : '';
    let remotePath = stage.remotePath || fallbackScriptDir;
    if (remotePath) {
      const existsResult = await withTimeout(
        ssh.execCommand(`test -d ${shellQuote(remotePath)} && echo "exists" || echo "missing"`),
        15000,
        '检查测试包目录'
      );
      if (existsResult.stdout.trim() !== 'exists') {
        addJobLog(jobId, 'warning', `测试包目录已不存在: ${remotePath}（可能服务器重启清理了 /tmp）`);
        remotePath = '';
      }
    }

    if (!remotePath) {
      // 按记录的用例包来源重新部署
      const packageLibraryId = stage.packageLibraryId || jobConfig?.packageLibraryId;
      const packageArchivePath = stage.packageArchivePath || jobConfig?.packageArchivePath;
      const packageFileName = stage.packageFileName || jobConfig?.packageFileName || '';

      let redeployBuffer: Buffer | null = null;
      let redeployFileName = packageFileName;

      if (packageLibraryId) {
        addJobLog(jobId, 'info', `重新部署用例包（用例包库 ${packageLibraryId}）...`);
        const resolved = await resolvePackage(packageLibraryId);
        if (resolved) {
          redeployBuffer = resolved.buffer;
          redeployFileName = resolved.filename;
        }
      } else if (packageArchivePath) {
        addJobLog(jobId, 'info', `重新部署用例包（服务端归档 ${packageArchivePath}）...`);
        try {
          if (fs.existsSync(packageArchivePath)) {
            redeployBuffer = fs.readFileSync(packageArchivePath);
          }
        } catch (err) {
          console.error('[JobRunner] Failed to read archived package:', err);
        }
      }

      if (redeployBuffer && redeployFileName) {
        const deployResult = await deployTestPackage(
          { host, port: port || 22, username, password },
          redeployBuffer,
          redeployFileName,
        );
        if (deployResult.success && deployResult.remotePath) {
          remotePath = deployResult.remotePath;
          addJobLog(jobId, 'info', `用例包已重新部署: ${remotePath}`);
          // 回写新路径，供后续阶段与再次恢复使用
          if (isPipelineMode) {
            // 基于最新 stages 合并，避免覆盖运行中追加/改配的阶段
            const latestConfig = getJob(jobId)?.config || jobConfig!;
            updateJob(jobId, {
              config: {
                ...latestConfig,
                stages: (latestConfig.stages || []).map((s) =>
                  s.id === stage.id ? { ...s, remotePath } : s,
                ),
              },
            });
          } else {
            updateJob(jobId, { config: { ...(getJob(jobId)?.config || jobConfig!), remotePath } });
          }
        } else {
          addJobLog(jobId, 'error', `用例包重新部署失败: ${deployResult.message}`);
        }
      }

      if (!remotePath) {
        // 没有可用的用例包来源：给出明确提示，不再误用其他任务的目录
        addJobLog(jobId, 'error', '测试包目录已丢失且无法自动重新部署，请重新选择用例包后再启动任务');
        return {
          success: false,
          results: stageResults,
          errorMessage: '测试包目录已丢失且无法自动重新部署',
        };
      }
    }
    addJobLog(jobId, 'info', `找到测试包: ${remotePath}`);

    // 查找 run.sh 路径
    const findResult = await withTimeout(ssh.execCommand(`find ${remotePath} -name "run.sh" -type f | head -1`), 30000, '查找 run.sh');
    const runShPath = findResult.stdout.trim();

    if (!runShPath) {
      addJobLog(jobId, 'error', '未找到 run.sh 脚本');
      return { success: false, results: stageResults, errorMessage: '未找到 run.sh 脚本' };
    }

    scriptDir = runShPath.substring(0, runShPath.lastIndexOf('/'));
    // 用最新配置回写，避免覆盖运行中追加/改配的阶段
    const existingConfig = getJob(jobId)?.config;
    if (existingConfig) {
      updateJob(jobId, { config: { ...existingConfig, activeScriptDir: scriptDir } });
    }
    const paramNames = iterationParams.map((p) => p.name);

    // 执行每一轮测试
    for (let i = startIndex; i < totalIterations; i++) {
      if (isAborted()) {
        addJobLog(jobId, 'info', '测试已中止');
        return { success: false, results: stageResults, errorMessage: '测试已中止' };
      }

      const currentValues = iterations[i];
      const iteration = i + 1;
      const power = parseFloat(currentValues[paramNames[0]] ?? '0') || 0;
      const iterationLabel = paramNames.map((name) => `${name}=${currentValues[name]}`).join(', ');

      updateJob(jobId, {
        progress: { currentIteration: iteration, totalIterations, currentLabel: iterationLabel },
      });
      addJobLog(jobId, 'iteration_start', `阶段 [${stage.name}] 第 ${iteration}/${totalIterations} 轮测试 - ${iterationLabel}`);

      // ========== 执行调整命令 ==========
      for (const adjCmd of adjustmentCommands || []) {
        if (isAborted()) {
          addJobLog(jobId, 'info', '测试已中止');
          return { success: false, results: stageResults, errorMessage: '测试已中止' };
        }

        addJobLog(jobId, 'info', `正在执行调整命令 [${adjCmd.name}]...`);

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
            addJobLog(jobId, 'info', `调整命令 [${adjCmd.name}] 配置不完整，跳过`);
            continue;
          }

          let replacedCommand = adjCmd.command;
          for (const paramName of paramNames) {
            const placeholder = `{{${paramName}}}`;
            replacedCommand = replacedCommand.replaceAll(placeholder, String(currentValues[paramName]));
          }

          addJobLog(jobId, 'info', `[${adjCmd.name}] 命令: ${replacedCommand.substring(0, 100)}...`);

          const adjResult = await withTimeout(adjSsh.execCommand(replacedCommand), 60000, `调整命令 [${adjCmd.name}] 执行`);

          if (isAborted()) {
            addJobLog(jobId, 'info', '测试已中止');
            return { success: false, results: stageResults, errorMessage: '测试已中止' };
          }

          if (adjResult.stdout) {
            addJobLog(jobId, 'stdout', `[${adjCmd.name}] 输出: ${adjResult.stdout.trim()}`);
          }
          if (adjResult.stderr) {
            addJobLog(jobId, 'stderr', `[${adjCmd.name}] 错误输出: ${adjResult.stderr.trim()}`);
          }
          if (adjResult.code !== 0) {
            throw new Error(`调整命令 [${adjCmd.name}] 执行失败，退出码: ${adjResult.code}`);
          }
          addJobLog(jobId, 'info', `调整命令 [${adjCmd.name}] 完成`);
        } catch (adjError) {
          if (isAborted()) {
            addJobLog(jobId, 'info', '测试已中止');
            return { success: false, results: stageResults, errorMessage: '测试已中止' };
          }
          const adjErrorMsg = adjError instanceof Error ? adjError.message : String(adjError);
          addJobLog(jobId, 'error', `调整命令 [${adjCmd.name}] 失败: ${adjErrorMsg}`);
          return { success: false, results: stageResults, errorMessage: adjErrorMsg };
        } finally {
          adjSsh.dispose();
        }
      }

      // ========== 启动日志监控 ==========
      await startLogMonitor(iteration, stage);

      // ========== 启动监控命令 ==========
      const activeMonitors = (monitorCommands || []).filter((c) => c.enabled);
      // 清理上一轮可能残留的监控连接（防止连接数累积导致新建连接挂起）
      cleanupMonitors();

      for (const cmd of activeMonitors) {
        // ===== 串口（BMC SOL）监控：独立分支，不走 SSH 轮询逻辑 =====
        if (cmd.serial) {
          if (!cmd.bmcConfig) {
            addJobLog(jobId, 'warning', `监控 [${cmd.name}] 串口模式需要 BMC 会话，已跳过`);
            continue;
          }
          const userTemplates = loadUserSerialTemplates();
          let monitor: SerialMonitor;
          let compiled: CompiledSerialTemplate;
          try {
            const snapshot = templateSnapshotOf(cmd.serial, userTemplates);
            if (!snapshot) throw new Error('未选择串口解析模板');
            compiled = compileTemplateSnapshot(snapshot);
            monitor = new SerialMonitor({
              jobId,
              commandId: cmd.id,
              commandName: cmd.name,
              config: cmd.serial,
              bmcConfig: cmd.bmcConfig,
              logDir: path.join(getLogBaseDir(stage), `iteration-${iteration}`),
              userTemplates,
              onLog: (level, message) => addJobLog(jobId, level === 'error' ? 'error' : level, `监控 [${cmd.name}] ${message}`),
            });
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            addJobLog(jobId, 'warning', `监控 [${cmd.name}]（串口模式）解析模板无效: ${errMsg}`);
            continue;
          }
          const state: MonitorState = {
            dataPoints: [],
            intervalId: null as unknown as ReturnType<typeof setInterval>,
            serialMonitor: monitor,
            serialCommandName: cmd.name,
            serialCompiled: compiled,
          };
          try {
            await monitor.start();
            monitorStates.set(cmd.id, state);
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            addJobLog(jobId, 'warning', `监控 [${cmd.name}]（串口模式）启动失败: ${errMsg}`);
            await monitor.stop().catch(() => { /* ignore */ });
          }
          continue;
        }

        let monitorSsh: NodeSSH | null = null;
        try {
          monitorSsh = new NodeSSH();
          if (cmd.target === 'host') {
            await withTimeout(monitorSsh.connect({
              host,
              port: port || 22,
              username,
              password,
              readyTimeout: 30000,
            }), 45000, `监控 [${cmd.name}] SSH 连接`);
          } else if (cmd.target === 'bmc' && cmd.bmcConfig) {
            await withTimeout(monitorSsh.connect({
              host: cmd.bmcConfig.host,
              port: cmd.bmcConfig.port || 22,
              username: cmd.bmcConfig.username,
              password: cmd.bmcConfig.password,
              readyTimeout: 30000,
            }), 45000, `监控 [${cmd.name}] SSH 连接`);
          } else {
            monitorSsh.dispose();
            monitorSsh = null;
            continue;
          }

          const isListMode = cmd.mode === 'list' && cmd.columns && cmd.columns.length > 0;
          const continuousStartCommand = cmd.continuous ? cmd.startCommand?.trim() : '';
          const isContinuous = !!continuousStartCommand;

          const state: {
            dataPoints: Array<{ timestamp: string; value: number; raw: string }>;
            columnDataPoints?: Array<Array<{ timestamp: string; value: number; raw: string }>>;
            intervalId: ReturnType<typeof setInterval>;
            ssh: NodeSSH;
            remotePid?: string | null;
          } = {
            dataPoints: [],
            intervalId: null as unknown as ReturnType<typeof setInterval>,
            ssh: monitorSsh!,
            remotePid: null,
          };

          if (isListMode) {
            state.columnDataPoints = cmd.columns!.map(() => []);
          }

          if (isContinuous && continuousStartCommand) {
            // ===== 持续模式：后台启动开始命令（nohup 使其脱离会话持续运行） =====
            try {
              const remotePidFile = `/tmp/blue_sky_monitor_${jobId}_${cmd.id}.pid`;
              // 启动命令可能含引号/分号/管道，需整体转义后再交给 bash -c
              const startCmd = buildContinuousStartCommand(remotePidFile, continuousStartCommand);
              const startResult = await withTimeout(monitorSsh!.execCommand(startCmd), 30000, `监控 [${cmd.name}] 启动命令`);
              if (startResult.stderr && startResult.code !== 0) {
                throw new Error(startResult.stderr);
              }
              const pidRead = await withTimeout(monitorSsh!.execCommand(`cat ${remotePidFile} 2>/dev/null`), 15000, `监控 [${cmd.name}] PID 读取`);
              state.remotePid = pidRead.stdout.trim() || null;
              addJobLog(jobId, 'info', `监控 [${cmd.name}]（持续模式）启动命令已后台运行${state.remotePid ? `（PID ${state.remotePid}）` : ''}`);
              monitorStates.set(cmd.id, state);
            } catch (err) {
              const errMsg = err instanceof Error ? err.message : String(err);
              addJobLog(jobId, 'warning', `监控 [${cmd.name}]（持续模式）启动命令失败: ${errMsg}`);
              try { monitorSsh!.dispose(); } catch { /* ignore */ }
            }
            continue;
          }

          const runMonitor = async () => {
            try {
              const result = await withTimeout(monitorSsh!.execCommand(cmd.command), 30000, `监控 [${cmd.name}] 采样`);
              const timestamp = new Date().toISOString();

              if (isListMode && state.columnDataPoints) {
                const { values, raw } = parseListOutput(result.stdout);
                for (let i = 0; i < state.columnDataPoints.length; i++) {
                  state.columnDataPoints[i].push({
                    timestamp,
                    value: values[i] ?? NaN,
                    raw,
                  });
                }
                // 只有在未屏蔽监控输出时才记录日志到终端
                if (!stage.suppressMonitorLogs) {
                  addJobLog(jobId, 'monitor_sample', `监控 [${cmd.name}] 采样: ${raw}`);
                }
              } else {
                const { value, raw } = parseNumericOutput(result.stdout);
                const point = {
                  timestamp,
                  value,
                  raw,
                };
                state.dataPoints.push(point);
                // 只有在未屏蔽监控输出时才记录日志到终端
                if (!stage.suppressMonitorLogs) {
                  addJobLog(jobId, 'monitor_sample', `监控 [${cmd.name}] 采样: ${raw}`);
                }
              }
            } catch {
              // 单个采样失败不影响主流程
            }
          };

          await runMonitor();
          state.intervalId = setInterval(runMonitor, cmd.interval * 1000);
          monitorStates.set(cmd.id, state);
        } catch (monitorErr) {
          const errMsg = monitorErr instanceof Error ? monitorErr.message : String(monitorErr);
          addJobLog(jobId, 'info', `监控命令 [${cmd.name}] 启动失败: ${errMsg}`);
          if (monitorSsh) {
            try { monitorSsh.dispose(); } catch { /* ignore */ }
            monitorSsh = null;
          }
        }
      }

      // ========== 执行主测试脚本 ==========
      let roundOutput = '';

      const paramEnvExports = paramNames.map((name) => `${name}=${shellQuote(currentValues[name])}`);
      const envExports = [
        `BLUE_SKY_POWER=${shellQuote(power.toString())}`,
        `BLUE_SKY_ITERATION=${shellQuote(iteration.toString())}`,
        // 目标测试主机信息（run.sh 可直接使用）
        `BLUE_SKY_HOST=${shellQuote(host)}`,
        `BLUE_SKY_PORT=${shellQuote(String(port ?? 22))}`,
        ...paramEnvExports,
        ...(envVars || []).map((e) => `${e.key}=${shellQuote(e.value)}`),
      ].map((e) => `export ${e}`).join(' && ');

      const positionalArgs = paramNames.map((name) => currentValues[name]).join(' ');

      const execEnv: Record<string, string> = {
        BLUE_SKY_POWER: power.toString(),
        BLUE_SKY_ITERATION: iteration.toString(),
        BLUE_SKY_HOST: host,
        BLUE_SKY_PORT: String(port ?? 22),
        ...Object.fromEntries(paramNames.map((name) => [name, String(currentValues[name])])),
        ...Object.fromEntries((envVars || []).map((e) => [e.key, e.value])),
      };

      if (isAborted()) {
        addJobLog(jobId, 'info', '测试已中止');
        return { success: false, results: stageResults, errorMessage: '测试已中止' };
      }

      // 主测试脚本不设固定时长超时：run.sh 用例可能运行 1 小时以上，
      // 固定超时会误杀正常执行中的长用例。卡死/失联兜底由心跳检测承担：
      // 心跳连续失败达到上限后 requestAbortJob → abortHandler 远程 kill run.sh
      const result = await Promise.race([
        ssh.exec(
          `${envExports} && cd ${scriptDir} && ./run.sh ${positionalArgs}`,
          [],
          {
            stream: 'both',
            cwd: scriptDir,
            execOptions: {
              env: execEnv as unknown as NodeJS.ProcessEnv,
            },
            onStdout: (chunk) => {
              if (isAborted()) {
                try { ssh.dispose(); } catch { /* ignore */ }
                return;
              }
              const chunkStr = chunk.toString();
              roundOutput += chunkStr;
              const lines = chunkStr.split('\n').filter((line: string) => line.trim());
              lines.forEach((line: string) => {
                addJobLog(jobId, 'stdout', line);
              });
            },
            onStderr: (chunk) => {
              if (isAborted()) {
                try { ssh.dispose(); } catch { /* ignore */ }
                return;
              }
              const chunkStr = chunk.toString();
              roundOutput += chunkStr;
              const lines = chunkStr.split('\n').filter((line: string) => line.trim());
              lines.forEach((line: string) => {
                addJobLog(jobId, 'stderr', line);
              });
            },
          }
        ),
        abortPromise,
      ]);

      const response = result as unknown as { code: number | null; stdout: string; stderr: string };
      const exitCode = response.code ?? 0;

      // ========== 停止监控命令并汇总 ==========
      const monitorResults: Record<string, {
        commandId: string;
        commandName: string;
        dataPoints: Array<{ timestamp: string; value: number; raw: string }>;
        averageValue: number;
      }> = {};

      for (const [cmdId, state] of monitorStates) {
        try { clearInterval(state.intervalId); } catch { /* ignore */ }
        const cmd = activeMonitors.find((c) => c.id === cmdId);
        if (!cmd) continue;

        const isContinuous = !!(cmd.continuous && cmd.startCommand && cmd.startCommand.trim());
        const isListMode = cmd.mode === 'list' && cmd.columns && cmd.columns.length > 0;

        // ===== 串口模式：停止采集并按指标生成多条序列 =====
        if (state.serialMonitor) {
          await state.serialMonitor.stop().catch(() => { /* ignore */ });
          const series = state.serialMonitor.results();
          for (const { metric, points } of series) {
            let filteredPoints = filterByPosition(points, cmd.skipFirst ?? 0, cmd.takeLast ?? 0, cmd.skipLast ?? 0);
            filteredPoints = filterByJumps(
              filteredPoints,
              cmd.jumpThreshold ?? 0,
              cmd.jumpThresholdType ?? 'percent',
              cmd.skipJumps ?? 0
            );
            const validValues = filteredPoints
              .filter((p) => !isNaN(p.value) && !(cmd.excludeZero && p.value === 0))
              .map((p) => p.value);
            const averageValue = validValues.length > 0 ? validValues.reduce((a, b) => a + b, 0) / validValues.length : 0;
            const key = `${cmd.id}__serial__${metric}`;
            const label = state.serialCompiled ? state.serialCompiled.label(metric) : metric;
            monitorResults[key] = {
              commandId: key,
              commandName: `${cmd.name} - ${label}`,
              dataPoints: filteredPoints,
              averageValue,
            };
          }
          if (series.length === 0) {
            // raw 模板只记录日志，不产采样点属正常
            if (state.serialCompiled?.meta.raw) {
              addJobLog(jobId, 'info', `监控 [${cmd.name}]（串口模式）原始日志模板仅记录日志，无采样点`);
            } else {
              addJobLog(jobId, 'warning', `监控 [${cmd.name}]（串口模式）本轮未采集到数据`);
            }
          } else {
            const total = series.reduce((a, s) => a + s.points.length, 0);
            addJobLog(jobId, 'info', `监控 [${cmd.name}]（串口模式）共 ${series.length} 个指标 / ${total} 个采样点`);
          }
          continue;
        }

        if (isContinuous && state.ssh) {
          const continuousSsh = state.ssh;
          // ===== 持续模式：先终止后台进程（确保 perf 等落盘），再执行结束命令解析采样点 =====
          await stopContinuousMonitorRemote(continuousSsh, state.remotePid, cmd.startCommand || '');
          // 稍等片刻让 perf record 等完成落盘
          await new Promise((r) => setTimeout(r, 1000));
          if (cmd.fetchCommand?.trim()) {
            try {
              const fetchResult = await withTimeout(continuousSsh.execCommand(cmd.fetchCommand), 60000, `监控 [${cmd.name}] 结束命令`);
              const { points, columnPoints, skippedLines } = parseContinuousOutput(fetchResult.stdout || '', isListMode ? 'list' : 'single');
              if (isListMode && state.columnDataPoints) {
                // 多值模式：把解析出的列数据填入 columnDataPoints
                for (let ci = 0; ci < state.columnDataPoints.length; ci++) {
                  state.columnDataPoints[ci] = columnPoints[ci] || [];
                }
              } else {
                state.dataPoints = points;
              }
              addJobLog(jobId, 'info', `监控 [${cmd.name}]（持续模式）结束命令解析 ${isListMode ? (columnPoints[0]?.length || 0) : points.length} 个采样点${skippedLines ? `（跳过 ${skippedLines} 行空行）` : ''}`);
            } catch (err) {
              const errMsg = err instanceof Error ? err.message : String(err);
              addJobLog(jobId, 'warning', `监控 [${cmd.name}]（持续模式）结束命令失败: ${errMsg}`);
            }
          }
        }

        try { state.ssh?.dispose(); } catch { /* ignore */ }

        if (isListMode && state.columnDataPoints) {
          // list 模式：为每个列生成独立的 monitorResult
          for (let i = 0; i < cmd.columns!.length; i++) {
            const colPoints = state.columnDataPoints[i];
            let filteredPoints = filterByPosition(colPoints, cmd.skipFirst ?? 0, cmd.takeLast ?? 0, cmd.skipLast ?? 0);
            filteredPoints = filterByJumps(
              filteredPoints,
              cmd.jumpThreshold ?? 0,
              cmd.jumpThresholdType ?? 'percent',
              cmd.skipJumps ?? 0
            );
            const validValues = filteredPoints
              .filter((p) => !isNaN(p.value) && !(cmd.excludeZero && p.value === 0))
              .map((p) => p.value);
            const averageValue = validValues.length > 0 ? validValues.reduce((a, b) => a + b, 0) / validValues.length : 0;
            const colKey = `${cmd.id}__col__${i}`;
            monitorResults[colKey] = {
              commandId: colKey,
              commandName: `${cmd.name} - ${cmd.columns![i]}`,
              dataPoints: colPoints,
              averageValue,
            };
          }
        } else {
          // single 模式：原有逻辑
          const dataPoints = state.dataPoints;
          let filteredPoints = filterByPosition(dataPoints, cmd.skipFirst ?? 0, cmd.takeLast ?? 0, cmd.skipLast ?? 0);
          filteredPoints = filterByJumps(
            filteredPoints,
            cmd.jumpThreshold ?? 0,
            cmd.jumpThresholdType ?? 'percent',
            cmd.skipJumps ?? 0
          );
          const validValues = filteredPoints
            .filter((p) => !isNaN(p.value) && !(cmd.excludeZero && p.value === 0))
            .map((p) => p.value);
          const averageValue = validValues.length > 0 ? validValues.reduce((a, b) => a + b, 0) / validValues.length : 0;
          monitorResults[cmdId] = {
            commandId: cmd.id,
            commandName: cmd.name,
            dataPoints,
            averageValue,
          };
        }
      }
      monitorStates.clear();

      // ========== 停止日志监控并打包 ==========
      const logArchivePath = await stopAndArchiveLogs(iteration, stage);

      // 解析 score（支持单分数与命名多分数）
      let score = 0;
      let scores: Record<string, number> | undefined;
      if (exitCode === 0) {
        const parsedScore = parseScoreFromOutput(roundOutput);
        score = parsedScore.score;
        if (Object.keys(parsedScore.scores).length > 0) {
          scores = parsedScore.scores;
        }
      }

      if (exitCode !== 0) {
        const resultItem: JobResult = {
          iteration,
          power,
          score: 0,
          status: 'error',
          iterationValues: currentValues,
          iterationLabel,
          message: `脚本退出码: ${exitCode}`,
          timestamp: new Date().toISOString(),
          logArchivePath,
          stageId: stage.id,
          stageName: stage.name,
        };
        await appendJobResult(jobId, resultItem);
        stageResults.push(resultItem);
        addJobLog(jobId, 'iteration_error', `阶段 [${stage.name}] 第 ${iteration} 轮测试失败: 脚本退出码 ${exitCode}`);
        // 迭代失败后立即保存，避免内存累积
        forceSaveJobs();
        continue;
      }

      const resultItem: JobResult = {
        iteration,
        power,
        score,
        ...(scores ? { scores } : {}),
        status: 'success',
        iterationValues: currentValues,
        iterationLabel,
        monitorResults,
        timestamp: new Date().toISOString(),
        logArchivePath,
        stageId: stage.id,
        stageName: stage.name,
      };
      await appendJobResult(jobId, resultItem);
      stageResults.push(resultItem);
      const scoreDetail = scores
        ? ` - Score: ${score}（${Object.entries(scores).map(([k, v]) => `${k}=${v}`).join('，')}）`
        : ` - Score: ${score}`;
      addJobLog(jobId, 'iteration_end', `阶段 [${stage.name}] 第 ${iteration} 轮测试完成${scoreDetail}`);

      // 迭代完成后执行 stop.sh 清理（如存在）
      try {
        const stopShPath = `${scriptDir}/stop.sh`;
        const checkResult = await withTimeout(ssh.execCommand(`test -f "${stopShPath}" && echo "exists" || echo "not_found"`), 30000, 'stop.sh 检查');
        if (checkResult.stdout.trim() === 'exists') {
          addJobLog(jobId, 'info', `执行 stop.sh 清理脚本...`);
          const stopResult = await withTimeout(ssh.execCommand(`chmod +x "${stopShPath}" && cd "${scriptDir}" && ./stop.sh`), 60000, 'stop.sh 执行');
          if (stopResult.stdout) {
            stopResult.stdout.split('\n').forEach(line => {
              if (line.trim()) addJobLog(jobId, 'info', `[stop.sh] ${line}`);
            });
          }
          if (stopResult.stderr) {
            stopResult.stderr.split('\n').forEach(line => {
              if (line.trim()) addJobLog(jobId, 'warning', `[stop.sh-错误] ${line}`);
            });
          }
          addJobLog(jobId, 'info', 'stop.sh 执行完成');
        }
      } catch (stopErr) {
        addJobLog(jobId, 'warning', `执行 stop.sh 失败: ${stopErr instanceof Error ? stopErr.message : String(stopErr)}`);
      }

      // 迭代成功后立即保存到磁盘，避免内存累积
      forceSaveJobs();
    }

    return { success: true, results: stageResults };
  };

  try {
    registerJobRunner(jobId, abortHandler);

    // 验证主机参数
    if (!host || !username || !password) {
      addJobLog(jobId, 'error', `缺少必要参数: host=${!!host}, username=${!!username}, password=${!!password}`);
      updateJob(jobId, { status: 'error', errorMessage: '缺少必要参数' });
      return;
    }

    // 连接 SSH
    addJobLog(jobId, 'info', `正在连接 ${host}:${port || 22}...`);
    await withTimeout(ssh.connect({
      host,
      port: port || 22,
      username,
      password,
      readyTimeout: 30000,
    }), 45000, 'SSH 连接');
    addJobLog(jobId, 'info', 'SSH连接成功');

    let finalErrorMessage: string | undefined;

    // 阶段列表在运行中可能被改配/追加：每个阶段开始前重新读取，
    // 已开始或已结束的阶段不再回看（其配置已生效或已固化）。
    const readStages = (): PipelineStage[] => {
      if (!isPipelineMode) return stages;
      const latest = getJob(jobId)?.config.stages;
      if (!latest || latest.length === 0) return stages;
      return latest.slice().sort((a, b) => a.order - b.order);
    };

    for (let stageIndex = startStageIndex; stageIndex < readStages().length; stageIndex++) {
      if (isAborted()) {
        updateJob(jobId, { status: 'aborted' });
        return;
      }

      const liveStages = readStages();
      const stage = liveStages[stageIndex];
      if (!stage) break;
      addJobLog(jobId, 'info', `开始执行阶段 [${stage.name}]（${stageIndex + 1}/${liveStages.length}）`);

      // 更新当前阶段索引（用最新配置，避免覆盖运行中写入的 stages）
      updateJob(jobId, {
        config: { ...(getJob(jobId)?.config || job.config), currentStageIndex: stageIndex },
      });

      // 初始化/更新阶段结果状态为 running（读最新，避免丢掉前面阶段的结果）
      const prevStageResults = getJob(jobId)?.stageResults || job.stageResults || {};
      updateJob(jobId, {
        stageResults: {
          ...prevStageResults,
          [stage.id]: {
            stageId: stage.id,
            stageName: stage.name,
            status: 'running' as const,
            results: prevStageResults[stage.id]?.results || [],
          },
        },
      });

      const resumeFromIter = stageIndex === startStageIndex ? resumeFromIteration : undefined;
      // 恢复时把该阶段已完成的结果传进去，避免覆盖丢失
      // 单阶段任务的结果可能带 stageId='default'，也可能没有 stageId，都归属当前阶段
      const existingStageResults = resumeFromIter
        ? (prevStageResults[stage.id]?.results
          || job.results.filter((r) =>
            isPipelineMode ? r.stageId === stage.id : (!r.stageId || r.stageId === stage.id)))
        : undefined;
      // 火眼阶段：不部署用例包、不执行 run.sh，交由火眼平台运行，蓝天只做监控采集
      let stageOutcome: { success: boolean; results: JobResult[]; errorMessage?: string };
      if (stage.packageMode === 'huoyan') {
        if (!stage.huoyan) {
          stageOutcome = {
            success: false,
            results: [],
            errorMessage: `阶段 [${stage.name}] 选择了火眼模式，但缺少火眼配置`,
          };
        } else {
          stageOutcome = await runHuoyanStage(jobId, stage.huoyan, stage, stageIndex);
        }
      } else {
        stageOutcome = await runStage(stage, resumeFromIter, existingStageResults);
      }

      // 若已中止，不覆盖阶段状态，由外层统一处理
      if (isAborted()) {
        break;
      }

      // 更新阶段结果（读最新，保留其他阶段结果）
      const currentStageResults = getJob(jobId)?.stageResults || job.stageResults || {};
      updateJob(jobId, {
        stageResults: {
          ...currentStageResults,
          [stage.id]: {
            stageId: stage.id,
            stageName: stage.name,
            status: stageOutcome.success ? ('completed' as const) : ('error' as const),
            results: stageOutcome.results,
            errorMessage: stageOutcome.errorMessage,
          },
        },
      });

      if (!stageOutcome.success) {
        finalErrorMessage = stageOutcome.errorMessage;
        addJobLog(jobId, 'error', `阶段 [${stage.name}] 执行失败: ${finalErrorMessage}`);
        break;
      }

      addJobLog(jobId, 'info', `阶段 [${stage.name}] 执行完成`);

      // 阶段结束后清理监控和日志监控
      cleanupMonitors();
      cleanupLogMonitor();

      // 更新当前阶段索引为下一阶段（下一阶段可能已被追加）
      const nextStages = readStages();
      if (stageIndex < nextStages.length - 1) {
        updateJob(jobId, {
          config: { ...(getJob(jobId)?.config || job.config), currentStageIndex: stageIndex + 1 },
        });
      }
    }

    if (isAborted()) {
      updateJob(jobId, { status: 'aborted' });
      return;
    }

    if (finalErrorMessage) {
      updateJob(jobId, { status: 'error', errorMessage: finalErrorMessage });
      return;
    }

    addJobLog(jobId, 'complete', '所有测试完成');
    updateJob(jobId, { status: 'completed' });
  } catch (error) {
    if (isAborted() || (error instanceof Error && error.message === 'ABORTED_BY_USER')) {
      addJobLog(jobId, 'info', '测试已中止');
      updateJob(jobId, { status: 'aborted' });
      return;
    }
    const errorMessage = error instanceof Error ? error.message : String(error);
    addJobLog(jobId, 'error', errorMessage);
    updateJob(jobId, { status: 'error', errorMessage });
  } finally {
    unregisterJobRunner(jobId);
    cleanupHeartbeat();
    cleanupMonitors();
    cleanupLogMonitor();
    ssh.dispose();
    // 任务结束（完成/出错/中止）后启动同主机队列中的下一个任务
    notifyHostQueue(jobId);
  }
}
