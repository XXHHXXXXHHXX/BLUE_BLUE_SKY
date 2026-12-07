/** HEBO-EDA 演示引擎（纯前端、无依赖）
 *
 * 算法核心已抽到 src/utils/bayesCore.ts（前后端共用），这里只保留：
 * - 演示用的参数空间与约束
 * - 模拟基准测试目标函数
 * - 面向 UI 的快照结构
 */
import {
  BayesianOptimizer,
  type BayesConfig,
  type ConstraintSpec,
  type ConvergencePoint,
  type ImportanceItem,
  type ParamSpec,
  type SamplePoint,
} from '../../../utils/bayesCore';

export type {
  AcquisitionKind,
  BayesConfig,
  ConstraintSpec,
  ConvergencePoint,
  ImportanceItem,
  ParamGroup,
  ParamSpec,
} from '../../../utils/bayesCore';

export {
  DEFAULT_BAYES_CONFIG as DEFAULT_CONFIG,
  DEFAULT_BAYES_CONFIG,
  repairConstraints,
} from '../../../utils/bayesCore';

/** 兼容旧命名 */
export type HeboConfig = BayesConfig;

export interface SampleRecord extends SamplePoint {
  /** 模拟功耗 */
  power: number;
}

export interface EngineSnapshot {
  samples: SampleRecord[];
  convergence: ConvergencePoint[];
  best?: SampleRecord;
  importance: ImportanceItem[];
  iteration: number;
  finished: boolean;
  defaultScore: number;
}

export const DEFAULT_PARAMS: ParamSpec[] = [
  { key: 'dvmreq_outer_outstanding@MN_DYNAMIC_CTRL', label: 'dvmreq_outer_outstanding', group: 'hardware', min: 2, max: 29, step: 1, default: 8 },
  { key: 'dvmreq_outstanding@MN_DYNAMIC_CTRL', label: 'dvmreq_outstanding', group: 'hardware', min: 2, max: 29, step: 1, default: 6 },
  { key: 'dat_wrr_token@SLLC_SCH_CFG', label: 'dat_wrr_token', group: 'hardware', min: 5, max: 255, step: 1, default: 32 },
  { key: 'rsp_wrr_token@SLLC_SCH_CFG', label: 'rsp_wrr_token', group: 'hardware', min: 3, max: 255, step: 1, default: 24 },
  { key: 'reg_utl_hth@MATA_UTL_TH', label: 'reg_utl_hth', group: 'hardware', min: 3, max: 64, step: 1, default: 32 },
  { key: 'reg_utl_mth@MATA_UTL_TH', label: 'reg_utl_mth', group: 'hardware', min: 2, max: 63, step: 1, default: 24 },
  { key: 'reg_utl_lth@MATA_UTL_TH', label: 'reg_utl_lth', group: 'hardware', min: 1, max: 62, step: 1, default: 16 },
  { key: 'reg_cxlsa_outstanding@MATA_DDR_BW', label: 'reg_cxlsa_outstanding', group: 'hardware', min: 1, max: 64, step: 1, default: 16 },
  { key: 'net.core.somaxconn', label: 'net.core.somaxconn', group: 'software', min: 128, max: 4096, step: 128, default: 128 },
  { key: 'vm.swappiness', label: 'vm.swappiness', group: 'software', min: 0, max: 100, step: 10, default: 60 },
  { key: 'kernel.sched_migration_cost_ns', label: 'sched_migration_cost_ns', group: 'software', min: 500000, max: 5000000, step: 500000, default: 500000 },
];

export const DEFAULT_CONSTRAINTS: ConstraintSpec[] = [
  { id: 'c1', left: 'reg_utl_lth@MATA_UTL_TH', right: 'reg_utl_mth@MATA_UTL_TH', label: 'reg_utl_lth ≤ reg_utl_mth' },
  { id: 'c2', left: 'reg_utl_mth@MATA_UTL_TH', right: 'reg_utl_hth@MATA_UTL_TH', label: 'reg_utl_mth ≤ reg_utl_hth' },
  { id: 'c3', left: 'dvmreq_outstanding@MN_DYNAMIC_CTRL', right: 'dvmreq_outer_outstanding@MN_DYNAMIC_CTRL', label: 'dvmreq_outstanding ≤ dvmreq_outer_outstanding' },
];

/** 演示参数的最优点与权重（真实寻优不需要这些） */
const DEMO_OPTIMA: Record<string, { optimum: number; weight: number }> = {
  'dvmreq_outer_outstanding@MN_DYNAMIC_CTRL': { optimum: 21, weight: 1.0 },
  'dvmreq_outstanding@MN_DYNAMIC_CTRL': { optimum: 18, weight: 0.9 },
  'dat_wrr_token@SLLC_SCH_CFG': { optimum: 160, weight: 0.8 },
  'rsp_wrr_token@SLLC_SCH_CFG': { optimum: 128, weight: 0.7 },
  'reg_utl_hth@MATA_UTL_TH': { optimum: 52, weight: 0.6 },
  'reg_utl_mth@MATA_UTL_TH': { optimum: 34, weight: 0.5 },
  'reg_utl_lth@MATA_UTL_TH': { optimum: 20, weight: 0.4 },
  'reg_cxlsa_outstanding@MATA_DDR_BW': { optimum: 40, weight: 0.5 },
  'net.core.somaxconn': { optimum: 2048, weight: 0.45 },
  'vm.swappiness': { optimum: 10, weight: 0.35 },
  'kernel.sched_migration_cost_ns': { optimum: 2500000, weight: 0.3 },
};

/** 模拟基准测试：各参数向最优点靠拢时分数上升，含轻微交互与噪声 */
export function simulateBenchmark(
  values: Record<string, number>,
  params: ParamSpec[],
  noise: number,
  rng: () => number,
): { score: number; power: number } {
  let score = 8000;
  for (const p of params) {
    const meta = DEMO_OPTIMA[p.key];
    if (!meta) continue;
    const v = values[p.key];
    const span = p.max - p.min || 1;
    const d = (v - meta.optimum) / (0.38 * span);
    score += meta.weight * 320 * Math.exp(-d * d);
  }
  const h = values['reg_utl_hth@MATA_UTL_TH'];
  const m = values['reg_utl_mth@MATA_UTL_TH'];
  const l = values['reg_utl_lth@MATA_UTL_TH'];
  if (h !== undefined && m !== undefined && l !== undefined) {
    score -= Math.abs((m - l) - (h - m)) * 2.2;
  }
  const load =
    (values['dvmreq_outer_outstanding@MN_DYNAMIC_CTRL'] ?? 8) / 29 +
    (values['dat_wrr_token@SLLC_SCH_CFG'] ?? 32) / 255 +
    (values['reg_cxlsa_outstanding@MATA_DDR_BW'] ?? 16) / 64;
  const power = 187 + load * 60 + rng() * 2;
  const jitter = (rng() - 0.5) * 2 * noise * 400;
  return { score: score + jitter, power };
}

/** 演示引擎：每次 step() 推进一轮（建议 + 模拟评估 + 回填） */
export class HeboEngine {
  private optimizer: BayesianOptimizer;
  private params: ParamSpec[];
  private rng: () => number;
  private noise: number;
  private records: SampleRecord[] = [];
  private defaultScore: number;

  constructor(config: BayesConfig, params: ParamSpec[], constraints: ConstraintSpec[]) {
    this.params = params;
    this.optimizer = new BayesianOptimizer(config, params, constraints);
    // 与优化器使用同一 seed 派生的独立随机流
    let a = (config.seed ^ 0x9e3779b9) >>> 0;
    this.rng = () => {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    this.noise = config.noise;
    const defaults = Object.fromEntries(params.map((p) => [p.key, p.default]));
    this.defaultScore = simulateBenchmark(defaults, params, 0, () => 0.5).score;
  }

  step(): SampleRecord | null {
    const suggestion = this.optimizer.suggest();
    if (!suggestion) return null;
    const { score, power } = simulateBenchmark(suggestion.values, this.params, this.noise, this.rng);
    const point = this.optimizer.observe(suggestion, score);
    const record: SampleRecord = { ...point, power };
    this.records.push(record);
    return record;
  }

  getSnapshot(): EngineSnapshot {
    const best = this.optimizer.best();
    return {
      samples: this.records,
      convergence: this.optimizer.convergence(),
      best: best ? this.records.find((r) => r.iteration === best.iteration) : undefined,
      importance: this.optimizer.importance(),
      iteration: this.optimizer.currentIteration,
      finished: this.optimizer.finished,
      defaultScore: this.defaultScore,
    };
  }
}
