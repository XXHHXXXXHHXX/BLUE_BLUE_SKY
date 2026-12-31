/** 模型服务 provider
 *
 * 为什么需要自定义 fetch，两个坑：
 * 1. Node 内置 fetch（undici）默认 headersTimeout = 300s。共享 vLLM 负载高时可能
 *    排队数分钟才返回响应头，超时后 AI SDK 按 isRetryable 重试 2 次，最终抛
 *    `Cannot connect to API: Headers Timeout Error`。→ 换成长超时的 Agent。
 * 2. 部分部署环境（如 141.61.5.137）只能通过 http_proxy 访问模型服务，直连会
 *    `Connect Timeout Error`。而自定义 Agent 不读环境变量代理。→ 改用
 *    EnvHttpProxyAgent，它按 http_proxy / https_proxy / no_proxy 自动选择代理，
 *    未配置代理时等价于直连。
 */
import { createOpenAI } from '@ai-sdk/openai';
import { EnvHttpProxyAgent, fetch as undiciFetch } from 'undici';

/** 等待模型返回响应头的上限（共享推理服务排队 + 推理模型长思考可能超过 10 分钟）。
 * 必须与 pi 侧单请求超时（model.ts REQUEST_TIMEOUT_MS=30min）对齐，否则模型还在
 * 思考就被 undici 按 10min 掐断 → `UND_ERR_HEADERS_TIMEOUT`，表现为「没回复」。 */
const HEADERS_TIMEOUT_MS = 30 * 60 * 1000;
/** 建连上限（经代理建连可能稍慢） */
const CONNECT_TIMEOUT_MS = 30 * 1000;

// EnvHttpProxyAgent 会把其余选项透传给内部的 Agent / ProxyAgent
const agent = new EnvHttpProxyAgent({
  headersTimeout: HEADERS_TIMEOUT_MS,
  connectTimeout: CONNECT_TIMEOUT_MS,
  // 流式响应可能持续很久，body 不设超时（由上层 abort 控制）
  bodyTimeout: 0,
});

/** 供 AI SDK 使用的 fetch：走环境变量代理 + 长超时 */
const aiFetch = ((input: Parameters<typeof undiciFetch>[0], init?: Parameters<typeof undiciFetch>[1]) =>
  undiciFetch(input, { ...init, dispatcher: agent })) as unknown as typeof globalThis.fetch;

/** 对外暴露 fetch，供模型信息探测 / 精确 token 计数复用同一套代理与超时配置 */
export const aiFetchImpl = aiFetch;

export const aiProvider = createOpenAI({
  baseURL: process.env.AI_BASE_URL,
  apiKey: process.env.AI_API_KEY,
  fetch: aiFetch,
});
