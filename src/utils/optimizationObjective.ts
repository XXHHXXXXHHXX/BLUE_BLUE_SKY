/** 寻优目标组合（纯函数，前后端共用）
 *
 * 把「用例包返回的分数」与「监控命令采集到的均值」组合成单一优化目标。
 * 贝叶斯优化只最大化一个标量，因此多目标需要先在这里合成。
 *
 * 合成规则（统一按「越大越好」）：
 *   contribution_i = weight_i * (direction_i === 'min' ? -1 : 1) * (value_i / scale_i)
 *   objective      = Σ contribution_i
 *
 * - scale 用于统一量纲（例如分数 500、功耗 120，可把功耗 scale 设为 100，让它落在同一数量级）
 * - 缺失的目标项（监控未采到数据 / 分数无效）会被跳过；若一项都没有则返回 null
 */

export interface ObjectiveTerm {
  source: 'score' | 'monitor';
  monitorKey?: string;
  label: string;
  weight: number;
  direction: 'max' | 'min';
  /** 量纲缩放除数，默认 1 */
  scale?: number;
}

export interface ObjectiveConfig {
  mode: 'score' | 'weighted';
  terms: ObjectiveTerm[];
}

export interface ObjectiveInput {
  /** 用例包返回的分数（scoreName 选中的那个） */
  score: number;
  /** 监控结果：key → 均值 */
  monitorAverages: Record<string, number>;
}

export interface ObjectiveBreakdownItem {
  label: string;
  source: 'score' | 'monitor';
  raw: number;
  contribution: number;
}

export interface ObjectiveResult {
  value: number;
  breakdown: ObjectiveBreakdownItem[];
}

/** 计算组合目标值；无有效项时返回 null */
export function computeObjective(
  input: ObjectiveInput,
  config: ObjectiveConfig | undefined,
): ObjectiveResult | null {
  // 未配置或纯分数模式：直接用用例分数
  if (!config || config.mode === 'score' || config.terms.length === 0) {
    if (!Number.isFinite(input.score) || input.score <= 0) return null;
    return {
      value: input.score,
      breakdown: [{ label: '用例分数', source: 'score', raw: input.score, contribution: input.score }],
    };
  }

  const breakdown: ObjectiveBreakdownItem[] = [];
  let value = 0;
  for (const term of config.terms) {
    const raw = term.source === 'monitor'
      ? (term.monitorKey ? input.monitorAverages[term.monitorKey] : undefined)
      : input.score;
    if (raw === undefined || !Number.isFinite(raw)) continue;
    const scale = term.scale && Number.isFinite(term.scale) && term.scale !== 0 ? term.scale : 1;
    const sign = term.direction === 'min' ? -1 : 1;
    const contribution = term.weight * sign * (raw / scale);
    value += contribution;
    breakdown.push({ label: term.label, source: term.source, raw, contribution });
  }

  if (breakdown.length === 0) return null;
  return { value, breakdown };
}

/** 把明细转成「显示名 → 原始值」映射，便于落库展示 */
export function breakdownToValues(breakdown: ObjectiveBreakdownItem[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const item of breakdown) out[item.label] = item.raw;
  return out;
}
