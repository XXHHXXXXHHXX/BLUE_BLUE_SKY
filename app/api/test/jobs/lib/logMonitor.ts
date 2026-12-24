/** 日志监控采集器 - 供本地 run.sh 迭代与火眼模式迭代复用
 *
 * 与 jobRunner 原内联实现保持一致：
 *  - 间隔模式：按设定间隔执行采样命令，每次采样落一个日志文件
 *  - 持续模式：迭代前后台启动开始命令（nohup 脱离会话），迭代结束后先终止进程
 *    （SIGINT 优先，超时兜底 SIGKILL），再执行获取命令落盘
 *  - 迭代结束后把目录打包成 zip（JSZip 纯 JS 实现）
 */
import fs from 'fs';
import path from 'path';
import JSZip from 'jszip';
import { NodeSSH } from 'node-ssh';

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

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function buildContinuousStartCommand(pidFile: string, startCommand: string): string {
  const trimmed = startCommand.trim();
  const isSimpleCommand = !/[;|&()<>\n]/.test(trimmed);
  const inner = isSimpleCommand
    ? `echo $$ > ${pidFile}; exec ${trimmed}`
    : `echo $$ > ${pidFile}; ${trimmed}`;
  return `nohup bash -c ${shellQuote(inner)} > /dev/null 2>&1 &`;
}

export interface LogMonitorConfig {
  enabled: boolean;
  command: string;
  interval: number;
  target: 'host' | 'bmc';
  bmcConfig?: { host: string; port: number; username: string; password: string };
  mode?: 'interval' | 'continuous';
  startCommand?: string;
  fetchCommand?: string;
}

export interface LogMonitorOptions {
  jobId: string;
  host: string;
  port: number;
  username: string;
  password: string;
  /** 本轮日志基础目录（迭代子目录会在其下创建） */
  baseDir: string;
  onLog: (type: string, message: string) => void;
}

export class LogMonitor {
  private ssh: NodeSSH | null = null;
  private intervalId: ReturnType<typeof setInterval> | null = null;
  private localDir = '';
  private startPid: string | null = null;

  constructor(private readonly options: LogMonitorOptions) {}

  /** 切换本轮日志基础目录（本地 run.sh 迭代按阶段区分目录） */
  configureBaseDir(baseDir: string): void {
    this.options.baseDir = baseDir;
  }

  private log(type: string, message: string) {
    this.options.onLog(type, message);
  }

  cleanup(): void {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    if (this.ssh) {
      try { this.ssh.dispose(); } catch { /* ignore */ }
      this.ssh = null;
    }
    this.startPid = null;
  }

  /** 终止持续模式远程后台进程（SIGINT 优先，超时兜底 SIGKILL） */
  async stopContinuousRemote(logConfig: LogMonitorConfig): Promise<void> {
    if (!this.ssh) return;
    const buildPidTarget = () => {
      if (this.startPid) return this.startPid;
      const pattern = (logConfig.startCommand || '').split(/\s+/)[0];
      return pattern ? `$(pgrep -f "${pattern}" | head -1)` : '';
    };
    const pidTarget = buildPidTarget();
    if (!pidTarget) return;
    try {
      const termCmd = `kill -INT ${pidTarget} 2>/dev/null; pkill -INT -P ${pidTarget} 2>/dev/null; echo done`;
      await withTimeout(this.ssh.execCommand(termCmd), 20000, '日志监控终止进程');
      for (let i = 0; i < 5; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        const alive = await withTimeout(this.ssh.execCommand(`kill -0 ${pidTarget} 2>/dev/null && echo alive || echo dead`), 15000, '日志监控进程存活检查');
        if (alive.stdout.trim() !== 'alive') return;
      }
      await withTimeout(this.ssh.execCommand(`kill -9 ${pidTarget} 2>/dev/null; pkill -9 -P ${pidTarget} 2>/dev/null; echo done`), 20000, '日志监控终止进程');
      this.log('warning', '日志监控（持续模式）进程未在超时内退出，已强制终止');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log('warning', `日志监控（持续模式）终止进程失败: ${msg}`);
    }
  }

  async start(iteration: number, logConfig: LogMonitorConfig | undefined): Promise<void> {
    const isContinuous = (logConfig?.mode || 'interval') === 'continuous';
    if (!logConfig || !logConfig.enabled) return;
    const requiredCmd = isContinuous ? logConfig.startCommand : logConfig.command;
    if (!requiredCmd || !requiredCmd.trim()) return;

    const { jobId, host, port, username, password } = this.options;
    this.localDir = '';
    this.startPid = null;
    this.ssh = new NodeSSH();
    try {
      if (logConfig.target === 'host') {
        await withTimeout(this.ssh.connect({
          host, port: port || 22, username, password, readyTimeout: 30000,
        }), 45000, '日志监控 SSH 连接');
      } else if (logConfig.target === 'bmc' && logConfig.bmcConfig) {
        await withTimeout(this.ssh.connect({
          host: logConfig.bmcConfig.host,
          port: logConfig.bmcConfig.port || 22,
          username: logConfig.bmcConfig.username,
          password: logConfig.bmcConfig.password,
          readyTimeout: 30000,
        }), 45000, '日志监控 SSH 连接');
      } else {
        this.ssh.dispose();
        this.ssh = null;
        return;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log('warning', `日志监控 SSH 连接失败: ${msg}`);
      try { this.ssh?.dispose(); } catch { /* ignore */ }
      this.ssh = null;
      return;
    }

    this.localDir = path.join(this.options.baseDir, `iteration-${iteration}`);
    try {
      fs.mkdirSync(this.localDir, { recursive: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log('warning', `日志监控创建本地目录失败: ${msg}`);
      this.cleanup();
      return;
    }

    const startCommand = isContinuous ? logConfig.startCommand : undefined;
    if (isContinuous && startCommand && startCommand.trim()) {
      try {
        const remotePidFile = `/tmp/blue_sky_logmon_${jobId}_${iteration}.pid`;
        const startCmd = buildContinuousStartCommand(remotePidFile, startCommand);
        const startResult = await withTimeout(this.ssh!.execCommand(startCmd), 30000, '日志监控启动命令');
        if (startResult.stderr && startResult.code !== 0) {
          throw new Error(startResult.stderr);
        }
        const pidRead = await withTimeout(this.ssh!.execCommand(`cat ${remotePidFile} 2>/dev/null`), 15000, '日志监控 PID 读取');
        this.startPid = pidRead.stdout.trim() || null;
        this.log('info', `日志监控（持续模式）启动命令已后台运行${this.startPid ? `（PID ${this.startPid}）` : ''}，本地目录: ${this.localDir}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.log('warning', `日志监控（持续模式）启动命令执行失败: ${msg}`);
        this.cleanup();
      }
      return;
    }

    const runLogCommand = async () => {
      try {
        const result = await withTimeout(this.ssh!.execCommand(logConfig.command), 30000, '日志监控采样');
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        const filename = `${timestamp}.log`;
        const content = (result.stdout || '') + (result.stderr ? `\n[stderr]\n${result.stderr}` : '');
        fs.writeFileSync(path.join(this.localDir, filename), content, 'utf-8');
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.log('warning', `日志监控采样异常: ${msg}`);
      }
    };

    await runLogCommand();
    this.intervalId = setInterval(runLogCommand, logConfig.interval * 1000);
    this.log('info', `日志监控已启动，间隔 ${logConfig.interval} 秒，本地目录: ${this.localDir}`);
  }

  /** 停止日志监控并打包，返回压缩包路径 */
  async stopAndArchive(iteration: number, logConfig: LogMonitorConfig | undefined): Promise<string | undefined> {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }

    const isContinuous = (logConfig?.mode || 'interval') === 'continuous';
    const archiveDir = logConfig?.enabled && this.localDir
      ? this.localDir
      : path.join(this.options.baseDir, `iteration-${iteration}`);

    try {
      if (logConfig?.enabled && this.localDir && isContinuous && this.ssh) {
        await this.stopContinuousRemote(logConfig);
        await new Promise((r) => setTimeout(r, 1000));

        if (logConfig.fetchCommand?.trim()) {
          try {
            const fetchResult = await withTimeout(this.ssh.execCommand(logConfig.fetchCommand), 60000, '日志监控获取命令');
            const content = (fetchResult.stdout || '') + (fetchResult.stderr ? `\n[stderr]\n${fetchResult.stderr}` : '');
            fs.writeFileSync(path.join(archiveDir, 'continuous-result.log'), content, 'utf-8');
            this.log('info', `日志监控（持续模式）获取结果已保存（${content.length} 字节）`);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.log('warning', `日志监控（持续模式）获取命令失败: ${msg}`);
          }
        }
      }

      if (this.ssh) {
        try { this.ssh.dispose(); } catch { /* ignore */ }
        this.ssh = null;
      }

      if (!fs.existsSync(archiveDir)) {
        if (logConfig?.enabled) {
          this.log('warning', `日志本地目录不存在，跳过打包: ${archiveDir}`);
        }
        return undefined;
      }
      const files = fs.readdirSync(archiveDir);
      if (files.length === 0) {
        this.log('warning', `日志本地目录为空，跳过打包: ${archiveDir}`);
        fs.rmSync(archiveDir, { recursive: true, force: true });
        return undefined;
      }

      fs.mkdirSync(this.options.baseDir, { recursive: true });
      const localPath = path.join(this.options.baseDir, `iteration-${iteration}.zip`);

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

      fs.rmSync(archiveDir, { recursive: true, force: true });

      this.log('info', `第 ${iteration} 轮日志已打包: iteration-${iteration}.zip（含 ${files.length} 个文件）`);
      return localPath;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log('warning', `日志打包失败: ${msg}`);
      return undefined;
    } finally {
      this.cleanup();
    }
  }
}
