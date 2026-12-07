/** 贝叶斯优化核心（纯计算、无 DOM 依赖）
 *
 * 前后端共用：
 * - 前端演示页用 simulateBenchmark 当评估函数
 * - 服务端真实寻优用 SSH 下发 + run.sh 打分当评估函数
 *
 * 设计要点（相对参考工程修正）：
 * - suggest() 只产出建议，不写入样本；observe() 才写入，且必须传入实际执行的值，
 *   保证「记录 = 执行 = 打分」三者一致
 * - 约束修复两段式（先压左侧，压不动抬右侧），保证修复后一定满足
 * - 候选池过滤已评估点，避免重复采样
 * - Cholesky 非正定时自适应加抖动，失败退化为均值模型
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
  /** 自定义列表模式：只允许取这些值（非空时采样与建议只从候选里挑） */
  candidates?: number[];
}

export interface ConstraintSpec {
  id: string;
  /** 要求 left <= right */
  left: string;
  right: string;
  label: string;
}

export type AcquisitionKind = 'ei' | 'pi' | 'ucb';

export interface BayesConfig {
  maxIterations: number;
  initSamples: number;
  kappa: number;
  acquisition: AcquisitionKind;
  noise: number;
  seed: number;
}

export interface Suggestion {
  values: Record<string, number>;
  /** 被约束修复的参数名 */
  repaired: string[];
  source: 'random' | 'model';
  predictedMean?: number;
  predictedStd?: number;
}

export interface SamplePoint extends Suggestion {
  iteration: number;
  score: number;
}

export interface ConvergencePoint {
  iteration: number;
  best: number;
  mean: number;
  uncertainty: number;
}

export interface ImportanceItem {
  key: string;
  label: string;
  importance: number;
}

export const DEFAULT_BAYES_CONFIG: BayesConfig = {
  maxIterations: 60,
  initSamples: 12,
  kappa: 2.0,
  acquisition: 'ei',
  noise: 0.01,
  seed: 20261203,
};

/** mulberry32 可复现随机数 */
export function makeRng(seed: number): () => number {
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

/** 量化到合法取值：自定义列表模式取最近的候选值，否则按步长网格取整 */
export function quantize(spec: ParamSpec, v: number): number {
  if (spec.candidates && spec.candidates.length > 0) {
    let best = spec.candidates[0];
    let bestDist = Math.abs(v - best);
    for (const c of spec.candidates) {
      const d = Math.abs(v - c);
      if (d < bestDist) { best = c; bestDist = d; }
    }
    return best;
  }
  const steps = Math.round((v - spec.min) / spec.step);
  return clamp(spec.min + steps * spec.step, spec.min, spec.max);
}

/** 参数的有效取值区间（自定义列表模式下为候选值的最小/最大） */
function effectiveRange(spec: ParamSpec): { lo: number; hi: number } {
  if (spec.candidates && spec.candidates.length > 0) {
    return { lo: Math.min(...spec.candidates), hi: Math.max(...spec.candidates) };
  }
  return { lo: spec.min, hi: spec.max };
}

function normalize(spec: ParamSpec, v: number): number {
  const { lo, hi } = effectiveRange(spec);
  return hi === lo ? 0 : (v - lo) / (hi - lo);
}

/** 约束修复：违反则先压左侧，压不下去再抬右侧，保证修复后一定满足 */
export function repairConstraints(
  values: Record<string, number>,
  params: ParamSpec[],
  constraints: ConstraintSpec[],
): { values: Record<string, number>; repaired: string[] } {
  const out = { ...values };
  const repaired: string[] = [];
  const byKey = new Map(params.map((p) => [p.key, p]));
  for (let pass = 0; pass < 6; pass += 1) {
    let changed = false;
    for (const c of constraints) {
      const leftSpec = byKey.get(c.left);
      const rightSpec = byKey.get(c.right);
      if (!leftSpec || !rightSpec) continue;
      if (out[c.left] <= out[c.right]) continue;

      const target = quantize(rightSpec, out[c.right] - rightSpec.step);
      const next = clamp(target, leftSpec.min, leftSpec.max);
      if (next < out[c.left]) {
        out[c.left] = quantize(leftSpec, next);
        repaired.push(c.left);
        changed = true;
      }
      if (out[c.left] > out[c.right]) {
        const raised = clamp(
          quantize(leftSpec, out[c.left] + leftSpec.step),
          rightSpec.min,
          rightSpec.max,
        );
        if (raised > out[c.right]) {
          out[c.right] = raised;
          repaired.push(c.right);
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  return { values: out, repaired: Array.from(new Set(repaired)) };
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

    let jitter = this.jitter;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const K: number[][] = Array.from({ length: n }, () => new Array(n).fill(0));
      for (let i = 0; i < n; i += 1) {
        for (let j = i; j < n; j += 1) {
          const k = this.kernel(X[i], X[j]);
          K[i][j] = k;
          K[j][i] = k;
        }
        K[i][i] += jitter;
      }
      const L = this.tryCholesky(K);
      if (L) {
        this.L = L;
        this.alpha = this.solve(L, yn);
        return;
      }
      jitter *= 10;
    }
    this.L = [];
    this.alpha = [];
  }

  predict(x: number[]): { mu: number; sigma: number } {
    const n = this.X.length;
    if (n === 0 || this.L.length === 0) return { mu: this.yMean, sigma: this.yStd };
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

  private tryCholesky(A: number[][]): number[][] | null {
    const n = A.length;
    const L: number[][] = Array.from({ length: n }, () => new Array(n).fill(0));
    for (let i = 0; i < n; i += 1) {
      for (let j = 0; j <= i; j += 1) {
        let sum = A[i][j];
        for (let k = 0; k < j; k += 1) sum -= L[i][k] * L[j][k];
        if (i === j) {
          if (sum <= 1e-12) return null;
          L[i][j] = Math.sqrt(sum);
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

function normCdf(z: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989423 * Math.exp((-z * z) / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return z >= 0 ? 1 - p : p;
}
function normPdf(z: number): number {
  return Math.exp((-z * z) / 2) / Math.sqrt(2 * Math.PI);
}

/** 贝叶斯优化器：suggest 产出建议，observe 回填实际执行结果 */
export class BayesianOptimizer {
  private params: ParamSpec[];
  private constraints: ConstraintSpec[];
  private config: BayesConfig;
  private rng: () => number;
  private gp = new GaussianProcess();
  private sampleList: SamplePoint[] = [];
  private pending: Suggestion | null = null;
  private iteration = 0;
  private haltonIndex = 1;

  constructor(config: BayesConfig, params: ParamSpec[], constraints: ConstraintSpec[]) {
    this.config = config;
    this.params = params;
    this.constraints = constraints;
    this.rng = makeRng(config.seed);
  }

  get samples(): SamplePoint[] {
    return this.sampleList;
  }

  get currentIteration(): number {
    return this.iteration;
  }

  get finished(): boolean {
    return this.iteration >= this.config.maxIterations;
  }

  /** 产出下一个建议；已完成返回 null */
  suggest(): Suggestion | null {
    if (this.finished) return null;
    this.iteration += 1;

    let values: Record<string, number>;
    let source: 'random' | 'model' = 'random';
    let predictedMean: number | undefined;
    let predictedStd: number | undefined;

    if (this.sampleList.length < this.config.initSamples) {
      values = this.haltonSample();
    } else {
      source = 'model';
      this.fitModel();
      const proposal = this.propose();
      values = proposal.values;
      predictedMean = proposal.mu;
      predictedStd = proposal.sigma;
    }

    const repaired = repairConstraints(values, this.params, this.constraints);
    if (source === 'model') {
      const norm = this.params.map((p) => normalize(p, repaired.values[p.key]));
      const pred = this.gp.predict(norm);
      predictedMean = pred.mu;
      predictedStd = pred.sigma;
    }

    this.pending = {
      values: repaired.values,
      repaired: repaired.repaired,
      source,
      predictedMean,
      predictedStd,
    };
    return this.pending;
  }

  /** 回填实际执行结果；suggestion 必须是 suggest() 返回的那个对象 */
  observe(suggestion: Suggestion, score: number): SamplePoint {
    const record: SamplePoint = {
      ...suggestion,
      iteration: this.iteration,
      score,
    };
    this.sampleList.push(record);
    this.pending = null;
    return record;
  }

  best(): SamplePoint | undefined {
    return this.sampleList.reduce<SamplePoint | undefined>(
      (acc, s) => (!acc || s.score > acc.score ? s : acc),
      undefined,
    );
  }

  convergence(): ConvergencePoint[] {
    const out: ConvergencePoint[] = [];
    let best = -Infinity;
    let sum = 0;
    this.sampleList.forEach((s, idx) => {
      best = Math.max(best, s.score);
      sum += s.score;
      out.push({
        iteration: idx + 1,
        best,
        mean: sum / (idx + 1),
        uncertainty: s.predictedStd ?? 0,
      });
    });
    return out;
  }

  /** 参数重要性：样本上参数值与分数的相关系数绝对值，归一化排序 */
  importance(): ImportanceItem[] {
    if (this.sampleList.length < 3) return [];
    const scores = this.sampleList.map((s) => s.score);
    const meanY = scores.reduce((a, b) => a + b, 0) / scores.length;
    const varY = scores.reduce((a, b) => a + (b - meanY) ** 2, 0);
    const items: ImportanceItem[] = this.params.map((p) => {
      const xs = this.sampleList.map((s) => s.values[p.key]);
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

  /** 从已有样本恢复（断点续跑） */
  restore(samples: SamplePoint[]): void {
    this.sampleList = samples.slice();
    this.iteration = samples.length;
    this.haltonIndex = samples.length + 1;
  }

  private fitModel(): void {
    const X = this.sampleList.map((s) => this.params.map((p) => normalize(p, s.values[p.key])));
    const y = this.sampleList.map((s) => s.score);
    this.gp.fit(X, y);
  }

  private propose(): { values: Record<string, number>; mu: number; sigma: number } {
    const seen = new Set(
      this.sampleList.map((s) => this.params.map((p) => s.values[p.key]).join(',')),
    );
    const candidates: number[][] = [];
    for (let i = 0; i < 1200; i += 1) {
      candidates.push(this.params.map((p) => {
        const { lo, hi } = effectiveRange(p);
        const v = lo + this.rng() * (hi - lo);
        return normalize(p, quantize(p, v));
      }));
    }
    const best = this.sampleList.reduce((acc, s) => (s.score > acc.score ? s : acc), this.sampleList[0]);
    const bestNorm = this.params.map((p) => normalize(p, best.values[p.key]));
    for (let i = 0; i < 300; i += 1) {
      candidates.push(bestNorm.map((v) => clamp(v + (this.rng() - 0.5) * 0.25, 0, 1)));
    }

    let bestIdx = -1;
    let bestAcq = -Infinity;
    let bestPred: { mu: number; sigma: number } | null = null;
    for (let i = 0; i < candidates.length; i += 1) {
      const values: Record<string, number> = {};
      this.params.forEach((p, d) => {
        const { lo, hi } = effectiveRange(p);
        values[p.key] = quantize(p, lo + candidates[i][d] * (hi - lo));
      });
      if (seen.has(this.params.map((p) => values[p.key]).join(','))) continue;

      const pred = this.gp.predict(candidates[i]);
      const acq = this.acquisitionValue(pred.mu, pred.sigma);
      if (acq > bestAcq) {
        bestAcq = acq;
        bestIdx = i;
        bestPred = pred;
      }
    }

    if (bestIdx < 0) {
      const values = this.haltonSample();
      const norm = this.params.map((p) => normalize(p, values[p.key]));
      const pred = this.gp.predict(norm);
      return { values, mu: pred.mu, sigma: pred.sigma };
    }

    const chosen = candidates[bestIdx];
    const values: Record<string, number> = {};
    this.params.forEach((p, i) => {
      const { lo, hi } = effectiveRange(p);
      values[p.key] = quantize(p, lo + chosen[i] * (hi - lo));
    });
    return { values, mu: bestPred!.mu, sigma: bestPred!.sigma };
  }

  private acquisitionValue(mu: number, sigma: number): number {
    const bestY = this.sampleList.reduce((m, s) => Math.max(m, s.score), -Infinity);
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
      const { lo, hi } = effectiveRange(p);
      values[p.key] = quantize(p, lo + u * (hi - lo));
    });
    return values;
  }
}
