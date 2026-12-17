/**
 * 模型输入裁剪单测（node:test，零依赖）
 *
 * 覆盖纯计算部分：token 估算、system prompt 截断、消息预算裁剪、
 * 工具调用/结果配对清理（ai SDK 校验要求，清理不当会直接报错）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  messageLimitFor,
  estimateTokens,
  clipSystemPrompt,
  systemCharLimit,
  trimMessagesForModel,
  DEFAULT_INPUT_BUDGET,
  MAX_MESSAGES,
} from '../src/server/ai/messageTrim.ts';

test('messageLimitFor：下限 MAX_MESSAGES，上限 3000，按预算伸缩', () => {
  assert.equal(messageLimitFor(0), MAX_MESSAGES);
  // 180000/2000 = 90，被下限抬到 120
  assert.equal(messageLimitFor(180000), MAX_MESSAGES);
  assert.equal(messageLimitFor(1_000_000), 500);
  assert.equal(messageLimitFor(100_000_000), 3000);
});

test('estimateTokens：空串为 0，非空至少 1', () => {
  assert.equal(estimateTokens(''), 0);
  assert.ok(estimateTokens('a') >= 1);
});

test('estimateTokens：中文比等长 ASCII 更贵', () => {
  const cjk = estimateTokens('性能测试数据');
  const ascii = estimateTokens('abcdefgh');
  assert.ok(cjk > ascii);
});

test('estimateTokens：结构字符（数字/引号/括号）权重居中', () => {
  const structural = estimateTokens('12345678', );
  const ascii = estimateTokens('abcdefgh');
  // 数字按 /2.75 估，比纯字母 /4 更贵
  assert.ok(structural > ascii);
});

test('clipSystemPrompt：短文本原样返回', () => {
  assert.equal(clipSystemPrompt('short', 100), 'short');
});

test('clipSystemPrompt：超长保留头尾并标注截断', () => {
  const text = 'H'.repeat(700) + 'TAIL';
  const out = clipSystemPrompt(text, 100);
  assert.ok(out.length < text.length + 40);
  assert.match(out, /已截断/);
  assert.ok(out.startsWith('H'));
  assert.ok(out.endsWith('TAIL'));
});

test('systemCharLimit：按预算比例且不超过硬上限 60000', () => {
  assert.equal(systemCharLimit(DEFAULT_INPUT_BUDGET), Math.floor(DEFAULT_INPUT_BUDGET * 0.12 * 2));
  assert.equal(systemCharLimit(10_000_000), 60000);
});

test('trimMessagesForModel：短会话原样保留', () => {
  const messages = [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello' },
  ];
  const { messages: out } = trimMessagesForModel(messages, DEFAULT_INPUT_BUDGET);
  assert.deepEqual(out, messages);
});

test('trimMessagesForModel：超长文本被头尾裁剪', () => {
  const messages = [
    { role: 'user', content: 'x'.repeat(50000) },
  ];
  const { messages: out } = trimMessagesForModel(messages, 2000);
  assert.ok(out[0].content.length < 50000);
  assert.match(out[0].content, /已截断/);
});

test('trimMessagesForModel：丢弃无结果的 tool-call 与无调用的 tool-result', () => {
  const messages = [
    { role: 'user', content: 'go' },
    {
      role: 'assistant',
      content: [
        { type: 'tool-call', toolCallId: 'a', toolName: 'x', input: {} },
        { type: 'tool-call', toolCallId: 'b', toolName: 'y', input: {} },
      ],
    },
    {
      role: 'tool',
      content: [
        { type: 'tool-result', toolCallId: 'a', output: { value: 'ok' } },
        { type: 'tool-result', toolCallId: 'ghost', output: { value: 'no' } },
      ],
    },
  ];
  const { messages: out } = trimMessagesForModel(messages, DEFAULT_INPUT_BUDGET);
  const assistant = out.find((m) => m.role === 'assistant');
  const tool = out.find((m) => m.role === 'tool');
  assert.deepEqual(assistant.content.map((p) => p.toolCallId), ['a']);
  assert.deepEqual(tool.content.map((p) => p.toolCallId), ['a']);
});

test('trimMessagesForModel：等待审批的 tool-call 不因无结果被丢弃', () => {
  const messages = [
    {
      role: 'assistant',
      content: [
        { type: 'tool-call', toolCallId: 'a', toolName: 'x', input: {} },
        { type: 'tool-approval-request', toolCallId: 'a' },
      ],
    },
  ];
  const { messages: out } = trimMessagesForModel(messages, DEFAULT_INPUT_BUDGET);
  const assistant = out.find((m) => m.role === 'assistant');
  assert.deepEqual(assistant.content.map((p) => p.type), ['tool-call', 'tool-approval-request']);
});

test('trimMessagesForModel：清理后变空的 assistant 消息被丢弃', () => {
  const messages = [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'orphan', toolName: 'x', input: {} }] },
  ];
  const { messages: out } = trimMessagesForModel(messages, DEFAULT_INPUT_BUDGET);
  assert.equal(out.length, 1);
  assert.equal(out[0].role, 'user');
});

test('trimMessagesForModel：预算足够时返回空 trimmed 标记', () => {
  const res = trimMessagesForModel([{ role: 'user', content: 'hi' }], DEFAULT_INPUT_BUDGET);
  assert.equal(res.trimmed, false);
});
