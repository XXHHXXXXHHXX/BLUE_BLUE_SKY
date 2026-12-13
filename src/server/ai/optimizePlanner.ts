/** 寻优「AI 自主决策」规划器
 *
 * 在自动寻优的每一轮（模型阶段）把「这是在做什么 + 参数空间 + 迄今所有历史数据 +
 * 当前模型状态」发给大模型，让它在可选的代理模型 / 采集函数里挑一个，并给出理由。
 * 蓝天只负责：把选择应用到优化器、跑真实评估、回填分数；决策完全交给 AI。
 *
 * 设计要点：
 * - 不依赖具体厂商：复用 `aiProvider`（OpenAI 兼容，读 AI_BASE_URL/AI_API_KEY/AI_MODEL_NAME），
 *   与 AI 分析助手同一套模型服务。
 * - 输出用宽松解析：模型可能回 JSON 包在 ```json 里、或带解释文字，这里都兜住；
 *   解析失败/取值非法时返回 null，由执行器回退到当前配置，绝不让整轮失败。
 * - 纯函数式：输入是纯数据，便于离线单测与重放。
 */
import { generateText } from 'ai';
import { aiProvider } from './provider';
import {
  AI_ACQUISITION_CHOICES,
  AI_SURROGATE_CHOICES,
  SURROGATE_OPTIONS,
  type AcquisitionKind,
  type AiDecision,
  type SurrogateKind,
} from '../../utils/bayesCore';

export interface PlannerParam {
  key: string;
  label: string;
  kind: 'continuous' | 'ordinal' | 'categorical';
  min: number;
  max: number;
  step: number;
  candidates?: number[];
}

export interface PlannerSample {
  iteration: number;
  values: Record<string, number>;
  score: number;
  source?: string;
}

export interface PlannerInput {
  /** 任务名，帮助 AI 理解负载语义（如 SPEC2017、STREAM 带宽） */
  jobName?: string;
  /** 目标说明：越大越好（默认），或用户自定义描述 */
  objective?: string;
  /** 参数空间 */
  params: PlannerParam[];
  /** 迄今所有有效样本（按轮次升序） */
  samples: PlannerSample[];
  /** 上一轮生效的模型/采集函数（便于 AI 做「是否要换」的增量判断） */
  current?: { surrogate: SurrogateKind; acquisition: AcquisitionKind };
  /** 当前模型状态（可选）：相对噪声、信号占比等，帮助 AI 判断「噪声大不大」 */
  modelState?: { relNoise?: number; signalVar?: number; best?: number; defaultScore?: number };
  /** 总轮次上限，让 AI 知道还剩多少轮可探索 */
  maxIterations?: number;
  modelName?: string;
}

const ACQ_LABEL: Record<AcquisitionKind, string> = {
  lognei: 'qLogNEI（对数带噪期望提升，抗噪、后期精调稳）',
  ei: 'EI（期望改进，平衡探索与利用）',
  pi: 'PI（改进概率，偏保守、利用为主）',
  ucb: 'UCB（置信上界，偏探索；探索系数 kappa 控制幅度）',
  ai: 'AI',
};

function paramKindLabel(p: PlannerParam): string {
  if (p.candidates && p.candidates.length) return `离散（可选 ${p.candidates.join('/')}）`;
  if (p.kind === 'categorical') return '无序离散（类别型，档位间无大小关系）';
  if (p.kind === 'ordinal') return '有序离散（档位有大小关系）';
  if (p.step > 0 && p.max - p.min < 100) return `离散整数（${p.min}~${p.max}，步长 ${p.step}）`;
  return `连续（${p.min}~${p.max}）`;
}

function buildPrompt(input: PlannerInput): { system: string; prompt: string } {
  const surrogateList = AI_SURROGATE_CHOICES
    .map((k) => {
      const o = SURROGATE_OPTIONS.find((s) => s.value === k);
      return `- ${k}：${o?.label ?? k}。${o?.description ?? ''}`;
    })
    .join('\n');
  const acqList = AI_ACQUISITION_CHOICES
    .map((k) => `- ${k}：${ACQ_LABEL[k]}`)
    .join('\n');
  const paramList = input.params
    .map((p) => `- key="${p.key}"（${p.label}）：${paramKindLabel(p)}`)
    .join('\n');

  // 历史样本表：每行一轮。为控制 token，最近 40 轮全列，更早的只列「刷新全局最优」的轮次。
  const sorted = [...input.samples].sort((a, b) => a.iteration - b.iteration);
  const recent = sorted.slice(-40);
  const earlyBest: PlannerSample[] = [];
  let bs = -Infinity;
  for (const s of sorted) {
    if (s.score > bs) { bs = s.score; earlyBest.push(s); }
  }
  const keepFirst = earlyBest.filter((s) => !recent.some((r) => r.iteration === s.iteration));
  const fmtRow = (s: PlannerSample) => {
    const vals = input.params.map((p) => `${p.key}=${s.values[p.key]}`).join(', ');
    return `  轮${s.iteration} [${s.source ?? '?'}] ${vals} → ${Number(s.score).toFixed(3)}`;
  };
  const historyText = [
    ...(keepFirst.length ? ['（更早的「刷新全局最优」轮次）', ...keepFirst.map(fmtRow)] : []),
    ...(recent.length ? ['（最近轮次）', ...recent.map(fmtRow)] : []),
  ].join('\n');

  const system = [
    '你是贝叶斯优化的「策略决策器 + 候选提议器」。基于负载、参数空间与迄今的测量数据，为「下一轮」做三件事：',
    '1) 从给定的代理模型与采集函数中选一个组合；',
    '2) 给出 5~10 个你认为值得下一轮尝试的候选参数组合（不要与已测过的点重复）；',
    '3) 给出采集函数超参数建议（随轮次与噪声水平调整）。',
    '请只用一行 JSON 回答，不要有多余文字，格式：',
    '{"surrogate":"<见下方可选值>","acquisition":"<见下方可选值>",' +
      '"kappa":<0.5~5，仅ucb有意义>,"noise":<0~0.5，相对噪声>,"trustRadius":<0.02~0.8，仅turbo有意义>,' +
      '"proposals":[{"<参数key>":<取值>,...}, ...],"reason":"<30字内中文理由>"}',
    '注意：proposals 里的每个键必须是下方参数空间给出的 key，取值必须是合法档位（离散参数只能取列出的值）。',
    '蓝天不会直接采用你的候选点：它会用 GP/采集函数给你的每个候选打分，与它自己算出的点比较后择优。',
    '',
    '选择原则（供参考，可结合数据自行判断）：',
    '- 数据少 / 噪声大：优先 GP + lognei（抗噪、稳健）；noise 可给大一些；',
    '- 响应明显非线性、有交互或类别参数：可考虑 tree/rf/et/gbdt；',
    '- 最优点很窄、后期收敛慢：可考虑 turbo（局部信赖域）；trustRadius 随收敛逐步调小；',
    '- 高维但只有少数参数重要：可考虑 saasbo；',
    '- 多峰/分段：可考虑 spbopt；',
    '- 想更快收敛、风险可接受：ei；想更保守利用：pi；想多探索：ucb（kappa 大）；',
    '- 超参数随轮次调整：早期（已完成轮次少）可多探索、noise 略大；后期（接近总轮次上限）应收敛利用、',
    '  减小 noise 与 trustRadius，UCB 的 kappa 调小；若相对噪声很高则提高 kappa 与 noise 以抗噪。',
    '- 如果当前组合表现良好，不必频繁更换（频繁切换会浪费已积累的模型信息）。',
  ].join('\n');

  const prompt = [
    input.jobName ? `任务：${input.jobName}` : '任务：参数寻优',
    `目标：${input.objective ?? '最大化分数（越大越好）'}`,
    input.maxIterations ? `总轮次上限：${input.maxIterations}；已完成 ${sorted.length} 轮` : `已完成 ${sorted.length} 轮`,
    '',
    '参数空间（key 即下发命令里的变量名）：',
    paramList,
    '',
    input.modelState
      ? `当前模型状态：相对噪声=${input.modelState.relNoise != null ? (input.modelState.relNoise * 100).toFixed(2) + '%' : '未知'}，` +
        `信号方差占比=${input.modelState.signalVar != null ? input.modelState.signalVar.toFixed(3) : '未知'}，` +
        `当前最优=${input.modelState.best != null ? input.modelState.best.toFixed(3) : '未知'}` +
        (input.modelState.defaultScore != null ? `，默认基线=${input.modelState.defaultScore.toFixed(3)}` : '')
      : '当前模型状态：暂无',
    input.current ? `上一轮使用：代理模型=${input.current.surrogate}，采集函数=${input.current.acquisition}` : '',
    '',
    '历史测量数据（每轮：参数→分数）：',
    historyText || '（暂无历史，这是早期轮次）',
    '',
    '可选代理模型：',
    surrogateList,
    '',
    '可选采集函数：',
    acqList,
    '',
    input.maxIterations
      ? `进度提示：已完成 ${sorted.length}/${input.maxIterations} 轮，` +
        (sorted.length / input.maxIterations < 0.3 ? '处于早期，可偏探索（候选可更分散）。'
          : sorted.length / input.maxIterations < 0.7 ? '处于中期，探索与利用平衡。'
          : '已进入后期，应收敛到最优附近（候选更集中、超参更保守）。')
      : '',
    '',
    '请给出下一轮的 JSON（含代理模型/采集函数、超参数、5~10 个候选组合与理由）。',
  ].filter(Boolean).join('\n');

  return { system, prompt };
}

/** 从模型输出里宽松解析出 decision；失败返回 null。
 *  `allowedKeys` 为参数空间里合法的 key（原始键）——用于过滤 AI 候选组合，
 *  丢弃含未知 key 的候选。缺省则不做 key 校验（单测/离线场景）。 */
function parseDecision(text: string, allowedKeys?: string[]): AiDecision | null {
  if (!text) return null;
  // 1) 优先提取 ```json ... ``` 或第一个 {...}
  let jsonStr = '';
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) jsonStr = fence[1];
  else {
    const i = text.indexOf('{');
    const j = text.lastIndexOf('}');
    if (i >= 0 && j > i) jsonStr = text.slice(i, j + 1);
  }
  if (!jsonStr) return null;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(jsonStr);
  } catch {
    return null;
  }
  const surrogate = String(obj.surrogate ?? '').toLowerCase().trim();
  const acquisition = String(obj.acquisition ?? '').toLowerCase().trim();
  if (!AI_SURROGATE_CHOICES.includes(surrogate as SurrogateKind)) return null;
  if (!AI_ACQUISITION_CHOICES.includes(acquisition as AcquisitionKind)) return null;

  // 候选组合：只接受数值、且 key 属于参数空间的项；丢弃空/含未知 key 的候选
  const allow = allowedKeys ? new Set(allowedKeys) : null;
  const proposals: Array<Record<string, number>> = [];
  if (Array.isArray(obj.proposals)) {
    for (const raw of obj.proposals) {
      if (!raw || typeof raw !== 'object') continue;
      const rec: Record<string, number> = {};
      let ok = true;
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (allow && !allow.has(k)) { ok = false; break; }
        const n = Number(v);
        if (!Number.isFinite(n)) { ok = false; break; }
        rec[k] = n;
      }
      // 允许缺省个别参数（优化器会用参数默认值补齐），但至少要有 1 个合法键
      if (ok && Object.keys(rec).length > 0) proposals.push(rec);
    }
  }

  const num = (v: unknown): number | undefined => {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };

  return {
    surrogate: surrogate as SurrogateKind,
    acquisition: acquisition as AcquisitionKind,
    reason: typeof obj.reason === 'string' ? obj.reason.slice(0, 80) : undefined,
    proposals: proposals.length ? proposals : undefined,
    kappa: num(obj.kappa),
    noise: num(obj.noise),
    trustRadius: num(obj.trustRadius),
  };
}

/** 单次决策的等待上限：共享推理服务排队可能很久，但不能让整轮寻优无限挂住。
 *  超时即回退到上一轮选择（可用 AI_PLANNER_TIMEOUT_MS 覆盖）。 */
const DECISION_TIMEOUT_MS = Number(process.env.AI_PLANNER_TIMEOUT_MS) || 120000;

/** 请求 AI 给出本轮决策。失败（网络/超时/解析/非法值）返回 null，调用方回退。 */
export async function planOptimizationStep(input: PlannerInput): Promise<AiDecision | null> {
  const modelName = input.modelName || process.env.AI_MODEL_NAME || 'gpt-4o-mini';
  const { system, prompt } = buildPrompt(input);
  try {
    const { text, finishReason, usage } = await generateText({
      model: aiProvider.chat(modelName),
      system,
      prompt,
      // 决策含 5~10 个候选组合；推理型模型还会消耗 reasoning tokens（同样计入该上限），
      // 留足余量，避免 JSON 被截断。
      maxOutputTokens: 4000,
      temperature: 0.2,
      abortSignal: AbortSignal.timeout(DECISION_TIMEOUT_MS),
    });
    const decision = parseDecision(text, input.params.map((p) => p.key));
    if (!decision) {
      console.warn(
        `[OptimizePlanner] AI 输出无法解析（finish=${finishReason}, ` +
        `tokens=${usage?.totalTokens ?? '?'}, textLen=${text?.length ?? 0}）：${(text ?? '').slice(0, 300)}`,
      );
    }
    return decision;
  } catch (err) {
    console.warn('[OptimizePlanner] AI 决策失败:', err instanceof Error ? err.message : err);
    return null;
  }
}

/** 供单测/离线复用的解析函数 */
export const __parseDecision = parseDecision;
