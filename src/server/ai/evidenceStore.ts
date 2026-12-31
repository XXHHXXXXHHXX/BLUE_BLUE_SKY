/** 研究证据仓：把分析过程中的原始证据落到节点工作目录
 *
 * 目标：不再把「结论/证据」做成 skill 或写进别处，而是让蓝天每收集到一条证据
 * （dmesg 片段、锁字、perf 结果、复现代码、远程命令输出）就落进**当前节点**的
 * `evidence/` 目录，随节点工作目录一起保存、随分叉一起派生。后续节点可读它继续研究。
 *
 * 目录结构（在节点工作目录内）：
 *   evidence/01-dmesg-lockup.md
 *   evidence/02-store-loss.c
 *   evidence/remote-... .log
 *   evidence/INDEX.md   —— 证据清单（标题 / 文件 / 时间 / 来源）
 */
import fs from 'fs';
import path from 'path';
import { nodeWorkspaceDir } from '../storage/analysisTreeStore';
import { writeFileCoW } from '../storage/workspaceCow';

/** 单条证据落盘上限，避免把巨量输出灌进工作目录 */
const MAX_EVIDENCE_BYTES = 4 * 1024 * 1024;

function slug(title: string): string {
  const s = String(title || 'evidence')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return s || 'evidence';
}

function extForKind(kind: string): string {
  switch (kind) {
    case 'code':
      return 'c';
    case 'json':
      return 'json';
    case 'perf':
    case 'log':
      return 'log';
    case 'data':
      return 'tsv';
    default:
      return 'md';
  }
}

/** 现有编号证据数（用于自增前缀） */
function nextSeq(dir: string): string {
  let max = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      const m = /^(\d+)-/.exec(name);
      if (m) max = Math.max(max, Number(m[1]));
    }
  } catch {
    /* 目录不存在 */
  }
  return String(max + 1).padStart(2, '0');
}

export interface EvidenceSaveResult {
  ok: boolean;
  path?: string;
  bytes?: number;
  error?: string;
}

/** 追加一条证据清单到 evidence/INDEX.md */
function appendIndex(evidenceDir: string, line: string) {
  const indexPath = path.join(evidenceDir, 'INDEX.md');
  let prev = '';
  try {
    if (fs.existsSync(indexPath)) prev = fs.readFileSync(indexPath, 'utf-8');
    else prev = '# 证据清单\n\n| 时间 | 标题 | 文件 | 来源 |\n|---|---|---|---|\n';
  } catch {
    prev = '# 证据清单\n\n| 时间 | 标题 | 文件 | 来源 |\n|---|---|---|---|\n';
  }
  try {
    writeFileCoW(indexPath, prev + line + '\n', 'utf-8');
  } catch {
    /* 清单写失败不影响证据本身 */
  }
}

/**
 * 把一条证据写进指定节点工作目录的 evidence/，并登记到 INDEX.md。
 * @param source 证据来源（如 `vmcore-195 remoteGet` / `analysis-252 remoteExec` / `agent`）
 */
export function saveEvidence(
  treeId: string,
  nodeId: string,
  title: string,
  content: string,
  opts?: { kind?: string; source?: string },
): EvidenceSaveResult {
  if (!treeId || !nodeId) {
    return { ok: false, error: '缺少 treeId/nodeId（当前不在任何分析节点内，无法写入证据）' };
  }
  let body = typeof content === 'string' ? content : String(content ?? '');
  if (Buffer.byteLength(body, 'utf-8') > MAX_EVIDENCE_BYTES) {
    body = `${body.slice(0, MAX_EVIDENCE_BYTES)}\n…（证据过大，已截断）`;
  }
  const dir = path.join(nodeWorkspaceDir(treeId, nodeId), 'evidence');
  fs.mkdirSync(dir, { recursive: true });
  const kind = opts?.kind || 'note';
  const fileName = `${nextSeq(dir)}-${slug(title)}.${extForKind(kind)}`;
  const abs = path.join(dir, fileName);
  try {
    writeFileCoW(abs, body, 'utf-8');
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '写入证据失败' };
  }
  const stamp = new Date().toISOString();
  appendIndex(dir, `| ${stamp} | ${title.replace(/\|/g, '\\|')} | evidence/${fileName} | ${(opts?.source || 'agent').replace(/\|/g, '\\|')} |`);
  return { ok: true, path: `evidence/${fileName}`, bytes: Buffer.byteLength(body, 'utf-8') };
}

/**
 * 自动归档一条远程工具输出到证据仓（remoteExec / remoteGet 用）。
 * 失败静默（不能因为归档失败而影响工具本身返回）。
 */
export function archiveRemoteOutput(
  treeId: string | undefined,
  nodeId: string | undefined,
  meta: { host: string; tool: string; target: string; command?: string },
  output: string,
): EvidenceSaveResult {
  if (!treeId || !nodeId) return { ok: false, error: 'no node' };
  const title = `${meta.tool} ${meta.host} ${meta.target}`.slice(0, 60);
  const header =
    `# ${meta.tool} @ ${meta.host}\n\n` +
    (meta.command ? `命令: \`${meta.command}\`\n\n` : '') +
    `目标: ${meta.target}\n时间: ${new Date().toISOString()}\n\n---\n\n`;
  return saveEvidence(treeId, nodeId, title, header + output, {
    kind: meta.tool === 'remoteGet' ? 'log' : 'log',
    source: `${meta.host} ${meta.tool}`,
  });
}

/** 列出某节点的证据文件（供 UI/工具展示） */
export function listEvidence(treeId: string, nodeId: string): Array<{ name: string; bytes: number }> {
  const dir = path.join(nodeWorkspaceDir(treeId, nodeId), 'evidence');
  if (!fs.existsSync(dir)) return [];
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isFile())
      .map((d) => ({ name: d.name, bytes: fs.statSync(path.join(dir, d.name)).size }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}
