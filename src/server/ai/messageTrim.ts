/** 模型输入裁剪：防止会话历史无限增长撑爆上下文窗口
 *
 * 背景：AI 助手会把整段会话历史回传给模型，工具结果（报告列表、拓扑详情、
 * 任务日志等）单条就可能几十万字符，累积后超过模型上下文直接报
 * `maximum context length` 错误。
 *
 * 设计要点：
 * 1. **预算不再写死**：`budget` 由 `modelInfo.getModelCapabilities()` 在运行时
 *    探测（vLLM 的 max_model_len / 环境变量 / 兜底），模型窗口变大后自动放宽，
 *    不会被旧上限卡住浪费空间；
 * 2. **计数尽量精确**：服务端有 `/tokenize` 时用它，否则按内容类型分流估算
 *    （中文 ~1.9 字符/token、英文 ~4.0、JSON ~2.75），比统一「2 字符/token」
 *    对英文场景省一倍预算；
 * 3. **滚动摘要**：装不下的旧轮次不直接丢弃，而是压成每条一句的摘要放在最前面，
 *    大窗口下能保留的完整轮次更多，小窗口下也不丢「分析过什么」；
 * 4. 裁剪后清理不成对的 tool-call / tool-result（否则 SDK 报 MissingToolResults）。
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

/** 消息的可读文本（用于摘要） */
function messageText(msg: ChatMessage): string {
  if (typeof msg.content === 'string') return msg.content;
  if (!Array.isArray(msg.content)) return '';
  return msg.content
    .map((raw) => {
      if (!raw || typeof raw !== 'object') return '';
      const part = raw as ContentPart;
      if (part.type === 'text' && typeof part.text === 'string') return part.text;
      if (part.type === 'tool-call') return `[调用 ${String(part.toolName)}]`;
      if (part.type === 'tool-result') return '[工具结果]';
      return '';
    })
    .filter(Boolean)
    .join(' ');
}

/** 把被丢弃的轮次压缩成一段摘要消息（每轮一句） */
function summarizeTurns(turns: ChatMessage[][], perTurnChars = 160): ChatMessage | null {
  if (turns.length === 0) return null;
  const lines: string[] = [];
  for (const turn of turns) {
    const user = turn.find((m) => m.role === 'user');
    const assistant = [...turn].reverse().find((m) => m.role === 'assistant');
    const q = user ? messageText(user).slice(0, perTurnChars).replace(/\s+/g, ' ') : '';
    const a = assistant ? messageText(assistant).slice(0, perTurnChars).replace(/\s+/g, ' ') : '';
    if (!q && !a) continue;
    lines.push(`- 问：${q}${a ? `\n  答：${a}` : ''}`);
  }
  if (lines.length === 0) return null;
  return {
    role: 'user',
    content:
      `【更早的对话摘要（共 ${turns.length} 轮，原文已省略以节省上下文）】\n` +
      lines.join('\n'),
  };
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

// ==================== 核心裁剪 ====================

export interface TrimOptions {
  /** 输入 token 预算；缺省用 DEFAULT_INPUT_BUDGET */
  inputBudget?: number;
  /** 精确/自定义 token 计数；缺省用本地估算 */
  countTokens?: (text: string) => Promise<number>;
  /** 是否启用滚动摘要（默认 true）；关闭后旧轮次直接丢弃 */
  summarize?: boolean;
}

export interface TrimResult {
  messages: ChatMessage[];
  trimmed: boolean;
  droppedTurns: number;
  /** 是否插入过历史摘要 */
  summarized: boolean;
  /** 估算后的输入 token 数 */
  inputTokens: number;
}

/** 估算一组消息的 token 数（可异步用精确计数器） */
async function countMessages(
  messages: ChatMessage[],
  countTokens?: (text: string) => Promise<number>,
): Promise<number> {
  if (!countTokens) return messages.reduce((acc, m) => acc + messageTokens(m), 0);
  let total = 0;
  for (const msg of messages) {
    const text = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content);
    total += await countTokens(text);
  }
  return total;
}

/**
 * 裁剪发给模型的消息历史（异步版：支持精确计数与滚动摘要）。
 *
 * 保证：
 * - 单条工具结果不超过 MAX_TOOL_RESULT_CHARS；
 * - 总 token 不超过 inputBudget；
 * - 首条不是孤立 tool 消息；tool-call/result 成对。
 */
export async function trimMessagesForModelAsync(
  messages: ChatMessage[],
  options: TrimOptions = {},
): Promise<TrimResult> {
  const budget = Math.max(1000, options.inputBudget ?? DEFAULT_INPUT_BUDGET);
  const summarize = options.summarize !== false;

  // 1. 单条内容截断
  const clipped = messages.map((m) => ({ ...m, content: trimMessageContent(m.content) }));

  // 2. 条数上限（保留最新）；预算越大允许保留越多条
  let working = clipped;
  const msgLimit = messageLimitFor(budget);
  if (working.length > msgLimit) working = working.slice(-msgLimit);

  // 3. 从后往前装入轮次，直到预算用完
  const turns = groupByTurns(working);
  const kept: ChatMessage[][] = [];
  const dropped: ChatMessage[][] = [];
  let total = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    const turnTokens = await countMessages(turn, options.countTokens);
    if (kept.length > 0 && total + turnTokens > budget) {
      // 剩余更早的轮次全部进入摘要
      dropped.push(...turns.slice(0, i + 1).reverse());
      break;
    }
    kept.unshift(turn);
    total += turnTokens;
  }

  let keptTurns = kept.length > 0 ? kept : [turns[turns.length - 1] || []];

  // 4. 最新一轮自身就超预算：退化为「最后一条 user 消息」并压到预算内
  if (keptTurns.length === 1) {
    const only = keptTurns[0];
    const onlyTokens = await countMessages(only, options.countTokens);
    if (onlyTokens > budget) {
      const lastUser = [...only].reverse().find((m) => m.role === 'user');
      const fallback = lastUser || only[only.length - 1];
      // 2 字符 ≈ 1 token（保守），再留 10% 余量
      const maxChars = Math.floor(budget * 2 * 0.9);
      keptTurns = [[{ ...fallback, content: trimMessageContent(stripToBudget(fallback, maxChars)) }]];
      if (dropped.length === 0 && turns.length > 1) {
        dropped.push(...turns.slice(0, -1).reverse());
      }
    }
  }

  let result = keptTurns.flat();
  // 5. 首条不能是孤立 tool 消息
  result = dropDanglingPrefix(result);
  // 6. 清理失配的 tool-call / tool-result
  result = sanitizeToolPairs(result);

  // 7. 滚动摘要：把丢弃的轮次压成一段放在最前，保住「分析过什么」
  let summarized = false;
  if (summarize && dropped.length > 0) {
    const summary = summarizeTurns(dropped.slice().reverse());
    if (summary) {
      const summaryTokens = await countMessages([summary], options.countTokens);
      // 摘要自身也受预算约束，但优先级高于继续保留完整旧轮
      if (summaryTokens <= budget * 0.25) {
        result = [summary, ...result];
        summarized = true;
      }
    }
  }

  if (result.length === 0 && working.length > 0) {
    result = sanitizeToolPairs(working.slice(-1));
  }

  const inputTokens = await countMessages(result, options.countTokens);

  return {
    messages: result,
    trimmed: result.length !== messages.length || inputTokens > budget,
    droppedTurns: turns.length - keptTurns.length,
    summarized,
    inputTokens,
  };
}

/**
 * 同步裁剪（前端预裁剪 / 无探测能力时使用）：仅本地估算、不做摘要。
 *
 * 服务端会用异步版再裁一次，因此这里可以宽松一些。
 */
export function trimMessagesForModel(
  messages: ChatMessage[],
  inputBudget: number = DEFAULT_INPUT_BUDGET,
): TrimResult {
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
