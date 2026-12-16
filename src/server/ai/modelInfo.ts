/** 模型能力探测与精确 token 计数
 *
 * 为什么要这一层：上下文裁剪的预算如果写死，模型窗口从 512k 涨到 1M/2M 后
 * 会一直按旧上限裁，白白浪费空间；反向如果换到更小的模型又会被撑爆。
 * 这里在运行时探测「窗口多大」，并尽量用服务端分词器做精确计数。
 *
 * 能力来源（优先级从高到低）：
 * 1. 环境变量 `AI_CONTEXT_WINDOW` / `AI_MAX_OUTPUT_TOKENS`：显式覆盖，最可控；
 * 2. `GET {baseURL}/models` 返回的 `max_model_len`（vLLM 提供）；
 * 3. 兜底默认值（512k 窗口）。
 *
 * 计数来源（优先级从高到低）：
 * 1. `POST {baseURL}/tokenize`（vLLM 提供，返回 count）：精确；
 * 2. 本地按内容类型分流的估算：中文 ~1.96 字符/token、英文 ~4.2、JSON ~2.8。
 *    实测误差远小于早期「统一 2 字符/token」（对英文会高估一倍，纯浪费预算）。
 *
 * 两条路径都有缓存 + 失败降级，且探测失败不会阻塞对话。
 */
import { aiFetchImpl } from './provider';

/** vLLM 的 /tokenize 请求体（OpenAI 兼容服务可能没有该端点） */
const DEFAULT_CONTEXT_WINDOW = 512_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 32_000;
/** 给工具 schema / system prompt 预留的最小空间（按窗口比例另算，取两者较大） */
const MIN_RESERVE_TOKENS = 20_000;

export interface ModelCapabilities {
  /** 模型窗口上限 */
  contextWindow: number;
  /** 单次请求允许的输出上限 */
  maxOutputTokens: number;
  /** 预留给 system prompt / 工具 schema / 安全余量的 token */
  reserveTokens: number;
  /** 可用于对话输入的 token 预算 */
  inputBudget: number;
  /** 能力来源，便于排查 */
  source: 'env' | 'probe' | 'default';
  /** 模型名 */
  modelName: string;
}

export interface TokenCounter {
  /** 计数方法：server=服务端分词器，local=本地估算 */
  kind: 'server' | 'local';
  count: (text: string) => Promise<number>;
}

function numFromEnv(name: string): number | null {
  const raw = process.env[name];
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** 根据上下文窗口推算各段预算 */
export function buildCapabilities(
  contextWindow: number,
  maxOutputTokens: number,
  source: ModelCapabilities['source'],
  modelName: string,
): ModelCapabilities {
  // 预留：窗口的 8% 与 20k 取大（工具 schema + system prompt 都算在这里）
  const reserve = Math.max(MIN_RESERVE_TOKENS, Math.round(contextWindow * 0.08));
  // 输出上限不能超过窗口的一半，否则输入预算会变成负数
  const maxOut = Math.min(maxOutputTokens, Math.floor(contextWindow / 2));
  const inputBudget = Math.max(1_000, contextWindow - maxOut - reserve);
  return {
    contextWindow,
    maxOutputTokens: maxOut,
    reserveTokens: reserve,
    inputBudget,
    source,
    modelName,
  };
}

let cachedCapabilities: { key: string; value: ModelCapabilities } | null = null;

/** 探测模型的上下文能力（带缓存；失败时降级为默认值） */
export async function getModelCapabilities(modelName: string): Promise<ModelCapabilities> {
  const cacheKey = `${process.env.AI_BASE_URL || ''}|${modelName}`;
  if (cachedCapabilities?.key === cacheKey) return cachedCapabilities.value;

  const envWindow = numFromEnv('AI_CONTEXT_WINDOW');
  const envOutput = numFromEnv('AI_MAX_OUTPUT_TOKENS') || DEFAULT_MAX_OUTPUT_TOKENS;

  // 1) 显式环境变量优先：用户明确知道自己在做什么时以配置为准
  if (envWindow) {
    const value = buildCapabilities(envWindow, envOutput, 'env', modelName);
    cachedCapabilities = { key: cacheKey, value };
    return value;
  }

  // 2) 探测 /models 的 max_model_len
  try {
    const base = (process.env.AI_BASE_URL || '').replace(/\/$/, '');
    if (base) {
      const res = await aiFetchImpl(`${base}/models`, {
        headers: { Authorization: `Bearer ${process.env.AI_API_KEY || ''}` },
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) {
        const data = (await res.json()) as {
          data?: Array<{ id?: string; max_model_len?: number }>;
        };
        const hit =
          data.data?.find((m) => m.id === modelName) ??
          data.data?.find((m) => typeof m.max_model_len === 'number');
        if (hit?.max_model_len && Number.isFinite(hit.max_model_len)) {
          const value = buildCapabilities(hit.max_model_len, envOutput, 'probe', modelName);
          cachedCapabilities = { key: cacheKey, value };
          return value;
        }
      }
    }
  } catch (err) {
    console.warn('[ModelInfo] 探测模型窗口失败，使用默认值:', err instanceof Error ? err.message : err);
  }

  // 3) 兜底
  const value = buildCapabilities(DEFAULT_CONTEXT_WINDOW, envOutput, 'default', modelName);
  cachedCapabilities = { key: cacheKey, value };
  return value;
}

// ==================== 精确 token 计数 ====================

/**
 * 本地估算：按内容类型分流的字符/token 比。
 *
 * 实测（DeepSeek-V4.1 的 vLLM 分词器）：
 *  - 纯中文 1.96 字符/token
 *  - 纯英文 4.18 字符/token
 *  - JSON   2.83 字符/token
 * 取偏保守（略高估 token，宁少勿爆）的中值：中文 1.9、英文 4.0、JSON 2.75。
 */
function estimateLocal(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let ascii = 0;
  let punctuation = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code > 0x2e80) cjk++;
    else if ((code >= 48 && code <= 57) || code === 44 || code === 58 || code === 123 || code === 125 || code === 91 || code === 93 || code === 34) punctuation++;
    else ascii++;
  }
  // 数字/JSON 标点按 2.75，ASCII 字母按 4.0，CJK 按 1.9
  const tokens = cjk / 1.9 + ascii / 4.0 + punctuation / 2.75;
  return Math.max(1, Math.ceil(tokens));
}

let serverTokenizeDisabled = false;

/** 服务端 /tokenize 是否可用（探测一次后缓存结论） */
async function serverTokenize(text: string, modelName: string): Promise<number | null> {
  if (serverTokenizeDisabled) return null;
  const base = (process.env.AI_BASE_URL || '').replace(/\/$/, '');
  if (!base) return null;
  try {
    const res = await aiFetchImpl(`${base}/tokenize`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.AI_API_KEY || ''}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ model: modelName, prompt: text }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      // 404/405 等说明服务没有这个端点，后续不再尝试
      if (res.status === 404 || res.status === 405) serverTokenizeDisabled = true;
      return null;
    }
    const data = (await res.json()) as { count?: number };
    return typeof data.count === 'number' ? data.count : null;
  } catch {
    return null;
  }
}

/**
 * 获取一个可用的令牌计数器。
 *
 * 服务端分词器精确但每次要发请求；裁剪场景下我们会先把「候选消息」整体
 * 拼一次再计数，通常每轮 1~2 次请求，可接受。若服务端不支持则退回本地估算。
 */
export function getTokenCounter(modelName: string): TokenCounter {
  return {
    kind: serverTokenizeDisabled ? 'local' : 'server',
    count: async (text: string) => {
      const server = await serverTokenize(text, modelName);
      return server ?? estimateLocal(text);
    },
  };
}

/** 仅供测试 / 需要同步估算时使用 */
export function estimateTokensLocal(text: string): number {
  return estimateLocal(text);
}

/** 清空缓存（配置变更 / 测试用） */
export function resetModelInfoCache() {
  cachedCapabilities = null;
  serverTokenizeDisabled = false;
}
