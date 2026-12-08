/** 因子挖掘核心（纯计算、无 DOM 依赖）
 *
 * 三阶段流程：
 * 1. 实验设计（DoE）：Sobol / LHS / Plackett-Burman，用少量实验覆盖参数空间
 * 2. 主效应筛选：树集成代理模型 + 置换重要性 / 近似 SHAP，粗筛显著参数
 * 3. 交互效应发现：二阶交互重要性（SHAP interaction 近似）+ 条件重要性
 *
 * 所有函数均为纯函数，前后端共用：前端用于结果可视化，服务端用于真实执行。
 */

import {
  makeRng,
  quantize,
  type ParamSpec,
} from './bayesCore';

/** 因子定义：即一个可调的迭代参数（范围或自定义列表），可选联动约束 */
export interface RegisterSpec extends ParamSpec {
  /** 联动约束：本参数仅在 deps 中所有参数满足条件时生效 */
  deps?: Array<{ key: string; equals: number }>;
}

export type DoeKind = 'sobol' | 'lhs' | 'plackett-burman';

export interface DoeOption {
  value: DoeKind;
  label: string;
  description: string;
}

export const DOE_OPTIONS: DoeOption[] = [
  { value: 'sobol', label: 'Sobol 序列', description: '低差异序列，高维均匀覆盖，适合几百次实验估计主效应' },
  { value: 'lhs', label: '拉丁超立方 LHS', description: '每维分层各取一点，样本少时覆盖最好' },
  { value: 'plackett-burman', label: 'Plackett-Burman', description: '极省试验的两水平筛选设计，粗筛显著因子' },
];

export interface FactorMiningConfig {
  design: DoeKind;
  /** 第一阶段实验次数 */
  samples: number;
  /** 主效应筛选保留的参数数量 */
  shortlistSize: number;
  /** 交互筛选保留的对数 */
  interactionPairs: number;
  /** 交互搜索的候选池上限：参数很多时只在该规模的池内两两组合，避免 O(d²) 爆炸 */
  interactionPoolSize: number;
  seed: number;
  /** 代理模型：rf / et / gbdt / tree */
  surrogate: 'rf' | 'et' | 'gbdt' | 'tree';
}

export const DEFAULT_FACTOR_MINING_CONFIG: FactorMiningConfig = {
  design: 'sobol',
  samples: 60,
  shortlistSize: 20,
  interactionPairs: 10,
  interactionPoolSize: 40,
  seed: 20261208,
  surrogate: 'rf',
};

/** 一条实验记录 */
export interface DoeRun {
  index: number;
  values: Record<string, number>;
  score: number;
}

export interface MainEffectItem {
  key: string;
  label: string;
  importance: number;
  /** 近似 SHAP 均值（带符号，正=提升分数） */
  shap: number;
}

export interface InteractionItem {
  a: string;
  b: string;
  labelA: string;
  labelB: string;
  strength: number;
  /** 条件重要性：B 取低/高时 A 的重要性差 */
  conditionalDelta: number;
}

export interface FactorMiningResult {
  samples: DoeRun[];
  mainEffects: MainEffectItem[];
  interactions: InteractionItem[];
  shortlist: string[];
  /** 每阶段进度描述 */
  stage: 'design' | 'main-effect' | 'interaction' | 'done';
}

// ==================== 阶段一：实验设计 ====================

/** 有效取值区间（离散/布尔取候选值范围） */
function rangeOf(spec: RegisterSpec): { lo: number; hi: number } {
  if (spec.candidates && spec.candidates.length > 0) {
    return { lo: Math.min(...spec.candidates), hi: Math.max(...spec.candidates) };
  }
  return { lo: spec.min, hi: spec.max };
}

/** 把 [0,1) 的归一化值映射到参数合法取值 */
function mapUnit(spec: RegisterSpec, u: number): number {
  const { lo, hi } = rangeOf(spec);
  return quantize(spec, lo + Math.min(0.999999, Math.max(0, u)) * (hi - lo));
}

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

const PRIMES = [
  2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37, 41, 43, 47, 53, 59, 61,
  67, 71, 73, 79, 83, 89, 97, 101, 103, 107, 109, 113, 127, 131, 137, 139,
  149, 151, 157, 163, 167, 173, 179, 181, 191, 193, 197, 199, 211, 223,
  227, 229, 233, 239, 241, 251, 257, 263, 269, 271, 277, 281, 283, 293,
];

/** Sobol 方向数（前 10 维标准初值，其余回退 Halton） */
const SOBOL_MAX_BITS = 32;
const SOBOL_PARAMS: Array<{ s: number; a: number; m: number[] }> = [
  { s: 0, a: 0, m: [] },
  { s: 1, a: 0, m: [1] },
  { s: 2, a: 1, m: [1, 3] },
  { s: 3, a: 1, m: [1, 3, 1] },
  { s: 3, a: 2, m: [1, 1, 1] },
  { s: 4, a: 1, m: [1, 1, 3, 3] },
  { s: 4, a: 4, m: [1, 3, 5, 13] },
  { s: 5, a: 2, m: [1, 1, 5, 5, 17] },
  { s: 5, a: 4, m: [1, 1, 5, 5, 5] },
  { s: 5, a: 7, m: [1, 1, 7, 11, 19] },
];

const SOBOL_DIRECTIONS: number[][] = (() => {
  const dirs: number[][] = [];
  for (const { s, a, m } of SOBOL_PARAMS) {
    const v: number[] = new Array(SOBOL_MAX_BITS).fill(0);
    if (s === 0) {
      for (let j = 0; j < SOBOL_MAX_BITS; j += 1) v[j] = 1 << (SOBOL_MAX_BITS - 1 - j);
      dirs.push(v);
      continue;
    }
    for (let j = 1; j <= s; j += 1) v[j - 1] = (m[j - 1] << (SOBOL_MAX_BITS - j)) >>> 0;
    for (let j = s + 1; j <= SOBOL_MAX_BITS; j += 1) {
      let acc = v[j - s - 1] ^ (v[j - s - 1] >>> s);
      for (let k = 1; k < s; k += 1) {
        if ((a >>> (s - 1 - k)) & 1) acc = (acc ^ v[j - k - 1]) >>> 0;
      }
      v[j - 1] = acc >>> 0;
    }
    dirs.push(v);
  }
  return dirs;
})();

function sobolUnit(index: number, dim: number): number {
  // Sobol 标准初值只有前 10 维，其余维度必须用互不相同的 Halton 基，
  // 否则高维参数会共用同一低差异序列，产生虚假相关性。
  // 从 3 开始取基，避开与第 0 维（即 base-2 van der Corput）重复
  if (dim >= SOBOL_DIRECTIONS.length) return vdc(index, PRIMES[(dim - SOBOL_DIRECTIONS.length + 1) % PRIMES.length]);
  const v = SOBOL_DIRECTIONS[dim];
  let x = 0;
  let i = index;
  let b = 0;
  while (i > 0 && b < SOBOL_MAX_BITS) {
    if (i & 1) x = (x ^ v[b]) >>> 0;
    i >>>= 1;
    b += 1;
  }
  return x / 4294967296;
}

/** Sylvester 构造的 Hadamard 矩阵（±1），阶数为 2 的幂 */
function hadamard(order: number): number[][] {
  let h: number[][] = [[1]];
  while (h.length < order) {
    const n = h.length;
    const next: number[][] = Array.from({ length: n * 2 }, () => new Array(n * 2).fill(0));
    for (let i = 0; i < n; i += 1) {
      for (let j = 0; j < n; j += 1) {
        next[i][j] = h[i][j];
        next[i][j + n] = h[i][j];
        next[i + n][j] = h[i][j];
        next[i + n][j + n] = -h[i][j];
      }
    }
    h = next;
  }
  return h;
}

/** Plackett-Burman 设计矩阵（两水平 ±1），返回 n×d 的 0/1 矩阵
 * 用 Hadamard 矩阵构造正交两水平设计：跳过全 1 行后每列正交且平衡；
 * 样本数超过基础设计时用 foldover（符号翻转）扩展，仍保持正交性。
 */
function plackettBurman(n: number, d: number): number[][] {
  let order = 4;
  while (order - 1 < Math.min(d, n)) order *= 2;
  // 基础设计 + foldover 仍不够时继续加大阶数
  while (2 * (order - 1) < n) order *= 2;
  const h = hadamard(order);
  const base = h.slice(1); // 去掉全 1 行
  const out: number[][] = [];
  // 先放基础设计，再放 foldover；PB 的试验次数由参数数决定，
  // 若超过请求样本数直接截断，绝不重复行（重复行不增加信息且会污染方差估计）。
  for (const row of base) out.push(row.map((v) => (v > 0 ? 1 : 0)));
  for (const row of base) out.push(row.map((v) => (v > 0 ? 0 : 1)));
  return out.slice(0, Math.min(n, out.length)).map((row) => row.slice(0, d));
}

/** 生成第一阶段实验设计（归一化 0/1 矩阵，行=实验，列=参数） */
export function buildDesign(specs: RegisterSpec[], cfg: FactorMiningConfig): number[][] {
  const n = Math.max(4, Math.floor(cfg.samples));
  const d = specs.length;
  const rng = makeRng(cfg.seed);

  if (cfg.design === 'plackett-burman') {
    return plackettBurman(n, d);
  }

  if (cfg.design === 'lhs') {
    const rows: number[][] = Array.from({ length: n }, () => new Array(d).fill(0));
    for (let j = 0; j < d; j += 1) {
      const strata = Array.from({ length: n }, (_, s) => (s + rng()) / n);
      for (let k = strata.length - 1; k > 0; k -= 1) {
        const t = Math.floor(rng() * (k + 1));
        [strata[k], strata[t]] = [strata[t], strata[k]];
      }
      for (let i = 0; i < n; i += 1) rows[i][j] = strata[i];
    }
    return rows;
  }

  // Sobol
  return Array.from({ length: n }, (_, i) =>
    Array.from({ length: d }, (_, j) => sobolUnit(i + 1, j)),
  );
}

/** 应用联动约束：依赖未满足时，把该参数固定到其最小值（视为关闭） */
export function applyDeps(
  specs: RegisterSpec[],
  unit: number[],
): number[] {
  const out = unit.slice();
  const byKey = new Map(specs.map((s, i) => [s.key, i]));
  // 多轮传播，处理链式依赖
  for (let pass = 0; pass < specs.length; pass += 1) {
    let changed = false;
    specs.forEach((spec, i) => {
      if (!spec.deps || spec.deps.length === 0) return;
      const satisfied = spec.deps.every((dep) => {
        const idx = byKey.get(dep.key);
        if (idx === undefined) return true;
        const depSpec = specs[idx];
        const depValue = mapUnit(depSpec, out[idx]);
        return Math.abs(depValue - dep.equals) < 1e-9;
      });
      if (!satisfied) {
        const { lo, hi } = rangeOf(spec);
        const off = quantize(spec, lo);
        if (Math.abs(mapUnit(spec, out[i]) - off) > 1e-9) {
          out[i] = hi === lo ? 0 : (off - lo) / (hi - lo);
          changed = true;
        }
      }
    });
    if (!changed) break;
  }
  return out;
}

/** 把设计矩阵映射成真实参数取值 */
export function designToValues(
  specs: RegisterSpec[],
  unitRows: number[][],
): Array<Record<string, number>> {
  return unitRows.map((row) => {
    const withDeps = applyDeps(specs, row);
    const values: Record<string, number> = {};
    specs.forEach((spec, j) => {
      values[spec.key] = mapUnit(spec, withDeps[j]);
    });
    return values;
  });
}

// ==================== 代理模型（树集成） ====================

interface TreeNode {
  leaf: boolean;
  mean: number;
  dim: number;
  threshold: number;
  left: TreeNode | null;
  right: TreeNode | null;
}

class RegTree {
  root: TreeNode | null = null;
  private maxDepth: number;
  private minLeaf: number;
  private maxFeatures: number;
  private rng: () => number;

  constructor(maxDepth: number, minLeaf: number, maxFeatures: number, rng: () => number) {
    this.maxDepth = maxDepth;
    this.minLeaf = minLeaf;
    this.maxFeatures = maxFeatures;
    this.rng = rng;
  }

  fit(X: number[][], y: number[]): void {
    this.root = this.build(X, y, 0);
  }

  predict(x: number[]): number {
    let node = this.root;
    if (!node) return 0;
    while (!node.leaf) {
      node = x[node.dim] <= node.threshold ? node.left! : node.right!;
    }
    return node.mean;
  }

  private build(X: number[][], y: number[], depth: number): TreeNode {
    const n = y.length;
    const mean = y.reduce((a, b) => a + b, 0) / Math.max(1, n);
    const leaf = (): TreeNode => ({ leaf: true, mean, dim: -1, threshold: 0, left: null, right: null });
    if (depth >= this.maxDepth || n < Math.max(2, this.minLeaf * 2)) return leaf();

    const d = X[0]?.length ?? 0;
    let dims = Array.from({ length: d }, (_, i) => i);
    if (this.maxFeatures > 0 && this.maxFeatures < d) {
      for (let i = dims.length - 1; i > 0; i -= 1) {
        const j = Math.floor(this.rng() * (i + 1));
        [dims[i], dims[j]] = [dims[j], dims[i]];
      }
      dims = dims.slice(0, this.maxFeatures);
    }

    let bestDim = -1;
    let bestThr = 0;
    let bestSse = Infinity;
    for (const dim of dims) {
      const values = Array.from(new Set(X.map((r) => r[dim]))).sort((a, b) => a - b);
      if (values.length < 2) continue;
      const step = Math.max(1, Math.floor(values.length / 8));
      for (let vi = 0; vi < values.length - 1; vi += step) {
        const thr = (values[vi] + values[vi + 1]) / 2;
        let lSum = 0; let lN = 0; let rSum = 0; let rN = 0;
        for (let i = 0; i < n; i += 1) {
          if (X[i][dim] <= thr) { lSum += y[i]; lN += 1; } else { rSum += y[i]; rN += 1; }
        }
        if (lN === 0 || rN === 0) continue;
        const lMean = lSum / lN;
        const rMean = rSum / rN;
        let sse = 0;
        for (let i = 0; i < n; i += 1) {
          const m = X[i][dim] <= thr ? lMean : rMean;
          sse += (y[i] - m) ** 2;
        }
        if (sse < bestSse) { bestSse = sse; bestDim = dim; bestThr = thr; }
      }
    }
    if (bestDim < 0) return leaf();
    const leftIdx: number[] = [];
    const rightIdx: number[] = [];
    for (let i = 0; i < n; i += 1) (X[i][bestDim] <= bestThr ? leftIdx : rightIdx).push(i);
    if (leftIdx.length < this.minLeaf || rightIdx.length < this.minLeaf) return leaf();
    return {
      leaf: false,
      mean,
      dim: bestDim,
      threshold: bestThr,
      left: this.build(leftIdx.map((i) => X[i]), leftIdx.map((i) => y[i]), depth + 1),
      right: this.build(rightIdx.map((i) => X[i]), rightIdx.map((i) => y[i]), depth + 1),
    };
  }
}

class Forest {
  private trees: RegTree[] = [];
  private mode: 'rf' | 'et' | 'gbdt' | 'tree';
  private rng: () => number;
  private yMean = 0;

  constructor(mode: 'rf' | 'et' | 'gbdt' | 'tree', seed: number) {
    this.mode = mode;
    this.rng = makeRng(seed);
  }

  fit(X: number[][], y: number[]): void {
    const n = y.length;
    this.yMean = y.reduce((a, b) => a + b, 0) / Math.max(1, n);
    this.trees = [];
    if (n === 0) return;
    const d = X[0].length;
    const maxFeatures = Math.max(1, Math.round(Math.sqrt(d)));

    if (this.mode === 'tree') {
      const t = new RegTree(5, 2, 0, this.rng);
      t.fit(X, y);
      this.trees.push(t);
      return;
    }

    if (this.mode === 'gbdt') {
      const nTrees = 12;
      const lr = 0.3;
      const pred = new Array(n).fill(this.yMean);
      for (let t = 0; t < nTrees; t += 1) {
        const residual = y.map((v, i) => v - pred[i]);
        const tree = new RegTree(3, 2, 0, this.rng);
        tree.fit(X, residual);
        this.trees.push(tree);
        for (let i = 0; i < n; i += 1) pred[i] += lr * tree.predict(X[i]);
      }
      return;
    }

    const nTrees = this.mode === 'et' ? 16 : 12;
    for (let t = 0; t < nTrees; t += 1) {
      const idx: number[] = [];
      for (let i = 0; i < n; i += 1) idx.push(Math.floor(this.rng() * n));
      const tree = new RegTree(5, 1, maxFeatures, this.rng);
      tree.fit(idx.map((i) => X[i]), idx.map((i) => y[i]));
      this.trees.push(tree);
    }
  }

  predict(x: number[]): number {
    if (this.trees.length === 0) return this.yMean;
    if (this.mode === 'gbdt') {
      let mu = this.yMean;
      for (const t of this.trees) mu += 0.3 * t.predict(x);
      return mu;
    }
    return this.trees.reduce((a, t) => a + t.predict(x), 0) / this.trees.length;
  }
}

// ==================== 阶段二：主效应筛选 ====================

/** 按分位数分箱：离散/布尔按实际取值分箱，连续变量按分位切成 maxBins 箱 */
function binIndices(values: number[], maxBins: number): { idx: number[]; k: number } {
  const uniq = Array.from(new Set(values)).sort((a, b) => a - b);
  if (uniq.length <= maxBins) {
    const map = new Map(uniq.map((v, i) => [v, i]));
    return { idx: values.map((v) => map.get(v)!), k: Math.max(1, uniq.length) };
  }
  const sorted = values.slice().sort((a, b) => a - b);
  const thr = Array.from({ length: maxBins - 1 }, (_, b) =>
    sorted[Math.floor(((b + 1) * values.length) / maxBins)],
  );
  const idx = values.map((v) => {
    let b = 0;
    while (b < thr.length && v > thr[b]) b += 1;
    return b;
  });
  return { idx, k: maxBins };
}

/** 近似 SHAP：对每个样本，用「把该列替换为均值」的预测差作为该列贡献 */
export function approxShap(
  model: Forest,
  X: number[][],
  y: number[],
): number[] {
  const d = X[0]?.length ?? 0;
  const n = X.length;
  const means = Array.from({ length: d }, (_, j) =>
    X.reduce((a, row) => a + row[j], 0) / Math.max(1, n),
  );
  const out: number[] = new Array(d).fill(0);
  for (let i = 0; i < n; i += 1) {
    const full = model.predict(X[i]);
    for (let j = 0; j < d; j += 1) {
      const replaced = X[i].slice();
      replaced[j] = means[j];
      out[j] += full - model.predict(replaced);
    }
  }
  return out.map((v) => v / Math.max(1, n));
}

/** 主效应强度（相关比 η²）：按分箱后的组间方差占比，模型无关、不会因过拟合高估无效参数 */
export function etaSquared(values: number[], y: number[]): number {
  const n = y.length;
  if (n === 0) return 0;
  const { idx, k } = binIndices(values, 8);
  const mean = y.reduce((a, b) => a + b, 0) / n;
  const groups = Array.from({ length: k }, () => ({ sum: 0, n: 0 }));
  let total = 0;
  for (let i = 0; i < n; i += 1) {
    total += (y[i] - mean) ** 2;
    groups[idx[i]].sum += y[i];
    groups[idx[i]].n += 1;
  }
  if (total <= 0) return 0;
  let between = 0;
  let usedGroups = 0;
  for (const g of groups) {
    if (g.n === 0) continue;
    between += g.n * (g.sum / g.n - mean) ** 2;
    usedGroups += 1;
  }
  const eta2 = between / total;
  // ω² 偏差校正：分箱数越多，纯噪声的 η² 期望约为 (k-1)/(n-1)。
  // 不校正时 8 箱 / 120 样本的噪声底就有约 6%，会淹没真实弱主效应。
  const dfBetween = Math.max(1, usedGroups - 1);
  const bias = dfBetween / Math.max(1, n - 1);
  const omega2 = (eta2 - bias) / Math.max(1e-9, 1 - bias);
  return Math.max(0, Math.min(1, omega2));
}

export interface MainEffectResult {
  items: MainEffectItem[];
  shortlist: string[];
}

export function computeMainEffects(
  specs: RegisterSpec[],
  X: number[][],
  y: number[],
  cfg: FactorMiningConfig,
): MainEffectResult {
  // 主效应强度用相关比 η²（ω² 校正）衡量：只看该参数自身分组对分数的解释力，
  // 不会被代理模型过拟合到噪声列，也不会把「只有交互」的参数误判为主效应。
  // 方向提示用代理模型的近似 SHAP（正=增大该参数提升分数），代理模型由 surrogate 配置选择。
  const n = y.length;
  const strengths = specs.map((_, j) => etaSquared(X.map((row) => row[j]), y));
  const total = strengths.reduce((a, b) => a + b, 0) || 1;

  const model = new Forest(cfg.surrogate, cfg.seed);
  model.fit(X, y);
  const shap = approxShap(model, X, y);

  const items: MainEffectItem[] = specs.map((spec, j) => ({
    key: spec.key,
    label: spec.label,
    importance: strengths[j] / total,
    shap: shap[j] ?? 0,
  })).sort((a, b) => b.importance - a.importance);

  const shortlist = items.slice(0, Math.max(1, Math.min(cfg.shortlistSize, items.length))).map((it) => it.key);
  return { items, shortlist };
}

// ==================== 阶段三：交互效应发现 ====================

/** 二阶交互：对候选集两两组合，量化「同时打乱两列」比「单独打乱」多出的误差 */
export function computeInteractions(
  specs: RegisterSpec[],
  X: number[][],
  y: number[],
  shortlist: string[],
  cfgIn: FactorMiningConfig,
): InteractionItem[] {
  const cfg = { ...DEFAULT_FACTOR_MINING_CONFIG, ...cfgIn };
  const keyIndex = new Map(specs.map((s, j) => [s.key, j]));
  const poolSize = Math.max(2, cfg.interactionPoolSize);

  // 交互候选池：主效应 shortlist 优先；若不足 poolSize，用其余参数中取值变化最大的补齐，
  // 避免「主效应为 0、只有交互」的参数被漏掉。
  const poolKeys: string[] = shortlist.slice(0, poolSize);
  if (poolKeys.length < poolSize) {
    const inPool = new Set(poolKeys);
    const rest = specs
      .filter((s) => !inPool.has(s.key))
      .map((s) => {
        const j = keyIndex.get(s.key)!;
        const vals = X.map((row) => row[j]);
        const mean = vals.reduce((a, b) => a + b, 0) / Math.max(1, vals.length);
        const variance = vals.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, vals.length);
        return { key: s.key, variance };
      })
      .sort((a, b) => b.variance - a.variance);
    for (const r of rest) {
      if (poolKeys.length >= poolSize) break;
      poolKeys.push(r.key);
    }
  }

  const idxs = poolKeys.map((k) => keyIndex.get(k)).filter((v): v is number => v !== undefined);
  const n = y.length;
  if (n < 4 || idxs.length < 2) return [];

  // 标准化每个候选列，使二次项/交互项的系数尺度可比
  const cols = new Map<number, number[]>();
  for (const j of idxs) {
    const vals = X.map((row) => row[j]);
    const mean = vals.reduce((a, b) => a + b, 0) / n;
    const sd = Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / n) || 1;
    cols.set(j, vals.map((v) => (v - mean) / sd));
  }
  const yMean = y.reduce((a, b) => a + b, 0) / n;
  const yc = y.map((v) => v - yMean);
  const sst = yc.reduce((a, b) => a + b * b, 0);
  if (sst <= 0) return [];

  // 两因子交互（functional ANOVA / Sobol 二阶指数思路）：
  // 比较「只含主效应 a+b」与「再加交互项 a*b」两个线性模型的 R²，
  // 提升量即该对参数独有的交互解释力。模型无关、无需代理模型，
  // 且能检出「单独没用、组合才有用」的参数对（其主效应 R²≈0，交互项 R² 显著）。
  const pairs: InteractionItem[] = [];
  for (let a = 0; a < idxs.length; a += 1) {
    for (let b = a + 1; b < idxs.length; b += 1) {
      const ja = idxs[a];
      const jb = idxs[b];
      const ca = cols.get(ja)!;
      const cb = cols.get(jb)!;
      const cab = ca.map((v, i) => v * cb[i]);
      const r2Main = olsR2([ca, cb], yc, sst);
      const r2Full = olsR2([ca, cb, cab], yc, sst);
      const strength = Math.min(1, Math.max(0, r2Full - r2Main));
      if (strength <= 1e-6) continue;
      const conditionalDelta = conditionalImportance(X, y, ja, jb);
      pairs.push({
        a: specs[ja].key,
        b: specs[jb].key,
        labelA: specs[ja].label,
        labelB: specs[jb].label,
        strength,
        conditionalDelta,
      });
    }
  }

  // 噪声底：取所有对强度的中位数，明显高于它的才保留
  const sorted = pairs.map((p) => p.strength).sort((x, y2) => x - y2);
  const noiseFloor = sorted.length > 0 ? sorted[Math.floor(sorted.length / 2)] : 0;
  const threshold = Math.max(noiseFloor * 2, 1e-4);
  // 以交互解释力为主排序，条件重要性仅作次级参考（它对纯交互不敏感，避免噪声对挤掉真交互）
  return pairs
    .filter((p) => p.strength >= threshold || p.conditionalDelta >= 0.3)
    .sort((x, y2) => (y2.strength - x.strength) || (y2.conditionalDelta - x.conditionalDelta))
    .slice(0, Math.max(1, cfg.interactionPairs));
}

/** 带截距最小二乘的 R²（高斯消元解正规方程；列数很小，无需数值库） */
function olsR2(columns: number[][], yc: number[], sst: number): number {
  const n = yc.length;
  const p = columns.length + 1;
  const A: number[][] = Array.from({ length: p }, () => new Array(p).fill(0));
  const rhs = new Array(p).fill(0);
  for (let i = 0; i < n; i += 1) {
    const x = [1, ...columns.map((c) => c[i])];
    for (let r = 0; r < p; r += 1) {
      rhs[r] += x[r] * yc[i];
      for (let c = 0; c < p; c += 1) A[r][c] += x[r] * x[c];
    }
  }
  for (let c = 0; c < p; c += 1) {
    let piv = c;
    for (let r = c + 1; r < p; r += 1) if (Math.abs(A[r][c]) > Math.abs(A[piv][c])) piv = r;
    if (Math.abs(A[piv][c]) < 1e-12) return 0;
    [A[c], A[piv]] = [A[piv], A[c]];
    [rhs[c], rhs[piv]] = [rhs[piv], rhs[c]];
    const d = A[c][c];
    for (let k = c; k < p; k += 1) A[c][k] /= d;
    rhs[c] /= d;
    for (let r = 0; r < p; r += 1) {
      if (r === c) continue;
      const f = A[r][c];
      if (f === 0) continue;
      for (let k = c; k < p; k += 1) A[r][k] -= f * A[c][k];
      rhs[r] -= f * rhs[c];
    }
  }
  let sse = 0;
  for (let i = 0; i < n; i += 1) {
    const x = [1, ...columns.map((c) => c[i])];
    let pred = 0;
    for (let r = 0; r < p; r += 1) pred += rhs[r] * x[r];
    sse += (yc[i] - pred) ** 2;
  }
  return Math.max(0, 1 - sse / sst);
}

/** 条件重要性：把 B 按中位数分两组，分别计算 A 与分数的相关性，返回差的绝对值 */
function conditionalImportance(X: number[][], y: number[], ja: number, jb: number): number {
  const bVals = X.map((r) => r[jb]);
  const sorted = bVals.slice().sort((x, y2) => x - y2);
  const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
  const corrOf = (rows: number[]): number => {
    if (rows.length < 3) return 0;
    const xs = rows.map((i) => X[i][ja]);
    const ys = rows.map((i) => y[i]);
    const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
    const my = ys.reduce((a, b) => a + b, 0) / ys.length;
    let cov = 0; let vx = 0; let vy = 0;
    for (let i = 0; i < xs.length; i += 1) {
      cov += (xs[i] - mx) * (ys[i] - my);
      vx += (xs[i] - mx) ** 2;
      vy += (ys[i] - my) ** 2;
    }
    return vx > 0 && vy > 0 ? Math.abs(cov / Math.sqrt(vx * vy)) : 0;
  };
  const low = X.map((_, i) => i).filter((i) => bVals[i] <= median);
  const high = X.map((_, i) => i).filter((i) => bVals[i] > median);
  return Math.abs(corrOf(low) - corrOf(high));
}

/** 一次性跑完三阶段（离线/演示用；真实执行时按轮次增量调用） */
export function analyzeFactorMining(
  specs: RegisterSpec[],
  runs: DoeRun[],
  cfg: FactorMiningConfig,
): FactorMiningResult {
  const X = runs.map((r) => specs.map((s) => r.values[s.key] ?? 0));
  const y = runs.map((r) => r.score);
  const { items, shortlist } = computeMainEffects(specs, X, y, cfg);
  const interactions = computeInteractions(specs, X, y, shortlist, cfg);
  return {
    samples: runs,
    mainEffects: items,
    interactions,
    shortlist,
    stage: 'done',
  };
}
