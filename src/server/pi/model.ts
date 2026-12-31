/** pi 模型适配：把蓝天使用的 OpenAI 兼容服务注册成 pi 的 provider
 *
 * pi 的底座（@earendil-works/pi-ai / pi-agent-core）只认自己的 Model 描述，
 * 这里负责三件事：
 * 1. 用 `createModels()` + `createProvider()` 注册一个 `bluesky` provider，
 *    baseURL / apiKey 来自 .env.local（vLLM 的 `/v1` OpenAI 兼容接口）；
 * 2. 把蓝天的长超时 + 环境变量代理 fetch（`aiFetchImpl`）注入每次请求；
 * 3. 窗口大小复用 `modelInfo.getModelCapabilities()` 的探测结果（/models 的
 *    max_model_len 或 AI_CONTEXT_WINDOW），这样模型窗口变大时 pi 的压缩阈值
 *    与前端预算自动跟着变，不再写死。
 */
import { createModels, createProvider, type MutableModels } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/compat';
import type { Model, SimpleStreamOptions } from '@earendil-works/pi-ai';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import { aiFetchImpl } from '../ai/provider';
import { getModelCapabilities } from '../ai/modelInfo';

/** provider id：只在服务端内部使用 */
const PROVIDER_ID = 'bluesky';
/** 兜底窗口 / 输出上限（探测失败时） */
const FALLBACK_CONTEXT_WINDOW = 512_000;
const FALLBACK_MAX_TOKENS = 32_000;

export interface PiRuntime {
  models: MutableModels;
  model: Model<'openai-completions'>;
  /** 供 pi Agent 使用的 streamFn（已注入自定义 fetch） */
  streamFn: StreamFn;
}

let cached: Promise<PiRuntime> | null = null;

function baseUrl(): string {
  const raw = process.env.AI_BASE_URL || 'https://api.openai.com/v1';
  return raw.replace(/\/+$/, '');
}

function apiKey(): string {
  return process.env.AI_API_KEY || 'not-needed';
}

/** 构造/复用 pi 运行时（每个进程一份，窗口能力变化需重启或调 resetPiRuntime） */
export async function getPiRuntime(): Promise<PiRuntime> {
  if (cached) return cached;

  cached = (async () => {
    const modelName = process.env.AI_MODEL_NAME || 'gpt-4o-mini';
    const capabilities = await getModelCapabilities(modelName).catch(() => null);
    const contextWindow = capabilities?.contextWindow ?? FALLBACK_CONTEXT_WINDOW;
    // 输出上限不能超过窗口本身（小窗口下按 1/4 收敛）
    const maxTokens = Math.min(
      capabilities?.maxOutputTokens ?? FALLBACK_MAX_TOKENS,
      Math.max(512, Math.floor(contextWindow / 4)),
    );

    const url = baseUrl();
    const model: Model<'openai-completions'> = {
      id: modelName,
      name: modelName,
      api: 'openai-completions',
      provider: PROVIDER_ID,
      baseUrl: url,
      // vLLM 部署的模型只处理文本
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      // dsv41 是推理模型，思考过程通过 reasoning-delta 推给前端
      reasoning: true,
      contextWindow,
      maxTokens,
    };

    const models = createModels();
    models.setProvider(
      createProvider({
        id: PROVIDER_ID,
        name: 'Bluesky Model Service',
        baseUrl: url,
        // keyless 服务也必须声明 auth：resolve 直接返回环境里的密钥
        auth: {
          apiKey: {
            name: 'Bluesky model API key',
            resolve: async () => ({ auth: { apiKey: apiKey() } }),
          },
        },
        models: [model],
        api: openAICompletionsApi(),
      }),
    );

    // 自定义 fetch：走环境变量代理 + 10 分钟响应头超时（共享 vLLM 会排队）
    // timeoutMs 是「单次模型请求」的整体超时（OpenAI SDK 默认仅 10 分钟）。推理模型一次
    // 深研究的长思考/长结论很容易超过 10 分钟，超时会被 abort → 前端只看到 error、节点没回复。
    // 这里放宽到 30 分钟，交给上层 abort（用户停止）控制，避免长研究被误杀。
    const REQUEST_TIMEOUT_MS = 30 * 60 * 1000;
    const streamFn: StreamFn = (m: Model<any>, context: any, options?: any) =>
      models.streamSimple(m, context, {
        ...(options as SimpleStreamOptions),
        timeoutMs: REQUEST_TIMEOUT_MS,
        fetch: aiFetchImpl,
      });

    console.info(
      `[AI Agent] pi 底座就绪：模型 ${modelName} · 窗口 ${contextWindow} · 输出 ${maxTokens}`,
    );

    return { models, model, streamFn };
  })();

  return cached;
}

/** 配置变化后丢弃缓存（测试或热更新用） */
export function resetPiRuntime(): void {
  cached = null;
}

export { PROVIDER_ID };
