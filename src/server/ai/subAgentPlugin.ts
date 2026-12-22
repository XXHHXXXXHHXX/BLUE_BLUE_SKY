/** 子 Agent 编排插件（侦探专用）
 *
 * 暴露一个 spawnSubAgent 工具：主 Agent（侦探）把一件具体的脏活（分析数据、跑脚本、查资料）
 * 派给一个专精子 Agent，子 Agent 在共享工作目录里独立跑完，只把压缩结论 + evidence 线索交回。
 * 主 Agent 不必背负子 Agent 几十轮的上下文，信息密度最大化。
 *
 * 仅数据分析页（capability='analysis'）启用。
 */
import { z } from 'zod';
import type { AiPlugin } from './pluginTypes';
import { describeRegistry, AGENT_REGISTRY } from './subAgentRegistry';
import { runSubAgent } from './subAgentRunner';

export const subAgentPlugin: AiPlugin = {
  id: 'core.sub-agent',
  name: '子 Agent 编排',
  description: '把专项任务派给独立子 Agent（数据分析/代码执行/信息检索），只回传压缩结论',
  source: 'builtin',
  capabilities: ['analysis'],
  promptHint:
    '你（侦探）的核心价值是判断与决策，脏活累活交给子 Agent：' +
    'spawnSubAgent 能把一个具体任务派给独立子 Agent（它有自己的上下文、共享你的工作目录、完全受信直接执行），' +
    '只把「结论文本 + 用了哪些工具 + 产物路径」交回给你，不占你的上下文。' +
    '用 listSubAgents 看有哪些角色可用。派活时把任务写具体（要分析哪个文件、要算什么、要查什么、产物存哪），' +
    '子 Agent 完成后基于它交回的结论和路径做交叉验证与决策，需要原始细节再用 readFile 回查。' +
    '典型用法：拿到新数据先自己 profileData 看一眼，把「逐个参数算分组效应」「清洗+批量计算」「联网查背景」这类耗时活派给子 Agent，' +
    '你专注于把多个子 Agent 的结论叠起来找矛盾、挖价值、出图、下结论。',
  tools: [
    {
      name: 'listSubAgents',
      description: '列出可派的子 Agent 角色（每个角色的能力和适用场景）',
      inputSchema: z.object({}),
      execute: async () => ({ agents: describeRegistry() }),
    },
    {
      name: 'spawnSubAgent',
      description:
        '把一个具体任务派给独立子 Agent，等它跑完返回压缩结论。子 Agent 与主 Agent 共享工作目录、完全受信直接执行，' +
        '其内部几十轮上下文不会占用主 Agent。返回 { conclusion, usedTools, artifactPaths, turns }。' +
        'role 取值见 listSubAgents。',
      inputSchema: z.object({
        role: z.string().describe(`子 Agent 角色，可选：${Object.keys(AGENT_REGISTRY).join(' / ')}`),
        task: z
          .string()
          .describe(
            '要子 Agent 完成的具体任务：分析哪个文件、做哪些计算、要查什么、产物写到哪里、要交付什么结论。写清楚背景与验收标准。',
          ),
      }),
      execute: async (args, ctx) => {
        return runSubAgent({
          role: String(args.role || '').trim(),
          task: String(args.task || '').trim(),
          parentCtx: ctx,
        });
      },
    },
  ],
};
