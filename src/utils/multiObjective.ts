/** 多目标贝叶斯优化核心（ModelListGP + qLogNEHVI）
 *
 * 设计目标：不靠人为权重，直接推进整条帕累托前沿。核心由两部分组成：
 *
 * 1. ModelListGP：为每个目标单独建一个高斯过程（这里复用 bayesCore 的 GaussianProcess），
 *    组成多输出代理模型。离散/1-bit 参数用分类核（汉明距离），连续参数用 Matérn 5/2 核，
 *    以更好地刻画 bit 位之间的耦合。每个目标各自得到后验均值 μ_m(x) 与方差 σ_m²(x)。
 *
 * 2. qLogNEHVI：q-Log Noisy Expected Hypervolume Improvement。
 *    - Hypervolume：直接度量帕累托前沿“外扩”的体积，不需要权重；
 *    - Noisy：用蒙特卡洛（QMC 风格）从后验采样，在测量波动下稳健评估收益；
 *    - Log：对期望提升取 log1p，避免改进很小时数值下溢、打分区分度不足；
 *    - q：贪心批量，已选点加入幻想集，避免候选扎堆。
 *
 * 约定：内部统一转换到“最小化空间”（max 目标取负），超体积相对参考点计算。
 */
import {
  GaussianProcess,
  quantize,
  repairConstraints,
  makeRng,
  type ParamSpec,
  type ConstraintSpec,
  type Suggestion,
} from './bayesCore';
import { nsga2Sort } from './nsga2';

/** 单个目标定义：来源 + 方向（多目标不使用权重） */
export interface MultiObjectiveTerm {
  /** 唯一键（监控 key 或 'score'） */
  key: string;
  /** 显示名 */
  label: string;
  /** 来源：用例分数 / 监控均值 */
  source: 'score' | 'monitor';
  /** 优化方向：max=越大越好，min=越小越好 */
  direction: 'max' | 'min';
}

export interface MultiObjectiveConfig {
  maxIterations: number;
  initSamples: number;
  seed: number;
  noise: number;
  /** 批量并行候选数 q（默认 1，串行；>1 时贪心选取不扎堆的点） */
  q?: number;
  /** 离散参数用分类核（默认 true） */
  categoricalKernel?: boolean;
  /** 蒙特卡洛采样数（后验积分精度，默认 64） */
  mcSamples?: number;
  /** 每个目标 GP 是否用边际似然自动拟合超参数，默认 true */
  fitHyper?: boolean;
  /** 选点策略：
   * - nehvi（默认）：qLogNEHVI，用蒙特卡洛超体积提升选点
   * - hebo：HEBO 风格，每目标 (后验均值, -不确定度) 组成 2m 维目标向量做 NSGA-II 求 Pareto，
   *         在前沿中选超体积贡献最大者。强调探索-利用平衡，适合强噪声/目标间冲突大。 */
  strategy?: 'nehvi' | 'hebo';
}

export const DEFAULT_MULTI_CONFIG: MultiObjectiveConfig = {
  maxIterations: 30,
  initSamples: 6,
  seed: 42,
  noise: 0.02,
  q: 1,
  categoricalKernel: true,
  mcSamples: 24,
  fitHyper: true,
  strategy: 'nehvi',
};

/** 一条多目标样本：参数取值 + 各目标原始值 */
export interface MultiSamplePoint extends Suggestion {
  iteration: number;
  /** 目标 key → 原始观测值 */
  objectives: Record<string, number>;
}

/** 帕累托前沿上一个解 */
export interface ParetoPoint {
  iteration: number;
  values: Record<string, number>;
  objectives: Record<string, number>;
  /** 归一化后的拥挤度（越大越靠前沿中段，便于着色） */
  crowding: number;
}

// ==================== 超体积（Hypervolume） ====================

/** 递归切片计算 n 维超体积（最小化空间，相对参考点 ref）
 *
 * 原理：HV(S) = ∫_z HV_{d-1}( { p∈S : p_z ≤ z } 投影到前 d-1 维 ) dz。
 * 以所有点的最后一维取值作为分界点，区间内活跃点集恒定。
 */
function hvRecursive(points: number[][], ref: number[]): number {
  const dim = ref.length;
  // 只保留在参考点范围内的点（每维都 <= ref）
  const pts = points.filter((p) => p.every((v, d) => v <= ref[d] + 1e-12));
  if (pts.length === 0) return 0;

  if (dim === 1) {
    let best = ref[0];
    for (const p of pts) if (p[0] < best) best = p[0];
    return Math.max(0, ref[0] - best);
  }

  // 2 维快速路径：按 x 升序扫描，逐点累加条带面积，O(n log n)
  if (dim === 2) {
    const sorted = pts.slice().sort((a, b) => a[0] - b[0]);
    let hv = 0;
    // 扫描时维护已处理点中的最小 y（越靠后的点 x 越大，条带向右）。
    // 原实现每个条带都把前缀重新扫一遍求 minY，是 O(n²)，这里增量维护。
    let minY = ref[1];
    for (let i = 0; i < sorted.length; i += 1) {
      const x = sorted[i][0];
      if (sorted[i][1] < minY) minY = sorted[i][1];
      // 该点 x 右侧最近的、x 更大的点（或参考点）作为条带右边界
      const rightX = i + 1 < sorted.length ? sorted[i + 1][0] : ref[0];
      if (rightX <= x) continue;
      // 在 [x, rightX) 条带内，被覆盖的最低 y 是前 i 个（含当前）点的最小 y
      if (minY < ref[1]) hv += (rightX - x) * (ref[1] - minY);
    }
    return Math.max(0, hv);
  }

  // 分界点：所有点最后一维的不同取值（只取 < ref 的），升序
  const zs = Array.from(new Set(pts.map((p) => p[dim - 1])))
    .filter((z) => z < ref[dim - 1])
    .sort((a, b) => a - b);
  if (zs.length === 0) return 0;

  let hv = 0;
  for (let i = 0; i < zs.length; i += 1) {
    const a = zs[i];
    const b = i + 1 < zs.length ? zs[i + 1] : ref[dim - 1];
    if (b <= a) continue;
    // 区间 [a,b) 内：只有最后一维 <= a 的点覆盖整个区间
    const active = pts.filter((p) => p[dim - 1] <= a);
    if (active.length === 0) continue;
    const projected = active.map((p) => p.slice(0, dim - 1));
    hv += (b - a) * hvRecursive(projected, ref.slice(0, dim - 1));
  }
  return hv;
}

/** 计算超体积（最小化空间）；dim 自动取 ref.length */
export function hypervolume(points: number[][], ref: number[]): number {
  if (ref.length === 0 || points.length === 0) return 0;
  return hvRecursive(points, ref);
}

/** 计算帕累托前沿（原始目标值空间，按 direction 判支配），按拥挤度排序
 *
 * 供服务端 runner 与前端共用，不依赖优化器实例。
 */
export function computeParetoFront(
  samples: Array<{ iteration: number; values: Record<string, number>; objectives: Record<string, number> }>,
  terms: MultiObjectiveTerm[],
): ParetoPoint[] {
  const valid = samples.filter((s) => terms.every((t) => Number.isFinite(s.objectives[t.key])));
  if (valid.length === 0) return [];
  const toMin = (s: (typeof valid)[number]) => terms.map((t) => (
    t.direction === 'min' ? s.objectives[t.key] : -s.objectives[t.key]
  ));
  const idx = nonDominatedMin(valid.map(toMin));
  const front: ParetoPoint[] = idx.map((i) => ({
    iteration: valid[i].iteration,
    values: valid[i].values,
    objectives: valid[i].objectives,
    crowding: 0,
  }));
  // 拥挤度：每个目标上的邻域间距和（边界设为很大）
  for (const t of terms) {
    const sorted = front.slice().sort((a, b) => a.objectives[t.key] - b.objectives[t.key]);
    sorted.forEach((pt, i) => {
      const c = i === 0 || i === sorted.length - 1
        ? Number.POSITIVE_INFINITY
        : Math.abs(sorted[i + 1].objectives[t.key] - sorted[i - 1].objectives[t.key]);
      const target = front.find((f) => f.iteration === pt.iteration)!;
      target.crowding += c === Number.POSITIVE_INFINITY ? 1e9 : c;
    });
  }
  return front.sort((a, b) => b.crowding - a.crowding);
}

/** 非支配排序：返回帕累托前沿（最小化空间）的下标集合 */
export function nonDominatedMin(points: number[][]): number[] {
  const keep: number[] = [];
  for (let i = 0; i < points.length; i += 1) {
    let dominated = false;
    for (let j = 0; j < points.length; j += 1) {
      if (i === j) continue;
      let le = true;
      let lt = false;
      for (let d = 0; d < points[i].length; d += 1) {
        if (points[j][d] > points[i][d]) { le = false; break; }
        if (points[j][d] < points[i][d]) lt = true;
      }
      if (le && lt) { dominated = true; break; }
    }
    if (!dominated) keep.push(i);
  }
  return keep;
}

// ==================== 多目标优化器 ====================

export class MultiObjectiveOptimizer {
  private params: ParamSpec[];
  private constraints: ConstraintSpec[];
  private config: MultiObjectiveConfig;
  private terms: MultiObjectiveTerm[];
  private rng: () => number;
  private initRng: () => number;
  private samples: MultiSamplePoint[] = [];
  private gps: GaussianProcess[] = [];
  private iteration = 0;
  private initIndex = 1;
  private pending: Suggestion | null = null;
  /** 各目标观测值的 min/max（用于归一化到 0~1，避免量纲差异主导超体积） */
  private objScale: Array<{ lo: number; hi: number }> = [];

  constructor(
    config: MultiObjectiveConfig,
    params: ParamSpec[],
    constraints: ConstraintSpec[],
    terms: MultiObjectiveTerm[],
  ) {
    this.config = { ...DEFAULT_MULTI_CONFIG, ...config };
    this.params = params;
    this.constraints = constraints;
    this.terms = terms;
    this.rng = makeRng(config.seed);
    this.initRng = makeRng((config.seed ^ 0x9e3779b9) >>> 0);
    this.resetGps();
  }

  private resetGps(): void {
    // 每个目标一个 GP（ModelListGP），共用同一套维度类型：混合核
    // 离散列 → 类别核，连续/有序列 → Matérn 5/2。未标注 categorical 时退化为纯 Matérn 5/2。
    const dimKinds = this.params.map((p) => p.kind ?? 'continuous');
    const hasCat = this.config.categoricalKernel !== false && dimKinds.some((k) => k === 'categorical');
    const kernel = hasCat ? 'mixed' : 'matern52';
    this.gps = this.terms.map(() => new GaussianProcess(
      this.config.noise ?? 0,
      { kernel, dimKinds, fitHyper: this.config.fitHyper !== false },
    ));
  }

  get currentIteration(): number { return this.iteration; }
  get finished(): boolean { return this.iteration >= this.config.maxIterations; }
  get sampleList(): MultiSamplePoint[] { return this.samples; }
  get objectiveTerms(): MultiObjectiveTerm[] { return this.terms; }

  /** 建议下一个参数点（第 1 轮为默认值基准，随后冷启动，再进入模型阶段） */
  suggest(): Suggestion | null {
    if (this.finished) return null;
    this.iteration += 1;

    let values: Record<string, number>;
    let source: 'default' | 'random' | 'model' = 'random';

    if (this.iteration === 1 && this.samples.length === 0) {
      source = 'default';
      values = Object.fromEntries(this.params.map((p) => [p.key, quantize(p, p.default)]));
    } else if (this.samples.length < this.config.initSamples) {
      values = this.initSample();
    } else {
      source = 'model';
      values = this.config.strategy === 'hebo' ? this.proposeHeboMo() : this.proposeNehvi();
    }

    const repaired = repairConstraints(values, this.params, this.constraints);
    this.pending = { values: repaired.values, repaired: repaired.repaired, source };
    return this.pending;
  }

  /** 回填实际评估的各目标值（目标 key → 原始值），缺失目标忽略 */
  observe(suggestion: Suggestion, objectives: Record<string, number>): MultiSamplePoint {
    const record: MultiSamplePoint = {
      ...suggestion,
      iteration: this.iteration,
      objectives: { ...objectives },
    };
    this.samples.push(record);
    this.pending = null;
    this.updateObjScale();
    return record;
  }

  /** 断点续跑恢复 */
  restore(samples: MultiSamplePoint[]): void {
    this.samples = samples.slice();
    this.iteration = samples.length;
    this.initIndex = samples.length + 1;
    this.updateObjScale();
  }

  /** 帕累托前沿（原始目标值空间），按拥挤度排序 */
  paretoFront(): ParetoPoint[] {
    return computeParetoFront(this.samples, this.terms);
  }

  /** 用于 UI 汇总的“当前最佳”：各目标归一化后求和最大（仅展示用，不影响算法） */
  best(): MultiSamplePoint | undefined {
    if (this.samples.length === 0) return undefined;
    let best = this.samples[0];
    let bestScore = -Infinity;
    for (const s of this.samples) {
      const score = this.terms.reduce((acc, t) => {
        const v = s.objectives[t.key];
        if (!Number.isFinite(v)) return acc;
        return acc + (this.normalizeObj(t, v));
      }, 0);
      if (score > bestScore) { bestScore = score; best = s; }
    }
    return best;
  }

  // ========== 内部：归一化 / 转换 ==========

  private updateObjScale(): void {
    this.objScale = this.terms.map((t) => {
      const vals = this.samples.map((s) => s.objectives[t.key]).filter((v) => Number.isFinite(v));
      if (vals.length === 0) return { lo: 0, hi: 1 };
      return { lo: Math.min(...vals), hi: Math.max(...vals) };
    });
  }

  /** 原始目标值 → 归一化 0~1（越大越好口径） */
  private normalizeObj(term: MultiObjectiveTerm, raw: number): number {
    const i = this.terms.indexOf(term);
    const { lo, hi } = this.objScale[i] ?? { lo: 0, hi: 1 };
    const span = hi - lo || 1;
    const n = (raw - lo) / span; // 0~1, 越大越好
    return term.direction === 'min' ? 1 - n : n;
  }

  /** 样本 → 最小化空间的归一化坐标（越大越好方向取负） */
  private toMinNorm(s: MultiSamplePoint): number[] {
    return this.terms.map((t) => {
      const raw = s.objectives[t.key];
      return 1 - this.normalizeObj(t, raw); // 最小化空间：0 最好
    });
  }

  private refPoint(): number[] {
    // 参考点：每个维度取观测最差 + 边距（最小化空间，越大越差）
    return this.terms.map((_, d) => {
      let worst = -Infinity;
      for (const s of this.samples) {
        const v = this.toMinNorm(s)[d];
        if (v > worst) worst = v;
      }
      return (Number.isFinite(worst) ? worst : 1) + 0.1;
    });
  }

  private currentFrontMin(): number[][] {
    const minPts = this.samples.map((s) => this.toMinNorm(s));
    if (minPts.length === 0) return [];
    const idx = nonDominatedMin(minPts);
    return idx.map((i) => minPts[i]);
  }

  // ========== 内部：冷启动 ==========

  private halton(index: number, base: number): number {
    let r = 0;
    let f = 1 / base;
    let i = index;
    while (i > 0) { r += f * (i % base); i = Math.floor(i / base); f /= base; }
    return r;
  }

  private initSample(): Record<string, number> {
    const idx = this.initIndex;
    this.initIndex += 1;
    const primes = [2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37, 41, 43, 47, 53];
    const values: Record<string, number> = {};
    this.params.forEach((p, d) => {
      const u = this.halton(idx, primes[d % primes.length]);
      values[p.key] = this.fromUnit(p, u);
    });
    return values;
  }

  // ========== 内部：qLogNEHVI 选点 ==========

  private fromUnit(p: ParamSpec, u: number): number {
    const lo = p.candidates && p.candidates.length > 0 ? Math.min(...p.candidates) : p.min;
    const hi = p.candidates && p.candidates.length > 0 ? Math.max(...p.candidates) : p.max;
    return quantize(p, lo + u * (hi - lo));
  }

  private fitModels(): void {
    const X = this.samples.map((s) => this.toModel(
      this.params.map((p) => this.normalizeParam(p, s.values[p.key])),
    ));
    this.terms.forEach((t, m) => {
      const y = this.samples.map((s) => s.objectives[t.key] ?? 0);
      this.gps[m].fit(X, y);
    });
  }

  private normalizeParam(p: ParamSpec, v: number): number {
    const lo = p.candidates && p.candidates.length > 0 ? Math.min(...p.candidates) : p.min;
    const hi = p.candidates && p.candidates.length > 0 ? Math.max(...p.candidates) : p.max;
    return hi === lo ? 0 : (v - lo) / (hi - lo);
  }

  /** 单位坐标 → GP 输入。
   * 无序离散（不拆 bit）列保持原始整数档位索引，不做 [0,1] 归一化：
   * 类别核只按「是否同一档」建协方差，归一化无收益且距离/阈值判等会误判。
   * 其余列保持单位坐标。
   */
  private toModel(x: number[]): number[] {
    return x.map((u, d) => {
      const p = this.params[d];
      if (!p) return u;
      if (p.kind === 'categorical') return this.fromUnit(p, u);
      return u;
    });
  }

  /** 对候选点计算 qLogNEHVI 分值 */
  private nehviScore(
    candNorm: number[],
    ref: number[],
    frontMin: number[][],
    baseHv: number,
    fantasized: number[][],
  ): number {
    // MC 采样数：2 目标便宜可多采，3+ 目标超体积贵则少采，保证单轮在秒级
    const dims = this.terms.length;
    const base = this.config.mcSamples ?? 24;
    const S = Math.max(8, dims <= 2 ? base : Math.min(base, dims === 3 ? 20 : 12));
    // 后验：每个目标一个 GP
    const mu: number[] = [];
    const sigma: number[] = [];
    this.terms.forEach((_, m) => {
      const pred = this.gps[m].predict(this.toModel(candNorm));
      mu.push(pred.mu);
      sigma.push(pred.sigma);
    });

    let acc = 0;
    for (let s = 0; s < S; s += 1) {
      // 从后验采样一个候选点（各目标独立），转换到最小化归一化空间
      const pt = this.terms.map((t, m) => {
        // Box-Muller 近似用两个均匀数
        const u1 = Math.max(1e-9, this.rng());
        const u2 = this.rng();
        const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
        const sampled = mu[m] + sigma[m] * z;
        return 1 - this.normalizeObj(t, sampled); // 最小化空间
      });
      // 候选只保留在参考点范围内的部分（越界视为无贡献）
      const inRange = pt.every((v, d) => v <= ref[d]);
      if (!inRange) continue;
      const pts = frontMin.concat(fantasized, [pt]);
      const hv = hypervolume(pts, ref);
      acc += Math.max(0, hv - baseHv);
    }
    const ei = acc / S;
    // Log 变换：提升很小时仍保留区分度
    return Math.log1p(ei / (baseHv > 1e-9 ? baseHv : 1));
  }

  private proposeNehvi(): Record<string, number> {
    this.fitModels();
    const ref = this.refPoint();
    const frontMin = this.currentFrontMin();
    const baseHv = hypervolume(frontMin, ref);

    // 候选集：随机 + 围绕前沿点的局部扰动。
    // 超体积计算随目标维度指数变复杂，按维度下调候选数以保证单轮在秒级完成。
    const m = this.terms.length;
    const randomCount = m <= 2 ? 900 : m === 3 ? 400 : 200;
    const localPerFront = m <= 2 ? 12 : m === 3 ? 6 : 3;
    const frontSeeds = Math.min(frontMin.length, m <= 2 ? 16 : 10);
    const seen = new Set(this.samples.map((s) => this.params.map((p) => s.values[p.key]).join(',')));
    const candNorms: number[][] = [];
    for (let i = 0; i < randomCount; i += 1) {
      candNorms.push(this.params.map((p) => {
        const u = this.rng();
        return this.normalizeParam(p, this.fromUnit(p, u));
      }));
    }
    // 局部扰动：在前沿点附近加密搜索
    for (const fp of frontMin.slice(0, frontSeeds)) {
      for (let k = 0; k < localPerFront; k += 1) {
        candNorms.push(fp.map((v) => Math.min(1, Math.max(0, v + (this.rng() - 0.5) * 0.25))));
      }
    }

    // q 贪心：逐个挑选，已选点加入幻想集避免扎堆
    const q = Math.max(1, Math.floor(this.config.q ?? 1));
    const fantasized: number[][] = [];
    let chosenValues: Record<string, number> | null = null;
    const usedIdx = new Set<number>();

    for (let qi = 0; qi < q; qi += 1) {
      let bestIdx = -1;
      let bestScore = -Infinity;
      for (let ci = 0; ci < candNorms.length; ci += 1) {
        if (usedIdx.has(ci)) continue;
        const score = this.nehviScore(candNorms[ci], ref, frontMin, baseHv, fantasized);
        if (score > bestScore) { bestScore = score; bestIdx = ci; }
      }
      if (bestIdx < 0) break;
      usedIdx.add(bestIdx);
      const values: Record<string, number> = {};
      this.params.forEach((p, d) => { values[p.key] = this.fromUnit(p, candNorms[bestIdx][d]); });
      if (qi === 0) chosenValues = values;
      // 用该点的后验均值加入幻想集（近似已评估）
      const fantPt = this.terms.map((t, m) => {
        const pred = this.gps[m].predict(this.toModel(candNorms[bestIdx]));
        return 1 - this.normalizeObj(t, pred.mu);
      });
      fantasized.push(fantPt);
      // 避免重复选同一参数组合
      const key = this.params.map((p) => values[p.key]).join(',');
      if (seen.has(key)) usedIdx.add(bestIdx);
    }

    if (chosenValues) return chosenValues;
    return this.initSample();
  }

  /** HEBO 多目标选点：每目标 (后验均值, -不确定度) 组成 2m 维目标向量，
   *  在候选池上做 NSGA-II 求 Pareto 前沿；前沿点再按超体积贡献 + 拥挤距离挑一个。
   *
   *  对齐 HEBO 多目标思路：不靠人为权重，而是同时优化「各目标的期望值」与
   *  「各目标的不确定度」（探索项），让 Pareto 前沿自然覆盖「可能更好」的区域。
   *  最小化空间约定：目标方向 max→取负，均值项=μ（最小化时取 -μ），不确定项=-σ。 */
  private proposeHeboMo(): Record<string, number> {
    this.fitModels();
    const m = this.terms.length;
    const ref = this.refPoint();
    const frontMin = this.currentFrontMin();
    const baseHv = hypervolume(frontMin, ref);
    const seen = new Set(this.samples.map((s) => this.params.map((p) => s.values[p.key]).join(',')));

    // 候选池：全域随机 + 前沿局部扰动（同 nehvi 的规模策略）
    const randomCount = m <= 2 ? 800 : m === 3 ? 400 : 200;
    const localPerFront = m <= 2 ? 12 : 6;
    const frontSeeds = Math.min(frontMin.length, 12);
    const candNorms: number[][] = [];
    for (let i = 0; i < randomCount; i += 1) {
      candNorms.push(this.params.map((p) => {
        const u = this.rng();
        return this.normalizeParam(p, this.fromUnit(p, u));
      }));
    }
    for (const fp of frontMin.slice(0, frontSeeds)) {
      for (let k = 0; k < localPerFront; k += 1) {
        candNorms.push(fp.map((v) => Math.min(1, Math.max(0, v + (this.rng() - 0.5) * 0.25))));
      }
    }
    if (candNorms.length === 0) return this.initSample();

    // 预测每候选每目标；构造 2m 维目标向量：[-μ(最小化), -σ(探索)] 拼接
    const preds: Array<Array<{ mu: number; sigma: number }>> = [];
    const objs: number[][] = [];
    for (const cand of candNorms) {
      const per: Array<{ mu: number; sigma: number }> = [];
      for (let mi = 0; mi < m; mi += 1) {
        per.push(this.gps[mi].predict(this.toModel(cand)));
      }
      preds.push(per);
      const obj: number[] = [];
      for (let mi = 0; mi < m; mi += 1) {
        // 均值项：最小化空间下，方向 max 时 -μ 越小(μ越大)越好；方向 min 时 μ 越小越好
        const meanTerm = this.terms[mi].direction === 'max' ? -per[mi].mu : per[mi].mu;
        obj.push(meanTerm);
      }
      for (let mi = 0; mi < m; mi += 1) {
        obj.push(-per[mi].sigma); // 探索项：不确定度越大越好 → 取负后越小越好
      }
      objs.push(obj);
    }

    // NSGA-II 排序，只在第一前沿里按「超体积贡献」挑
    const { ranked, rank } = nsga2Sort(objs);
    let pick = ranked[0];
    let bestGain = -Infinity;
    for (const ci of ranked) {
      if (rank[ci] !== 0) continue;
      // 用该候选的后验均值点算对当前前沿的超体积提升
      const pt = this.terms.map((t, mi) => {
        const mu = preds[ci][mi].mu;
        return 1 - this.normalizeObj(t, mu); // 最小化归一化空间，0 最好
      });
      if (!pt.every((v, d) => v <= ref[d])) continue;
      const hv = hypervolume(frontMin.concat([pt]), ref);
      const gain = hv - baseHv;
      if (gain > bestGain) { bestGain = gain; pick = ci; }
    }
    // 去重
    const keyOf = (cand: number[]) => {
      const vals: Record<string, number> = {};
      this.params.forEach((p, d) => { vals[p.key] = this.fromUnit(p, cand[d]); });
      return this.params.map((p) => vals[p.key]).join(',');
    };
    if (seen.has(keyOf(candNorms[pick]))) {
      const alt = ranked.find((ci) => !seen.has(keyOf(candNorms[ci])));
      if (alt !== undefined) pick = alt;
    }
    const values: Record<string, number> = {};
    this.params.forEach((p, d) => { values[p.key] = this.fromUnit(p, candNorms[pick][d]); });
    return values;
  }
}
