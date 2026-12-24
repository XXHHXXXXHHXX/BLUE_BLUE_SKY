/** 远程分析主机插件（仅数据分析场景）
 *
 * 给蓝天数据分析 Agent 一个「操作真实分析机」的能力：SSH 到远程主机执行命令、
 * 上传复现代码、拉取结果。用于芯片/内核类根因排查——在分析机上写用户态复现程序、
 * 编译、跑 perf；在 vmcore 机上只读地读 crash / vmlinux / dmesg。
 *
 * 主机清单来自 `.data/remote-hosts.json`，凭据不入库。只读主机（readOnly=true）
 * 拒绝写操作。所有写操作需用户确认（bypass 模式放行）。
 */
import { z } from 'zod';
import type { AiPlugin } from './pluginTypes';
import {
  listRemoteHostSummaries,
  remoteExec,
  remotePut,
  remoteGet,
  getRemoteHost,
} from './remoteHosts';
import { saveEvidence, archiveRemoteOutput } from './evidenceStore';

export const remotePlugin: AiPlugin = {
  id: 'core.remote',
  name: '远程分析主机',
  description: 'SSH 到分析机执行命令/上传代码/拉取结果，用于芯片与内核根因排查',
  source: 'builtin',
  capabilities: ['analysis'],
  promptHint:
    '你可以操作已注册的远程分析主机（remoteListHosts 看清单：analysis-252 是 Kunpeng920 分析机，可读写编译跑 perf；' +
    'vmcore-195 是只读的 vmcore 存档机，只能用 remoteExec 跑白名单读命令、remoteGet 读文件）。' +
    '在分析机上写复现代码用 remotePut（写到 workdir 下），编译/运行用 remoteExec（如 gcc、./a.out、perf stat），' +
    '读大文件/读 dmesg 用 remoteExec 的 cat/head/grep 或 remoteGet。只读主机的写操作会被拒绝。' +
    '远程命令默认 120s 超时，长时间任务用后台方式（nohup … &）再轮询。命令输出过长会被截断。' +
    '【证据必须落工作目录】remoteExec/remoteGet 的返回会自动归档进当前节点 workdir 的 evidence/；' +
    '你推导出的结论、对照表、复现要点、关键寄存器/调用栈解读，用 saveEvidence 显式写入。' +
    '每得出一条结论都要有证据文件支撑，不要只在对话里说结论——证据文件是后续节点和用户复查的依据。',
  tools: [
    {
      name: 'remoteListHosts',
      description: '列出已注册的远程分析主机（id、地址、工作目录、是否只读）',
      inputSchema: z.object({}),
      execute: async () => ({ hosts: listRemoteHostSummaries() }),
    },
    {
      name: 'remoteExec',
      description:
        '在远程主机执行 shell 命令并返回 stdout/stderr/exitCode。可写主机可跑任意命令（编译、运行、perf）；' +
        '只读主机只允许读类白名单命令。可指定 cwd 与 timeoutMs。',
      inputSchema: z.object({
        host: z.string().describe('主机 id，如 analysis-252 / vmcore-195'),
        command: z.string().describe('要执行的 shell 命令'),
        cwd: z.string().optional().describe('工作目录（默认主机的 workdir）'),
        timeoutMs: z.number().int().optional().describe('超时毫秒，默认 120000，上限 1800000'),
      }),
      requiresApproval: true,
      execute: async (args, ctx) => {
        const host = String(args.host || '').trim();
        const cfg = getRemoteHost(host);
        const command = String(args.command || '');
        // 只读主机纯读命令无需审批也无副作用，但为统一语义仍标了 requiresApproval；
        // bypass 模式自动放行，交互模式用户确认。
        const res = await remoteExec(host, command, {
          cwd: typeof args.cwd === 'string' ? args.cwd : undefined,
          timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
        });
        void cfg;
        // 自动把远程命令输出归档进当前节点证据仓：这样证据真的进了工作目录，
        // 而不是只留在对话里；后续节点可读 evidence/ 继续研究。
        if (res.ok && (res.stdout || res.stderr)) {
          const archived = archiveRemoteOutput(ctx.treeId, ctx.nodeId, {
            host, tool: 'remoteExec', target: command.slice(0, 80), command,
          }, `${res.stdout || ''}${res.stderr ? `\n--- stderr ---\n${res.stderr}` : ''}`);
          if (archived.ok) return { ...res, evidencePath: archived.path };
        }
        return res;
      },
    },
    {
      name: 'remotePut',
      description: '把文本内容写入远程主机的指定路径（会自动建父目录）。只读主机会被拒绝。常用于上传复现代码/脚本。',
      inputSchema: z.object({
        host: z.string().describe('主机 id'),
        path: z.string().describe('远程绝对或相对 workdir 的路径，如 repro/store_loss.c'),
        content: z.string().describe('文件完整内容'),
      }),
      requiresApproval: true,
      execute: async (args) => remotePut(String(args.host || '').trim(), String(args.path || ''), String(args.content ?? '')),
    },
    {
      name: 'remoteGet',
      description: '读取远程主机上的文件内容（大文件超过 maxBytes 会截断）。只读，任何主机都可用。',
      inputSchema: z.object({
        host: z.string().describe('主机 id'),
        path: z.string().describe('远程文件路径'),
        maxBytes: z.number().int().optional().describe('最多读多少字节，默认 1000000，上限 8000000'),
      }),
      execute: async (args, ctx) => {
        const host = String(args.host || '').trim();
        const target = String(args.path || '');
        const res = await remoteGet(host, target, {
          maxBytes: typeof args.maxBytes === 'number' ? args.maxBytes : undefined,
        });
        if (res.ok && res.content) {
          const archived = archiveRemoteOutput(ctx.treeId, ctx.nodeId, {
            host, tool: 'remoteGet', target,
          }, res.content);
          if (archived.ok) return { ...res, evidencePath: archived.path };
        }
        return res;
      },
    },
    {
      name: 'saveEvidence',
      description:
        '把一条研究证据（结论、代码片段、解析出的关键数据、假设验证记录）显式写入当前节点工作目录的 evidence/。' +
        '远程命令/文件读取的输出会自动归档，无需重复保存；这里用于保存你自己推导出的结论、对照表、复现要点等。' +
        '后续节点（含分叉）能读到这些证据继续研究。',
      inputSchema: z.object({
        title: z.string().describe('证据标题（会作为文件名，尽量简短明确）'),
        content: z.string().describe('证据正文（markdown/文本/源码均可）'),
        kind: z
          .enum(['note', 'code', 'log', 'json', 'data', 'perf'])
          .optional()
          .describe('证据类型，影响文件扩展名，默认 note'),
        source: z.string().optional().describe('来源说明，如 vmcore-195 dmesg / analysis-252 复现'),
      }),
      execute: async (args, ctx) => {
        const treeId = ctx.treeId;
        const nodeId = ctx.nodeId;
        if (!treeId || !nodeId) return { error: '当前不在分析节点内，无法写入证据' };
        const r = saveEvidence(
          treeId,
          nodeId,
          String(args.title || '证据'),
          String(args.content ?? ''),
          {
            kind: typeof args.kind === 'string' ? args.kind : undefined,
            source: typeof args.source === 'string' ? args.source : 'agent',
          },
        );
        return r.ok
          ? { success: true, path: r.path, message: `证据已写入工作目录 ${r.path}` }
          : { error: r.error };
      },
    },
  ],
};
