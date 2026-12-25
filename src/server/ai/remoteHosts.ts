/** 远程分析主机：SSH 执行 / 上传 / 拉取
 *
 * 蓝天数据分析 Agent 的 shell 工具默认被沙箱限制在工作区内，无法直接操作分析机。
 * 真实的芯片/内核根因排查需要在「分析机」上写复现代码、编译、跑 perf；在「vmcore 机」
 * 上只读地读 crash / vmlinux / dmesg。这里提供一个受控的远程执行层：
 *
 * - 主机清单来自 `.data/remote-hosts.json`（凭据不入库，.data 已 gitignore）；
 * - 只读主机（readOnly=true）拒绝任何写操作（remotePut / 只读白名单外的 remoteExec）；
 * - 命令/上传/下载都有超时与输出长度上限，避免撑爆内存或挂死。
 *
 * 依赖 node-ssh（已在依赖中，bmc 模块同款）。
 */
import fs from 'fs';
import path from 'path';

export interface RemoteHostConfig {
  label?: string;
  host: string;
  port?: number;
  username: string;
  password?: string;
  /** 默认工作目录；相对路径的命令会先 cd 到这里 */
  workdir?: string;
  /** 只读主机：禁止写类操作 */
  readOnly?: boolean;
}

export interface RemoteHostsFile {
  hosts: Record<string, RemoteHostConfig>;
}

const DATA_DIR = path.join(process.cwd(), '.data');
const HOSTS_FILE = path.join(DATA_DIR, 'remote-hosts.json');

/** 每次调用重新读文件：运维改主机清单无需重启服务 */
export function loadRemoteHosts(): Record<string, RemoteHostConfig> {
  try {
    if (!fs.existsSync(HOSTS_FILE)) return {};
    const raw = JSON.parse(fs.readFileSync(HOSTS_FILE, 'utf-8')) as RemoteHostsFile;
    const hosts = raw?.hosts && typeof raw.hosts === 'object' ? raw.hosts : {};
    const out: Record<string, RemoteHostConfig> = {};
    for (const [id, cfg] of Object.entries(hosts)) {
      if (!cfg || typeof cfg !== 'object') continue;
      if (!cfg.host || !cfg.username) continue;
      out[id] = {
        label: cfg.label,
        host: String(cfg.host),
        port: typeof cfg.port === 'number' ? cfg.port : 22,
        username: String(cfg.username),
        password: cfg.password,
        workdir: cfg.workdir,
        readOnly: cfg.readOnly === true,
      };
    }
    return out;
  } catch {
    return {};
  }
}

export function getRemoteHost(id: string): RemoteHostConfig | null {
  const hosts = loadRemoteHosts();
  return hosts[id] || null;
}

/** 主机清单的「可展示」摘要（不含密码） */
export function listRemoteHostSummaries(): Array<{
  id: string;
  label?: string;
  host: string;
  port: number;
  username: string;
  workdir?: string;
  readOnly: boolean;
}> {
  return Object.entries(loadRemoteHosts()).map(([id, c]) => ({
    id,
    label: c.label,
    host: c.host,
    port: c.port ?? 22,
    username: c.username,
    workdir: c.workdir,
    readOnly: c.readOnly === true,
  }));
}

const MAX_OUTPUT_CHARS = 60_000;
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 1_800_000;

/** 解析命令首个「真实」命令词（跳过前置的 env/赋值等），用于只读校验 */
function firstCommandWord(command: string): string {
  const trimmed = command.trim();
  // 取第一个非赋值、非环境前缀的词
  const parts = trimmed.split(/\s+/);
  for (const p of parts) {
    if (!p) continue;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(p)) continue; // VAR=val
    return p.replace(/^['"]|['"]$/g, '');
  }
  return '';
}

/** 只读主机写操作防护：命令链任意一段含写类命令或重定向写即拒绝 */
export function isReadOnlyViolation(command: string): { violate: boolean; reason?: string } {
  const cmd = String(command || '');
  // 重定向写 / tee / dd / rm / mv / cp / mkdir / touch / truncate / chmod / chown / ln
  // 注意：`>=` / `>>=` 是 awk/perl 比较符（如 awk '$3 >= 10'），不是输出重定向，
  // 必须排除，否则只读机上的 awk 分析会被误杀（实测蓝天分析 dmesg 时踩过）。
  if (/(^|[^0-9])>>?[^>&=]/.test(cmd) && !/2>&1|1>&2|&>/.test(cmd.replace(/>>?[^>&=]/g, ''))) {
    // 含输出重定向（> 或 >>，且后面不是 = ）到非 /dev/null、非 fd 复制
    const redir = cmd.match(/>>?(?!=)\s*([^\s;|&=]+)/g) || [];
    for (const r of redir) {
      const target = r.replace(/^>>?\s*/, '');
      if (/^\/dev\/null$/.test(target)) continue;
      if (/^&\d+$/.test(target)) continue;
      return { violate: true, reason: `只读主机禁止输出重定向写：${r}` };
    }
  }
  // 按命令分隔符拆段，只检查每段的「命令词」位置（段首，跳过 VAR=val 前缀），
  // 避免把 `du -sh` 的 `-sh` 之类的 flag 误判成 sh 命令。
  const WRITE_CMDS = new Set([
    'rm', 'mv', 'cp', 'mkdir', 'rmdir', 'touch', 'truncate', 'chmod', 'chown', 'chgrp',
    'ln', 'dd', 'tee', 'mkfs', 'mount', 'umount', 'shred', 'install', 'rsync', 'scp', 'sftp',
    'wget', 'curl', 'git', 'make', 'gcc', 'cc', 'g++', 'python', 'python3', 'perl', 'bash',
    'sh', 'zsh', 'node', 'npm', 'pnpm', 'yarn', 'pip', 'pip3', 'kill', 'pkill', 'killall',
    'systemctl', 'reboot', 'shutdown', 'service', 'crontab', 'useradd', 'passwd', 'su', 'sudo',
  ]);
  const segments = cmd.split(/;|&&|\|\||\|/);
  for (const seg of segments) {
    const w = firstCommandWord(seg);
    if (w && WRITE_CMDS.has(w)) return { violate: true, reason: `只读主机禁止执行写/执行类命令：${w}` };
  }
  return { violate: false };
}

/** 拼接 cd 前缀：命令先进入 workdir（若配置） */
function withWorkdir(command: string, cfg: RemoteHostConfig): string {
  if (cfg.workdir) return `cd ${JSON.stringify(cfg.workdir)} 2>/dev/null; ${command}`;
  return command;
}

export interface RemoteExecResult {
  ok: boolean;
  host: string;
  exitCode?: number;
  stdout: string;
  stderr: string;
  truncated?: boolean;
  error?: string;
}

/** 在远程主机执行命令 */
export async function remoteExec(
  hostId: string,
  command: string,
  opts?: { timeoutMs?: number; cwd?: string },
): Promise<RemoteExecResult> {
  const cfg = getRemoteHost(hostId);
  if (!cfg) return { ok: false, host: hostId, stdout: '', stderr: '', error: `未知主机：${hostId}` };
  const cmd = String(command || '').trim();
  if (!cmd) return { ok: false, host: hostId, stdout: '', stderr: '', error: '缺少 command' };

  if (cfg.readOnly) {
    const v = isReadOnlyViolation(cmd);
    if (v.violate) return { ok: false, host: hostId, stdout: '', stderr: '', error: `只读主机拒绝：${v.reason}` };
  }

  const timeoutMs = Math.min(Math.max(2000, Math.floor(opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS)), MAX_TIMEOUT_MS);
  const workdir = opts?.cwd ? { ...cfg, workdir: opts.cwd } : cfg;

  const { NodeSSH } = await import('node-ssh');
  const ssh = new NodeSSH();
  try {
    await ssh.connect({
      host: cfg.host,
      port: cfg.port ?? 22,
      username: cfg.username,
      password: cfg.password,
      readyTimeout: Math.min(timeoutMs, 30_000),
    });
    // 关键：execCommand 本身没有超时——远程命令自己 hang（死循环/等锁/网络半断）时
    // 会永远不返回，timeoutMs 只对建连生效就形同虚设（实测卡 25 分钟不返回，拖死整轮研究）。
    // 这里用 Promise.race 兜超时：到点就 dispose 连接、返回超时错误，让研究能继续往下走。
    let timedOut = false;
    const execPromise = ssh.execCommand(withWorkdir(cmd, workdir), {
      execOptions: { pty: false },
    }).then((r) => r);
    const timeoutPromise = new Promise<never>((_, reject) => {
      const t = setTimeout(() => {
        timedOut = true;
        try { ssh.dispose(); } catch { /* ignore */ }
        reject(new Error(`远程命令超时（>${Math.round(timeoutMs / 1000)}s），已断开`));
      }, timeoutMs);
      if (typeof (t as unknown as { unref?: () => void }).unref === 'function') (t as unknown as { unref: () => void }).unref();
    });
    let res: { stdout: string; stderr: string; code: number | null };
    try {
      res = await Promise.race([execPromise, timeoutPromise]);
    } catch (raceErr) {
      if (timedOut) {
        return {
          ok: false, host: hostId, stdout: '', stderr: '',
          error: `远程命令超时（>${Math.round(timeoutMs / 1000)}s），已断开（命令可能 hang 或主机负载过高）`,
        };
      }
      throw raceErr;
    }
    ssh.dispose();
    let stdout = res.stdout || '';
    let stderr = res.stderr || '';
    let truncated = false;
    if (stdout.length > MAX_OUTPUT_CHARS) {
      stdout = stdout.slice(0, MAX_OUTPUT_CHARS) + '\n…（输出过长，已截断）';
      truncated = true;
    }
    if (stderr.length > MAX_OUTPUT_CHARS) {
      stderr = stderr.slice(0, MAX_OUTPUT_CHARS) + '\n…（stderr 过长，已截断）';
      truncated = true;
    }
    return { ok: res.code === 0 || res.code === null, host: hostId, exitCode: res.code ?? undefined, stdout, stderr, truncated };
  } catch (err) {
    try { ssh.dispose(); } catch { /* ignore */ }
    return { ok: false, host: hostId, stdout: '', stderr: '', error: err instanceof Error ? err.message : '远程执行失败' };
  }
}

/** 上传文件内容到远程主机（写操作，只读主机拒绝） */
export async function remotePut(
  hostId: string,
  remotePath: string,
  content: string,
): Promise<{ ok: boolean; host: string; path?: string; bytes?: number; error?: string }> {
  const cfg = getRemoteHost(hostId);
  if (!cfg) return { ok: false, host: hostId, error: `未知主机：${hostId}` };
  if (cfg.readOnly) return { ok: false, host: hostId, error: '只读主机禁止写文件' };
  const rp = String(remotePath || '').trim();
  if (!rp) return { ok: false, host: hostId, error: '缺少 remotePath' };
  const data = String(content ?? '');

  const { NodeSSH } = await import('node-ssh');
  const ssh = new NodeSSH();
  try {
    await ssh.connect({
      host: cfg.host,
      port: cfg.port ?? 22,
      username: cfg.username,
      password: cfg.password,
      readyTimeout: 30_000,
    });
    // 确保父目录存在（用 sftp 写临时文件再放置，避免 shell 转义问题）
    const dir = path.posix.dirname(rp);
    await ssh.execCommand(`mkdir -p ${JSON.stringify(dir)}`, { execOptions: { pty: false } });
    const sftp = await ssh.requestSFTP();
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      // SFTP 写在网络半断时可能永不 close，加 60s 兜底超时
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { sftp.end(); } catch { /* ignore */ }
        reject(new Error('远程写入超时（>60s）'));
      }, 60_000);
      if (typeof (timer as unknown as { unref?: () => void }).unref === 'function') (timer as unknown as { unref: () => void }).unref();
      const stream = sftp.createWriteStream(rp);
      stream.on('error', (e: Error) => { if (settled) return; settled = true; clearTimeout(timer); reject(e); });
      stream.on('close', () => { if (settled) return; settled = true; clearTimeout(timer); resolve(); });
      stream.end(data, 'utf8');
    });
    ssh.dispose();
    return { ok: true, host: hostId, path: rp, bytes: Buffer.byteLength(data, 'utf8') };
  } catch (err) {
    try { ssh.dispose(); } catch { /* ignore */ }
    return { ok: false, host: hostId, error: err instanceof Error ? err.message : '上传失败' };
  }
}

/** 从远程主机读取文件内容（只读，任何主机允许） */
export async function remoteGet(
  hostId: string,
  remotePath: string,
  opts?: { maxBytes?: number },
): Promise<{ ok: boolean; host: string; path?: string; content?: string; bytes?: number; truncated?: boolean; error?: string }> {
  const cfg = getRemoteHost(hostId);
  if (!cfg) return { ok: false, host: hostId, error: `未知主机：${hostId}` };
  const rp = String(remotePath || '').trim();
  if (!rp) return { ok: false, host: hostId, error: '缺少 remotePath' };
  const maxBytes = Math.min(Math.max(1024, opts?.maxBytes ?? 1_000_000), 8_000_000);

  const { NodeSSH } = await import('node-ssh');
  const ssh = new NodeSSH();
  try {
    await ssh.connect({
      host: cfg.host,
      port: cfg.port ?? 22,
      username: cfg.username,
      password: cfg.password,
      readyTimeout: 30_000,
    });
    // 先取大小，超过上限用 head -c 截断读
    const sizeRes = await ssh.execCommand(`stat -c %s ${JSON.stringify(rp)} 2>/dev/null || echo -1`, { execOptions: { pty: false } });
    const size = Number((sizeRes.stdout || '').trim());
    let content: string;
    let truncated = false;
    if (Number.isFinite(size) && size > maxBytes) {
      const head = await ssh.execCommand(`head -c ${maxBytes} ${JSON.stringify(rp)}`, { execOptions: { pty: false } });
      content = head.stdout || '';
      truncated = true;
    } else {
      const sftp = await ssh.requestSFTP();
      content = await new Promise<string>((resolve, reject) => {
        let buf = Buffer.alloc(0);
        let settled = false;
        // SFTP 读大文件/网络半断时可能永不 close，加 60s 兜底超时
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          try { sftp.end(); } catch { /* ignore */ }
          reject(new Error('远程读取超时（>60s）'));
        }, 60_000);
        if (typeof (timer as unknown as { unref?: () => void }).unref === 'function') (timer as unknown as { unref: () => void }).unref();
        const rs = sftp.createReadStream(rp);
        rs.on('data', (chunk: Buffer) => { buf = Buffer.concat([buf, chunk]); });
        rs.on('error', (e: Error) => { if (settled) return; settled = true; clearTimeout(timer); reject(e); });
        rs.on('close', () => { if (settled) return; settled = true; clearTimeout(timer); resolve(buf.toString('utf8')); });
      });
    }
    ssh.dispose();
    return { ok: true, host: hostId, path: rp, content, bytes: Number.isFinite(size) ? size : undefined, truncated };
  } catch (err) {
    try { ssh.dispose(); } catch { /* ignore */ }
    return { ok: false, host: hostId, error: err instanceof Error ? err.message : '读取失败' };
  }
}
