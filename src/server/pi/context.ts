/** ai-SDK 风格的历史 ⇄ pi 消息，以及基于 pi 的上下文压缩
 *
 * 前端沿用的历史结构（与旧 ai SDK 一致）：
 *   { role: 'user'|'assistant'|'tool', content: string | ContentPart[] }
 * ContentPart 可能是 text / tool-call / tool-result / tool-approval-request /
 * tool-approval-response。
 *
 * pi 只认 4 种消息：system / user / assistant / toolResult。这里做双向翻译，
 * 并处理两件业务语义：
 * - **审批**：请求里带 `tool-approval-response`（approved）时，服务端直接执行
 *   对应工具并补出 toolResult；拒绝则补一条「用户拒绝执行」的错误结果。
 * - **配对兜底**：任何没有结果的 tool-call 补一条错误结果，避免非法历史。
 *
 * 上下文压缩不再自己实现：直接用 pi-coding-agent 的 `generateSummary` /
 * `estimateTokens` / `shouldCompact`，把超预算的旧消息压成一段摘要。
 */
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import type {
  AssistantMessage,
  Message,
  Model,
  ToolCall,
  ToolResultMessage,
  Usage,
} from '@earendil-works/pi-ai';
import { estimateTokens, generateSummary, shouldCompact } from '@earendil-works/pi-coding-agent';
import type { AiToolContext, AiToolSpec } from '../ai/pluginTypes';
import { PROVIDER_ID } from './model';

type ContentPart = Record<string, any>;
export interface RawMessage {
  role: string;
  content: unknown;
}

/** 单条工具结果文本上限（防止一条结果独占整个窗口） */
const MAX_TOOL_RESULT_CHARS = 4000;
const MAX_TEXT_CHARS = 20000;

const EMPTY_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.7);
  const tail = max - head;
  return `${text.slice(0, head)}\n…（已截断 ${text.length - max} 字符）…\n${text.slice(-tail)}`;
}

function partsOf(content: unknown): ContentPart[] {
  if (Array.isArray(content)) return content as ContentPart[];
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return [];
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  return partsOf(content)
    .filter((p) => p?.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text as string)
    .join('');
}

function timestampOf(msg: RawMessage): number {
  const ts = (msg as unknown as Record<string, unknown>).timestamp;
  return typeof ts === 'number' ? ts : Date.now();
}

/** 从历史里收集 approvalId → {toolCallId, toolName, input} */
function collectApprovals(messages: RawMessage[]): Map<string, { toolCallId: string; toolName: string; input: unknown }> {
  const map = new Map<string, { toolCallId: string; toolName: string; input: unknown }>();
  for (const msg of messages) {
    if (msg.role !== 'assistant') continue;
    const calls = new Map<string, { toolName: string; input: unknown }>();
    for (const part of partsOf(msg.content)) {
      if (part.type === 'tool-call' && part.toolCallId) {
        calls.set(String(part.toolCallId), { toolName: String(part.toolName || ''), input: part.input });
      }
    }
    for (const part of partsOf(msg.content)) {
      if (part.type === 'tool-approval-request' && part.approvalId && part.toolCallId) {
        const call = calls.get(String(part.toolCallId));
        map.set(String(part.approvalId), {
          toolCallId: String(part.toolCallId),
          toolName: call?.toolName || '',
          input: call?.input,
        });
      }
    }
  }
  return map;
}

export interface ConvertResult {
  /** 已经可以喂给 pi 的消息（不含最后的用户输入） */
  messages: AgentMessage[];
  /** 审批通过后由服务端执行的结果（需要回推给前端展示） */
  preExecuted: Array<{ toolCallId: string; toolName: string; output: unknown; isError: boolean }>;
}

export interface ConvertOptions {
  clientId?: string;
  /** 审批通过后服务端执行工具时的上下文。必须与 pi 工具循环共用同一个运行级对象：
   *  同一请求里 AI 可能先分叉出分支，审批通过的 saveJobResultToBranch 才知道该写到哪个节点。 */
  toolCtx?: AiToolContext;
  specs: AiToolSpec[];
}

/**
 * 历史 → pi 消息。
 *
 * 返回的是完整历史（含最后一条用户消息）；调用方据此决定 prompt 还是 continue。
 */
export async function convertHistory(raw: RawMessage[], options: ConvertOptions): Promise<ConvertResult> {
  const specsByName = new Map(options.specs.map((s) => [s.name, s]));
  const approvals = collectApprovals(raw);
  const messages: AgentMessage[] = [];
  const preExecuted: ConvertResult['preExecuted'] = [];
  /** toolCallId → 是否已经有结果 */
  const resultIds = new Set<string>();

  for (const msg of raw) {
    if (msg.role === 'user') {
      const text = textOf(msg.content);
      if (!text) continue;
      messages.push({ role: 'user', content: clip(text, MAX_TEXT_CHARS), timestamp: timestampOf(msg) });
      continue;
    }

    if (msg.role === 'assistant') {
      const content: AssistantMessage['content'] = [];
      for (const part of partsOf(msg.content)) {
        if (part.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
          content.push({ type: 'text', text: clip(part.text, MAX_TEXT_CHARS) });
        } else if (part.type === 'tool-call' && part.toolCallId) {
          content.push({
            type: 'toolCall',
            id: String(part.toolCallId),
            name: String(part.toolName || ''),
            arguments: (part.input && typeof part.input === 'object' ? part.input : {}) as ToolCall['arguments'],
          });
        }
        // tool-approval-request 只是 UI 元数据，模型不需要
      }
      if (content.length === 0) continue;
      messages.push({
        role: 'assistant',
        content,
        api: 'openai-completions',
        provider: PROVIDER_ID,
        model: process.env.AI_MODEL_NAME || '',
        usage: EMPTY_USAGE,
        stopReason: 'toolUse',
        timestamp: timestampOf(msg),
      });
      continue;
    }

    if (msg.role === 'tool') {
      for (const part of partsOf(msg.content)) {
        if (part.type === 'tool-result' && part.toolCallId) {
          const output = part.output && typeof part.output === 'object' && 'value' in part.output ? part.output.value : part.output;
          const text = typeof output === 'string' ? output : JSON.stringify(output ?? null);
          resultIds.add(String(part.toolCallId));
          messages.push({
            role: 'toolResult',
            toolCallId: String(part.toolCallId),
            toolName: String(part.toolName || ''),
            content: [{ type: 'text', text: clip(text, MAX_TOOL_RESULT_CHARS) }],
            isError: false,
            timestamp: timestampOf(msg),
          });
        } else if (part.type === 'tool-approval-response' && part.approvalId) {
          const target = approvals.get(String(part.approvalId));
          if (!target) continue;
          const spec = specsByName.get(target.toolName);
          let text = '';
          let isError = false;
          let output: unknown = null;
          if (part.approved === true && spec?.execute) {
            try {
              output = await spec.execute(
                (target.input || {}) as Record<string, unknown>,
                options.toolCtx ?? { clientId: options.clientId },
              );
              text = typeof output === 'string' ? output : JSON.stringify(output ?? null);
            } catch (err) {
              isError = true;
              output = { error: err instanceof Error ? err.message : '执行失败' };
              text = JSON.stringify(output);
            }
          } else if (part.approved === true) {
            isError = true;
            output = { error: '该工具无法由服务端执行' };
            text = JSON.stringify(output);
          } else {
            isError = true;
            output = { rejected: true, message: '用户拒绝执行该操作' };
            text = JSON.stringify(output);
          }
          resultIds.add(target.toolCallId);
          preExecuted.push({ toolCallId: target.toolCallId, toolName: target.toolName, output, isError });
          messages.push({
            role: 'toolResult',
            toolCallId: target.toolCallId,
            toolName: target.toolName,
            content: [{ type: 'text', text: clip(text, MAX_TOOL_RESULT_CHARS) }],
            isError,
            timestamp: timestampOf(msg),
          });
        }
      }
    }
  }

  // 配对兜底：没有结果的 tool-call 补一条错误结果（历史可能被前端清理过）
  const patched: AgentMessage[] = [];
  for (const msg of messages) {
    patched.push(msg);
    if (msg.role !== 'assistant') continue;
    for (const block of msg.content) {
      if (block.type !== 'toolCall') continue;
      if (resultIds.has(block.id)) continue;
      resultIds.add(block.id);
      patched.push({
        role: 'toolResult',
        toolCallId: block.id,
        toolName: block.name,
        content: [{ type: 'text', text: '工具未执行（缺少结果）' }],
        isError: true,
        timestamp: Date.now(),
      });
    }
  }

  return { messages: patched, preExecuted };
}

/** 把 pi 消息转回 LLM 消息（pi 的 convertToLlm 契约要求不能抛错） */
export function toLlmMessages(messages: AgentMessage[]): Message[] {
  return messages.filter(
    (m): m is Message => m.role === 'system' || m.role === 'user' || m.role === 'assistant' || m.role === 'toolResult',
  );
}

function totalTokens(messages: AgentMessage[]): number {
  return messages.reduce((acc, m) => acc + estimateTokens(m), 0);
}

export interface CompactOptions {
  model: Model<any>;
  streamFn: StreamFn;
  apiKey?: string;
  contextWindow: number;
  signal?: AbortSignal;
  /** system prompt + 工具声明的固定占用（token）；压缩阈值要扣掉它 */
  reservedOverheadTokens?: number;
}

/**
 * 用 pi 的压缩能力裁剪历史。
 *
 * 阈值与 pi 一致（窗口 − reserve），保留最近约 15% 窗口的原文，
 * 更早的消息用 `generateSummary` 生成结构化摘要（LLM 摘要，非字符截断）。
 * 摘要生成失败时降级为「保留最近轮次」，不影响本轮对话。
 */
export async function compactHistory(
  messages: AgentMessage[],
  options: CompactOptions,
): Promise<{ messages: AgentMessage[]; compacted: boolean; tokensBefore: number }> {
  const tokensBefore = totalTokens(messages);
  // 预留：窗口的 8%，夹在 [2k, 16k]（小窗口不能被固定 16k 直接吃光）
  const reserveTokens = Math.min(16_384, Math.max(2_048, Math.floor(options.contextWindow * 0.08)));
  // system prompt 与工具声明是每轮必带的固定开销，压缩阈值和可用预算都要扣掉
  const overhead = Math.max(0, options.reservedOverheadTokens ?? 0);
  const effectiveWindow = Math.max(1000, options.contextWindow - overhead);
  const settings = { enabled: true, reserveTokens, keepRecentTokens: Math.floor(effectiveWindow * 0.15) };

  if (!shouldCompact(tokensBefore, effectiveWindow, settings)) {
    return { messages, compacted: false, tokensBefore };
  }

  // 从后往前保留最近的消息，直到攒够 keepRecentTokens
  let keepFrom = messages.length;
  let kept = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    kept += estimateTokens(messages[i]);
    keepFrom = i;
    if (kept >= settings.keepRecentTokens) break;
  }
  // 保留段不能以 toolResult 开头（缺配对的 tool-call）
  while (keepFrom < messages.length && messages[keepFrom].role === 'toolResult') keepFrom++;

  const older = messages.slice(0, keepFrom);
  const recent = messages.slice(keepFrom);
  if (older.length === 0) return { messages, compacted: false, tokensBefore };

  try {
    const summary = await generateSummary(
      older,
      options.model,
      reserveTokens,
      options.apiKey,
      undefined,
      options.signal,
      undefined,
      undefined,
      undefined,
      options.streamFn,
    );
    // 摘要自身也受窗口约束（小窗口下不能一段摘要就占满），最多占预算的 35%
    const summaryAllowance = Math.floor(Math.max(1000, effectiveWindow - reserveTokens) * 0.35 * 2);
    const summaryMessage: AgentMessage = {
      role: 'user',
      content:
        '【更早对话的摘要（由底座自动压缩，原文已省略）】\n' +
        clip(summary, Math.min(MAX_TEXT_CHARS, summaryAllowance)),
      timestamp: Date.now(),
    };
    const merged = [summaryMessage, ...recent];
    // 摘要 + 原文仍可能超过窗口（例如最近一轮本身就巨大），再压一次
    if (totalTokens(merged) > effectiveWindow - reserveTokens) {
      return { messages: fitToBudget(merged, effectiveWindow, reserveTokens), compacted: true, tokensBefore };
    }
    return { messages: merged, compacted: true, tokensBefore };
  } catch (err) {
    console.warn('[AI Agent] 摘要压缩失败，降级为截断最近轮次:', err instanceof Error ? err.message : err);
    // 降级也要保证不超窗口：单条消息可能本身就几万 token，按比例压到预算内
    return { messages: fitToBudget(recent, effectiveWindow, reserveTokens), compacted: true, tokensBefore };
  }
}

/** 把一组消息压到预算内：保留最后一条（本轮诉求），其余按可用预算等分裁剪 */
function fitToBudget(messages: AgentMessage[], contextWindow: number, reserveTokens: number): AgentMessage[] {
  const budget = Math.max(1000, contextWindow - reserveTokens);
  if (messages.length === 0) return messages;
  const perMessage = Math.floor(budget / messages.length);
  const out: AgentMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    const isLast = i === messages.length - 1;
    // 估算值单位是 token，按 2 字符/token 折算可用字符数，留 10% 余量
    const allowance = Math.floor((isLast ? budget : perMessage) * 2 * 0.9);
    out.push(clipMessage(msg, allowance));
  }
  // 裁剪后仍需清理「以 toolResult 开头」的情况
  let start = 0;
  while (start < out.length && out[start].role === 'toolResult') start++;
  return out.slice(start);
}

function clipMessage(msg: AgentMessage, maxChars: number): AgentMessage {
  if (msg.role === 'user') {
    const text = typeof msg.content === 'string' ? msg.content : textOf(msg.content);
    return { ...msg, content: clip(text, maxChars) };
  }
  if (msg.role === 'assistant') {
    return {
      ...msg,
      content: msg.content.map((block) =>
        block.type === 'text' ? { ...block, text: clip(block.text, maxChars) } : block,
      ),
    };
  }
  if (msg.role === 'toolResult') {
    return {
      ...msg,
      content: msg.content.map((block) =>
        block.type === 'text' ? { ...block, text: clip(block.text, maxChars) } : block,
      ),
    };
  }
  return msg;
}

export type { ToolResultMessage };
