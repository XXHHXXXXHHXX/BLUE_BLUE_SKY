/** 结案结论「重要性」模型评估
 *
 * 当一条分析分支宣告【研究结束】（即结案）时，把它本轮写下的结论文本交给大模型，
 * 让模型评估「这条结论对整体研究目标的重要程度」，给出 0~100 分 + 分级(高/中/低/无)+一句理由。
 * 分数落库到节点（valueScore/valueTier/valueNote），供拓扑放大里把已结案分支按价值高→低排序。
 *
 * 设计：
 * - 复用 aiProvider（与 AI 分析助手/寻优规划器同一套模型服务，读 AI_BASE_URL 等）。
 * - 纯启发式 vs 模型：这里是**模型判断**（语义层面），比纯字数/表格密度更贴近「结论意义」。
 * - 失败（网络/超时/解析）一律返回 null，调用方回退到启发式打分，绝不让结案流程失败。
 * - 有超时上限，避免共享推理服务排队把结案挂住。
 */
import { generateText } from 'ai';
import { aiProvider } from './provider';

export interface ValueAssessment {
  score: number; // 0~100
  tier: 'high' | 'mid' | 'low' | 'none';
  note: string;
}

const EVAL_TIMEOUT_MS = Number(process.env.AI_VALUE_EVAL_TIMEOUT_MS) || 60000;

/** 结论太短（几乎没内容）就没必要调模型，直接判无价值 */
const MIN_TEXT = 120;

function clampScore(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n)));
}

/** 分数 → 分级（阈值与前端启发式一致，便于统一排序观感） */
export function tierFromScore(score: number): ValueAssessment['tier'] {
  if (score >= 70) return 'high';
  if (score >= 45) return 'mid';
  if (score >= 20) return 'low';
  return 'none';
}

/** 宽松解析模型输出：允许 JSON、```json 包裹、或纯文本里夹数字/分级 */
function parseAssessment(text: string): ValueAssessment | null {
  if (!text) return null;
  const raw = text.trim();
  // 1) 先尝试直接/去围栏后 JSON
  const candidates: string[] = [raw];
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) candidates.push(fence[1].trim());
  const brace = raw.match(/\{[\s\S]*\}/);
  if (brace) candidates.push(brace[0]);
  for (const c of candidates) {
    try {
      const obj = JSON.parse(c) as { score?: unknown; tier?: unknown; note?: unknown; reason?: unknown };
      if (obj && typeof obj === 'object') {
        let score = clampScore(Number(obj.score));
        let tier: ValueAssessment['tier'] | undefined;
        if (obj.tier === 'high' || obj.tier === 'mid' || obj.tier === 'low' || obj.tier === 'none') tier = obj.tier;
        // 没给 score 但有 tier：给该档代表值
        if (!Number.isFinite(Number(obj.score)) && tier) score = tier === 'high' ? 80 : tier === 'mid' ? 55 : tier === 'low' ? 30 : 5;
        const note = String(obj.note ?? obj.reason ?? '').trim().slice(0, 160);
        if (!tier) tier = tierFromScore(score);
        return { score, tier, note };
      }
    } catch {
      /* 尝试下一个候选 */
    }
  }
  // 2) 兜底：从纯文本里抓「分数」和「分级」关键词
  const scoreMatch = raw.match(/(\d{1,3})\s*(?:分|\/100|\/\s*100)?/);
  if (scoreMatch) {
    const score = clampScore(Number(scoreMatch[1]));
    let tier = tierFromScore(score);
    if (/高价值|重要|high/i.test(raw)) tier = 'high';
    else if (/中价值|中等|mid/i.test(raw)) tier = 'mid';
    else if (/低价值|low/i.test(raw)) tier = 'low';
    else if (/无价值|none/i.test(raw)) tier = 'none';
    return { score, tier, note: raw.replace(/\s+/g, ' ').slice(0, 160) };
  }
  return null;
}

/** 评估一条已结案分支的结论重要性。失败返回 null（调用方回退启发式）。 */
export async function assessConclusionValue(input: {
  title: string;
  conclusionText: string;
  goalHint?: string;
  modelName?: string;
}): Promise<ValueAssessment | null> {
  const text = (input.conclusionText || '').trim();
  if (text.length < MIN_TEXT) return { score: 3, tier: 'none', note: '结论过短，基本无实质产出' };
  // 只给模型看结论尾部（最相关）+ 标题，避免长篇把评估也拖慢
  const excerpt = text.slice(-6000);
  const modelName = input.modelName || process.env.AI_MODEL_NAME || 'gpt-4o-mini';
  const system =
    '你是资深科研评审。任务：评估某条分析分支在结案时给出的「结论」对该研究的**重要性**。' +
    '按对研究目标的实质贡献打分：能定性根因/证伪关键假设/给出可复现的定量证据=高价值；' +
    '只做了探索性观察、无定论、无量化=低价值；空泛套话/只有"未得出结论"=无价值。' +
    '只输出一个 JSON：{"score": 0-100 的整数, "tier": "high|mid|low|none", "note": "一句话中文理由"}。' +
    '不要输出 JSON 以外的任何内容。';
  const prompt =
    (input.goalHint ? `【研究目标】${input.goalHint}\n\n` : '') +
    `【分支标题】${input.title}\n\n【结案结论正文（节选末尾）】\n${excerpt}\n\n请评估并只输出 JSON。`;
  try {
    const { text: out } = await generateText({
      model: aiProvider.chat(modelName),
      system,
      prompt,
      maxOutputTokens: 600,
      temperature: 0.1,
      abortSignal: AbortSignal.timeout(EVAL_TIMEOUT_MS),
    });
    return parseAssessment(out);
  } catch (err) {
    console.warn('[ValueEvaluator] 结论评估失败:', err instanceof Error ? err.message : err);
    return null;
  }
}

export const __parseAssessment = parseAssessment;
