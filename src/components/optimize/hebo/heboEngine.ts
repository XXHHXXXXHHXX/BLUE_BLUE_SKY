/** HEBO-EDA 演示引擎（纯前端、无依赖）
 *
 * 复刻 perfTuning 工程的核心寻优思路，用于离线演示：
 *   低差异准随机采样（Halton）冷启动
 *   → 高斯过程（RBF 核）代理模型拟合 (配置 → 分数)
 *   → 采集函数（EI / PI / UCB）在候选池上寻优
 *   → 约束修复后评估目标函数
 *   → 回填样本，迭代
 *
 * 目标函数为**模拟基准测试**（非真实硬件），用于展示算法收敛过程。
 */

export type ParamGroup = 'hardware' | 'software';

export interface ParamSpec {
  key: string;
  label: string;
  group: ParamGroup;
  min: number;
  max: number;
  step: number;
  default: number;
  unit?: string;
  /** 模拟目标函数的最优点与影响权重 */
  optimum: number;
  weight: number;
}

export interface ConstraintSpec {
  id: string;
  /** 要求 left <= right（链式约束） */
  left: string;
  right: string;
  label: string;
}

export type AcquisitionKind = 'ei' | 'pi' | 'ucb';

export interface HeboConfig {
  maxIterations: number;
  initSamples: number;
  kappa: number;
  acquisition: AcquisitionKind;
  noise: number;
  seed: number;
}

export interface SampleRecord {
  iteration: number;
  values: Record<string, number>;
  score: number;
  power: number;
  /** 本轮被约束修复的参数名 */
  repaired: string[];
  /** 本轮是随机采样还是模型建议 */
  source: 'random' | 'model';
  /** 代理模型预测的均值与标准差（随机采样轮为空） */
  predictedMean?: number;
  predictedStd?: number;
}

export interface ConvergencePoint {
  iteration: number;
  best: number;
  mean: number;
  /** 当前最优点的预测不确定度 */
  uncertainty: number;
}

export interface ImportanceItem {
  key: string;
  label: string;
  importance: number;
}

export const DEFAULT_PARAMS: ParamSpec[] = [
  { key: 'dvmreq_outer_outstanding@MN_DYNAMIC_CTRL', label: 'dvmreq_outer_outstanding', group: 'hardware', min: 2, max: 29, step: 1, default: 8, optimum: 21, weight: 1.0 },
  { key: 'dvmreq_outstanding@MN_DYNAMIC_CTRL', label: 'dvmreq_outstanding', group: 'hardware', min: 2, max: 29, step: 1, default: 6, optimum: 18, weight: 0.9 },
  { key: 'dat_wrr_token@SLLC_SCH_CFG', label: 'dat_wrr_token', group: 'hardware', min: 5, max: 255, step: 1, default: 32, optimum: 160, weight: 0.8 },
  { key: 'rsp_wrr_token@SLLC_SCH_CFG', label: 'rsp_wrr_token', group: 'hardware', min: 3, max: 255, step: 1, default: 24, optimum: 128, weight: 0.7 },
  { key: 'reg_utl_hth@MATA_UTL_TH', label: 'reg_utl_hth', group: 'hardware', min: 3, max: 64, step: 1, default: 32, optimum: 52, weight: 0.6 },
  { key: 'reg_utl_mth@MATA_UTL_TH', label: 'reg_utl_mth', group: 'hardware', min: 2, max: 63, step: 1, default: 24, optimum: 34, weight: 0.5 },
  { key: 'reg_utl_lth@MATA_UTL_TH', label: 'reg_utl_lth', group: 'hardware', min: 1, max: 62, step: 1, default: 16, optimum: 20, weight: 0.4 },
  { key: 'reg_cxlsa_outstanding@MATA_DDR_BW', label: 'reg_cxlsa_outstanding', group: 'hardware', min: 1, max: 64, step: 1, default: 16, optimum: 40, weight: 0.5 },
  { key: 'net.core.somaxconn', label: 'net.core.somaxconn', group: 'software', min: 128, max: 4096, step: 128, default: 128, optimum: 2048, weight: 0.45, unit: '' },
  { key: 'vm.swappiness', label: 'vm.swappiness', group: 'software', min: 0, max: 100, step: 10, default: 60, optimum: 10, weight: 0.35 },
  { key: 'kernel.sched_migration_cost_ns', label: 'sched_migration_cost_ns', group: 'software', min: 500000, max: 5000000, step: 500000, default: 500000, optimum: 2500000, weight: 0.3 },
];

export const DEFAULT_CONSTRAINTS: ConstraintSpec[] = [
  { id: 'c1', left: 'reg_utl_lth@MATA_UTL_TH', right: 'reg_utl_mth@MATA_UTL_TH', label: 'reg_utl_lth ≤ reg_utl_mth' },
  { id: 'c2', left: 'reg_utl_mth@MATA_UTL_TH', right: 'reg_utl_hth@MATA_UTL_TH', label: 'reg_utl_mth ≤ reg_utl_hth' },
  { id: 'c3', left: 'dvmreq_outstanding@MN_DYNAMIC_CTRL', right: 'dvmreq_outer_outstanding@MN_DYNAMIC_CTRL', label: 'dvmreq_outstanding ≤ dvmreq_outer_outstanding' },
];

export const DEFAULT_CONFIG: HeboConfig = {
  maxIterations: 60,
  initSamples: 12,
  kappa: 2.0,
  acquisition: 'ei',
  noise: 0.01,
  seed: 20261203,
};

/** mulberry32 可复现随机数 */
function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PRIMES = [2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37, 41, 43, 47, 53, 59, 61];

/** van der Corput 低差异序列 */
function vdc(n: number, base: number): number {
  let r = 0;
  let f = 1 / base;
  let i = n;
  while (i > 0) {
    r += f * (i % base);
    i = Math.floor(i / base);
    f /= base;
  }
  return r;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function quantize(spec: ParamSpec, v: number): number {
  const steps = Math.round((v - spec.min) / spec.step);
  return clamp(spec.min + steps * spec.step, spec.min, spec.max);
}

/** 归一化到 [0,1] */
function normalize(spec: ParamSpec, v: number): number {
  return spec.max === spec.min ? 0 : (v - spec.min) / (spec.max - spec.min);
}

/** 约束修复：违反则把左侧压到右侧之下（按步长回退） */
export function repairConstraints(
  values: Record<string, number>,
  params: ParamSpec[],
  constraints: ConstraintSpec[],
): { values: Record<string, number>; repaired: string[] } {
  const out = { ...values };
  const repaired: string[] = [];
  const byKey = new Map(params.map((p) => [p.key, p]));
  for (let pass = 0; pass < 3; pass += 1) {
    let changed = false;
    for (const c of constraints) {
      const leftSpec = byKey.get(c.left);
      const rightSpec = byKey.get(c.right);
      if (!leftSpec || !rightSpec) continue;
      if (out[c.left] > out[c.right]) {
        const target = quantize(rightSpec, out[c.right] - rightSpec.step);
        const next = clamp(target, leftSpec.min, leftSpec.max);
        if (next !== out[c.left]) {
          out[c.left] = next;
          repaired.push(c.left);
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  return { values: out, repaired: Array.from(new Set(repaired)) };
}

/** 模拟基准测试：各参数向最优点靠拢时分数上升，含轻微交互与噪声 */
export function simulateBenchmark(
  values: Record<string, number>,
  params: ParamSpec[],
  noise: number,
  rng: () => number,
): { score: number; power: number } {
  let score = 8000;
  for (const p of params) {
    const v = values[p.key];
    const span = p.max - p.min || 1;
    const d = (v - p.optimum) / (0.38 * span);
    score += p.weight * 320 * Math.exp(-d * d);
  }
  // 交互项：utl 阈值梯度越均匀越好
  const h = values['reg_utl_hth@MATA_UTL_TH'];
  const m = values['reg_utl_mth@MATA_UTL_TH'];
  const l = values['reg_utl_lth@MATA_UTL_TH'];
  if (h !== undefined && m !== undefined && l !== undefined) {
    const gap1 = m - l;
    const gap2 = h - m;
    score -= Math.abs(gap1 - gap2) * 2.2;
  }
  // 功耗随寄存器 outstanding 与频率类参数上升
  const powerBase = 187;
  const load =
    (values['dvmreq_outer_outstanding@MN_DYNAMIC_CTRL'] ?? 8) / 29 +
    (values['dat_wrr_token@SLLC_SCH_CFG'] ?? 32) / 255 +
    (values['reg_cxlsa_outstanding@MATA_DDR_BW'] ?? 16) / 64;
  const power = powerBase + load * 60 + rng() * 2;
  const jitter = (rng() - 0.5) * 2 * noise * 400;
  return { score: score + jitter, power };
}

/** 高斯过程回归（RBF 核 + Cholesky 求解） */
class GaussianProcess {
  private X: number[][] = [];
  private yMean = 0;
  private yStd = 1;
  private alpha: number[] = [];
  private L: number[][] = [];
  private lengthscale = 0.28;
  private jitter = 1e-6;

  fit(X: number[][], y: number[]): void {
    this.X = X;
    const n = y.length;
    this.yMean = y.reduce((a, b) => a + b, 0) / Math.max(1, n);
    const variance = y.reduce((a, b) => a + (b - this.yMean) ** 2, 0) / Math.max(1, n);
    this.yStd = Math.sqrt(variance) || 1;
    const yn = y.map((v) => (v - this.yMean) / this.yStd);

    const K: number[][] = Array.from({ length: n }, () => new Array(n).fill(0));
    for (let i = 0; i < n; i += 1) {
      for (let j = i; j < n; j += 1) {
        const k = this.kernel(X[i], X[j]);
        K[i][j] = k;
        K[j][i] = k;
      }
      K[i][i] += this.jitter;
    }
    this.L = this.cholesky(K);
    this.alpha = this.solve(this.L, yn);
  }

  predict(x: number[]): { mu: number; sigma: number } {
    const n = this.X.length;
    if (n === 0) return { mu: this.yMean, sigma: this.yStd };
    const k: number[] = new Array(n);
    for (let i = 0; i < n; i += 1) k[i] = this.kernel(x, this.X[i]);
    let mu = 0;
    for (let i = 0; i < n; i += 1) mu += k[i] * this.alpha[i];
    const z = this.solve(this.L, k);
    let v = 1 - k.reduce((acc, ki, i) => acc + ki * z[i], 0);
    v = Math.max(v, 1e-8);
    return { mu: this.yMean + mu * this.yStd, sigma: Math.sqrt(v) * this.yStd };
  }

  private kernel(a: number[], b: number[]): number {
    let d2 = 0;
    for (let i = 0; i < a.length; i += 1) {
      const diff = a[i] - b[i];
      d2 += diff * diff;
    }
    return Math.exp(-d2 / (2 * this.lengthscale * this.lengthscale));
  }

  private cholesky(A: number[][]): number[][] {
    const n = A.length;
    const L: number[][] = Array.from({ length: n }, () => new Array(n).fill(0));
    for (let i = 0; i < n; i += 1) {
      for (let j = 0; j <= i; j += 1) {
        let sum = A[i][j];
        for (let k = 0; k < j; k += 1) sum -= L[i][k] * L[j][k];
        if (i === j) {
          L[i][j] = Math.sqrt(Math.max(sum, 1e-12));
        } else {
          L[i][j] = sum / L[j][j];
        }
      }
    }
    return L;
  }

  private solve(L: number[][], b: number[]): number[] {
    const n = L.length;
    const y: number[] = new Array(n).fill(0);
    for (let i = 0; i < n; i += 1) {
      let sum = b[i];
      for (let k = 0; k < i; k += 1) sum -= L[i][k] * y[k];
      y[i] = sum / L[i][i];
    }
    const x: number[] = new Array(n).fill(0);
    for (let i = n - 1; i >= 0; i -= 1) {
      let sum = y[i];
      for (let k = i + 1; k < n; k += 1) sum -= L[k][i] * x[k];
      x[i] = sum / L[i][i];
    }
    return x;
  }
}

/** 标准正态分布 CDF / PDF */
function normCdf(z: number): number {
  // Abramowitz-Stegun 近似
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989423 * Math.exp((-z * z) / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return z >= 0 ? 1 - p : p;
}
function normPdf(z: number): number {
  return Math.exp((-z * z) / 2) / Math.sqrt(2 * Math.PI);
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

/** HEBO 演示引擎：每次 step() 推进一轮寻优 */
export class HeboEngine {
  private params: ParamSpec[];
  private constraints: ConstraintSpec[];
  private config: HeboConfig;
  private rng: () => number;
  private gp = new GaussianProcess();
  private samples: SampleRecord[] = [];
  private convergence: ConvergencePoint[] = [];
  private iteration = 0;
  private haltonIndex = 1;
  private defaultScore: number;

  constructor(config: HeboConfig, params: ParamSpec[], constraints: ConstraintSpec[]) {
    this.config = config;
    this.params = params;
    this.constraints = constraints;
    this.rng = makeRng(config.seed);
    const defaults = Object.fromEntries(params.map((p) => [p.key, p.default]));
    this.defaultScore = simulateBenchmark(defaults, params, 0, () => 0.5).score;
  }

  getSnapshot(): EngineSnapshot {
    const best = this.samples.reduce<SampleRecord | undefined>(
      (acc, s) => (!acc || s.score > acc.score ? s : acc),
      undefined,
    );
    return {
      samples: this.samples,
      convergence: this.convergence,
      best,
      importance: this.computeImportance(),
      iteration: this.iteration,
      finished: this.iteration >= this.config.maxIterations,
      defaultScore: this.defaultScore,
    };
  }

  /** 推进一轮 */
  step(): SampleRecord | null {
    if (this.iteration >= this.config.maxIterations) return null;
    this.iteration += 1;

    let values: Record<string, number>;
    let source: 'random' | 'model' = 'random';
    let predictedMean: number | undefined;
    let predictedStd: number | undefined;

    if (this.samples.length < this.config.initSamples) {
      values = this.haltonSample();
    } else {
      source = 'model';
      this.fitModel();
      const proposal = this.propose();
      values = proposal.values;
      predictedMean = proposal.mu;
      predictedStd = proposal.sigma;
    }

    const repairedResult = repairConstraints(values, this.params, this.constraints);
    const { score, power } = simulateBenchmark(repairedResult.values, this.params, this.config.noise, this.rng);

    const record: SampleRecord = {
      iteration: this.iteration,
      values: repairedResult.values,
      score,
      power,
      repaired: repairedResult.repaired,
      source,
      predictedMean,
      predictedStd,
    };
    this.samples.push(record);

    const bestSoFar = this.samples.reduce((m, s) => Math.max(m, s.score), -Infinity);
    const mean = this.samples.reduce((a, s) => a + s.score, 0) / this.samples.length;
    this.convergence.push({
      iteration: this.iteration,
      best: bestSoFar,
      mean,
      uncertainty: predictedStd ?? 0,
    });
    return record;
  }

  private fitModel(): void {
    const X = this.samples.map((s) => this.params.map((p) => normalize(p, s.values[p.key])));
    const y = this.samples.map((s) => s.score);
    this.gp.fit(X, y);
  }

  /** 在候选池上最大化采集函数 */
  private propose(): { values: Record<string, number>; mu: number; sigma: number } {
    const candidates: number[][] = [];
    // 随机候选
    for (let i = 0; i < 1200; i += 1) {
      candidates.push(this.params.map((p) => {
        const v = p.min + this.rng() * (p.max - p.min);
        return normalize(p, quantize(p, v));
      }));
    }
    // 围绕历史最优点扰动
    const best = this.samples.reduce((acc, s) => (s.score > acc.score ? s : acc), this.samples[0]);
    const bestNorm = this.params.map((p) => normalize(p, best.values[p.key]));
    for (let i = 0; i < 300; i += 1) {
      candidates.push(bestNorm.map((v) => clamp(v + (this.rng() - 0.5) * 0.25, 0, 1)));
    }

    let bestIdx = 0;
    let bestAcq = -Infinity;
    const preds: Array<{ mu: number; sigma: number }> = [];
    for (let i = 0; i < candidates.length; i += 1) {
      const pred = this.gp.predict(candidates[i]);
      preds.push(pred);
      const acq = this.acquisitionValue(pred.mu, pred.sigma);
      if (acq > bestAcq) {
        bestAcq = acq;
        bestIdx = i;
      }
    }
    const chosen = candidates[bestIdx];
    const values: Record<string, number> = {};
    this.params.forEach((p, i) => {
      const raw = p.min + chosen[i] * (p.max - p.min);
      values[p.key] = quantize(p, raw);
    });
    return { values, mu: preds[bestIdx].mu, sigma: preds[bestIdx].sigma };
  }

  private acquisitionValue(mu: number, sigma: number): number {
    const bestY = this.samples.reduce((m, s) => Math.max(m, s.score), -Infinity);
    const s = Math.max(sigma, 1e-6);
    switch (this.config.acquisition) {
      case 'ucb':
        return mu + this.config.kappa * s;
      case 'pi': {
        const z = (mu - bestY) / s;
        return normCdf(z);
      }
      case 'ei':
      default: {
        const z = (mu - bestY) / s;
        return (mu - bestY) * normCdf(z) + s * normPdf(z);
      }
    }
  }

  private haltonSample(): Record<string, number> {
    const idx = this.haltonIndex;
    this.haltonIndex += 1;
    const values: Record<string, number> = {};
    this.params.forEach((p, d) => {
      const u = vdc(idx, PRIMES[d % PRIMES.length]);
      values[p.key] = quantize(p, p.min + u * (p.max - p.min));
    });
    return values;
  }

  /** 参数重要性：样本上参数值与分数的相关系数绝对值 */
  private computeImportance(): ImportanceItem[] {
    if (this.samples.length < 3) return [];
    const scores = this.samples.map((s) => s.score);
    const meanY = scores.reduce((a, b) => a + b, 0) / scores.length;
    const varY = scores.reduce((a, b) => a + (b - meanY) ** 2, 0);
    const items: ImportanceItem[] = this.params.map((p) => {
      const xs = this.samples.map((s) => s.values[p.key]);
      const meanX = xs.reduce((a, b) => a + b, 0) / xs.length;
      const varX = xs.reduce((a, b) => a + (b - meanX) ** 2, 0);
      let cov = 0;
      for (let i = 0; i < xs.length; i += 1) cov += (xs[i] - meanX) * (scores[i] - meanY);
      const corr = varX > 0 && varY > 0 ? Math.abs(cov / Math.sqrt(varX * varY)) : 0;
      return { key: p.key, label: p.label, importance: corr };
    });
    const total = items.reduce((a, b) => a + b.importance, 0) || 1;
    return items
      .map((it) => ({ ...it, importance: it.importance / total }))
      .sort((a, b) => b.importance - a.importance);
  }
}
