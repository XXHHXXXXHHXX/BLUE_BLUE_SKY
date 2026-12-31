/** pi Agent 运行时 → 蓝天 SSE 事件
 *
 * 这一层是「底座替换」的核心：
 * - 用 pi 的 `Agent` 跑工具循环（多轮 tool-call、并发/顺序执行、重试）与上下文；
 * - 把 pi 的 `AgentEvent` 翻译成前端既有的 SSE 协议，前端不需要改解析逻辑。
 *
 * 为什么每次 HTTP 请求都新建一个 Agent：
 * 蓝天前端本来就是「回传完整历史 + 本轮输入」的无状态协议（审批续跑、
 * 客户端工具续跑也是拼一条完整历史再发一次）。每次新建 Agent、把历史
 * 灌进去，行为与旧实现一致，同时让 pi 的压缩作用在每一次请求上。
 */
import { Agent, type AgentEvent, type AgentMessage, type StreamFn } from '@earendil-works/pi-agent-core';
import type { Model, SimpleStreamOptions } from '@earendil-works/pi-ai';
import { buildToolRegistry } from '../ai/pluginRegistry';
import { buildSystemPrompt, sanitizeToolOutput } from '../ai/agentRuntime';
import { getEnabledSkills, formatSkillsForSystemPrompt } from '../ai/skillRegistry';
import { clipSystemPrompt, systemCharLimit } from '../ai/messageTrim';
import { runWithWorkspaceRoot } from '../ai/workspaceContext';
import { createToolContext, type AiToolSpec, type AiToolContext, type ToolCapability } from '../ai/pluginTypes';
import type { AnalysisStep, AnalysisCanvasBlock } from '../../types/analysisTree';
import { persistRoundToNode } from '../ai/persistRound';
import { getTree, patchNodeValue } from '../storage/analysisTreeStore';
import { assessConclusionValue } from '../ai/valueEvaluator';
import { estimateTokens } from '@earendil-works/pi-coding-agent';
import { buildPiTools } from './tools';
import { compactHistory, convertHistory, toLlmMessages, type RawMessage } from './context';
import { getPiRuntime } from './model';

/** 单轮最多几次「模型 → 工具 → 模型」循环。
 * 自主研究（侦探式）很长：摸现场 → 读 dmesg/vmcore → 反汇编 → 重建数据结构 → 写复现 →
 * 编译/运行/取输出 → 对照 → 分叉另一条线 → 合并。20 轮往往在「刚摸到关键证据、还没下结论」
 * 时被截断（实测落库成「未返回文本」）。这里单次请求放到 40 轮（推理模型每轮慢，单请求再长
 * 容易撑不住连接）；更长的研究靠前端「自主研究」循环把多轮请求串起来——每轮落库后接着推进，
 * 直到蓝天宣告【研究结束】或已复现。触顶时也会把已做的工作如实落库（见 runPiStream 兜底摘要）。 */
const MAX_TURNS = 50;

export interface PiRunInput {
  messages: RawMessage[];
  clientId?: string;
  bypass?: boolean;
  modelName: string;
  extraSystem?: string;
  workspaceRoot?: string;
  capability?: ToolCapability;
  /** 数据分析页的树/节点：树操作与实验工具据此知道自己在哪条分支上 */
  treeId?: string;
  nodeId?: string;
  /** 蓝天系统自身 base url，供 AI 通过 OpenAPI 调自身后端 */
  baseUrl?: string;
  /**
   * 续跑（审批/客户端工具暂停后再请求）时，前端把本轮已收到的服务端画布块原样带回，
   * 让服务端本轮画布累积保持完整——否则续跑段只会把「暂停后新画的块」落库，前面的图丢失。
   */
  priorCanvas?: AnalysisCanvasBlock[];
  /** 续跑时带回本轮已累积的助手正文与步骤（与 priorCanvas 同理，保证落库的是完整一轮） */
  priorAssistantText?: string;
  priorSteps?: AnalysisStep[];
  /**
   * 自主研究：开启后服务端用 pi 的 getFollowUpMessages 在**同一请求内**自动续跑——
   * 每轮模型本想停（无工具调用、也没写【研究结束】）时，自动注入「继续自主深挖」，
   * 不依赖前端外部循环反复发请求。上下文接近窗口或达到续跑上限时交还（前端循环/用户再继续）。
   * 仅分析场景生效。
   */
  autoResearch?: boolean;
  /** 服务端托管研究无浏览器可执行客户端工具（navigate/selectReport 等），
   *  传 true 时把 clientSide 工具从工具表里剔除，避免模型调用后被拦下导致本轮不落库。 */
  disableClientTools?: boolean;
}

export type AgentSseEvent = Record<string, unknown> & { type: string };

export interface PreparedPiRun {
  agent: Agent;
  system: string;
  specs: AiToolSpec[];
  registeredNames: Set<string>;
  clientSideToolNames: Set<string>;
  approvalToolNames: Set<string>;
  /** 审批通过后服务端已经执行完的结果（需先推给前端） */
  preExecuted: Array<{ toolCallId: string; toolName: string; output: unknown; isError: boolean }>;
  /** 历史是否需要 continue（最后一条是 toolResult）而不是 prompt */
  continuation: boolean;
  compacted: boolean;
  tokensBefore: number;
  /** 压缩后的 pi 消息（不含最后的 prompt 消息时用于构造） */
  model: Model<any>;
  streamFn: StreamFn;
  /** 本轮是否因触顶轮数而被强制结束（运行时据此给用户一条说明） */
  hitTurnLimit: () => boolean;
  /** 运行级工具上下文（画布累积、节点归属都挂在它上面） */
  toolCtx: AiToolContext;
}

/** 组装一次 pi 运行（不触发模型，便于测试与日志） */
export async function preparePiRun(input: PiRunInput): Promise<PreparedPiRun> {
  const { tools: allSpecs, promptHints, skipped } = buildToolRegistry(input.capability);
  if (skipped.length) console.warn('[AI Agent] 部分插件工具被跳过:', skipped);
  // 服务端托管研究：剔除客户端工具（无浏览器执行），避免被拦下而整轮不落库。
  const specs = input.disableClientTools ? allSpecs.filter((s) => !s.clientSide) : allSpecs;

  const { model, streamFn } = await getPiRuntime();
  // 运行级工具上下文：所有工具共享同一实例，AI 分叉后改 nodeId 即可让后续工具跟上
  const toolCtx = createToolContext(input);
  // 记录请求起点节点：AI 分叉/合并会就地改 toolCtx.nodeId，收尾落库要区分「从哪来」
  toolCtx.initialNodeId = input.nodeId;
  // 续跑请求带回本轮已画好的块，保证落库的是完整画布（暂停前生成的不丢）
  toolCtx.canvas = Array.isArray(input.priorCanvas) ? [...input.priorCanvas] : [];
  toolCtx.round = {
    userText: '',
    assistantText: typeof input.priorAssistantText === 'string' ? input.priorAssistantText : '',
    steps: Array.isArray(input.priorSteps) ? [...input.priorSteps] : [],
    executedTools: [],
  };
  const { tools, registeredNames, clientSideToolNames, approvalToolNames } = buildPiTools(specs, toolCtx);

  // system prompt 按「输入预算」限长（窗口扣掉输出与预留），窗口越大允许越长的脉络
  const inputBudget = Math.max(
    1000,
    model.contextWindow - model.maxTokens - Math.min(16_384, Math.max(2_048, Math.floor(model.contextWindow * 0.08))),
  );
  // 已启用 skill 的清单（只放 name+description），模型按需 readSkill 加载全文。
  // 只保留当前工具表里确实有 readSkill 的场景，避免提示提到不存在的工具。
  const hasReadSkill = specs.some((s) => s.name === 'readSkill');
  const skillBlock = hasReadSkill
    ? formatSkillsForSystemPrompt(getEnabledSkills())
    : '';
  const system = clipSystemPrompt(
    buildSystemPrompt(promptHints, input.bypass, input.extraSystem) + skillBlock,
    systemCharLimit(inputBudget),
  );

  // system prompt 与工具声明是每轮固定开销，压缩阈值要先扣掉它们，
  // 否则大工具表（69~82 个）会让「压到窗口内」的历史实际仍然超标
  const toolDeclaration = JSON.stringify(tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })));
  const overheadTokens =
    estimateTokens({ role: 'system', content: system, timestamp: 0 } as never) +
    estimateTokens({ role: 'user', content: toolDeclaration, timestamp: 0 } as never);

  const { messages, preExecuted } = await convertHistory(input.messages, {
    clientId: input.clientId,
    toolCtx,
    specs,
  });

  const compact = await compactHistory(messages, {
    model,
    streamFn,
    apiKey: process.env.AI_API_KEY,
    contextWindow: model.contextWindow,
    reservedOverheadTokens: overheadTokens,
  });

  const continuation = compact.messages.length > 0 && compact.messages[compact.messages.length - 1].role === 'toolResult';

  let turns = 0;
  let cappedByLimit = false;
  /** 服务端自驱续跑计数：单请求内自动「继续深挖」的次数上限（防上下文爆炸/单请求无限长） */
  const MAX_FOLLOWUPS = 5;
  let followUps = 0;
  /** 本轮是否因客户端工具/审批被拦下而暂停（暂停时应交还前端，不能再自动续跑） */
  let pausedForApproval = false;
  const agent = new Agent({
    initialState: {
      systemPrompt: system,
      model,
      tools,
      messages: compact.messages,
    },
    streamFn,
    convertToLlm: toLlmMessages,
    beforeToolCall: async ({ toolCall }) => {
      // 客户端工具永远交给浏览器执行（bypass 只放行写操作审批，不改变这一点）
      if (toolCall.name && clientSideToolNames.has(toolCall.name)) {
        pausedForApproval = true;
        return { block: true, reason: '__deferred_to_client__', terminate: true };
      }
      if (!input.bypass && toolCall.name && approvalToolNames.has(toolCall.name)) {
        pausedForApproval = true;
        return { block: true, reason: '__awaiting_approval__', terminate: true };
      }
      // 收尾保护：快到轮数上限时，拦下「还想继续取证」的工具调用，逼模型先把结构化报告写出来。
      // 关键：**不设 terminate**——只拦这一个工具调用、把「去写报告」作为错误结果回给模型，
      // 它下一轮就会写正文（若 terminate 直接终止，模型根本没机会写正文，落库成空/极短，实测踩过）。
      // 只对分析场景生效；留 2~4 轮给「写报告 + saveEvidence」。
      if (input.treeId && input.nodeId && turns >= MAX_TURNS - 4) {
        return {
          block: true,
          reason:
            '__wrap_up__不要再调工具取证了。现在**直接用回复正文**写出本轮结构化报告：' +
            '一句话结论 + 实测数据(数值/次数/分位) + Markdown 对照表 + 机理解释 + 待验证与下一步；' +
            '关键结论用 saveEvidence 存一条后即停。正文不是思考，必须在回复里可见。',
        };
      }
      return undefined;
    },
    finishTurn: async (turn) => {
      turns += 1;
      if (turns >= MAX_TURNS) {
        cappedByLimit = true;
        return { action: 'end' as const };
      }
      // 周期性「中间报告」强制：推理模型爱把一切塞进思考、长时间不落正文（实测 38 步 0 正文、
      // 12 万字全在 reasoning）。自主研究时每约 12 步若这段几乎没正文，就 steer 一条，
      // 逼它**立刻用正文**写中间报告 + 判断要不要 fork 新分支——保证研究过程中就有可见产出、有分叉。
      if (input.autoResearch && input.treeId && input.nodeId && !pausedForApproval && turns > 0 && turns % 12 === 0) {
        const segText = turn.message ? messageText(turn.message) : '';
        // 本步几乎没正文（<200 字）才催，避免打断正常写作
        if (segText.trim().length < 200) {
          agent.steer({
            role: 'user',
            content:
              '（中途检查）你已经连续取了很多证据但还没在**正文**里落结论。现在先停手，用回复正文写一段中间报告：' +
              '一句话当前进展 + 2~5 条关键实测数据（数值/次数/分位，附证据文件名）+ 一张 Markdown 对照表 + 目前最强的机理假设；' +
              '并明确判断：还有哪 1~3 个方向值得深挖？**但前提是当前这条分支本身已经挖实**（有实测数据/结论）；' +
              '若当前分支还只有一句立项说明、没真正取证，就**不要**再 fork，先把当前这条挖透。' +
              '真要开新方向时，多条兄弟分支都从**同一个父节点** fork（fromNodeId 指向本分支起点），' +
              '**不要在上一条刚建的新分支上接着 fork**（那样会串成一条链、每层只剩一句说明）。' +
              '正文必须可见，不能只放在思考里。',
            timestamp: Date.now(),
          });
        }
      }
      // 服务端自驱：模型本轮「无工具调用」= 它想收尾停下了。若这是自主研究、还没写【研究结束】、
      // 也不是被审批/客户端工具挡住，就主动入队一条 follow-up「继续自主深挖」——pi 在 agent 本该
      // 停止处会取出它再跑一轮，于是它在同一请求里接着往下潜，而不是停下等人。
      // 到续跑上限 / 上下文接近窗口就交还（前端循环再开新请求，顺带压缩历史）。
      if (
        input.autoResearch &&
        input.treeId &&
        input.nodeId &&
        turn.toolResults.length === 0 &&
        !pausedForApproval &&
        followUps < MAX_FOLLOWUPS &&
        turns < MAX_TURNS - 2
      ) {
        const lastText = turn.message ? messageText(turn.message) : '';
        const concluded = /【研究结束】/.test(lastText) || /复现成功|已稳定复现|成功复现/.test(lastText.slice(-2500));
        let hasRoom = true;
        try {
          const used = agent.state.messages.reduce((acc, m) => acc + estimateTokens(m), 0);
          hasRoom = used <= model.contextWindow * 0.65;
        } catch {
          /* 估算失败不阻断 */
        }
        if (!concluded && hasRoom) {
          followUps += 1;
          agent.followUp({
            role: 'user',
            content:
              `（服务端自驱续跑 ${followUps}/${MAX_FOLLOWUPS}）继续自主推进，不要停：回顾刚写下的结论，` +
              '找出还没被验证的假设、尚未锁死的机理、能更有力复现/证伪的实验。' +
              '**先把你当前站的这条分支挖实**（有实测数据/结论）；只有当前分支已经挖实、才考虑开新方向，' +
              '且新方向都要从**同一个父节点** fork 成兄弟分支，不要在新分支上接着再 fork。' +
              '有可比的中间结论就 mergeBranches 汇合再追，然后继续取证。每轮都要把结论+实测数据+表格写进正文并用 saveEvidence 存证。' +
              '只有真的复现挂死、或证据已充分能定性，才写【研究结束】。',
            timestamp: Date.now(),
          });
        }
      }
      return undefined;
    },
  });

  return {
    agent,
    system,
    specs,
    registeredNames,
    hitTurnLimit: () => cappedByLimit,
    clientSideToolNames,
    approvalToolNames,
    preExecuted,
    continuation,
    compacted: compact.compacted,
    tokensBefore: compact.tokensBefore,
    model,
    streamFn,
    toolCtx,
  };
}

/** 把 pi 事件映射为 SSE 事件（纯函数式，便于单测；运行时状态放在闭包里） */
function createMapper(state: {
  registeredNames: Set<string>;
  clientSideToolNames: Set<string>;
  approvalToolNames: Set<string>;
  bypass?: boolean;
  blocked: Set<string>;
  executedTools: string[];
  send: (event: AgentSseEvent) => void;
}) {
  const { registeredNames, clientSideToolNames, approvalToolNames, bypass, blocked, executedTools, send } = state;

  return function map(event: AgentEvent): void {
    switch (event.type) {
      case 'message_update': {
        const sub = event.assistantMessageEvent;
        if (sub.type === 'text_delta') {
          send({ type: 'text-delta', text: sub.delta });
        } else if (sub.type === 'thinking_delta') {
          send({ type: 'reasoning-delta', text: sub.delta });
        } else if (sub.type === 'toolcall_end') {
          const call = sub.toolCall;
          // 模型偶尔会幻觉出不存在的工具名（例如本场景已隐藏的跳转工具）。
          // 不推给前端（前端无法执行、也没有对应 UI），记一笔即可；pi 会把它当未知工具报错。
          if (!registeredNames.has(call.name)) {
            console.warn(`[AI Agent] 模型调用了未注册工具 ${call.name}，已忽略该 tool-call`);
            return;
          }
          const isClient = clientSideToolNames.has(call.name);
          if (isClient || (!bypass && approvalToolNames.has(call.name))) {
            blocked.add(call.id);
            if (isClient) {
              // 客户端工具：交给浏览器执行后回传
              send({
                type: 'tool-call',
                toolCall: { toolName: call.name, input: call.arguments, toolCallId: call.id, clientSide: true },
              });
            } else {
              // 写操作：先发 tool-call 让前端能展示参数，再发审批请求
              send({
                type: 'tool-call',
                toolCall: { toolName: call.name, input: call.arguments, toolCallId: call.id, clientSide: false },
              });
              send({
                type: 'tool-approval-request',
                approval: {
                  approvalId: `approval-${call.id}`,
                  toolCallId: call.id,
                  toolName: call.name,
                  input: call.arguments,
                  reason: '该操作会改变系统状态，需要你确认',
                  isAutomatic: false,
                },
              });
            }
          } else {
            send({
              type: 'tool-call',
              toolCall: { toolName: call.name, input: call.arguments, toolCallId: call.id, clientSide: false },
            });
          }
        } else if (sub.type === 'error') {
          const msg = sub.error.errorMessage || '模型返回错误';
          send({ type: 'error', error: msg });
        }
        return;
      }
      case 'tool_execution_end': {
        if (blocked.has(event.toolCallId)) return;
        executedTools.push(event.toolName);
        const text = Array.isArray(event.result?.content)
          ? event.result.content
              .map((c: { type: string; text?: string }) => (c.type === 'text' ? c.text : ''))
              .filter(Boolean)
              .join('\n')
          : '';
        const parsed = parseToolText(text);
        if (event.isError) {
          send({
            type: 'tool-error',
            toolError: { toolName: event.toolName, error: String(parsed ?? text), toolCallId: event.toolCallId },
          });
        } else {
          send({
            type: 'tool-result',
            toolResult: {
              toolName: event.toolName,
              output: sanitizeToolOutput(parsed),
              toolCallId: event.toolCallId,
            },
          });
        }
        return;
      }
      case 'turn_end': {
        const message = event.message;
        if (message.role === 'assistant') {
          const reason = message.stopReason === 'toolUse' ? 'tool-calls' : message.stopReason;
          // pi 把供应商报错塞在 message.errorMessage（agent-loop 的 message_end/turn_end），
          // 这里不显式透出的话前端只看到空回答 + finishReason=error，根本不知道原因
          // （实测大段代码生成时命中供应商限制，排查全靠这句明文）。
          if (reason === 'error' && message.errorMessage) {
            console.warn(`[AI Agent] 供应商返回错误: ${message.errorMessage}`);
            send({ type: 'error', error: message.errorMessage });
          }
          send({ type: 'step-finish', finishReason: reason });
        }
        return;
      }
      case 'agent_end':
        return;
      default:
        return;
    }
  };
}

/** 从 pi 消息里取出纯文本（user 消息 content 可能是字符串或内容块数组） */
function messageText(msg: AgentMessage): string {
  const content = (msg as { content?: unknown }).content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => (c && typeof c === 'object' && 'text' in (c as object) ? String((c as { text?: unknown }).text ?? '') : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

/** 步骤摘要：字符串化并限长，避免把整张表写进节点轨迹 */
function clipJson(value: unknown, max = 400): string {
  try {
    const s = typeof value === 'string' ? value : JSON.stringify(value);
    return s.length > max ? `${s.slice(0, max)}…` : s;
  } catch {
    return '';
  }
}

/** 把本轮实际做过的事拼成一段可见总结（模型没给正文 / 被轮数截断时兜底）
 *
 * 只从步骤轨迹里抽取「执行过哪些工具、最后几条结果的要点」，不编造结论：
 * 目的只是让节点正文反映「这一轮到底做了什么」，避免落库成「（未返回文本）」。
 */
function summarizeRoundWork(round: NonNullable<AiToolContext['round']>, tools: string[]): string {
  const toolLine = tools.length ? `本轮调用了 ${tools.length} 类工具：${tools.join('、')}。` : '';
  // 取最后几条 tool/result 步骤的要点作「进度快照」，帮助用户/下一轮快速接续
  const recent = round.steps
    .filter((s) => (s.type === 'result' || s.type === 'tool') && s.detail)
    .slice(-6)
    .map((s) => `- [${s.type}${s.toolName ? ' ' + s.toolName : ''}] ${String(s.detail).replace(/\s+/g, ' ').slice(0, 160)}`);
  const body = recent.length ? `\n最近动作：\n${recent.join('\n')}` : '';
  const head = round.assistantText.trim() ? '' : '本轮尚未给出结论，已做的工作如下（可回复「继续」让我接着推进）。\n';
  return `${head}${toolLine}${body}`.trim();
}

/** 落本轮结果到分析节点（含工作目录证据）；非分析场景或失败时静默跳过 */
function persistCurrentRound(
  ctx: AiToolContext,
  executedTools: string[],
): { nodeId: string; created: boolean } | null {
  const treeId = ctx.treeId;
  const initialNodeId = ctx.initialNodeId;
  const finalNodeId = ctx.nodeId;
  if (!treeId || !initialNodeId || !finalNodeId) return null;
  const round = ctx.round;
  if (!round) return null;
  // 本轮调用过的工具：跨续跑段累积（priorSteps 里也含 tool 步骤），
  // 否则审批续跑那一小段若没再调工具，会被误判为「纯问答」而不新建节点。
  const stepTools = round.steps.filter((s) => s.type === 'tool' && s.toolName).map((s) => s.toolName as string);
  const allTools = [...new Set([...round.executedTools, ...executedTools, ...stepTools])];
  const hasContent = round.assistantText.trim() || (ctx.canvas || []).length > 0 || allTools.length > 0;
  if (!hasContent) return null;
  try {
    const result = persistRoundToNode({
      treeId,
      initialNodeId,
      finalNodeId,
      userText: round.userText,
      assistantText: round.assistantText.trim(),
      steps: round.steps,
      canvas: ctx.canvas,
      executedTools: allTools,
      canvasTitle: ctx.canvasTitle,
    });
    return result;
  } catch (err) {
    console.error('[AI Agent] 落库本轮分析失败:', err);
    return null;
  }
}

/** 工具输出在 pi 里是文本；能解析成 JSON 就还原成结构，前端展示更友好 */
function parseToolText(text: string): unknown {
  if (!text) return text;
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return text;
  try {
    return JSON.parse(trimmed);
  } catch {
    return text;
  }
}

/** 运行一次 pi Agent，返回 SSE 流 */
export async function runPiStream(input: PiRunInput): Promise<ReadableStream<Uint8Array>> {
  // 审批续跑时服务端会在 preparePiRun → convertHistory 里**真正执行**工具
  // （写文件、跑命令）。这一步早于下面的 pump，必须同样在节点工作区作用域内，
  // 否则会写进全局沙箱 .data/ai-workspace，而不是用户正在看的分析分支目录。
  const prepared = input.workspaceRoot
    ? await runWithWorkspaceRoot(input.workspaceRoot, () => preparePiRun(input))
    : await preparePiRun(input);
  const afterTokens = prepared.agent.state.messages.reduce((acc, m) => acc + estimateTokens(m), 0);
  console.info(
    `[AI Agent] pi 运行：窗口 ${prepared.model.contextWindow} · 历史 ${prepared.tokensBefore} tokens` +
      `${prepared.compacted ? ' · 已自动压缩 → ' + afterTokens + ' tokens' : ''} · 工具 ${prepared.specs.length} 个`,
  );
  if (prepared.preExecuted.length) {
    console.info(`[AI Agent] 审批通过并已执行 ${prepared.preExecuted.length} 个工具`);
  }

  const encoder = new TextEncoder();

  const pump = (): ReadableStream<Uint8Array> => {
    let unsubscribe: (() => void) | null = null;
    let finished = false;
    /** SSE 心跳定时器（长工具执行期间保活）；cancel 时也要能清掉 */
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

    return new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (data: AgentSseEvent) => {
          if (finished) return;
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
          } catch {
            /* 流已关闭 */
          }
        };
        const blocked = new Set<string>();
        const executedTools: string[] = [];
        let emittedText = false;
        /** 待落步的推理文本（step-finish 时并入 steps，供历史回放） */
        let reasoningBuf = '';

        // 本轮累积：助手正文、步骤、画布。流结束时整体落库到节点并写工作目录。
        const round = prepared.toolCtx.round!;
        {
          const msgs = prepared.agent.state.messages;
          // 起点用户文本：用于落库的 user turn（历史里最后一条用户消息）
          for (let i = msgs.length - 1; i >= 0; i--) {
            if (msgs[i].role === 'user') {
              round.userText = messageText(msgs[i]);
              break;
            }
          }
          // 续跑（审批通过 / 客户端工具回传）时，断点前的助手正文已在历史里；
          // 先垫进本轮累积，最终落库的 turn 才是「一整轮」而不是只剩续跑那一小段。
          // 前端已用 priorAssistantText 带回累积正文时不再从历史补（否则会重复）。
          if (prepared.continuation && !input.priorAssistantText) {
            for (let i = msgs.length - 1; i >= 0; i--) {
              if (msgs[i].role === 'assistant') {
                const pre = messageText(msgs[i]);
                if (pre) round.assistantText += pre;
                break;
              }
            }
          }
        }
        // 画布工具在服务端生成块后，把块实时推给前端做纯展示（同一 id 覆盖）
        prepared.toolCtx.onCanvasBlock = (block, toolName) => {
          send({ type: 'canvas-block', toolName, block });
        };

        const map = createMapper({
          registeredNames: prepared.registeredNames,
          clientSideToolNames: prepared.clientSideToolNames,
          approvalToolNames: prepared.approvalToolNames,
          bypass: input.bypass,
          blocked,
          executedTools,
          send: (event: AgentSseEvent) => {
            if (event.type === 'text-delta' && typeof event.text === 'string' && event.text.trim()) emittedText = true;
            if (event.type === 'text-delta' && typeof event.text === 'string') round.assistantText += event.text;
            if (event.type === 'reasoning-delta' && typeof event.text === 'string') reasoningBuf += event.text;
            if (event.type === 'step-finish') {
              // 推理文本落成一条 step（与前端历史回放口径一致）
              if (reasoningBuf.trim()) {
                round.steps.push({ type: 'step', detail: reasoningBuf.trim().slice(0, 1200), createdAt: Date.now() });
                reasoningBuf = '';
              }
            }
            // 步骤轨迹：工具调用与结果各记一条（供历史回放与工作目录证据）
            const tc = event.toolCall as { toolName?: string; input?: unknown; toolCallId?: string } | undefined;
            if (event.type === 'tool-call' && tc) {
              round.steps.push({
                type: 'tool',
                toolName: tc.toolName,
                toolCallId: tc.toolCallId,
                detail: clipJson(tc.input),
                createdAt: Date.now(),
              });
            }
            const tr = event.toolResult as { toolName?: string; output?: unknown; toolCallId?: string } | undefined;
            if (event.type === 'tool-result' && tr) {
              round.steps.push({
                type: 'result',
                toolName: tr.toolName,
                toolCallId: tr.toolCallId,
                detail: clipJson(tr.output),
                ok: !(tr.output as { error?: unknown } | null)?.error,
                createdAt: Date.now(),
              });
            }
            const te = event.toolError as { toolName?: string; error?: string; toolCallId?: string } | undefined;
            if (event.type === 'tool-error' && te) {
              round.steps.push({
                type: 'result',
                toolName: te.toolName,
                toolCallId: te.toolCallId,
                detail: te.error,
                ok: false,
                createdAt: Date.now(),
              });
            }
            send(event);
          },
        });

        // 审批续跑时服务端已执行的结果先推给前端
        for (const r of prepared.preExecuted) {
          send({
            type: r.isError ? 'tool-error' : 'tool-result',
            ...(r.isError
              ? { toolError: { toolName: r.toolName, error: JSON.stringify(r.output), toolCallId: r.toolCallId } }
              : { toolResult: { toolName: r.toolName, output: sanitizeToolOutput(r.output), toolCallId: r.toolCallId } }),
          });
        }

        // 长工具（runExperiment 等最多等 300s）期间没有任何事件：给代理/浏览器发注释心跳，
        // 避免空闲连接被中间层掐断。注释行以 ":" 开头，前端只解析 "data: "，天然忽略。
        const heartbeat = setInterval(() => {
          if (finished) return;
          try {
            controller.enqueue(encoder.encode(': keepalive\n\n'));
          } catch {
            /* 流已关闭 */
          }
        }, 15000);
        if (typeof heartbeat.unref === 'function') heartbeat.unref();
        heartbeatTimer = heartbeat;

        unsubscribe = prepared.agent.subscribe(async (event: AgentEvent) => {
          map(event);
        });

        try {
          const messages = prepared.agent.state.messages;
          if (prepared.continuation) {
            await prepared.agent.continue();
          } else {
            const last = messages[messages.length - 1];
            if (!last || last.role !== 'user') {
              throw new Error('没有可发送的用户消息');
            }
            // 历史里已包含最后一条用户消息；prompt 只追加新消息，
            // 所以先从 transcript 摘掉它，再用 prompt 送入（保持事件序列完整）
            const history = messages.slice(0, -1);
            prepared.agent.state.messages = history;
            await prepared.agent.prompt(last as AgentMessage);
          }
          // 模型只调了工具、没给任何正文就结束（或被轮数截断）：不能落库成「未返回文本」。
          // 用本轮实际做过的事拼成一段可见总结，既让用户看懂做了什么，也落进节点正文。
          // 关键：这些文案走 round.assistantText 累积（不是裸 send），否则落库正文仍为空。
          // **但纯空轮**（既无正文、又无工具、又无画布，典型是被限流/429 打回）不能编造摘要：
          // 否则会落出一个「本轮尚未给出结论…」的假轮次，被当成真实进展（甚至假【研究结束】）。
          // 这种情况保持正文为空 → persistCurrentRound 的 hasContent=false → 不落库。
          if (!round.assistantText.trim()) {
            const doneTools = [...new Set([...round.executedTools, ...executedTools])];
            const hadAnyWork = doneTools.length > 0 || (prepared.toolCtx.canvas || []).length > 0;
            if (hadAnyWork) {
              const stepSummary = summarizeRoundWork(round, doneTools);
              round.assistantText += stepSummary;
              send({ type: 'text-delta', text: stepSummary });
            }
          }
          if (prepared.hitTurnLimit()) {
            // 触顶不是错误，但用户需要知道「没做完」，否则会看到半句话就结束。
            // 同样累积进正文，避免下一次落库丢失这句话。
            // 自主研究时不说"回复继续"——它会自动接下一轮，这句会误导用户手动催。
            const limitNote = input.autoResearch
              ? '\n\n（本段工具轮次已达单请求上限，研究将自动接续下一段继续深挖……）'
              : '\n\n（本轮工具轮次已达本次上限，先停在这里；可以回复「继续」让我接着推进。）';
            round.assistantText += limitNote;
            send({ type: 'text-delta', text: limitNote });
          }
          // 生成式 UI：服务端把本轮正文/步骤/画布落库到节点，并把证据写进工作目录。
          // 有 treeId/nodeId 才是数据分析场景；全局助手没有树，跳过。
          if (blocked.size > 0) {
            // 本轮因客户端工具/审批被拦下而暂停：还没结束，续跑段会统一落库。
            // 前端会把本轮已收到的画布块/正文/步骤（priorCanvas/priorAssistantText/priorSteps）
            // 带进续跑请求，服务端累积因此完整，暂停前产出不会丢。这里不落半成品轮次。
          } else {
            const persisted = persistCurrentRound(prepared.toolCtx, executedTools);
            if (persisted) {
              // 告诉前端本轮落到了哪个节点（前端据此刷新树并切到该节点，不再自己落库）
              send({ type: 'round-persisted', nodeId: persisted.nodeId, created: persisted.created });
            }
            // 结案（本轮宣布【研究结束】）：让模型趁热评估这条结论的重要性并落库，
            // 供拓扑把已结案分支按价值高→低排序。**异步**执行，不拖慢 done 事件/后续研究。
            const concludedText = /【研究结束】/.test(round.assistantText || '');
            const tk = prepared.toolCtx;
            if (persisted && concludedText && tk.treeId) {
              const treeId = tk.treeId;
              const nodeId = persisted.nodeId;
              const title =
                getTree(treeId)?.nodes.find((n) => n.id === nodeId)?.title || '已结案分支';
              const goalHint = getTree(treeId)?.guidance;
              const conclusionText = round.assistantText || '';
              void (async () => {
                try {
                  const a = await assessConclusionValue({ title, conclusionText, goalHint });
                  if (a) patchNodeValue(treeId, nodeId, { valueScore: a.score, valueTier: a.tier, valueNote: a.note });
                } catch {
                  /* 评估失败不影响结案 */
                }
              })();
            }
          }
          send({ type: 'done' });
        } catch (err) {
          // 中断/超时异常：本轮若已积累正文/步骤/画布，先如实落库再报错，
          // 否则长研究在最后一步超时会把整轮成果丢掉（表现为「没回复」）。
          const msg = err instanceof Error ? err.message : '流式处理异常';
          try {
            if (blocked.size === 0) {
              const partial = persistCurrentRound(prepared.toolCtx, executedTools);
              if (partial) {
                send({ type: 'round-persisted', nodeId: partial.nodeId, created: partial.created });
              }
            }
          } catch (e2) {
            console.error('[AI Agent] 异常态落库失败:', e2);
          }
          send({ type: 'error', error: msg });
        } finally {
          finished = true;
          clearInterval(heartbeat);
          unsubscribe?.();
          try {
            controller.close();
          } catch {
            /* 已关闭 */
          }
        }
      },
      cancel() {
        // 客户端断开（关抽屉/刷新/点取消）：中止 pi 运行，别让工具继续跑
        finished = true;
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        try {
          prepared.agent.abort();
        } catch {
          /* 已结束 */
        }
        unsubscribe?.();
      },
    });
  };

  return input.workspaceRoot ? runWithWorkspaceRoot(input.workspaceRoot, pump) : pump();
}

/** SSE 响应头 */
export const SSE_HEADERS = {
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
} as const;

/** 供外部复用的类型（避免上游多处 import pi 包） */
export type { SimpleStreamOptions, StreamFn, Model };
