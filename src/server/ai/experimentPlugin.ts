/** 实验编排插件（仅数据分析场景）：把「侦探的假设」交给「助理」去跑
 *
 * 侦探负责提出假设与指出数据缺口，助理负责下发任务、等待、把结果拿回来。
 * 这些工具全部是写操作（会真实占用机器跑任务），必须用户确认。
 */
import { z } from 'zod';
import type { AiPlugin } from './pluginTypes';
import {
  listExperimentPresets,
  runExperiment,
  waitForJob,
  saveJobResultToBranch,
  summarizeExperiment,
} from './experimentTools';

/** AI 只提供参数名 + 范围；id 在这里补，避免模型编造 id 与已有配置冲突 */
function toIterationParams(
  specs: Array<{ name: string; start?: number; end?: number; step?: number; values?: string[] }> | undefined,
) {
  if (!Array.isArray(specs) || specs.length === 0) return undefined;
  return specs.map((p, i) => {
    const values = Array.isArray(p.values) ? p.values.map(String) : [];
    const useCustom = values.length > 0;
    // 未给出的数值字段留给 mergeByName 回落源任务（服务端补默认值），
    // 这里填 0 会把「只改 end」变成「start/step 也被改成 0/1」。
    return {
      id: `ai-param-${Date.now()}-${i}`,
      name: p.name,
      mode: (useCustom ? 'custom' : 'range') as 'custom' | 'range',
      start: p.start,
      end: p.end,
      step: p.step,
      values,
    };
  });
}

function toMonitorCommands(specs: Array<{ name: string; command: string; interval?: number }> | undefined) {
  if (!Array.isArray(specs) || specs.length === 0) return undefined;
  return specs.map((c, i) => ({
    id: `ai-monitor-${Date.now()}-${i}`,
    name: c.name,
    command: c.command,
    target: 'host' as const,
    interval: c.interval ?? 5,
    enabled: true,
  }));
}

export const experimentPlugin: AiPlugin = {
  id: 'core.experiment',
  name: '实验编排',
  description: '复用历史任务环境派发实验（迭代/流水线/火眼），等待结果并落成报告写回分析分支',
  source: 'builtin',
  capabilities: ['analysis'],
  promptHint:
    '当分析结论需要更多数据支撑时，你可以自己派实验：' +
    '先 listExperimentPresets 看有哪些可复用的环境（目标机/用例包/参数/监控命令/主机是否可达），' +
    'presets 里的 reachable 表示目标机 22 端口是否在线：优先复用 reachable=true 的环境；' +
    '若唯一匹配的环境 reachable=false，不要盲目派发（会握手超时白跑一次），先在结论里说明需要哪台在线主机或等待恢复，' +
    '或挑一个 reachable=true 且用例包/参数语义相近的环境再派。' +
    '再 runExperiment 下发（sourceJobId 复用环境，iterationParams/monitorCommands 只描述要改的部分），' +
    '返回 done=false 说明还在跑，用 waitForJob 继续等，或先在别的分支做别的方向。' +
    '实验结束后用 saveJobResultToBranch 把结果落成报告并写进当前分支，再用 readFile/profileData 分析。' +
    '派实验前必须用一句话说清楚「要验证什么假设、为什么现有数据不够」，不要无目的地跑机器；' +
    '一次只派一个必要实验，优先复用已有环境，不要自己编目标机或密码。' +
    'getExperimentResult 可随时查看某个任务已产出的统计与最近几轮，不必等它完全结束。',
  tools: [
    {
      name: 'listExperimentPresets',
      description:
        '列出最近可复用的实验环境（目标机、用例包、迭代参数名、监控命令名、任务模式、流水线阶段名），用于派实验时复用',
      inputSchema: z.object({
        limit: z.number().int().optional().describe('最多返回几条，默认 10'),
      }),
      execute: async (args) => {
        try {
          return { presets: await listExperimentPresets(typeof args.limit === 'number' ? args.limit : 10) };
        } catch (err) {
          return { error: err instanceof Error ? err.message : 'listExperimentPresets 失败' };
        }
      },
    },
    {
      name: 'runExperiment',
      description:
        '派发一次真实测试任务（会占用目标机执行），可复用历史任务环境。返回终态摘要或「仍在运行」。需用户确认',
      requiresApproval: true,
      inputSchema: z.object({
        name: z.string().describe('任务名称，写清楚这次实验在验证什么'),
        sourceJobId: z.string().optional().describe('复用哪个历史任务的环境（host/凭证/用例包/参数/监控命令）'),
        host: z.string().optional().describe('目标机 IP（不复用源任务时必填）'),
        port: z.number().int().optional(),
        username: z.string().optional(),
        password: z.string().optional(),
        packageLibraryId: z.string().optional().describe('用例包 ID，可先用 listTestPackages 获取'),
        iterationParams: z
          .array(
            z.object({
              name: z.string(),
              start: z.number().optional(),
              end: z.number().optional(),
              step: z.number().optional(),
              values: z.array(z.string()).optional().describe('自定义枚举值（给了就不用 range）'),
            }),
          )
          .optional()
          .describe('迭代参数：只描述要跑的参数，id 由服务端生成'),
        monitorCommands: z
          .array(z.object({ name: z.string(), command: z.string(), interval: z.number().optional() }))
          .optional()
          .describe('监控命令：只描述要采的指标与命令'),
        stageName: z
          .string()
          .optional()
          .describe('复用流水线任务时改哪个阶段（默认最后一个阶段）；迭代任务无需填'),
        waitSeconds: z.number().int().optional().describe('派发后最多等多少秒，默认 60，上限 300'),
      }),
      execute: async (args, ctx) => {
        try {
          return await runExperiment({
            name: String(args.name || '').trim() || 'AI 补充实验',
            sourceJobId: typeof args.sourceJobId === 'string' ? args.sourceJobId : undefined,
            host: typeof args.host === 'string' ? args.host : undefined,
            port: typeof args.port === 'number' ? args.port : undefined,
            username: typeof args.username === 'string' ? args.username : undefined,
            password: typeof args.password === 'string' ? args.password : undefined,
            packageLibraryId: typeof args.packageLibraryId === 'string' ? args.packageLibraryId : undefined,
            iterationParams: toIterationParams(args.iterationParams as never),
            monitorCommands: toMonitorCommands(args.monitorCommands as never),
            stageName: typeof args.stageName === 'string' ? args.stageName : undefined,
            clientId: ctx.clientId,
            waitSeconds: typeof args.waitSeconds === 'number' ? args.waitSeconds : undefined,
          });
        } catch (err) {
          return { error: err instanceof Error ? err.message : 'runExperiment 失败' };
        }
      },
    },
    {
      name: 'waitForJob',
      description: '等待一个已派发的实验到终态（有界等待），返回结果摘要；未完成时提示仍在运行',
      inputSchema: z.object({
        jobId: z.string(),
        waitSeconds: z.number().int().optional().describe('最多等多少秒，默认 120，上限 300'),
      }),
      execute: async (args) => {
        try {
          return await waitForJob(String(args.jobId || ''), typeof args.waitSeconds === 'number' ? args.waitSeconds : 120);
        } catch (err) {
          return { error: err instanceof Error ? err.message : 'waitForJob 失败' };
        }
      },
    },
    {
      name: 'getExperimentResult',
      description: '查看某个实验任务的当前结果（状态、统计摘要、最近几轮），不必等它完全结束',
      inputSchema: z.object({ jobId: z.string() }),
      execute: async (args) => {
        try {
          return summarizeExperiment(String(args.jobId || '')) || { error: `任务不存在: ${args.jobId}` };
        } catch (err) {
          return { error: err instanceof Error ? err.message : 'getExperimentResult 失败' };
        }
      },
    },
    {
      name: 'saveJobResultToBranch',
      description:
        '把实验任务的结果落成报告，并写入当前分析分支的工作目录（CSV/JSON/采样点），供后续分析。需用户确认',
      requiresApproval: true,
      inputSchema: z.object({
        jobId: z.string(),
        name: z.string().optional().describe('报告名称，默认「任务名（分析补充实验）」'),
        nodeId: z.string().optional().describe('写入哪个节点，默认当前节点'),
        treeId: z.string().optional().describe('分析树 id，默认当前所在的树'),
      }),
      execute: async (args, ctx) => {
        try {
          const treeId = String(args.treeId || ctx.treeId || '');
          const nodeId = String(args.nodeId || ctx.nodeId || '');
          return await saveJobResultToBranch(
            String(args.jobId || ''),
            treeId,
            nodeId,
            typeof args.name === 'string' ? args.name : undefined,
            ctx.clientId,
          );
        } catch (err) {
          return { error: err instanceof Error ? err.message : 'saveJobResultToBranch 失败' };
        }
      },
    },
  ],
};
