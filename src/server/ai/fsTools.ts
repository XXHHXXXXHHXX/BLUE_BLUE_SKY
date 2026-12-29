/** 基础文件与 Shell 工具（对标 OpenHands / SWE-agent 的通用能力）
 *
 * 提供 Agent 最基础的一组「读代码、写代码、跑命令」能力：
 * - 文件：列目录、读、写、精确替换编辑、按内容搜索、按名称查找、删除、移动
 * - 命令：执行 shell（cwd 固定在工作区内）
 *
 * 安全约束（这是与开源项目最大的差别：本系统跑在共享服务器上）：
 * - 所有路径都被解析到沙箱根目录内，`..` 越界与绝对路径越界一律拒绝
 * - 沙箱根默认 `<项目>/.data/ai-workspace`，可用 AI_WORKSPACE_ROOT 覆盖
 * - 单文件读写上限、搜索结果上限、命令超时与输出上限，防止撑爆内存/挂死
 */
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { getRequestWorkspaceRoot } from './workspaceContext';
import { breakAllHardlinks, writeFileCoW } from '../storage/workspaceCow';

/** 沙箱根目录：优先用请求级作用域（按会话隔离），否则退回全局默认 */
export function getWorkspaceRoot(): string {
  const scoped = getRequestWorkspaceRoot();
  if (scoped) {
    if (!fs.existsSync(scoped)) {
      fs.mkdirSync(scoped, { recursive: true });
    }
    return scoped;
  }
  const configured = process.env.AI_WORKSPACE_ROOT?.trim();
  const root = configured
    ? path.resolve(configured)
    : path.join(process.cwd(), '.data', 'ai-workspace');
  if (!fs.existsSync(root)) {
    fs.mkdirSync(root, { recursive: true });
  }
  return root;
}

/** 把相对路径解析到沙箱内；越界返回 null */
export function resolveSafePath(relativePath: string): string | null {
  // 必须先把 root 规范化再做前缀比较：getWorkspaceRoot 可能返回含正斜杠的路径
  // （AI_WORKSPACE_ROOT 手写 / 调用方拼接），而 path.resolve 会统一成本机分隔符，
  // 直接用原始字符串比较会把所有路径都判成越界（分析页文件工具全部失效）。
  const root = path.resolve(getWorkspaceRoot());
  const raw = String(relativePath ?? '').replace(/\\/g, '/').trim();
  if (raw.includes('\0')) return null;
  // 绝对路径一律按相对沙箱根处理，避免直接访问系统路径
  const withoutLeading = raw.replace(/^\/+/, '');
  const resolved = path.resolve(root, withoutLeading || '.');
  const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep;
  if (resolved !== root && !resolved.startsWith(rootWithSep)) return null;
  return resolved;
}

/** 相对沙箱根的展示路径 */
function toRel(absPath: string): string {
  const root = getWorkspaceRoot();
  const rel = path.relative(root, absPath).replace(/\\/g, '/');
  return rel || '.';
}

export const MAX_READ_BYTES = 1024 * 1024; // 单文件读取上限 1MB
export const MAX_WRITE_BYTES = 4 * 1024 * 1024; // 单文件写入上限 4MB
export const MAX_SEARCH_RESULTS = 200;
export const MAX_LIST_ENTRIES = 500;
export const DEFAULT_SHELL_TIMEOUT_MS = 30_000;
export const MAX_SHELL_TIMEOUT_MS = 300_000;
export const MAX_SHELL_OUTPUT_CHARS = 20_000;

/** 二进制判定：前 8KB 含 NUL 视为二进制 */
function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export interface DirEntry {
  name: string;
  path: string;
  type: 'file' | 'dir';
  size?: number;
}

/** 列出目录内容 */
export function listDirectory(dirPath: string): { path: string; entries: DirEntry[]; truncated: boolean } | { error: string } {
  const abs = resolveSafePath(dirPath || '.');
  if (!abs) return { error: '路径越界：只能访问工作区内的路径' };
  if (!fs.existsSync(abs)) return { error: `目录不存在: ${dirPath || '.'}` };
  const stat = fs.statSync(abs);
  if (!stat.isDirectory()) return { error: `不是目录: ${dirPath}` };

  const names = fs.readdirSync(abs, { withFileTypes: true });
  const entries: DirEntry[] = [];
  for (const dirent of names) {
    if (entries.length >= MAX_LIST_ENTRIES) break;
    const full = path.join(abs, dirent.name);
    let size: number | undefined;
    try {
      if (dirent.isFile()) size = fs.statSync(full).size;
    } catch {
      size = undefined;
    }
    entries.push({
      name: dirent.name,
      path: toRel(full),
      type: dirent.isDirectory() ? 'dir' : 'file',
      size,
    });
  }
  entries.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return { path: toRel(abs), entries, truncated: names.length > MAX_LIST_ENTRIES };
}

/** 读取文本文件（支持按行范围） */
export function readFile(
  filePath: string,
  startLine?: number,
  endLine?: number,
): Record<string, unknown> {
  const abs = resolveSafePath(filePath);
  if (!abs) return { error: '路径越界：只能访问工作区内的路径' };
  if (!fs.existsSync(abs)) return { error: `文件不存在: ${filePath}` };
  const stat = fs.statSync(abs);
  if (stat.isDirectory()) return { error: `这是目录，请用 listDirectory: ${filePath}` };
  if (stat.size > MAX_READ_BYTES) {
    return { error: `文件过大（${stat.size} 字节），超过读取上限 ${MAX_READ_BYTES}` };
  }
  const buf = fs.readFileSync(abs);
  if (looksBinary(buf)) {
    return { error: '疑似二进制文件，不支持文本读取', path: toRel(abs), size: stat.size };
  }
  const content = buf.toString('utf-8');
  const allLines = content.split('\n');
  const totalLines = allLines.length;

  const from = Math.max(1, Math.floor(startLine ?? 1));
  const to = Math.min(totalLines, Math.floor(endLine ?? totalLines));
  const sliced = allLines.slice(from - 1, to);
  // 带行号返回，便于模型做精确编辑
  const numbered = sliced.map((line, idx) => `${from + idx}: ${line}`).join('\n');

  return {
    path: toRel(abs),
    size: stat.size,
    totalLines,
    startLine: from,
    endLine: to,
    content: numbered,
    truncated: from > 1 || to < totalLines,
  };
}

/** 写入文件（覆盖）；自动创建父目录 */
export function writeFile(filePath: string, content: string): Record<string, unknown> {
  const abs = resolveSafePath(filePath);
  if (!abs) return { error: '路径越界：只能访问工作区内的路径' };
  const text = typeof content === 'string' ? content : '';
  const bytes = Buffer.byteLength(text, 'utf-8');
  if (bytes > MAX_WRITE_BYTES) {
    return { error: `内容过大（${bytes} 字节），超过写入上限 ${MAX_WRITE_BYTES}` };
  }
  if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
    return { error: `目标是目录，无法写入: ${filePath}` };
  }
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const existed = fs.existsSync(abs);
  // 写时拷贝：分支间硬链接共享的报告文件必须先断链，否则会改穿父/兄弟节点
  writeFileCoW(abs, text, 'utf-8');
  return { path: toRel(abs), bytes, created: !existed, message: existed ? '文件已覆盖' : '文件已创建' };
}

/** 精确替换编辑：oldText 必须唯一命中，否则拒绝（避免误改） */
export function editFile(
  filePath: string,
  oldText: string,
  newText: string,
  replaceAll = false,
): Record<string, unknown> {
  const abs = resolveSafePath(filePath);
  if (!abs) return { error: '路径越界：只能访问工作区内的路径' };
  if (!fs.existsSync(abs)) return { error: `文件不存在: ${filePath}` };
  const stat = fs.statSync(abs);
  if (stat.isDirectory()) return { error: `这是目录，无法编辑: ${filePath}` };
  if (stat.size > MAX_READ_BYTES) {
    return { error: `文件过大（${stat.size} 字节），超过编辑上限 ${MAX_READ_BYTES}` };
  }
  if (!oldText) return { error: 'oldText 不能为空' };

  const content = fs.readFileSync(abs, 'utf-8');
  const occurrences = content.split(oldText).length - 1;
  if (occurrences === 0) {
    return { error: '未找到要替换的内容（oldText 不匹配）' };
  }
  if (occurrences > 1 && !replaceAll) {
    return {
      error: `oldText 命中 ${occurrences} 处，请提供更精确的上下文，或设置 replaceAll=true`,
      occurrences,
    };
  }

  const updated = replaceAll
    ? content.split(oldText).join(newText)
    : content.replace(oldText, () => newText);
  const bytes = Buffer.byteLength(updated, 'utf-8');
  if (bytes > MAX_WRITE_BYTES) {
    return { error: `编辑后内容过大（${bytes} 字节），超过写入上限 ${MAX_WRITE_BYTES}` };
  }
  writeFileCoW(abs, updated, 'utf-8');
  return {
    path: toRel(abs),
    replaced: replaceAll ? occurrences : 1,
    bytes,
    message: '编辑完成',
  };
}

/** 按内容搜索（纯文本 substring，逐行匹配） */
export function searchFiles(
  query: string,
  dirPath = '.',
  options?: { caseSensitive?: boolean; maxResults?: number; filePattern?: string },
): Record<string, unknown> {
  if (!query) return { error: 'query 不能为空' };
  const abs = resolveSafePath(dirPath || '.');
  if (!abs) return { error: '路径越界：只能访问工作区内的路径' };
  if (!fs.existsSync(abs)) return { error: `目录不存在: ${dirPath}` };

  const caseSensitive = options?.caseSensitive ?? false;
  const limit = Math.min(options?.maxResults ?? 100, MAX_SEARCH_RESULTS);
  const pattern = options?.filePattern ? new RegExp(globToRegex(options.filePattern), 'i') : null;
  const needle = caseSensitive ? query : query.toLowerCase();

  const results: Array<{ path: string; line: number; text: string }> = [];
  let scanned = 0;
  let truncated = false;

  const walk = (dir: string) => {
    if (truncated) return;
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const dirent of dirents) {
      if (truncated) return;
      if (dirent.name === 'node_modules' || dirent.name === '.git') continue;
      const full = path.join(dir, dirent.name);
      if (dirent.isDirectory()) {
        walk(full);
        continue;
      }
      if (!dirent.isFile()) continue;
      if (pattern && !pattern.test(dirent.name)) continue;
      let stat: fs.Stats;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      if (stat.size > MAX_READ_BYTES) continue;
      scanned += 1;
      if (scanned > 5000) {
        truncated = true;
        return;
      }
      let content: string;
      try {
        const buf = fs.readFileSync(full);
        if (looksBinary(buf)) continue;
        content = buf.toString('utf-8');
      } catch {
        continue;
      }
      const lines = content.split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        const hay = caseSensitive ? lines[i] : lines[i].toLowerCase();
        if (hay.includes(needle)) {
          results.push({ path: toRel(full), line: i + 1, text: lines[i].slice(0, 300) });
          if (results.length >= limit) {
            truncated = true;
            return;
          }
        }
      }
    }
  };

  walk(abs);
  return { query, results, count: results.length, truncated };
}

/** 按文件名/glob 查找 */
export function findFiles(
  pattern: string,
  dirPath = '.',
  maxResults = 100,
): Record<string, unknown> {
  if (!pattern) return { error: 'pattern 不能为空' };
  const abs = resolveSafePath(dirPath || '.');
  if (!abs) return { error: '路径越界：只能访问工作区内的路径' };
  if (!fs.existsSync(abs)) return { error: `目录不存在: ${dirPath}` };

  const re = new RegExp(globToRegex(pattern), 'i');
  const limit = Math.min(maxResults, MAX_SEARCH_RESULTS);
  const found: Array<{ path: string; type: 'file' | 'dir'; size?: number }> = [];
  let truncated = false;

  const walk = (dir: string) => {
    if (truncated) return;
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const dirent of dirents) {
      if (truncated) return;
      if (dirent.name === 'node_modules' || dirent.name === '.git') continue;
      const full = path.join(dir, dirent.name);
      if (re.test(dirent.name)) {
        let size: number | undefined;
        if (dirent.isFile()) {
          try {
            size = fs.statSync(full).size;
          } catch {
            size = undefined;
          }
        }
        found.push({ path: toRel(full), type: dirent.isDirectory() ? 'dir' : 'file', size });
        if (found.length >= limit) {
          truncated = true;
          return;
        }
      }
      if (dirent.isDirectory()) walk(full);
    }
  };

  walk(abs);
  return { pattern, results: found, count: found.length, truncated };
}

/** 删除文件或空目录（目录需 recursive=true） */
export function deleteFile(filePath: string, recursive = false): Record<string, unknown> {
  const abs = resolveSafePath(filePath);
  if (!abs) return { error: '路径越界：只能访问工作区内的路径' };
  if (abs === getWorkspaceRoot()) return { error: '不能删除工作区根目录' };
  if (!fs.existsSync(abs)) return { error: `路径不存在: ${filePath}` };
  const stat = fs.statSync(abs);
  if (stat.isDirectory()) {
    if (!recursive) {
      const empty = fs.readdirSync(abs).length === 0;
      if (!empty) return { error: '目录非空，如需递归删除请设置 recursive=true' };
      fs.rmdirSync(abs);
    } else {
      fs.rmSync(abs, { recursive: true, force: true });
    }
    return { path: toRel(abs), type: 'dir', message: '目录已删除' };
  }
  fs.unlinkSync(abs);
  return { path: toRel(abs), type: 'file', message: '文件已删除' };
}

/** 移动/重命名 */
export function moveFile(from: string, to: string): Record<string, unknown> {
  const absFrom = resolveSafePath(from);
  const absTo = resolveSafePath(to);
  if (!absFrom || !absTo) return { error: '路径越界：只能访问工作区内的路径' };
  if (!fs.existsSync(absFrom)) return { error: `源路径不存在: ${from}` };
  if (fs.existsSync(absTo)) return { error: `目标已存在: ${to}` };
  fs.mkdirSync(path.dirname(absTo), { recursive: true });
  fs.renameSync(absFrom, absTo);
  return { from: toRel(absFrom), to: toRel(absTo), message: '已移动' };
}

/** 执行 shell 命令（cwd 固定在工作区内） */
export function runShell(
  command: string,
  options?: { cwd?: string; timeoutMs?: number },
): Promise<Record<string, unknown>> {
  if (!command || !command.trim()) {
    return Promise.resolve({ error: 'command 不能为空' });
  }
  const cwdAbs = resolveSafePath(options?.cwd || '.');
  if (!cwdAbs) return Promise.resolve({ error: 'cwd 越界：只能在工作区内执行' });
  if (!fs.existsSync(cwdAbs) || !fs.statSync(cwdAbs).isDirectory()) {
    return Promise.resolve({ error: `cwd 不是有效目录: ${options?.cwd}` });
  }
  const timeoutMs = Math.min(
    Math.max(1000, Math.floor(options?.timeoutMs ?? DEFAULT_SHELL_TIMEOUT_MS)),
    MAX_SHELL_TIMEOUT_MS,
  );
  const isWin = process.platform === 'win32';
  const shell = isWin ? 'cmd.exe' : '/bin/bash';
  const args = isWin ? ['/d', '/s', '/c', command] : ['-lc', command];

  // 命令可能原地改写文件（>> 追加、脚本改写），先断掉与其他分支共享的硬链接
  try {
    breakAllHardlinks(getWorkspaceRoot());
  } catch {
    /* 忽略 */
  }

  return new Promise((resolve) => {
    const startedAt = Date.now();
    // POSIX 下 detached 让 child 成为进程组组长，超时时可 kill(-pid) 连同它派生的
    // 孙子进程（AI 常跑 `xxx &`、远程脚本、反汇编工具）一起杀掉；否则只杀 bash 本身，
    // 孤儿孙子进程会残留并长期累积。Windows 用 taskkill /T 杀整棵进程树（见 killTree）。
    const child = spawn(shell, args, {
      cwd: cwdAbs,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      windowsHide: true,
      detached: !isWin,
    });

    /** 杀掉 child 及其全部后代：POSIX 杀进程组，Windows 用 taskkill /T */
    const killTree = (signal: NodeJS.Signals) => {
      if (child.killed || child.exitCode !== null) return;
      try {
        if (isWin) {
          if (child.pid) {
            spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
          }
        } else if (child.pid) {
          // 负 pid = 整个进程组（detached 后 child 即组长）
          process.kill(-child.pid, signal);
        }
      } catch {
        // 进程已退出/组不存在：忽略
        try { child.kill(signal); } catch { /* ignore */ }
      }
    };

    let stdout = '';
    let stderr = '';
    let killedByTimeout = false;
    let outputTruncated = false;

    const append = (target: 'out' | 'err', chunk: Buffer) => {
      const text = chunk.toString('utf-8');
      if (target === 'out') {
        if (stdout.length < MAX_SHELL_OUTPUT_CHARS) {
          stdout += text;
          if (stdout.length >= MAX_SHELL_OUTPUT_CHARS) {
            stdout = stdout.slice(0, MAX_SHELL_OUTPUT_CHARS);
            outputTruncated = true;
          }
        } else {
          outputTruncated = true;
        }
      } else if (stderr.length < MAX_SHELL_OUTPUT_CHARS) {
        stderr += text;
        if (stderr.length >= MAX_SHELL_OUTPUT_CHARS) {
          stderr = stderr.slice(0, MAX_SHELL_OUTPUT_CHARS);
          outputTruncated = true;
        }
      } else {
        outputTruncated = true;
      }
    };

    child.stdout?.on('data', (c: Buffer) => append('out', c));
    child.stderr?.on('data', (c: Buffer) => append('err', c));

    const timer = setTimeout(() => {
      killedByTimeout = true;
      killTree('SIGTERM');
      // 宽限期后强杀整个进程树
      setTimeout(() => killTree('SIGKILL'), 2000);
    }, timeoutMs);

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ error: `命令启动失败: ${err.message}` });
    });

    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({
        command,
        cwd: toRel(cwdAbs),
        exitCode: code,
        signal: signal ?? undefined,
        timedOut: killedByTimeout,
        durationMs: Date.now() - startedAt,
        stdout,
        stderr,
        outputTruncated,
      });
    });
  });
}

/** 极简 glob → 正则：支持 * ? ** 与 {a,b} 不展开（够用即可） */
function globToRegex(glob: string): string {
  let out = '';
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        out += '.*';
        i += 1;
      } else {
        out += '[^/\\\\]*';
      }
    } else if (ch === '?') {
      out += '.';
    } else if ('.+^$()[]{}|\\'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return `^${out}$`;
}
