/** 模型输入裁剪：防止会话历史无限增长撑爆上下文窗口
 *
 * 背景：AI 助手会把整段会话历史回传给模型，工具结果（报告列表、拓扑详情、
 * 任务日志等）单条就可能几十万字符，累积后超过模型上下文直接报
 * `maximum context length` 错误。
 *
 * 现在这个文件只剩两件事：
 * 1. **前端预裁剪**（`trimMessagesForModel`）：请求发出前按预算裁一次，
 *    避免把巨型历史发给服务端；预算来自 `/api/ai/model-info` 探测到的窗口。
 * 2. **system prompt 限长**（`clipSystemPrompt` / `systemCharLimit`）：分析树的
 *    祖先脉络随分支增长，单独就能把上下文顶爆。
 *
 * 服务端的正式压缩已交给 pi 底座（`src/server/pi/context.ts` 的
 * `compactHistory`，基于 pi-coding-agent 的 LLM 摘要），不再自己实现滚动摘要。
 */

/** 单条工具结果保留的最大字符数 */
export const MAX_TOOL_RESULT_CHARS = 4000;
/** 单条普通文本消息保留的最大字符数 */
export const MAX_TEXT_CHARS = 20000;
/** 消息条数上限的下限（预算很大时也允许保留更多，按预算伸缩见 messageLimitFor） */
export const MAX_MESSAGES = 120;
/** 每条消息约按 2k token 估算可保留条数，上限 3000 条（防止超大预算下内存膨胀） */
export function messageLimitFor(inputBudget: number): number {
  return Math.max(MAX_MESSAGES, Math.min(3000, Math.floor(inputBudget / 2000)));
}
/** 兜底输入预算（探测失败且未配置时使用） */
export const DEFAULT_INPUT_BUDGET = 180000;
/** system prompt 占输入预算的比例上限 */
const SYSTEM_BUDGET_RATIO = 0.12;
/** system prompt 字符数硬上限（防止极端脉络） */
const MAX_SYSTEM_CHARS = 60000;

type ContentPart = Record<string, unknown>;
type ChatMessage = { role: string; content: unknown };

/** 粗略 token 估算（按内容类型分流，见 modelInfo.estimateTokensLocal） */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let structural = 0;
  let ascii = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code > 0x2e80) cjk++;
    else if (
      (code >= 48 && code <= 57) ||
      code === 44 || code === 58 || code === 123 || code === 125 ||
      code === 91 || code === 93 || code === 34
    ) structural++;
    else ascii++;
  }
  return Math.max(1, Math.ceil(cjk / 1.9 + ascii / 4.0 + structural / 2.75));
}

function partToText(part: ContentPart): string {
  try {
    return JSON.stringify(part);
  } catch {
    return String(part);
  }
}

/** 截断字符串，保留头尾便于模型理解 */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.7);
  const tail = max - head;
  return `${text.slice(0, head)}\n…（已截断 ${text.length - max} 字符）…\n${text.slice(-tail)}`;
}

/** 截断 system prompt：按预算比例或硬上限，保留开头规则与结尾上下文 */
export function clipSystemPrompt(system: string, max?: number): string {
  const maxChars = max ?? MAX_SYSTEM_CHARS;
  return clip(system, maxChars);
}

/** 由输入预算推出 system prompt 的字符上限（token × 2 近似字符） */
export function systemCharLimit(inputBudget: number): number {
  return Math.min(MAX_SYSTEM_CHARS, Math.floor(inputBudget * SYSTEM_BUDGET_RATIO * 2));
}

/** 裁剪单条消息里的超长内容 */
function trimMessageContent(content: unknown): unknown {
  if (typeof content === 'string') {
    return clip(content, MAX_TEXT_CHARS);
  }
  if (!Array.isArray(content)) return content;

  return content.map((raw) => {
    if (!raw || typeof raw !== 'object') return raw;
    const part = raw as ContentPart;
    // 工具结果：output.value 可能是任意结构
    if (part.type === 'tool-result') {
      const output = part.output as ContentPart | undefined;
      if (output && typeof output === 'object' && 'value' in output) {
        const valueText =
          typeof output.value === 'string' ? output.value : partToText(output.value as ContentPart);
        if (valueText.length > MAX_TOOL_RESULT_CHARS) {
          return {
            ...part,
            output: { ...output, value: clip(valueText, MAX_TOOL_RESULT_CHARS) },
          };
        }
      }
      return part;
    }
    // 文本块
    if (part.type === 'text' && typeof part.text === 'string') {
      return { ...part, text: clip(part.text, MAX_TEXT_CHARS) };
    }
    // 工具调用入参一般不大，但防御性截断
    if (part.type === 'tool-call' && part.input !== undefined) {
      const inputText = partToText(part.input as ContentPart);
      if (inputText.length > MAX_TOOL_RESULT_CHARS) {
        return { ...part, input: { _note: clip(inputText, MAX_TOOL_RESULT_CHARS) } };
      }
      return part;
    }
    return part;
  });
}

/** 把单条消息压到指定字符预算内（超长字符串直接头尾裁剪） */
function stripToBudget(msg: ChatMessage, maxChars: number): unknown {
  if (typeof msg.content === 'string') return clip(msg.content, maxChars);
  if (!Array.isArray(msg.content)) return msg.content;
  return msg.content.map((raw) => {
    if (!raw || typeof raw !== 'object') return raw;
    const part = raw as ContentPart;
    if (part.type === 'text' && typeof part.text === 'string') {
      return { ...part, text: clip(part.text, maxChars) };
    }
    return part;
  });
}

/** 单条消息的 token 估算 */
function messageTokens(msg: ChatMessage): number {
  if (typeof msg.content === 'string') return estimateTokens(msg.content);
  if (!Array.isArray(msg.content)) return 0;
  let total = 0;
  for (const part of msg.content) {
    total += estimateTokens(partToText(part as ContentPart));
  }
  return total;
}

/** 按用户轮次分组：每轮以 user 消息开头，包含其后的 assistant/tool 消息 */
function groupByTurns(messages: ChatMessage[]): ChatMessage[][] {
  const turns: ChatMessage[][] = [];
  for (const msg of messages) {
    if (msg.role === 'user' || turns.length === 0) {
      turns.push([msg]);
    } else {
      turns[turns.length - 1].push(msg);
    }
  }
  return turns;
}

/** 从轮次开头裁掉孤立的 tool 消息 */
function dropDanglingPrefix(turn: ChatMessage[]): ChatMessage[] {
  let start = 0;
  while (start < turn.length && turn[start].role === 'tool') start++;
  return turn.slice(start);
}

/**
 * 清理不成对的工具调用/结果。
 *
 * ai SDK 在请求前会校验：assistant 的每个 tool-call 必须有对应 tool-result，
 * 否则抛 AI_MissingToolResultsError。裁剪（按条数/按轮次）可能把配对拆散，
 * 这里统一兜底：
 * - 丢弃没有结果的 tool-call（正在等待审批的除外，它由 approval-request 关联）
 * - 丢弃没有对应 tool-call 的 tool-result
 * - 丢弃清空后的 tool 消息
 */
function sanitizeToolPairs(messages: ChatMessage[]): ChatMessage[] {
  const callIds = new Set<string>();
  const approvalCallIds = new Set<string>();
  const resultIds = new Set<string>();

  for (const msg of messages) {
    if (!Array.isArray(msg.content)) continue;
    for (const raw of msg.content) {
      if (!raw || typeof raw !== 'object') continue;
      const part = raw as ContentPart;
      const id = typeof part.toolCallId === 'string' ? part.toolCallId : '';
      if (!id) continue;
      if (msg.role === 'assistant') {
        if (part.type === 'tool-call') callIds.add(id);
        if (part.type === 'tool-approval-request') approvalCallIds.add(id);
      } else if (msg.role === 'tool' && part.type === 'tool-result') {
        resultIds.add(id);
      }
    }
  }

  return messages
    .map((msg) => {
      if (!Array.isArray(msg.content)) return msg;
      const filtered = msg.content.filter((raw) => {
        if (!raw || typeof raw !== 'object') return true;
        const part = raw as ContentPart;
        const id = typeof part.toolCallId === 'string' ? part.toolCallId : '';
        if (!id) return true;
        if (msg.role === 'assistant' && part.type === 'tool-call') {
          return resultIds.has(id) || approvalCallIds.has(id);
        }
        if (msg.role === 'assistant' && part.type === 'tool-approval-request') {
          return callIds.has(id);
        }
        if (msg.role === 'tool' && part.type === 'tool-result') {
          return callIds.has(id);
        }
        return true;
      });
      return { ...msg, content: filtered };
    })
    .filter((msg) => {
      if (msg.role === 'tool') return Array.isArray(msg.content) && msg.content.length > 0;
      // 清理后变空的 assistant 内容块会被 OpenAI 兼容接口判为非法消息，直接丢弃
      if (msg.role === 'assistant' && Array.isArray(msg.content)) return msg.content.length > 0;
      return true;
    });
}

// ==================== 前端预裁剪（同步） ====================

/**
 * 同步裁剪（前端预裁剪）：仅本地估算、不做摘要。
 *
 * 服务端由 pi 底座再做真正的压缩，这里只是避免把巨型历史发出去。
 */
export function trimMessagesForModel(
  messages: ChatMessage[],
  inputBudget: number = DEFAULT_INPUT_BUDGET,
): {
  messages: ChatMessage[];
  trimmed: boolean;
  droppedTurns: number;
  summarized: boolean;
  inputTokens: number;
} {
  const budget = Math.max(1000, inputBudget);
  const clipped = messages.map((m) => ({ ...m, content: trimMessageContent(m.content) }));
  let working = clipped;
  const msgLimit = messageLimitFor(budget);
  if (working.length > msgLimit) working = working.slice(-msgLimit);

  const turns = groupByTurns(working);
  const kept: ChatMessage[][] = [];
  let total = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    const turnTokens = turn.reduce((acc, m) => acc + messageTokens(m), 0);
    if (kept.length > 0 && total + turnTokens > budget) break;
    kept.unshift(turn);
    total += turnTokens;
  }

  let keptTurns = kept.length > 0 ? kept : [turns[turns.length - 1] || []];

  // 最新一轮自身超预算的硬兜底
  if (keptTurns.length === 1) {
    const only = keptTurns[0];
    const onlyTokens = only.reduce((acc, m) => acc + messageTokens(m), 0);
    if (onlyTokens > budget) {
      const lastUser = [...only].reverse().find((m) => m.role === 'user');
      const fallback = lastUser || only[only.length - 1];
      const maxChars = Math.floor(budget * 2 * 0.9);
      keptTurns = [[{ ...fallback, content: trimMessageContent(stripToBudget(fallback, maxChars)) }]];
    }
  }

  let result = dropDanglingPrefix(keptTurns.flat());
  result = sanitizeToolPairs(result);
  if (result.length === 0 && working.length > 0) {
    result = sanitizeToolPairs(working.slice(-1));
  }

  return {
    messages: result,
    trimmed: result.length !== messages.length || total > budget,
    droppedTurns: turns.length - keptTurns.length,
    summarized: false,
    inputTokens: result.reduce((acc, m) => acc + messageTokens(m), 0),
  };
}
