/** 前端共享的模型输入预算
 *
 * 服务端会按 /models 探测到的窗口动态算预算；前端预裁剪也用同一份数据，
 * 避免两边规则不一致（前端用旧的 180k，后端已经放宽到 900k）。
 */

export interface ModelCapabilities {
  contextWindow: number;
  maxOutputTokens: number;
  reserveTokens: number;
  inputBudget: number;
  source: 'env' | 'probe' | 'default';
  modelName: string;
}

/** 兜底预算：与 messageTrim.DEFAULT_INPUT_BUDGET 保持一致 */
export const FALLBACK_INPUT_BUDGET = 180000;

let cache: ModelCapabilities | null = null;
let inflight: Promise<ModelCapabilities> | null = null;

/** 拉取一次模型能力（带内存缓存）；失败时返回兜底值，不阻塞对话 */
export async function getModelCapabilities(): Promise<ModelCapabilities> {
  if (cache) return cache;
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const res = await fetch('/api/ai/model-info');
      const data = (await res.json()) as { success?: boolean; capabilities?: ModelCapabilities };
      if (data.success && data.capabilities) {
        cache = data.capabilities;
        return data.capabilities;
      }
    } catch {
      /* 忽略：降级到兜底 */
    }
    const fallback: ModelCapabilities = {
      contextWindow: FALLBACK_INPUT_BUDGET * 2,
      maxOutputTokens: 32000,
      reserveTokens: 20000,
      inputBudget: FALLBACK_INPUT_BUDGET,
      source: 'default',
      modelName: '',
    };
    cache = fallback;
    return fallback;
  })();
  return inflight;
}

/** 已缓存的预算（未拉取到时返回兜底，供同步裁剪使用） */
export function currentInputBudget(): number {
  return cache?.inputBudget ?? FALLBACK_INPUT_BUDGET;
}
