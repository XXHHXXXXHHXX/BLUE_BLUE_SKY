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
import { createToolContext, type AiToolSpec, type ToolCapability } from '../ai/pluginTypes';
import { estimateTokens } from '@earendil-works/pi-coding-agent';
import { buildPiTools } from './tools';
import { compactHistory, convertHistory, toLlmMessages, type RawMessage } from './context';
import { getPiRuntime } from './model';

/** 单轮最多几次「模型 → 工具 → 模型」循环。
 * 数据分析常常是「读文件 → 剖析 → 建模 → 画图」多步，8 轮会在中途硬截断且不给用户任何提示。
 * 自主研究更长：查树 → 分叉 → 找环境 → 派实验 → 等结果 → 落报告 → 读数据 → 合并，
 * 12 轮会在「等完实验还没来得及分析」时被截断。放宽到 20，触顶时补一条可见说明（见 runPiStream）。 */
const MAX_TURNS = 20;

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
}

/** 组装一次 pi 运行（不触发模型，便于测试与日志） */
export async function preparePiRun(input: PiRunInput): Promise<PreparedPiRun> {
  const { tools: specs, promptHints, skipped } = buildToolRegistry(input.capability);
  if (skipped.length) console.warn('[AI Agent] 部分插件工具被跳过:', skipped);

  const { model, streamFn } = await getPiRuntime();
  // 运行级工具上下文：所有工具共享同一实例，AI 分叉后改 nodeId 即可让后续工具跟上
  const toolCtx = createToolContext(input);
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
        return { block: true, reason: '__deferred_to_client__', terminate: true };
      }
      if (!input.bypass && toolCall.name && approvalToolNames.has(toolCall.name)) {
        return { block: true, reason: '__awaiting_approval__', terminate: true };
      }
      return undefined;
    },
    finishTurn: async () => {
      turns += 1;
      if (turns >= MAX_TURNS) {
        cappedByLimit = true;
        return { action: 'end' as const };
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
        const map = createMapper({
          registeredNames: prepared.registeredNames,
          clientSideToolNames: prepared.clientSideToolNames,
          approvalToolNames: prepared.approvalToolNames,
          bypass: input.bypass,
          blocked,
          executedTools,
          send: (event: AgentSseEvent) => {
            if (event.type === 'text-delta' && typeof event.text === 'string' && event.text.trim()) emittedText = true;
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
          if (!emittedText) {
            // 模型只调了工具、没给任何结论就结束：用户看到的会是「一片空白」。
            // 这里补一句可见说明，让用户知道做完了什么、还能继续问什么。
            const doneTools = [...new Set(executedTools)];
            send({
              type: 'text-delta',
              text: doneTools.length
                ? `\n\n已完成 ${doneTools.length} 项操作（${doneTools.join('、')}）。结果已展示在界面上，需要我进一步解读或继续处理，直接说。`
                : '\n\n这一轮没有产生可展示的结果，请补充更具体的要求，我再试一次。',
            });
          }
          if (prepared.hitTurnLimit()) {
            // 触顶不是错误，但用户需要知道「没做完」，否则会看到半句话就结束
            send({
              type: 'text-delta',
              text: '\n\n（本轮操作已达到单次上限，先停在这里。可以回复「继续」让我接着做，或把任务拆小一些。）',
            });
          }
          send({ type: 'done' });
        } catch (err) {
          send({ type: 'error', error: err instanceof Error ? err.message : '流式处理异常' });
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
