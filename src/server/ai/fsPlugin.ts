/** 基础工具插件：文件读写编辑 + 搜索 + Shell 执行
 *
 * 对标 OpenHands（str_replace_editor / execute_bash）与 SWE-agent（open / search_dir / edit）
 * 的通用 Agent 能力，让 AI 能真正读代码、改代码、跑命令。
 *
 * 安全边界：所有路径限制在沙箱工作区（默认 `<项目>/.data/ai-workspace`，
 * 可用 AI_WORKSPACE_ROOT 覆盖）；写操作与 Shell 执行默认需要用户确认。
 */
import { z } from 'zod';
import type { AiPlugin } from './pluginTypes';
import {
  listDirectory,
  readFile,
  writeFile,
  editFile,
  searchFiles,
  findFiles,
  deleteFile,
  moveFile,
  runShell,
} from './fsTools';

export const fsPlugin: AiPlugin = {
  id: 'core.fs-shell',
  name: '文件与命令',
  description: '读写编辑工作区文件、按内容/名称搜索、执行 shell 命令',
  source: 'builtin',
  promptHint:
    '你可以操作工作区文件与执行命令：读代码用 readFile（返回带行号内容），' +
    '改代码用 editFile（oldText 需唯一命中，避免误改），新建/整体覆盖用 writeFile，' +
    '找文件用 findFiles（支持 * 与 ** 通配），找内容用 searchFiles，' +
    '执行命令用 runShell（cwd 固定在工作区内，默认 30 秒超时）。' +
    '所有路径都相对于工作区根目录；写文件、编辑、删除、移动与执行命令属于改状态操作，' +
    '系统会弹出确认框，直接调用即可。',
  tools: [
    {
      name: 'listDirectory',
      description: '列出工作区内某个目录的文件与子目录（含大小），默认根目录',
      inputSchema: z.object({
        path: z.string().optional().describe('相对工作区根的目录路径，默认 "."'),
      }),
      execute: async (args) => listDirectory(typeof args.path === 'string' ? args.path : '.'),
    },
    {
      name: 'readFile',
      description:
        '读取工作区内的文本文件，返回带行号的内容。大文件可用 startLine/endLine 只读一段',
      inputSchema: z.object({
        path: z.string().describe('相对工作区根的文件路径'),
        startLine: z.number().int().min(1).optional().describe('起始行（1-based），默认 1'),
        endLine: z.number().int().min(1).optional().describe('结束行（含），默认文件末尾'),
      }),
      execute: async (args) =>
        readFile(
          String(args.path ?? ''),
          typeof args.startLine === 'number' ? args.startLine : undefined,
          typeof args.endLine === 'number' ? args.endLine : undefined,
        ),
    },
    {
      name: 'writeFile',
      description: '写入文件（存在则整体覆盖，不存在则创建，父目录自动创建）',
      inputSchema: z.object({
        path: z.string().describe('相对工作区根的文件路径'),
        content: z.string().describe('完整文件内容'),
      }),
      requiresApproval: true,
      execute: async (args) => writeFile(String(args.path ?? ''), String(args.content ?? '')),
    },
    {
      name: 'editFile',
      description:
        '精确替换编辑：把文件中的 oldText 替换为 newText。oldText 必须唯一命中（除非 replaceAll=true），否则拒绝以防误改',
      inputSchema: z.object({
        path: z.string().describe('相对工作区根的文件路径'),
        oldText: z.string().describe('要被替换的原文（需包含足够上下文以保证唯一）'),
        newText: z.string().describe('替换后的新内容'),
        replaceAll: z.boolean().optional().describe('是否替换所有命中，默认 false'),
      }),
      requiresApproval: true,
      execute: async (args) =>
        editFile(
          String(args.path ?? ''),
          String(args.oldText ?? ''),
          String(args.newText ?? ''),
          args.replaceAll === true,
        ),
    },
    {
      name: 'searchFiles',
      description: '在工作区内按内容搜索（逐行子串匹配），返回文件路径、行号与该行文本',
      inputSchema: z.object({
        query: z.string().describe('要搜索的文本'),
        path: z.string().optional().describe('搜索起始目录，默认工作区根'),
        caseSensitive: z.boolean().optional().describe('是否区分大小写，默认 false'),
        filePattern: z.string().optional().describe('只搜匹配的文件名，如 *.ts'),
        maxResults: z.number().int().min(1).max(200).optional().describe('最多返回条数，默认 100'),
      }),
      execute: async (args) =>
        searchFiles(String(args.query ?? ''), typeof args.path === 'string' ? args.path : '.', {
          caseSensitive: args.caseSensitive === true,
          filePattern: typeof args.filePattern === 'string' ? args.filePattern : undefined,
          maxResults: typeof args.maxResults === 'number' ? args.maxResults : undefined,
        }),
    },
    {
      name: 'findFiles',
      description: '按文件名/glob 查找文件与目录（支持 * 与 ** 通配，如 *.ts、src/**/*.tsx）',
      inputSchema: z.object({
        pattern: z.string().describe('文件名 glob，如 *.ts'),
        path: z.string().optional().describe('查找起始目录，默认工作区根'),
        maxResults: z.number().int().min(1).max(200).optional().describe('最多返回条数，默认 100'),
      }),
      execute: async (args) =>
        findFiles(
          String(args.pattern ?? ''),
          typeof args.path === 'string' ? args.path : '.',
          typeof args.maxResults === 'number' ? args.maxResults : 100,
        ),
    },
    {
      name: 'deleteFile',
      description: '删除工作区内的文件；目录需 recursive=true 才能递归删除',
      inputSchema: z.object({
        path: z.string().describe('相对工作区根的路径'),
        recursive: z.boolean().optional().describe('目录是否递归删除，默认 false'),
      }),
      requiresApproval: true,
      execute: async (args) => deleteFile(String(args.path ?? ''), args.recursive === true),
    },
    {
      name: 'moveFile',
      description: '移动或重命名工作区内的文件/目录',
      inputSchema: z.object({
        from: z.string().describe('源路径'),
        to: z.string().describe('目标路径（不能已存在）'),
      }),
      requiresApproval: true,
      execute: async (args) => moveFile(String(args.from ?? ''), String(args.to ?? '')),
    },
    {
      name: 'runShell',
      description:
        '在工作区内执行 shell 命令（Linux 用 bash，Windows 用 cmd），返回退出码、stdout、stderr。默认 30 秒超时，最长 5 分钟',
      inputSchema: z.object({
        command: z.string().describe('要执行的命令'),
        cwd: z.string().optional().describe('相对工作区根的工作目录，默认根目录'),
        timeoutMs: z.number().int().min(1000).max(300000).optional().describe('超时毫秒，默认 30000'),
      }),
      requiresApproval: true,
      execute: async (args) =>
        runShell(String(args.command ?? ''), {
          cwd: typeof args.cwd === 'string' ? args.cwd : undefined,
          timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
        }),
    },
  ],
};
