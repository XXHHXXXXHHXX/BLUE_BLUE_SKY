/** AI Agent 运行时（业务编排层）
 *
 * Agent 底座已换成 pi（`@earendil-works/pi-agent-core` / `pi-ai`）：
 * - 工具循环、上下文管理、自动摘要压缩、重试由 pi 负责；
 * - 这里只保留蓝天自己的业务关注点：插件工具注册、system prompt、工作区隔离、
 *   前端 SSE 协议（客户端工具 / 写操作审批）。
 *
 * 具体的 pi 适配代码在 `src/server/pi/`：
 *   model.ts   —— 注册 OpenAI 兼容 provider（vLLM）
 *   tools.ts   —— 插件工具 → pi AgentTool
 *   context.ts —— 历史 ⇄ pi 消息、审批执行、pi 压缩
 *   stream.ts  —— Agent 事件 → 蓝天 SSE
 *
 * 自定义 SSE 事件（前端 AIAnalysisAssistant 依赖以下 type，改动需前后端同步）：
 *   text-delta | reasoning-delta | tool-call | tool-approval-request | tool-result |
 *   tool-error | step-finish | error | done
 */
import { runPiStream, SSE_HEADERS } from '../pi/stream';
import type { ToolCapability } from './pluginTypes';
import type { AnalysisCanvasBlock, AnalysisStep } from '../../types/analysisTree';

/** 基础 system prompt；各插件可通过 promptHint 追加能力说明 */
export const BASE_SYSTEM_PROMPT =
  '你是蓝天系统的操作助手，目标是帮用户把事情办成，尤其是当用户不熟悉某个功能时，通过对话一步步代做或指导完成。' +
  '你能感知并操作蓝天系统的全部功能：拓扑设计与监控、用例测试（迭代/流水线/火眼）、任务中心、用例包库、报告管理、配置模板、会话、自动寻优与数据分析、拓扑版本。' +
  '工作方式：先弄清楚用户要做什么，再看清现状（列表/详情类工具），然后逐步调用工具替用户完成，并在每一步说明你做了什么、结果如何。' +
  '当用户不知道怎么操作时，主动给出可执行的操作步骤，并直接帮他们打开对应页面或完成配置。' +
  '请使用中文回答，不要编造数据或结果；无法获取数据或操作失败时，如实说明原因。' +
  // 表格必须用标准 GFM 写法，否则前端渲染不出来（实测模型会把表头与分隔行挤在一行）
  '需要对照展示时可以用表格，但必须写成标准格式：表头独占一行、分隔行独占一行（如 |---|---|）、数据各占一行，' +
  '不要漏写分隔行，也不要把表头和分隔行挤在同一行；超过 4 列时改用列表或分组说明，避免表格被挤窄。' +
  '涉及会改变系统状态的操作（新建/删除/修改拓扑或节点、启停监控、创建/停止/恢复/删除任务、改名/移动/删除报告与目录、维护用例包与配置模板、保存/回滚版本等）时，' +
  '直接调用对应工具即可，系统会弹出确认框展示具体参数由用户决定是否执行；不要只在文字里反复追问。' +
  '执行后在回复中说明具体改了什么。' +
  // 反「只调工具不回答」：用户要的是结论，工具只是手段
  '每次回答都必须以给用户的结论收尾（数据、结果或下一步建议），不要只调用工具就结束；' +
  '工具返回为空或失败时，直接说明「没有查到/执行失败」及原因，不要说「我先去看看」然后没了下文。' +
  // 反「无效调用」：同一次回答里不要重复调用同名同参工具
  '同一个工具用相同参数只调用一次；已经有足够信息就直接回答，不要为了凑步骤反复查询。' +
  // 破坏性操作的目标必须由用户明确给出，不能「猜一个唯一的」
  '删除、清空、回滚、停止这类破坏性操作，目标必须由用户明确指定（名称或 ID）；' +
  '用户只说了「那份」「这个」而上下文不足以唯一确定时，先列出候选让用户确认，绝对不要自己挑一个执行。' +
  '数据分析与画图能力只在数据分析页提供；在其它页面用户要求画图时，只需一句话说明「画图需要在数据分析页」并给出文字结论或引导过去，不要先翻一遍报告列表再停住。';

/** 工具输出裁剪：避免超大数组/对象一次性推给前端 */
export function sanitizeToolOutput(output: unknown): unknown {
  if (output === null || output === undefined) return output;
  if (typeof output === 'string' || typeof output === 'number' || typeof output === 'boolean') return output;
  if (Array.isArray(output)) {
    const preview = output.slice(0, 50);
    return preview.length === output.length ? output : [...preview, { _note: `共 ${output.length} 项，已截断` }];
  }
  if (typeof output === 'object') {
    const obj = output as Record<string, unknown>;
    const keys = Object.keys(obj);
    const result: Record<string, unknown> = {};
    for (const key of keys.slice(0, 30)) {
      result[key] = sanitizeToolOutput(obj[key]);
    }
    if (keys.length > 30) {
      result._note = `对象共 ${keys.length} 个字段，已截断`;
    }
    return result;
  }
  return String(output);
}

/** 组装 system prompt（基础提示 + bypass 说明 + 各插件 promptHint） */
export function buildSystemPrompt(promptHints: string[], bypass?: boolean, extraSystem?: string): string {
  return [
    BASE_SYSTEM_PROMPT,
    bypass
      ? '当前处于 bypass 模式：用户已授权你直接执行所有操作，无需再请求确认。请直接调用工具完成任务，并在回复中说明做了什么。'
      : '',
    extraSystem || '',
    ...promptHints,
  ]
    .filter(Boolean)
    .join('\n');
}

export interface AgentRunInput {
  /** 完整对话历史；assistant 消息的 content 可能是字符串或内容块数组 */
  messages: Array<{ role: string; content: unknown }>;
  clientId?: string;
  /** bypass 模式：跳过所有写操作确认 */
  bypass?: boolean;
  modelName: string;
  /** 追加到 system prompt 的上下文（如分析树的祖先脉络） */
  extraSystem?: string;
  /** 本次运行的工作区根（按分析树节点隔离）；不传则用全局默认 */
  workspaceRoot?: string;
  /** 能力场景：数据分析页传 'analysis'，注册画布/数据剖析等专用工具；不传=通用助手 */
  capability?: ToolCapability;
  /** 数据分析页当前树/节点：树操作与实验工具据此定位分支 */
  treeId?: string;
  nodeId?: string;
  /** 蓝天系统自身 base url，供 AI 通过 OpenAPI 调自身后端 */
  baseUrl?: string;
  /** 续跑时带回本轮已画好的画布块，保证服务端累积完整、落库不丢图 */
  priorCanvas?: AnalysisCanvasBlock[];
  /** 续跑时带回本轮已累积的助手正文与步骤，保证落库的是完整一轮 */
  priorAssistantText?: string;
  priorSteps?: AnalysisStep[];
  /** 自主研究：服务端在同一请求内自动续跑（见 PiRunInput.autoResearch） */
  autoResearch?: boolean;
  /** 服务端托管研究：剔除客户端工具，避免无浏览器时被拦下致本轮不落库 */
  disableClientTools?: boolean;
}

/**
 * 运行 Agent 并返回自定义 SSE 流（路由直接返回此 Response body）。
 *
 * 底座（工具循环、上下文、压缩）由 pi 处理；见 `src/server/pi/stream.ts`。
 */
export async function runAgentStream(input: AgentRunInput): Promise<ReadableStream<Uint8Array>> {
  return runPiStream({
    messages: input.messages,
    clientId: input.clientId,
    bypass: input.bypass,
    modelName: input.modelName,
    extraSystem: input.extraSystem,
    workspaceRoot: input.workspaceRoot,
    capability: input.capability,
    treeId: input.treeId,
    nodeId: input.nodeId,
    baseUrl: input.baseUrl,
    priorCanvas: input.priorCanvas,
    priorAssistantText: input.priorAssistantText,
    priorSteps: input.priorSteps,
    autoResearch: input.autoResearch,
    disableClientTools: input.disableClientTools,
  });
}

export { SSE_HEADERS };
