/** 子 Agent 能力注册表（侦探编排用的「专精子 Agent」清单）
 *
 * 侦探（数据分析页主 Agent）不需要自己干所有脏活：它可以从这里挑一个专精子 Agent，
 * 派一个任务过去，子 Agent 在**共享工作目录**里独立跑完（独立上下文、独立工具集），
 * 只把压缩后的结论 + evidence 条目交回主 Agent。这样主 Agent 的上下文只被 evidence 占用，
 * 信息密度最大化。
 *
 * 安全：子 Agent 以「完全受信（等同 bypass）」模式运行——写操作/命令执行不弹审批。
 * 因此这里只允许注册**纯服务端工具**（客户端工具如 renderChart 由浏览器执行，子 Agent 拿不到，
 * 注册了也是空转，必须排除）。
 *
 * P1：先给 3 个最常用的角色；后续可加 chart_builder（出图规格）/file_processor 等。
 */
import type { AiToolSpec } from './pluginTypes';

export interface SubAgentRole {
  /** 角色 id，主 Agent 调用 spawnSubAgent 时传入 */
  role: string;
  /** 面向主 Agent 的一句话能力说明（会进 spawnSubAgent 工具描述） */
  label: string;
  /** 适用场景，帮助主 Agent 决策派谁 */
  bestFor: string;
  /** 该子 Agent 可用的工具名（必须都是服务端工具；客户端工具会被自动剔除） */
  tools: string[];
  /** 追加到子 Agent system prompt 的角色说明 */
  systemFragment: string;
}

/** 所有角色都不允许的工具：画布（客户端）、树操作/实验编排（应由主 Agent 掌控）、递归 spawn */
const FORBIDDEN_TOOLS = new Set([
  'renderChart', 'renderMetrics', 'renderTable', 'renderFormula', 'renderTimeline', 'renderMarkdown', 'renderAnalysisResult',
  'forkBranch', 'mergeBranches', 'deleteBranch', 'renameBranch', 'addReportsToBranch', 'getTreeStructure',
  'runExperiment', 'waitForJob', 'saveJobResultToBranch', 'listExperimentPresets', 'getExperimentResult',
  'spawnSubAgent',
]);

export const AGENT_REGISTRY: Record<string, SubAgentRole> = {
  data_analyst: {
    role: 'data_analyst',
    label: '数据分析员',
    bestFor: '读懂一份结构化数据（CSV）、做分组效应/相关性/异常分析，输出结论与证据路径',
    tools: ['listDataFiles', 'listDirectory', 'readFile', 'profileData', 'analyzeGroups', 'analyzeGroupsWithinBlocks', 'calculate', 'runShell'],
    systemFragment:
      '你是数据分析员子 Agent。你的任务是把给定的数据文件分析清楚并给出可复核的结论。' +
      '先用 profileData / analyzeGroups / analyzeGroupsWithinBlocks 做统计，必要时用 runShell 跑 python 补充计算（禁止联网）。' +
      '只读分析与计算，不要做写系统、不要派实验、不要画图。' +
      '最后必须给出：① 结论 ② 支撑结论的关键数字 ③ 用到的数据文件路径。',
  },
  code_runner: {
    role: 'code_runner',
    label: '代码执行员',
    bestFor: '用 Python/bash 做数据清洗、批量计算、格式转换、跑脚本，把产物落到工作目录',
    tools: ['listDirectory', 'readFile', 'writeFile', 'editFile', 'searchFiles', 'findFiles', 'runShell', 'calculate'],
    systemFragment:
      '你是代码执行员子 Agent。你的任务是写并执行脚本完成数据处理/计算/转换，产物写到当前工作目录。' +
      '用 runShell 执行 python3/bash（命令在当前工作目录内、完全受信、无需审批）；写文件用 writeFile。' +
      '不要画图、不要派实验、不要操作分析树。' +
      '最后必须给出：① 做了什么 ② 产物文件路径 ③ 关键结果数字。',
  },
  search_agent: {
    role: 'search_agent',
    label: '信息检索员',
    bestFor: '联网查背景资料/技术文档/竞品数据，补充外部信息',
    tools: ['webSearch', 'serperSearch', 'fetchUrl', 'calculate'],
    systemFragment:
      '你是信息检索员子 Agent。你的任务是通过联网检索/抓取回答给定的调研问题。' +
      '用 webSearch/serperSearch 检索、fetchUrl 抓取正文；不要编造，来源不确定就标注不确定。' +
      '最后必须给出：① 结论 ② 来源链接列表 ③ 关键引文片段。',
  },
};

/** 取某角色的工具子集（自动剔除禁用工具与不存在的工具） */
export function resolveRoleTools(role: string, allSpecs: AiToolSpec[]): AiToolSpec[] {
  const def = AGENT_REGISTRY[role];
  if (!def) return [];
  const wanted = new Set(def.tools.filter((t) => !FORBIDDEN_TOOLS.has(t)));
  return allSpecs.filter((spec) => wanted.has(spec.name) && !spec.clientSide && !FORBIDDEN_TOOLS.has(spec.name));
}

/** 注册表摘要（给主 Agent 看有哪些子 Agent 可选） */
export function describeRegistry(): Array<{ role: string; label: string; bestFor: string }> {
  return Object.values(AGENT_REGISTRY).map((r) => ({ role: r.role, label: r.label, bestFor: r.bestFor }));
}
