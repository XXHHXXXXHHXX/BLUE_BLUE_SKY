/** AI Agent 运行时（编排层）
 *
 * 把原先散落在 `app/api/ai/analyze/route.ts` 里的编排逻辑集中到这里：
 * - 从插件注册中心组装工具表（内置 + 声明式）
 * - 组装 system prompt
 * - 调用 Vercel AI SDK 的 streamText，并把模型流映射成蓝天自定义的 SSE 事件
 *
 * 为什么单独抽出来：
 * 1. **可测试**：`mapStreamPart` 是纯函数（模型事件 → SSE 事件），无需起服务即可单测。
 * 2. **可迁移**：将来若要更换底层 agent 框架，只需替换 `runAgentStream` 内部实现，
 *    路由与前端 SSE 协议保持不变。
 * 3. **降耦合**：路由只负责解析请求与返回 Response，不再关心工具包装/流式协议细节。
 *
 * 自定义 SSE 事件（前端 AIAnalysisAssistant 依赖以下 type，改动需前后端同步）：
 *   text-delta | reasoning-delta | tool-call | tool-approval-request | tool-result |
 *   tool-error | step-finish | error | done
 */
import { streamText, tool, isStepCount } from 'ai';
import { buildToolRegistry } from './pluginRegistry';
import { trimMessagesForModel, clipSystemPrompt, systemCharLimit } from './messageTrim';
import { aiProvider } from './provider';
import { runWithWorkspaceRoot } from './workspaceContext';
import type { AiToolSpec, ToolCapability } from './pluginTypes';

/** 基础 system prompt；各插件可通过 promptHint 追加能力说明 */
export const BASE_SYSTEM_PROMPT =
  '你是蓝天系统的操作助手，目标是帮用户把事情办成，尤其是当用户不熟悉某个功能时，通过对话一步步代做或指导完成。' +
  '你能感知并操作蓝天系统的全部功能：拓扑设计与监控、用例测试（迭代/流水线/火眼）、任务中心、用例包库、报告管理、配置模板、会话、自动寻优与数据分析、拓扑版本。' +
  '工作方式：先弄清楚用户要做什么，再看清现状（列表/详情类工具），然后逐步调用工具替用户完成，并在每一步说明你做了什么、结果如何。' +
  '当用户不知道怎么操作时，主动给出可执行的操作步骤，并直接帮他们打开对应页面或完成配置。' +
  '请使用中文回答，不要编造数据或结果；无法获取数据或操作失败时，如实说明原因。' +
  '涉及会改变系统状态的操作（新建/删除/修改拓扑或节点、启停监控、创建/停止/恢复/删除任务、改名/移动/删除报告与目录、维护用例包与配置模板、保存/回滚版本等）时，' +
  '直接调用对应工具即可，系统会弹出确认框展示具体参数由用户决定是否执行；不要只在文字里反复追问。' +
  '执行后在回复中说明具体改了什么。' +
  '数据分析与画图能力只在数据分析页提供；在其它页面不要尝试画图，改为引导用户进入数据分析页或给出文字结论。';

/** 工具输出裁剪：避免超大数组/对象一次性推给前端与模型 */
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

/** 单个 SSE 事件（type 与 data 合并后的对象，序列化为 `data: {...}`） */
export type AgentSseEvent = Record<string, unknown> & { type: string };

/** 组装 LLM 工具表所需的运行时上下文 */
export interface ToolRuntimeState {
  /** 传给 ai SDK `tool()` 的工具表 */
  tools: Record<string, unknown>;
  /** 客户端执行（浏览器执行 UI 动作）的工具名集合 */
  clientSideToolNames: Set<string>;
  /** 需要用户审批的写操作工具名集合 */
  approvalToolNames: Set<string>;
}

/**
 * 把插件工具规格包装成 ai SDK 的 tool 表。
 *
 * 注意：插件工具的参数 schema 是运行时动态的（zod v4 的 ZodTypeAny / JSON Schema 转换结果），
 * 而 ai SDK 的 tool() 类型签名按固定 schema 推断输入类型，二者无法静态对齐。
 * 这里整体断言为 any，输入校验交给 SDK 运行时完成（schema 仍是真实的 zod 对象）。
 */
export function buildToolSet(specs: AiToolSpec[], clientId?: string): ToolRuntimeState {
  const tools: Record<string, any> = {};
  for (const spec of specs) {
    // 先声明为 any 再传入 tool()：否则 TS 会先按 tool() 的泛型重载
    // 去匹配字面量，动态 schema 推断成 never 后重载全部失败
    const toolOptions: any = {
      description: spec.description,
      inputSchema: spec.inputSchema,
    };
    // 客户端工具不提供 execute：模型调用后本轮暂停，由前端执行并回传 tool-result
    if (!spec.clientSide && spec.execute) {
      toolOptions.execute = async (args: Record<string, unknown>) => {
        console.log(`[AI Agent] 工具调用: ${spec.name}`, args);
        try {
          return await spec.execute!(args || {}, { clientId });
        } catch (err) {
          const msg = err instanceof Error ? err.message : `${spec.name} 失败`;
          console.error(`[AI Agent] ${spec.name} 错误:`, msg);
          return { error: msg };
        }
      };
    }
    tools[spec.name] = tool(toolOptions);
  }

  return {
    tools,
    clientSideToolNames: new Set(specs.filter((s) => s.clientSide).map((s) => s.name)),
    approvalToolNames: new Set(specs.filter((s) => s.requiresApproval).map((s) => s.name)),
  };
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
}

/** 组装工具表、system prompt、审批策略后的运行时上下文（纯准备阶段，便于单测） */
export interface PreparedAgent {
  // 动态 schema 无法静态推断，与原路由一致整体用 any
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tools: Record<string, any>;
  system: string;
  clientSideToolNames: Set<string>;
  approvalToolNames: Set<string>;
  trimmedMessages: Array<{ role: string; content: unknown }>;
  toolApproval?: (input: { toolCall: { toolName: string } }) => { type: 'user-approval' } | undefined;
  skipped: Array<{ pluginId: string; toolName: string; reason: string }>;
  trimmed: boolean;
  droppedTurns: number;
  /** 本轮使用的模型能力（窗口/预算/来源），便于日志排查 */
  capabilities?: import('./modelInfo').ModelCapabilities;
  /** 裁剪后估算的输入 token */
  inputTokens?: number;
}

/** 准备一次 Agent 运行所需的全部上下文（不触达模型，可单测） */
export function prepareAgent(input: AgentRunInput): PreparedAgent {
  const { tools, promptHints, skipped } = buildToolRegistry(input.capability);
  const { tools: sdkTools, clientSideToolNames, approvalToolNames } = buildToolSet(tools, input.clientId);

  // system prompt 也要限长：分析树的祖先脉络（extraSystem）随分支增长，
  // 不截断会单独把上下文顶爆
  const system = clipSystemPrompt(buildSystemPrompt(promptHints, input.bypass, input.extraSystem));

  // 注意：ai@7.0.44 的 ToolApprovalStatus 中 user-approval 的 reason 是 `never`
  // （后续版本才放宽为 string），这里不能带 reason，提示文案在前端/SSE 层补。
  const toolApproval = input.bypass
    ? undefined
    : ({ toolCall }: { toolCall: { toolName: string } }) =>
        approvalToolNames.has(toolCall.toolName)
          ? ({ type: 'user-approval' as const })
          : undefined;

  const { messages: trimmedMessages, trimmed, droppedTurns } = trimMessagesForModel(input.messages);

  return {
    tools: sdkTools,
    system,
    clientSideToolNames,
    approvalToolNames,
    trimmedMessages,
    toolApproval,
    skipped,
    trimmed,
    droppedTurns,
  };
}

/**
 * 异步准备：在同步版基础上，先探测模型窗口能力，再用精确计数器与滚动摘要裁剪。
 *
 * 分离出异步版的原因：探测窗口（/models）与精确计数（/tokenize）都是网络调用，
 * 不适合放在纯同步的 prepareAgent 里（单测与前端预裁剪会用到同步版）。
 */
export async function prepareAgentAsync(input: AgentRunInput): Promise<PreparedAgent> {
  const base = prepareAgent(input);
  const { getModelCapabilities, getTokenCounter } = await import('./modelInfo');
  const capabilities = await getModelCapabilities(input.modelName);
  const counter = getTokenCounter(input.modelName);

  // system prompt 按预算比例重新限长（窗口越大允许的上下文越宽）
  const system = clipSystemPrompt(
    buildSystemPrompt(
      buildToolRegistry(input.capability).promptHints,
      input.bypass,
      input.extraSystem,
    ),
    systemCharLimit(capabilities.inputBudget),
  );

  const { trimMessagesForModelAsync } = await import('./messageTrim');
  const trimmedResult = await trimMessagesForModelAsync(input.messages, {
    inputBudget: capabilities.inputBudget,
    countTokens: counter.count,
  });

  return {
    ...base,
    system,
    trimmedMessages: trimmedResult.messages,
    trimmed: trimmedResult.trimmed,
    droppedTurns: trimmedResult.droppedTurns,
    capabilities,
    inputTokens: trimmedResult.inputTokens,
  };
}

/** 把模型流事件映射为蓝天 SSE 事件（纯函数，便于单测） */
export function mapStreamPart(
  part: Record<string, any>,
  clientSideToolNames: Set<string>,
): AgentSseEvent | null {
  switch (part.type) {
    case 'reasoning-delta':
      // 推理模型的思考过程：前端实时流式展示「AI 在想什么」
      return { type: 'reasoning-delta', text: part.text ?? part.delta ?? '' };
    case 'text-delta':
      return { type: 'text-delta', text: part.text };
    case 'tool-call':
      return {
        type: 'tool-call',
        toolCall: {
          toolName: part.toolName,
          input: part.input,
          toolCallId: part.toolCallId,
          // 客户端工具：前端需要真正执行 UI 动作并回传结果
          clientSide: clientSideToolNames.has(part.toolName),
        },
      };
    case 'tool-approval-request':
      return {
        type: 'tool-approval-request',
        approval: {
          approvalId: part.approvalId,
          toolCallId: (part.toolCall as { toolCallId?: string }).toolCallId || '',
          toolName: (part.toolCall as { toolName?: string })?.toolName,
          input: (part.toolCall as { input?: unknown })?.input,
          // 审批原因由服务端统一给出（ai@7.0.44 的 toolApproval 不支持 reason）
          reason: part.reason || '该操作会改变系统状态，需要你确认',
          isAutomatic: part.isAutomatic === true,
        },
      };
    case 'tool-result':
      return {
        type: 'tool-result',
        toolResult: {
          toolName: part.toolName,
          input: part.input,
          output: sanitizeToolOutput(part.output),
          toolCallId: part.toolCallId,
        },
      };
    case 'tool-error':
      return {
        type: 'tool-error',
        toolError: {
          toolName: part.toolName,
          input: part.input,
          error: String(part.error),
          toolCallId: part.toolCallId,
        },
      };
    case 'finish-step':
      return { type: 'step-finish', finishReason: part.finishReason };
    case 'error':
      return { type: 'error', error: String(part.error) };
    default:
      // 其他事件如 start/finish/reasoning 等暂不推送
      return null;
  }
}

/** 运行 Agent 并返回自定义 SSE 流（路由直接返回此 Response body）
 *
 * 异步：先探测模型窗口（/models）与精确分词（/tokenize），按运行时预算裁剪，
 * 探测失败会自动降级到本地估算，不阻塞对话。
 */
export async function runAgentStream(input: AgentRunInput): Promise<ReadableStream<Uint8Array>> {
  const prepared = await prepareAgentAsync(input);

  if (prepared.skipped.length > 0) {
    console.warn('[AI Agent] 部分插件工具被跳过:', prepared.skipped);
  }
  if (prepared.capabilities) {
    const c = prepared.capabilities;
    console.info(
      `[AI Agent] 上下文预算：窗口 ${c.contextWindow} · 输出 ${c.maxOutputTokens} · ` +
        `输入预算 ${c.inputBudget} · 来源 ${c.source} · 实际估算 ${prepared.inputTokens ?? '?'} tokens`,
    );
  }
  if (prepared.trimmed) {
    console.warn(
      `[AI Agent] 历史已裁剪：丢弃 ${prepared.droppedTurns} 轮，剩余 ${prepared.trimmedMessages.length} 条消息`,
    );
  }

  const encoder = new TextEncoder();

  // 整个流式迭代都包在工作区作用域里跑：工具 execute 在消费流时惰性执行，
  // 必须让它们也处于 AsyncLocalStorage 上下文，才能落到该会话自己的目录。
  const pump = (): ReadableStream<Uint8Array> => {
    const result = streamText({
      model: aiProvider.chat(input.modelName),
      system: prepared.system,
      messages: prepared.trimmedMessages as never,
      stopWhen: isStepCount(8),
      tools: prepared.tools,
      ...(prepared.toolApproval ? { toolApproval: prepared.toolApproval as never } : {}),
    });

    return new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (data: unknown) => {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
        };
        try {
          for await (const part of result.stream) {
            const event = mapStreamPart(part as Record<string, any>, prepared.clientSideToolNames);
            if (event) send(event);
          }
          send({ type: 'done' });
        } catch (err) {
          send({ type: 'error', error: err instanceof Error ? err.message : '流式处理异常' });
        } finally {
          controller.close();
        }
      },
    });
  };

  return input.workspaceRoot ? runWithWorkspaceRoot(input.workspaceRoot, pump) : pump();
}

/** SSE 响应的标准响应头 */
export const SSE_HEADERS = {
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
} as const;
