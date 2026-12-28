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
import { nsga2Sort } from './nsga2';
import { yeoJohnson } from './yeojohnson';

export type ParamGroup = 'hardware' | 'software';

/** 参数维度类型（决定混合核如何建模该列）
 * - continuous：连续量（频率、电压、功耗…）→ Matérn 5/2 核
 * - ordinal：有序多档（0~7 级预取深度、队列大小…）→ 归一化后 Matérn 5/2
 * - categorical：无序离散（1-bit 开关、轮询/旁路/直通等模式）→ 类别核（相等判等）
 * 未指定时按 continuous 处理（向后兼容）。
 */
export type ParamKind = 'continuous' | 'ordinal' | 'categorical';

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
  /** 维度类型；默认 continuous（向后兼容旧数据） */
  kind?: ParamKind;
  /** 仅 kind='categorical' 有效：true=拆成单 bit 维度搜索，false=整列作为 1 个类别维度 */
  splitBits?: boolean;
}

export interface ConstraintSpec {
  id: string;
  /** 要求 left <= right */
  left: string;
  right: string;
  label: string;
}

export type AcquisitionKind = 'ei' | 'pi' | 'ucb' | 'lognei' | 'ai';

/** 代理模型种类
 * - gp：高斯过程（无无序离散参数时用 Matérn 5/2；勾选无序离散后用混合核：
 *       类别列相等核 + 其余 Matérn 5/2 逐维乘积）
 * - turbo：局部信赖域 GP（TuRBO），只在当前最优点附近建模并逐步扩张/收缩
 * - saasbo：稀疏/监督子空间映射，先按与分数的相关性选低维子空间再线性建模
 * - spbopt：分区建模，把样本聚成若干区域，各区域独立建模后按最近分区预测
 * - tree：单棵 CART 回归树
 * - rf：随机森林（bagging + 随机特征子集）
 * - et：极端随机树 ExtraTrees（随机切分阈值）
 * - gbdt：梯度提升树（XGBoost/LightGBM 风格，逐轮拟合残差）
 */
export type SurrogateKind = 'gp' | 'hebo' | 'turbo' | 'saasbo' | 'spbopt' | 'tree' | 'rf' | 'et' | 'gbdt' | 'ai';

export interface SurrogateOption {
  value: SurrogateKind;
  label: string;
  description: string;
}

export const SURROGATE_OPTIONS: SurrogateOption[] = [
  { value: 'gp', label: '高斯过程 GP', description: 'Matérn 5/2 核；含无序离散参数时自动切换混合核（类别相等核 × Matérn），通用稳健，默认推荐' },
  { value: 'hebo', label: 'HEBO（MACE 采集）', description: '华为 HEBO 算法：Yeo-Johnson 变换 + GP + MACE 三目标采集（LCB/-logEI/-logPI）+ NSGA-II 求 Pareto + 自适应 kappa，适合高维/强噪声，探索-利用更均衡' },
  { value: 'turbo', label: '局部信赖域 TuRBO', description: '只在最优点附近建模，适合高维/窄最优区域' },
  { value: 'saasbo', label: '监督子空间 SAASBO', description: '按参数重要性选低维子空间线性建模，适合高维稀疏有效参数' },
  { value: 'spbopt', label: '分区建模 SPBOpt', description: '样本分区后各区域独立建模，适合多峰/分段响应' },
  { value: 'tree', label: '回归树 Tree', description: '单棵 CART 分段常数近似，适合强非线性或类别型参数' },
  { value: 'rf', label: '随机森林 RandomForest', description: '多棵决策树 bagging 平均，抗噪声、方差小' },
  { value: 'et', label: '极端随机树 ExtraTrees', description: '随机切分阈值，比随机森林更随机、偏差略高方差更低' },
  { value: 'gbdt', label: '梯度提升 GBDT', description: 'XGBoost/LightGBM 风格逐轮拟合残差，拟合能力强' },
  { value: 'ai', label: 'AI 自主决策（代理模型+采集函数）', description: '由大模型每轮根据历史数据自行选择代理模型与采集函数，完全交由 AI 决策' },
];

/** AI 决策模式下，AI 实际可选的代理模型（不含 ai 本身，避免自引用） */
export const AI_SURROGATE_CHOICES: SurrogateKind[] = ['gp', 'turbo', 'saasbo', 'spbopt', 'tree', 'rf', 'et', 'gbdt'];
/** AI 决策模式下，AI 实际可选的采集函数 */
export const AI_ACQUISITION_CHOICES: AcquisitionKind[] = ['lognei', 'ei', 'pi', 'ucb'];

/** 单轮 AI 决策结果（由服务端调用大模型得到，再喂给优化器） */
export interface AiDecision {
  surrogate: SurrogateKind;
  acquisition: AcquisitionKind;
  /** AI 给出的选择理由（写入日志，便于人工复核） */
  reason?: string;
  /** AI 依据历史给出的候选参数组合（键为「编码展开后」的参数 key，值已量化）。
   *  执行器会把它交给优化器，由代理模型 + 采集函数打分后择优，而非直接采用。 */
  proposals?: Array<Record<string, number>>;
  /** AI 建议的采集函数超参：UCB 探索系数 kappa（0.5~5），可选 */
  kappa?: number;
  /** AI 建议的观测噪声（相对 y 标准差，0~0.5），可选 */
  noise?: number;
  /** AI 建议的 TuRBO 信赖域半径（0.02~0.8，仅 turbo 生效），可选 */
  trustRadius?: number;
}

/** 冷启动采样方案
 * - halton：Halton 低差异序列（默认）
 * - lhs：拉丁超立方，每维分层各取一点
 * - sobol：Sobol 低差异序列，高维均匀性更好
 * - stratified：分层随机采样
 */
export type InitSamplerKind = 'halton' | 'lhs' | 'sobol' | 'stratified';

export interface InitSamplerOption {
  value: InitSamplerKind;
  label: string;
  description: string;
}

export const INIT_SAMPLER_OPTIONS: InitSamplerOption[] = [
  { value: 'halton', label: 'Halton 低差异序列', description: '确定性均匀覆盖，默认方案' },
  { value: 'lhs', label: '拉丁超立方 LHS', description: '每维分层各取一点，样本少时覆盖最好' },
  { value: 'sobol', label: 'Sobol 序列', description: '低差异序列，高维均匀性优于 Halton' },
  { value: 'stratified', label: '分层随机采样', description: '每维分层内随机取点，实现简单稳健' },
];

export interface TrustRegionConfig {
  /** 归一化空间中的初始半径 */
  initRadius?: number;
  minRadius?: number;
  maxRadius?: number;
}

export interface BayesConfig {
  maxIterations: number;
  initSamples: number;
  kappa: number;
  acquisition: AcquisitionKind;
  noise: number;
  seed: number;
  /** 代理模型种类，默认 gp */
  surrogate?: SurrogateKind;
  /** 冷启动采样方案，默认 halton */
  initSampler?: InitSamplerKind;
  /** 局部信赖域参数（仅 turbo 使用） */
  trustRegion?: TrustRegionConfig;
  /** GP 是否用边际似然自动拟合超参数（lengthscale / 类别衰减），默认 true */
  fitHyper?: boolean;
  /** 收敛早停：最优连续这么多轮不再提升即提前结束；0/缺省表示不早停，跑满 maxIterations */
  convergencePatience?: number;
  /** 收敛判定阈值：最近 patience 轮的去噪最优相对提升低于该比例即视为收敛，默认 0.002 */
  convergenceTol?: number;
  /**
   * 冷启动「局部采样」比例（0~1，默认 0 = 关闭，保持原全域均匀采样）。
   *
   * 适用场景：用户已知一组「优质起点」（参数 default 落在好区域，如实测调优过的配置），
   * 此时把冷启动点撒满全空间会把大部分样本浪费在远离好区域的低分区。设为 >0 时，
   * 前 ceil(initSamples × 该比例) 个冷启动点在 default 附近的小半径内采样，其余仍全域，
   * 兼顾「快速在已知好区域精修」与「少量全局探索防陷局部最优」。
   * 连续/有序维在归一化空间按 initLocalRadius 半径扰动；类别维以高概率保持 default 档、
   * 低概率翻转（保证仍能观测到类别开关的效应）。
   */
  initLocalFraction?: number;
  /** 局部冷启动的归一化半径（默认 0.25），仅 initLocalFraction>0 时生效 */
  initLocalRadius?: number;
}

export interface Suggestion {
  values: Record<string, number>;
  /** 被约束修复的参数名 */
  repaired: string[];
  /** default=默认值基准点；random=冷启动采样；model=模型建议 */
  source: 'default' | 'random' | 'model';
  predictedMean?: number;
  predictedStd?: number;
}

export interface SamplePoint extends Suggestion {
  iteration: number;
  score: number;
}

/** 单轮模型诊断快照（落库到 JobResult.diagnostics，供过程可视化）。
 *  数值均为归一化尺度：y 已标准化到均值 0、方差 1，因此 noiseSd 即「相对噪声」
 *  （噪声标准差占 y 标准差的比例）。lengthscales 按参数原始维度顺序排列，
 *  类别维固定为 1（不参与），连续/有序维为拟合出的 ARD/共享长度尺度。 */
export interface OptimizationDiagnostics {
  surrogate: string;
  /** lengthscales 对应的模型维度 key（编码展开后，顺序与 lengthscales 一致）。
   *  拆 bit 的离散参数会出现 `key#0`、`key#1`… 等展开名。 */
  paramKeys: string[];
  lengthscales: number[];
  /** 类别维「不同档」相关系数均值（逐维见 catCorrs） */
  catCorr: number;
  /** 逐维类别相关系数（categorical ARD）：数值低=该维越重要（换档立刻变），接近1=无关维 */
  catCorrs?: number[];
  /** 信号方差 outputscale（归一化尺度） */
  signalVar: number;
  /** 观测噪声方差（归一化尺度） */
  noiseVar: number;
  /** 观测噪声标准差（归一化尺度），即相对噪声 */
  noiseSd: number;
  /** 相对噪声（= noiseSd，冗余字段便于前端直接读） */
  relNoise: number;
  /** 参与本轮拟合的样本数 */
  trainSize: number;
  /** TuRBO 信赖域半径（仅 turbo） */
  trRadius?: number;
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
  // 单目标混合核默认 qLogNEI：对后验期望取 log，带噪实测更稳
  acquisition: 'lognei',
  noise: 0.01,
  seed: 20261203,
  surrogate: 'gp',
  initSampler: 'halton',
  // 默认用边际似然自动拟合核超参数
  fitHyper: true,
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

/** Sobol 序列方向数（标准初值表，前 10 维；更高维回退 Halton）
 *
 * 每维由「本原多项式次数 s、系数 a、初始方向数 m_j」递推得到 32 位方向数。
 * 初值取自 Joe & Kuo (2008) 的常用前几维，保证是标准 Sobol 序列。
 */
const SOBOL_MAX_BITS = 32;
const SOBOL_PARAMS: Array<{ s: number; a: number; m: number[] }> = [
  { s: 0, a: 0, m: [] },                       // dim 0: van der Corput base 2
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

/** Sobol 序列第 index 个点（index 从 1 开始）在指定维度上的值，返回 [0,1) */
function sobolPoint(index: number, dim: number): number {
  if (dim >= SOBOL_DIRECTIONS.length) return vdc(index, PRIMES[dim % PRIMES.length]);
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
export function effectiveRange(spec: ParamSpec): { lo: number; hi: number } {
  if (spec.candidates && spec.candidates.length > 0) {
    return { lo: Math.min(...spec.candidates), hi: Math.max(...spec.candidates) };
  }
  return { lo: spec.min, hi: spec.max };
}

export function normalize(spec: ParamSpec, v: number): number {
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

/** 高斯过程回归（核函数 + Cholesky 求解）
 *
 * noiseStd 为观测噪声标准差，单位是「归一化分数」的相对比例（即 y 的标准差倍数）。
 * 它加到核矩阵对角线上（K[i][i] += noise²），让模型不把单点抖动当真实信号。
 *
 * 单目标的 gp/turbo 路径实际使用：无无序离散参数 → Matérn 5/2；
 * 含无序离散参数 → mixed 混合核。rbf 仅作为构造函数的兜底默认值保留。
 */
/** GP 核函数类型
 * - rbf：RBF 核（仅兜底默认；单目标 gp/turbo 路径不会用它）
 * - matern52：Matérn 5/2 核
 * - categorical：纯类别核，按「是否相等」建距离
 * - mixed：按维度类型逐列组合（离散列用类别核，连续/有序列用 Matérn 5/2），
 *          整体协方差 = 各维度核的乘积（ARD 乘积核，等价 MixedSingleTaskGP）
 */
export type GpKernelKind = 'rbf' | 'matern52' | 'categorical' | 'mixed';

export interface GpOptions {
  kernel?: GpKernelKind;
  /** mixed 模式下每列的维度类型；长度应与输入维度一致，缺省视为 continuous */
  dimKinds?: ParamKind[];
  /** 是否用边际似然自动拟合 lengthscale / 类别衰减系数（默认 true） */
  fitHyper?: boolean;
  /** 连续/有序维 lengthscale 初值 */
  lengthscale?: number;
  /** 类别维「不同档」相关系数初值（0~1） */
  catCorr?: number;
}

export class GaussianProcess {
  private X: number[][] = [];
  private yMean = 0;
  private yStd = 1;
  private alpha: number[] = [];
  private L: number[][] = [];
  /** 连续/有序维 lengthscale 初值（ARD 未启用或维度未知时的标量默认） */
  private lengthscale = 0.5;
  /** ARD：每维独立 lengthscale（连续/有序维；类别维不适用） */
  private lengthscales: number[] = [];
  /** 类别维「不同档」相关系数的共享默认值：同档=1，不同档=catCorr。<br>
   *  逐维值存于 catCorrs（categorical ARD），catCorr 作为缺省与诊断用均值。 */
  private catCorr = 0.45;
  /** 逐维类别相关（categorical ARD）：catCorrs[i] 仅对类别维 i 生效。
   *  全离散空间下让 GP 学到「哪些 bit 真正影响目标」——重要维相关低（变一档就变），
   *  无关维相关接近 1（换档几乎不改变预测）。非类别维此值不参与核计算。 */
  private catCorrs: number[] = [];
  /** 信号方差 outputscale：核的幅度。y 已标准化到方差 1，默认 1；
   *  高噪声下由边际似然降到 <1，避免把噪声方差当作信号。 */
  private signalVar = 1;
  private fitHyper: boolean;
  private jitter = 1e-6;
  private noiseStd: number;
  /** 当前生效的观测噪声方差（归一化尺度）。默认为 noiseStd²，开启拟合后为边际似然估计值 */
  private noiseVarFit: number;
  private kernelKind: GpKernelKind;
  /** mixed 模式：每列是否类别型（true=类别核，false=Matérn 5/2） */
  private catDims: boolean[] = [];

  constructor(noiseStd = 0, options: GpOptions = {}) {
    this.noiseStd = Math.max(0, noiseStd);
    this.noiseVarFit = this.noiseStd * this.noiseStd;
    this.kernelKind = options.kernel ?? 'rbf';
    this.fitHyper = options.fitHyper !== false;
    if (options.lengthscale && options.lengthscale > 0) this.lengthscale = options.lengthscale;
    if (options.catCorr && options.catCorr > 0 && options.catCorr < 1) this.catCorr = options.catCorr;
    if (options.dimKinds) {
      this.catDims = options.dimKinds.map((k) => k === 'categorical');
      this.catCorrs = this.catDims.map(() => this.catCorr);
    }
  }

  /** 第 i 维当前生效的类别相关系数（类别维）；非类别维调用方不会用到 */
  private catAt(i: number): number {
    const v = this.catCorrs[i];
    return v && v > 0 && v < 1 ? v : this.catCorr;
  }

  /** 确保 catCorrs 长度覆盖当前维度，未初始化维填共享默认值 */
  private ensureCatCorrs(d: number): void {
    if (this.catCorrs.length >= d) return;
    const out = this.catCorrs.slice();
    for (let i = out.length; i < d; i += 1) out.push(this.catCorr);
    this.catCorrs = out;
  }

  /** 类别维相关系数均值（供诊断/可视化；无类别维返回共享默认值） */
  private get catCorrMean(): number {
    const catVals = this.catCorrs.filter((v) => v > 0 && v < 1);
    if (catVals.length === 0) return this.catCorr;
    return catVals.reduce((a, b) => a + b, 0) / catVals.length;
  }

  /** 是否存在类别维（决定是否拟合 catCorr） */
  private get hasCatDims(): boolean {
    return this.catDims.some((c) => c);
  }

  /** 当前观测噪声方差（归一化到 y 标准差²），供上层判断噪声水平 */
  get relativeNoiseVar(): number {
    return this.noiseVarFit;
  }

  /** 当前拟合得到的 GP 超参数快照，供寻优过程可视化（每轮拟合后读取）。
   *  长度尺度/信号方差/噪声方差都是归一化尺度（y 标准化后方差为 1）。 */
  diagnostics(): {
    lengthscales: number[];
    /** 类别维相关系数均值（categorical ARD 的概览；逐维见 catCorrs） */
    catCorr: number;
    /** 逐维类别相关系数（非类别维为共享默认值，不参与核；全离散空间下即每维重要性） */
    catCorrs: number[];
    signalVar: number;
    noiseVar: number;
    noiseSd: number;
    trainSize: number;
  } {
    return {
      lengthscales: this.lengthscales.slice(),
      catCorr: this.catCorrMean,
      catCorrs: this.catCorrs.slice(),
      signalVar: this.signalVar,
      noiseVar: this.noiseVarFit,
      noiseSd: Math.sqrt(Math.max(0, this.noiseVarFit)),
      trainSize: this.X.length,
    };
  }

  fit(X: number[][], y: number[]): void {
    this.X = X;
    const n = y.length;
    this.yMean = y.reduce((a, b) => a + b, 0) / Math.max(1, n);
    const variance = y.reduce((a, b) => a + (b - this.yMean) ** 2, 0) / Math.max(1, n);
    this.yStd = Math.sqrt(variance) || 1;
    const yn = y.map((v) => (v - this.yMean) / this.yStd);
    // 观测噪声方差（归一化尺度）：默认取配置值，拟合时会被边际似然估计覆盖
    this.noiseVarFit = this.noiseStd * this.noiseStd;
    // y 每次重新标准化到方差 1，outputscale 也从 1 重新估计，避免继承上一轮残差
    this.signalVar = 1;
    // 初始化逐维 lengthscale 覆盖当前维度（即便不拟合，也需保证核可用）
    this.ensureLengthscales(this.X[0]?.length ?? 0);

    // 边际似然拟合超参数：样本太少（<6）时似然不可靠，沿用默认值
    if (this.fitHyper && n >= 6) {
      try {
        this.optimizeHyper(yn);
      } catch {
        /* 拟合失败保留默认值，不影响主流程 */
      }
    }
    const noiseVar = this.noiseVarFit;

    let jitter = this.jitter;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const K: number[][] = Array.from({ length: n }, () => new Array(n).fill(0));
      for (let i = 0; i < n; i += 1) {
        for (let j = i; j < n; j += 1) {
          const k = this.kernel(X[i], X[j]);
          K[i][j] = k;
          K[j][i] = k;
        }
        K[i][i] += noiseVar + jitter;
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

  /** 给定超参数下的对数边际似然；Cholesky 失败返回 -Infinity。
   *  lss 为逐维 lengthscale（ARD），catCorrs 为逐维类别衰减（传标量则广播到所有类别维）。 */
  private logMarginalLikelihood(
    yn: number[],
    noiseVar: number,
    lss: number[],
    catCorrs: number[] | number,
    signalVar = this.signalVar,
  ): number {
    const prevLss = this.lengthscales;
    const prevCats = this.catCorrs;
    const prevSignal = this.signalVar;
    this.lengthscales = lss;
    this.catCorrs = typeof catCorrs === 'number'
      ? (this.catDims.length ? this.catDims.map(() => catCorrs) : prevCats)
      : catCorrs;
    this.signalVar = signalVar;
    try {
      const n = yn.length;
      const K: number[][] = Array.from({ length: n }, () => new Array(n).fill(0));
      for (let i = 0; i < n; i += 1) {
        for (let j = i; j < n; j += 1) {
          const k = this.kernel(this.X[i], this.X[j]);
          K[i][j] = k;
          K[j][i] = k;
        }
        K[i][i] += noiseVar + this.jitter;
      }
      const L = this.tryCholesky(K);
      if (!L) return -Infinity;
      const alpha = this.solve(L, yn);
      let quad = 0;
      for (let i = 0; i < n; i += 1) quad += yn[i] * alpha[i];
      let logDet = 0;
      for (let i = 0; i < n; i += 1) logDet += Math.log(L[i][i]);
      return -0.5 * quad - logDet - 0.5 * n * Math.log(2 * Math.PI);
    } finally {
      this.lengthscales = prevLss;
      this.catCorrs = prevCats;
      this.signalVar = prevSignal;
    }
  }

  /** 黄金分割在 [lo,hi] 上最大化一维目标 */
  private goldenMax(f: (v: number) => number, lo: number, hi: number, iters = 24): number {
    const gr = (Math.sqrt(5) - 1) / 2;
    let a = lo;
    let b = hi;
    let c = b - gr * (b - a);
    let d = a + gr * (b - a);
    let fc = f(c);
    let fd = f(d);
    for (let i = 0; i < iters; i += 1) {
      if (fc > fd) {
        b = d; d = c; fd = fc;
        c = b - gr * (b - a); fc = f(c);
      } else {
        a = c; c = d; fc = fd;
        d = a + gr * (b - a); fd = f(d);
      }
    }
    return (a + b) / 2;
  }

  /** 坐标上升最大化边际似然：逐维优化 ARD lengthscale、逐维类别衰减 catCorrs，
   *  信号方差 signalVar（outputscale）与观测噪声方差 noiseVar 一并估计。
   *  重复 2 轮。lengthscale/噪声/信号方差在 ln 空间优化，catCorr 在 [0.02,0.95]。
   *  小样本（<60）用共享 lengthscale，避免逐维 ARD 过拟合。
   *
   *  全离散空间（所有参数都是 categorical）时，类别维是全部信息来源，此时即使样本少
   *  也拟合逐维 catCorrs（categorical ARD）——否则所有 bit 共用一个衰减，GP 无法分辨
   *  哪个 bit 重要，只能在噪声里瞎猜。 */
  private optimizeHyper(yn: number[]): void {
    const d = this.X[0]?.length ?? 0;
    this.ensureLengthscales(d);
    this.ensureCatCorrs(d);
    const defaultLss = this.lengthscales.slice();
    const defaultCats = this.catCorrs.slice();
    const defaultNoiseVar = this.noiseVarFit;

    const lss = defaultLss.slice();
    const cats = defaultCats.slice();
    let noiseVar = Math.max(defaultNoiseVar, 1e-6);
    // outputscale（信号方差）：y 已标准化到方差 1，初始 1；高噪声下会降到 <1
    let signalVar = this.signalVar > 0 ? this.signalVar : 1;
    // lengthscale 下限随样本量调整：点少（易过拟合）时不允许过短，
    // 否则 GP 会把每个点当独立，边际似然把 ls 压到触底而失去泛化。
    const n = yn.length;
    const lsFloor = n < 25 ? 0.2 : n < 60 ? 0.12 : 0.05;
    const lnLo = Math.log(lsFloor);
    const lnHi = Math.log(5);
    const catLo = 0.02;
    const catHi = 0.95;
    // 噪声方差搜索范围：归一化 y 的方差≈1，取 [1e-6, 1]（噪声大到几乎无信号）
    const lnNoiseLo = Math.log(1e-6);
    const lnNoiseHi = Math.log(1.0);
    // 信号方差搜索范围：信号不可能超过 y 的总方差太多，取 [0.01, 1.5]
    const lnSignalLo = Math.log(0.01);
    const lnSignalHi = Math.log(1.5);

    const lml = (nv: number, sv = signalVar) => this.logMarginalLikelihood(yn, nv, lss, cats, sv);
    const base = lml(noiseVar);

    // 小样本时逐维 ARD 极易过拟合（每维单独调 ls→把每点当独立），
    // 改用单一共享 lengthscale，泛化显著更好（真实数据 LOO 2.65 vs ARD 11.7）。
    const useArd = n >= 60;
    const nonCatDims: number[] = [];
    const catDims: number[] = [];
    for (let i = 0; i < d; i += 1) {
      if (this.catDims[i]) catDims.push(i); else nonCatDims.push(i);
    }
    // 类别维逐维拟合的启用条件：有类别维，且（样本足够 或 空间全离散）。
    // 全离散时参数全部是类别维，类别相关是唯一可学的结构，必须逐维学。
    const fitCatArd = catDims.length > 0 && (n >= 25 || nonCatDims.length === 0);
    const setSharedLs = (value: number) => {
      for (const i of nonCatDims) lss[i] = value;
    };

    for (let round = 0; round < 2; round += 1) {
      if (useArd) {
        // 1) ARD：逐维（连续/有序维）优化 ln(lengthscale)
        for (const i of nonCatDims) {
          const lnBest = this.goldenMax((lnLs) => {
            const trial = lss.slice();
            trial[i] = Math.exp(lnLs);
            return this.logMarginalLikelihood(yn, noiseVar, trial, cats, signalVar);
          }, lnLo, lnHi, 16);
          const cand = Math.exp(lnBest);
          if (cand > 0) lss[i] = cand;
        }
      } else if (nonCatDims.length > 0) {
        // 1') 小样本：单一共享 lengthscale
        const start = lss[nonCatDims[0]] > 0 ? lss[nonCatDims[0]] : 0.5;
        setSharedLs(start);
        const lnBest = this.goldenMax((lnLs) => {
          const trial = lss.slice();
          const v = Math.exp(lnLs);
          for (const i of nonCatDims) trial[i] = v;
          return this.logMarginalLikelihood(yn, noiseVar, trial, cats, signalVar);
        }, lnLo, lnHi, 20);
        const cand = Math.exp(lnBest);
        if (cand > 0) setSharedLs(cand);
      }
      // 2) 类别维衰减：逐维（categorical ARD）或共享一个值
      if (catDims.length > 0) {
        if (fitCatArd) {
          for (const i of catDims) {
            const best = this.goldenMax((cc) => {
              const trial = cats.slice();
              trial[i] = cc;
              return this.logMarginalLikelihood(yn, noiseVar, lss, trial, signalVar);
            }, catLo, catHi, 16);
            if (best > 0 && best < 1) cats[i] = best;
          }
        } else {
          const shared = this.goldenMax(
            (cc) => this.logMarginalLikelihood(yn, noiseVar, lss, cc, signalVar), catLo, catHi, 20,
          );
          for (const i of catDims) cats[i] = shared;
        }
      }
      // 3) outputscale（信号方差，ln 空间）：与噪声方差互补，防止把噪声当信号
      const lnSvBest = this.goldenMax((lnSv) => this.logMarginalLikelihood(yn, noiseVar, lss, cats, Math.exp(lnSv)), lnSignalLo, lnSignalHi, 20);
      const svCand = Math.exp(lnSvBest);
      if (svCand > 0) signalVar = svCand;
      // 4) 估计观测噪声方差（ln 空间）
      const lnNvBest = this.goldenMax((lnNv) => this.logMarginalLikelihood(yn, Math.exp(lnNv), lss, cats, signalVar), lnNoiseLo, lnNoiseHi, 20);
      noiseVar = Math.exp(lnNvBest);
    }

    const improved = this.logMarginalLikelihood(yn, noiseVar, lss, cats, signalVar);
    // 仅在确实更优时采纳（避免优化数值问题导致退化）
    if (improved > base && Number.isFinite(improved)) {
      this.lengthscales = lss;
      this.catCorrs = cats;
      this.noiseVarFit = noiseVar;
      this.signalVar = signalVar;
    }
    // 兜底合法性
    for (let i = 0; i < d; i += 1) {
      if (!(this.lengthscales[i] > 0)) this.lengthscales[i] = defaultLss[i];
    }
    this.ensureCatCorrs(d);
    for (let i = 0; i < d; i += 1) {
      if (!(this.catCorrs[i] > 0 && this.catCorrs[i] < 1)) this.catCorrs[i] = defaultCats[i] ?? this.catCorr;
    }
  }

  predict(x: number[]): { mu: number; sigma: number } {
    const n = this.X.length;
    if (n === 0 || this.L.length === 0) return { mu: this.yMean, sigma: this.yStd };
    const k: number[] = new Array(n);
    for (let i = 0; i < n; i += 1) k[i] = this.kernel(x, this.X[i]);
    let mu = 0;
    for (let i = 0; i < n; i += 1) mu += k[i] * this.alpha[i];
    const z = this.solve(this.L, k);
    let v = this.signalVar - k.reduce((acc, ki, i) => acc + ki * z[i], 0);
    // 预测方差含观测噪声（拟合后为边际似然估计值），避免对已观测点过度自信
    v = Math.max(v + this.noiseVarFit, 1e-8);
    return { mu: this.yMean + mu * this.yStd, sigma: Math.sqrt(v) * this.yStd };
  }

  /** 预测并给出对输入 x 的解析梯度（仅 Matérn/mixed 核；类别维梯度为 0）。
   *
   *  供连续空间的采集函数梯度优化使用：
   *    mu(x)   = yMean + yStd · Σ_i α_i k(x, X_i)
   *    v(x)    = signalVar − kᵀ L⁻¹ k + noiseVar
   *    sigma   = sqrt(v) · yStd
   *  dmu/dx = yStd · Σ α_i ∂k_i/∂x；dsigma/dx = −yStd·(∂kᵀ·z)/sqrt(v)，z = L⁻¹k。
   *  Matérn 5/2 单维因子 k(r) 的导数见 dimFactor。 */
  predictWithGrad(x: number[]): { mu: number; sigma: number; gradMu: number[]; gradSigma: number[] } {
    const d = x.length;
    const n = this.X.length;
    if (n === 0 || this.L.length === 0) {
      return { mu: this.yMean, sigma: this.yStd, gradMu: new Array(d).fill(0), gradSigma: new Array(d).fill(0) };
    }
    const k: number[] = new Array(n);
    const dk: number[][] = new Array(n);
    for (let i = 0; i < n; i += 1) {
      const { k: ki, grad } = this.kernelAndGrad(x, this.X[i]);
      k[i] = ki;
      dk[i] = grad;
    }
    let mu = 0;
    for (let i = 0; i < n; i += 1) mu += k[i] * this.alpha[i];
    const z = this.solve(this.L, k);
    const rawV = this.signalVar - k.reduce((acc, ki, i) => acc + ki * z[i], 0);
    const v = Math.max(rawV + this.noiseVarFit, 1e-8);
    const sigma = Math.sqrt(v) * this.yStd;
    const gradMu = new Array(d).fill(0);
    const gradSigma = new Array(d).fill(0);
    const sqrtV = Math.sqrt(v);
    for (let dim = 0; dim < d; dim += 1) {
      let gm = 0;
      let gkz = 0;
      for (let i = 0; i < n; i += 1) {
        gm += dk[i][dim] * this.alpha[i];
        gkz += dk[i][dim] * z[i];
      }
      gradMu[dim] = this.yStd * gm;
      // dsigma/dx = yStd · (−2·(dkᵀz)) / (2 sqrt(v)) = −yStd·(dkᵀz)/sqrt(v)
      gradSigma[dim] = rawV + this.noiseVarFit > 1e-8 ? -this.yStd * gkz / sqrtV : 0;
    }
    return { mu: this.yMean + mu * this.yStd, sigma, gradMu, gradSigma };
  }

  /** 单维核因子及其对「输入差 r=a−b」的导数（连续维 Matérn 5/2；类别维导数为 0） */
  private dimFactor(i: number, a: number, b: number): { f: number; df: number } {
    if (this.catDims[i]) {
      const same = Math.abs(a - b) < 1e-9;
      return { f: same ? 1 : this.catAt(i), df: 0 };
    }
    const r = a - b;
    const ar = Math.abs(r);
    if (ar < 1e-12) return { f: 1, df: 0 };
    const ls = this.lsAt(i);
    const s = (Math.sqrt(5) * ar) / ls;
    const e = Math.exp(-s);
    const f = (1 + s + (s * s) / 3) * e;
    // dk/ds = −(s/3)(1+s)e^{−s}；ds/dr = (√5/ls)·sign(r)
    const dfds = -(s / 3) * (1 + s) * e;
    const dsdr = (Math.sqrt(5) / ls) * Math.sign(r);
    return { f, df: dfds * dsdr };
  }

  /** 核值 + 对第一个输入 a 的逐维梯度（乘积核：∂k/∂a_d = ∂k_d · Π_{j≠d} k_j） */
  private kernelAndGrad(a: number[], b: number[]): { k: number; grad: number[] } {
    const d = a.length;
    const fs: number[] = new Array(d);
    const dfs: number[] = new Array(d);
    for (let i = 0; i < d; i += 1) {
      const { f, df } = this.dimFactor(i, a[i], b[i]);
      fs[i] = f;
      dfs[i] = df;
    }
    let prod = 1;
    for (let i = 0; i < d; i += 1) prod *= fs[i];
    const grad = new Array(d).fill(0);
    for (let i = 0; i < d; i += 1) {
      if (dfs[i] === 0) continue;
      let p = dfs[i];
      for (let j = 0; j < d; j += 1) if (j !== i) p *= fs[j];
      grad[i] = this.signalVar * p;
    }
    return { k: this.signalVar * prod, grad };
  }

  /** 第 d 维的 lengthscale（ARD；缺省回退标量默认） */
  private lsAt(d: number): number {
    const v = this.lengthscales[d];
    return v && v > 0 ? v : this.lengthscale;
  }

  /** 确保 lengthscales 覆盖当前维度，未初始化维填默认值 */
  private ensureLengthscales(d: number): void {
    if (this.lengthscales.length >= d) return;
    const out = this.lengthscales.slice();
    for (let i = out.length; i < d; i += 1) out.push(this.lengthscale);
    this.lengthscales = out;
  }

  /** Matérn 5/2 一维核（距离为标量差，ls 为该维 lengthscale） */
  private matern52_1d(diff: number, ls: number): number {
    const s = (Math.sqrt(5) * Math.abs(diff)) / ls;
    return (1 + s + (s * s) / 3) * Math.exp(-s);
  }

  /** 类别核（一维）：相等=1，不等=该维 catCorr（独立于连续维 lengthscale） */
  private categorical_1d(diff: number, i = 0): number {
    const different = Math.abs(diff) > 1e-9;
    return different ? this.catAt(i) : 1;
  }

  private kernel(a: number[], b: number[]): number {
    const ls = this.lengthscale;
    const d = a.length;

    if (this.kernelKind === 'mixed') {
      // 混合核：逐维乘积。类别维用相等判等（无序档位按是否同档），
      // 连续/有序维用 Matérn 5/2。等价 BoTorch MixedSingleTaskGP 的乘积核。
      // 类别维衰减用独立的 catCorr，不再复用连续维的 lengthscale。
      let prod = 1;
      for (let i = 0; i < d; i += 1) {
        if (this.catDims[i]) {
          // 类别维：只有「完全同一个档位」才判为相等，不同档按该维 catCorr 衰减
          const same = Math.abs(a[i] - b[i]) < 1e-9;
          if (!same) prod *= this.catAt(i);
        } else {
          prod *= this.matern52_1d(a[i] - b[i], this.lsAt(i));
        }
      }
      return this.signalVar * prod;
    }

    if (this.kernelKind === 'categorical') {
      // 纯类别核：汉明距离（按是否相等计距，支持多档）
      let ham = 0;
      for (let i = 0; i < d; i += 1) {
        if (Math.abs(a[i] - b[i]) > 1e-9) ham += 1;
      }
      const frac = d > 0 ? ham / d : 0;
      return this.signalVar * Math.exp(-(frac * frac) / (2 * ls * ls));
    }

    if (this.kernelKind === 'matern52') {
      // ARD：逐维 Matérn 5/2 乘积（各维独立 lengthscale）
      let prod = 1;
      for (let i = 0; i < d; i += 1) prod *= this.matern52_1d(a[i] - b[i], this.lsAt(i));
      return this.signalVar * prod;
    }
    // rbf（默认，等价旧行为）
    let d2 = 0;
    for (let i = 0; i < d; i += 1) {
      const diff = (a[i] - b[i]) / this.lsAt(i);
      d2 += diff * diff;
    }
    return this.signalVar * Math.exp(-d2 / 2);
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

/** 代理模型统一接口：fit 拟合样本，predict 返回均值与不确定度 */
export interface SurrogateModel {
  fit(X: number[][], y: number[]): void;
  predict(x: number[]): { mu: number; sigma: number };
}

/** 监督子空间模型（SAASBO 简化版）
 * 先按参数与分数的相关性排序，取累计重要性达到阈值的前若干维，
 * 在这些维度上拟合 GP；其余维度视为无效参数。
 */
class SubspaceModel implements SurrogateModel {
  private dims: number[] = [];
  private gp: GaussianProcess;

  constructor(noiseStd = 0) {
    this.gp = new GaussianProcess(noiseStd);
  }

  fit(X: number[][], y: number[]): void {
    const d = X[0]?.length ?? 0;
    const n = y.length;
    this.dims = Array.from({ length: d }, (_, i) => i);
    if (n >= 3 && d > 2) {
      const meanY = y.reduce((a, b) => a + b, 0) / n;
      const varY = y.reduce((a, b) => a + (b - meanY) ** 2, 0);
      const scored = this.dims.map((i) => {
        const xs = X.map((row) => row[i]);
        const meanX = xs.reduce((a, b) => a + b, 0) / n;
        const varX = xs.reduce((a, b) => a + (b - meanX) ** 2, 0);
        let cov = 0;
        for (let k = 0; k < n; k += 1) cov += (xs[k] - meanX) * (y[k] - meanY);
        const corr = varX > 0 && varY > 0 ? Math.abs(cov / Math.sqrt(varX * varY)) : 0;
        return { i, corr };
      }).sort((a, b) => b.corr - a.corr);
      const total = scored.reduce((a, b) => a + b.corr, 0) || 1;
      const keep: number[] = [];
      let acc = 0;
      for (const s of scored) {
        keep.push(s.i);
        acc += s.corr;
        if (acc / total >= 0.9 && keep.length >= Math.max(2, Math.ceil(d / 3))) break;
      }
      this.dims = keep.sort((a, b) => a - b);
    }
    this.gp.fit(X.map((row) => this.dims.map((i) => row[i])), y);
  }

  predict(x: number[]): { mu: number; sigma: number } {
    return this.gp.predict(this.dims.map((i) => x[i]));
  }
}

/** 分区建模（SPBOpt 简化版）
 * 用 k-means 把样本聚成若干区域，每个区域独立拟合 GP；
 * 预测时用最近的区域中心对应的模型。
 */
class PartitionModel implements SurrogateModel {
  private models: GaussianProcess[] = [];
  private centroids: number[][] = [];
  private fallback: GaussianProcess;
  private noiseStd: number;

  constructor(noiseStd = 0) {
    this.noiseStd = Math.max(0, noiseStd);
    this.fallback = new GaussianProcess(this.noiseStd);
  }

  fit(X: number[][], y: number[]): void {
    const n = y.length;
    this.fallback.fit(X, y);
    this.models = [];
    this.centroids = [];
    if (n < 6) return;
    const k = Math.min(4, Math.max(2, Math.round(Math.sqrt(n / 2))));
    // 初始中心：均匀抽取
    const centroids: number[][] = [];
    for (let c = 0; c < k; c += 1) centroids.push(X[Math.floor((c * n) / k)].slice());
    const assign = new Array(n).fill(0);
    for (let iter = 0; iter < 12; iter += 1) {
      let moved = false;
      for (let i = 0; i < n; i += 1) {
        let best = 0;
        let bestD = Infinity;
        for (let c = 0; c < k; c += 1) {
          let d = 0;
          for (let j = 0; j < X[i].length; j += 1) d += (X[i][j] - centroids[c][j]) ** 2;
          if (d < bestD) { bestD = d; best = c; }
        }
        if (assign[i] !== best) { assign[i] = best; moved = true; }
      }
      for (let c = 0; c < k; c += 1) {
        const members = X.filter((_, i) => assign[i] === c);
        if (members.length === 0) continue;
        const dim = members[0].length;
        const mean = new Array(dim).fill(0);
        members.forEach((row) => row.forEach((v, j) => { mean[j] += v; }));
        centroids[c] = mean.map((v) => v / members.length);
      }
      if (!moved) break;
    }
    for (let c = 0; c < k; c += 1) {
      const idx = X.map((_, i) => i).filter((i) => assign[i] === c);
      if (idx.length < 2) continue;
      const gp = new GaussianProcess(this.noiseStd);
      gp.fit(idx.map((i) => X[i]), idx.map((i) => y[i]));
      this.models.push(gp);
      this.centroids.push(centroids[c]);
    }
  }

  predict(x: number[]): { mu: number; sigma: number } {
    if (this.models.length === 0) return this.fallback.predict(x);
    let best = 0;
    let bestD = Infinity;
    for (let c = 0; c < this.centroids.length; c += 1) {
      let d = 0;
      for (let j = 0; j < x.length; j += 1) d += (x[j] - this.centroids[c][j]) ** 2;
      if (d < bestD) { bestD = d; best = c; }
    }
    return this.models[best].predict(x);
  }
}

interface TreeNode {
  leaf: boolean;
  mean: number;
  std: number;
  dim: number;
  threshold: number;
  left: TreeNode | null;
  right: TreeNode | null;
}

interface TreeOptions {
  maxDepth: number;
  minLeaf: number;
  /** 每次切分随机考察的特征数；<=0 表示全部特征 */
  maxFeatures: number;
  /** 切分阈值是否随机取（ExtraTrees） */
  randomThreshold: boolean;
  rng: () => number;
}

/** 单棵 CART 回归树：支持特征子采样与随机阈值（随机森林/极端随机树复用） */
class RegressionTree {
  root: TreeNode | null = null;
  private opts: TreeOptions;

  constructor(opts: TreeOptions) {
    this.opts = opts;
  }

  fit(X: number[][], y: number[]): void {
    this.root = this.build(X, y, 0);
  }

  predictValue(x: number[]): number {
    if (!this.root) return 0;
    let node = this.root;
    while (!node.leaf) {
      node = x[node.dim] <= node.threshold ? node.left! : node.right!;
    }
    return node.mean;
  }

  private build(X: number[][], y: number[], depth: number): TreeNode {
    const n = y.length;
    const mean = y.reduce((a, b) => a + b, 0) / Math.max(1, n);
    const std = Math.sqrt(y.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, n));
    const leaf = (): TreeNode => ({ leaf: true, mean, std, dim: -1, threshold: 0, left: null, right: null });
    const { maxDepth, minLeaf, maxFeatures, randomThreshold, rng } = this.opts;
    if (depth >= maxDepth || n < Math.max(2, minLeaf * 2) || std < 1e-9) return leaf();

    const d = X[0].length;
    // 特征子采样
    let dims = Array.from({ length: d }, (_, i) => i);
    if (maxFeatures > 0 && maxFeatures < d) {
      for (let i = dims.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rng() * (i + 1));
        [dims[i], dims[j]] = [dims[j], dims[i]];
      }
      dims = dims.slice(0, maxFeatures);
    }

    let bestDim = -1;
    let bestThr = 0;
    let bestScore = Infinity;
    for (const dim of dims) {
      const values = Array.from(new Set(X.map((row) => row[dim]))).sort((a, b) => a - b);
      if (values.length < 2) continue;
      if (randomThreshold) {
        // ExtraTrees：随机取一个阈值
        const vi = Math.floor(rng() * (values.length - 1));
        const thr = values[vi] + rng() * (values[vi + 1] - values[vi]);
        const { sse, lN, rN } = this.splitSse(X, y, dim, thr);
        if (lN > 0 && rN > 0 && sse < bestScore) { bestScore = sse; bestDim = dim; bestThr = thr; }
      } else {
        const step = Math.max(1, Math.floor(values.length / 8));
        for (let vi = 0; vi < values.length - 1; vi += step) {
          const thr = (values[vi] + values[vi + 1]) / 2;
          const { sse, lN, rN } = this.splitSse(X, y, dim, thr);
          if (lN === 0 || rN === 0) continue;
          if (sse < bestScore) { bestScore = sse; bestDim = dim; bestThr = thr; }
        }
      }
    }
    if (bestDim < 0) return leaf();

    const leftIdx: number[] = [];
    const rightIdx: number[] = [];
    for (let i = 0; i < n; i += 1) {
      (X[i][bestDim] <= bestThr ? leftIdx : rightIdx).push(i);
    }
    if (leftIdx.length < minLeaf || rightIdx.length < minLeaf) return leaf();
    return {
      leaf: false,
      mean,
      std,
      dim: bestDim,
      threshold: bestThr,
      left: this.build(leftIdx.map((i) => X[i]), leftIdx.map((i) => y[i]), depth + 1),
      right: this.build(rightIdx.map((i) => X[i]), rightIdx.map((i) => y[i]), depth + 1),
    };
  }

  private splitSse(X: number[][], y: number[], dim: number, thr: number): { sse: number; lN: number; rN: number } {
    const n = y.length;
    let lSum = 0; let lN = 0; let rSum = 0; let rN = 0;
    for (let i = 0; i < n; i += 1) {
      if (X[i][dim] <= thr) { lSum += y[i]; lN += 1; } else { rSum += y[i]; rN += 1; }
    }
    if (lN === 0 || rN === 0) return { sse: Infinity, lN, rN };
    const lMean = lSum / lN;
    const rMean = rSum / rN;
    let sse = 0;
    for (let i = 0; i < n; i += 1) {
      const m = X[i][dim] <= thr ? lMean : rMean;
      sse += (y[i] - m) ** 2;
    }
    return { sse, lN, rN };
  }
}

/** 单棵回归树代理模型
 * 树无法直接吸收观测噪声，用叶节点不确定度下限 + 噪声下限近似：
 * 噪声越大，模型对单点越不自信。
 */
class TreeModel implements SurrogateModel {
  private tree = new RegressionTree({ maxDepth: 4, minLeaf: 2, maxFeatures: 0, randomThreshold: false, rng: makeRng(1) });
  private yMean = 0;
  private yStd = 1;
  private noiseStd: number;

  constructor(noiseStd = 0) {
    this.noiseStd = Math.max(0, noiseStd);
  }

  fit(X: number[][], y: number[]): void {
    const n = y.length;
    this.yMean = y.reduce((a, b) => a + b, 0) / Math.max(1, n);
    const variance = y.reduce((a, b) => a + (b - this.yMean) ** 2, 0) / Math.max(1, n);
    this.yStd = Math.sqrt(variance) || 1;
    this.tree.fit(X, y);
  }

  predict(x: number[]): { mu: number; sigma: number } {
    const mu = this.tree.predictValue(x);
    return { mu, sigma: Math.max(0.1 * this.yStd, this.noiseStd * this.yStd, 1e-6) };
  }
}

/** 树集成模型：随机森林 / 极端随机树（bagging 平均），以及 GBDT（残差提升） */
class ForestModel implements SurrogateModel {
  private trees: RegressionTree[] = [];
  private mode: 'rf' | 'et' | 'gbdt';
  private yMean = 0;
  private yStd = 1;
  private rng: () => number;
  private noiseStd: number;

  constructor(mode: 'rf' | 'et' | 'gbdt', seed: number, noiseStd = 0) {
    this.mode = mode;
    this.rng = makeRng(seed);
    this.noiseStd = Math.max(0, noiseStd);
  }

  fit(X: number[][], y: number[]): void {
    const n = y.length;
    this.yMean = y.reduce((a, b) => a + b, 0) / Math.max(1, n);
    const variance = y.reduce((a, b) => a + (b - this.yMean) ** 2, 0) / Math.max(1, n);
    this.yStd = Math.sqrt(variance) || 1;
    this.trees = [];
    if (n === 0) return;

    const d = X[0].length;
    const maxFeatures = Math.max(1, Math.round(Math.sqrt(d)));

    if (this.mode === 'gbdt') {
      // 梯度提升：逐轮拟合残差，学习率收缩
      const nTrees = 12;
      const lr = 0.3;
      const pred = new Array(n).fill(this.yMean);
      for (let t = 0; t < nTrees; t += 1) {
        const residual = y.map((v, i) => v - pred[i]);
        const tree = new RegressionTree({
          maxDepth: 3, minLeaf: 2, maxFeatures: 0, randomThreshold: false, rng: this.rng,
        });
        tree.fit(X, residual);
        this.trees.push(tree);
        for (let i = 0; i < n; i += 1) pred[i] += lr * tree.predictValue(X[i]);
      }
      return;
    }

    // rf / et：bagging
    const nTrees = this.mode === 'et' ? 16 : 12;
    for (let t = 0; t < nTrees; t += 1) {
      const idx: number[] = [];
      for (let i = 0; i < n; i += 1) idx.push(Math.floor(this.rng() * n));
      const tree = new RegressionTree({
        maxDepth: 5,
        minLeaf: 1,
        maxFeatures,
        randomThreshold: this.mode === 'et',
        rng: this.rng,
      });
      tree.fit(idx.map((i) => X[i]), idx.map((i) => y[i]));
      this.trees.push(tree);
    }
  }

  predict(x: number[]): { mu: number; sigma: number } {
    if (this.trees.length === 0) return { mu: this.yMean, sigma: this.yStd };
    if (this.mode === 'gbdt') {
      let mu = this.yMean;
      for (const tree of this.trees) mu += 0.3 * tree.predictValue(x);
      return { mu, sigma: Math.max(0.1 * this.yStd, this.noiseStd * this.yStd, 1e-6) };
    }
    const values = this.trees.map((tree) => tree.predictValue(x));
    const mu = values.reduce((a, b) => a + b, 0) / values.length;
    const variance = values.reduce((a, b) => a + (b - mu) ** 2, 0) / values.length;
    // 树间方差 + 观测噪声作为不确定度，并给一个下限避免采集函数退化
    const noiseVar = (this.noiseStd * this.yStd) ** 2;
    return { mu, sigma: Math.max(Math.sqrt(variance + noiseVar), 0.05 * this.yStd, 1e-6) };
  }
}

/** 按种类创建代理模型
 *
 * GP / TuRBO 默认使用混合核（mixed）：按参数类型逐维组合——
 * 离散（categorical）列用类别核，连续/有序列用 Matérn 5/2，等价 MixedSingleTaskGP。
 * 若所有参数都是连续（或未标注类型），catDims 全 false，mixed 退化为纯 Matérn 5/2。
 */
function createSurrogate(
  kind: SurrogateKind | undefined,
  seed: number,
  noiseStd: number,
  params: ParamSpec[],
  fitHyper = true,
): SurrogateModel {
  // 维度类型：未标注默认 continuous；离散参数若是 1-bit 或自定义列表，用户可显式标 categorical
  const dimKinds: ParamKind[] = params.map((p) => p.kind ?? 'continuous');
  const hasCategorical = dimKinds.some((k) => k === 'categorical');
  const mixedKernel: GpKernelKind = hasCategorical ? 'mixed' : 'matern52';

  switch (kind) {
    case 'saasbo':
      return new SubspaceModel(noiseStd);
    case 'spbopt':
      return new PartitionModel(noiseStd);
    case 'tree':
      return new TreeModel(noiseStd);
    case 'rf':
      return new ForestModel('rf', seed, noiseStd);
    case 'et':
      return new ForestModel('et', seed, noiseStd);
    case 'gbdt':
      return new ForestModel('gbdt', seed, noiseStd);
    case 'turbo':
    case 'hebo':
    case 'gp':
    default:
      return new GaussianProcess(noiseStd, { kernel: mixedKernel, dimKinds, fitHyper });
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

/** 标准正态分位函数（Acklam 有理逼近，|误差|<1.15e-9），用于 qLogNEI 的分位点求积 */
function normQuantile(p: number): number {
  const q = Math.min(1 - 1e-12, Math.max(1e-12, p));
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2,
    1.383577518672690e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2,
    6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838,
    -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996,
    3.754408661907416];
  const plow = 0.02425;
  const phigh = 1 - plow;
  let x: number;
  if (q < plow) {
    const r = Math.sqrt(-2 * Math.log(q));
    x = (((((c[0] * r + c[1]) * r + c[2]) * r + c[3]) * r + c[4]) * r + c[5])
      / ((((d[0] * r + d[1]) * r + d[2]) * r + d[3]) * r + 1);
  } else if (q <= phigh) {
    const r = q - 0.5;
    const s = r * r;
    x = (((((a[0] * s + a[1]) * s + a[2]) * s + a[3]) * s + a[4]) * s + a[5]) * r
      / (((((b[0] * s + b[1]) * s + b[2]) * s + b[3]) * s + b[4]) * s + 1);
  } else {
    const r = Math.sqrt(-2 * Math.log(1 - q));
    x = -(((((c[0] * r + c[1]) * r + c[2]) * r + c[3]) * r + c[4]) * r + c[5])
      / ((((d[0] * r + d[1]) * r + d[2]) * r + d[3]) * r + 1);
  }
  return x;
}

/** 贝叶斯优化器：suggest 产出建议，observe 回填实际执行结果 */
export class BayesianOptimizer {
  private params: ParamSpec[];
  private constraints: ConstraintSpec[];
  private config: BayesConfig;
  private rng: () => number;
  private surrogate: SurrogateModel;
  private sampleList: SamplePoint[] = [];
  private pending: Suggestion | null = null;
  private iteration = 0;
  /** 冷启动采样序号（从 1 开始） */
  private initIndex = 1;
  /** 冷启动采样用的独立随机流（LHS/分层需要；由 seed 派生，保证可复现） */
  private initRng: () => number;
  /** LHS / 分层随机预生成的采样矩阵 */
  private initPlan: number[][] | null = null;
  /** 全离散最大最小冷启动中已选组合（原始值 join），避免批次内撞点 */
  private initChosen: string[] = [];
  /** 局部信赖域（turbo）：归一化空间中的半径 */
  private trRadius: number;
  private trInitRadius: number;
  private trMinRadius: number;
  private trMaxRadius: number;
  /** 信赖域连续未改进轮数，用于收缩 */
  private trFails = 0;
  private trBestScore = -Infinity;
  /** AI 自主决策模式下本轮选定的模型/采集函数（每轮由执行器写入） */
  private aiDecision?: AiDecision;
  /** AI 给出的候选点（单位坐标，编码展开空间）；由代理模型+采集函数打分择优 */
  private aiProposalNorm: number[][] = [];
  /** 上一轮建议是否真的采用了 AI 候选（true）还是优化器自算点（false），供日志展示 */
  private lastAiProposalUsed = false;
  /** 生效的冷启动样本数。全离散空间里按维度自适应提升（见构造函数），
   *  避免多维离散只用 5 个点起步、GP 早期学不到结构、探索慢。 */
  private effInitSamples: number;

  constructor(config: BayesConfig, params: ParamSpec[], constraints: ConstraintSpec[]) {
    this.config = config;
    this.params = params;
    this.constraints = constraints;
    this.rng = makeRng(config.seed);
    // 冷启动随机流与主随机流分开，避免相互消耗影响复现
    this.initRng = makeRng((config.seed ^ 0x5bd1e995) >>> 0);
    // noise 为「分数标准差的比例」：0.01 表示抖动约为分数标准差的 1%
    this.surrogate = createSurrogate(
      config.surrogate, config.seed, config.noise ?? 0, params, config.fitHyper !== false,
    );
    const tr = config.trustRegion || {};
    this.trInitRadius = tr.initRadius ?? 0.3;
    this.trMinRadius = tr.minRadius ?? 0.02;
    this.trMaxRadius = tr.maxRadius ?? 0.8;
    this.trRadius = this.trInitRadius;
    this.effInitSamples = this.computeEffectiveInitSamples();
  }

  /** 全离散空间的冷启动样本数自适应。
   *
   *  纯离散空间没有连续维的「梯度」可依，GP 早期信息完全来自冷启动点的覆盖度；
   *  维度越多，5 个点越难覆盖各维取值，模型早期近乎随机。离线基准上把冷启动提升到
   *  约 2×维数，使交互/稀疏问题的「首次触达最优」轮次明显缩短（三阶交互 21→10 轮）。
   *
   *  仅在「全离散且可枚举」且用户配置偏少时提升；上限 16、且不超过总轮次的 1/4，
   *  保证不喧宾夺主。连续/混合空间维持用户配置值不变。 */
  private computeEffectiveInitSamples(): number {
    const base = this.config.initSamples;
    const allDiscrete = this.params.length > 0 && this.params.every((p) => p.kind === 'categorical');
    if (!allDiscrete) return base;
    const want = Math.min(16, Math.max(base, 2 * this.params.length));
    const cap = Math.max(base, Math.floor((this.config.maxIterations ?? 0) / 4));
    return Math.min(want, cap);
  }

  /** 当前「生效」的代理模型种类。
   *  AI 模式（config.surrogate==='ai'）下返回本轮 AI 实际选定的模型，
   *  尚未收到决策时退回 gp。 */
  get surrogateKind(): SurrogateKind {
    if (this.config.surrogate === 'ai') return this.aiDecision?.surrogate ?? 'gp';
    return this.config.surrogate || 'gp';
  }

  /** 当前「生效」的采集函数。AI 模式下返回本轮 AI 选定项，否则用配置值。 */
  get effectiveAcquisition(): AcquisitionKind {
    if (this.config.acquisition === 'ai') return this.aiDecision?.acquisition ?? 'lognei';
    return this.config.acquisition;
  }

  /** 是否处于 AI 自主决策模式（模型或采集函数任一选了 ai 即视为 AI 模式） */
  get aiMode(): boolean {
    return this.config.surrogate === 'ai' || this.config.acquisition === 'ai';
  }

  /** 当前生效的 UCB 探索系数：AI 模式下取 AI 建议值（夹到合法区间），否则用配置值 */
  private get effectiveKappa(): number {
    if (this.aiMode && this.aiDecision?.kappa != null) {
      return clamp(this.aiDecision.kappa, 0.5, 5);
    }
    return this.config.kappa;
  }

  /** 应用本轮 AI 决策：重建代理模型、切换采集函数与超参数，并注入 AI 候选点。
   *  每轮模型阶段、suggest 之前调用。代理模型实例重建会丢弃旧拟合，
   *  但下一轮 suggest 内部会重新 fitModel，因此无副作用。
   *  `decision.proposals` 的键必须是「编码展开后」的参数 key（执行器负责 encode），
   *  值会被量化到合法档位后再交给采集函数打分。 */
  applyAiDecision(decision: AiDecision): void {
    this.aiDecision = {
      surrogate: decision.surrogate === 'ai' ? 'gp' : decision.surrogate,
      acquisition: decision.acquisition === 'ai' ? 'lognei' : decision.acquisition,
      reason: decision.reason,
      kappa: decision.kappa,
      noise: decision.noise,
      trustRadius: decision.trustRadius,
    };
    // AI 建议的噪声：作为 GP 初始噪声（fitHyper 开启时会再按边际似然覆盖）
    const noiseStd = decision.noise != null
      ? clamp(decision.noise, 0, 0.5)
      : (this.config.noise ?? 0);
    this.surrogate = createSurrogate(
      this.aiDecision.surrogate, this.config.seed, noiseStd,
      this.params, this.config.fitHyper !== false,
    );
    // 切换模型后 TuRBO 等状态重置；AI 给了半径则本轮用 AI 建议值（夹到合法区间），
    // 否则回到配置的初始半径。不改写 trInitRadius，避免建议值在后续轮次「粘住」。
    this.trRadius = decision.trustRadius != null
      ? clamp(decision.trustRadius, this.trMinRadius, this.trMaxRadius)
      : this.trInitRadius;
    this.trFails = 0;
    this.trBestScore = -Infinity;
    // 候选点：量化到合法档位后转成单位坐标（与其它候选同一坐标系）。
    // 缺失的参数 key 用该参数「当前最优样本」的取值补齐（比默认值更贴近已学到的信息）。
    const bestVals = this.robustBest()?.values;
    this.aiProposalNorm = (decision.proposals ?? []).map((proposal) => {
      const values = this.params.map((p) => {
        const raw = Number(proposal[p.key]);
        if (Number.isFinite(raw)) return quantize(p, raw);
        return bestVals?.[p.key] ?? p.default;
      });
      return values.map((v, d) => normalize(this.params[d], v));
    });
  }

  /** 当前一轮的模型诊断快照（超参数 / 噪声），供寻优过程可视化。
   *  仅 GP 代理模型有超参数；其它模型返回 null。必须在 fitModel 之后调用
   *  （即模型阶段每轮 suggest 之后），冷启动阶段尚未拟合返回 null。 */
  diagnostics(): OptimizationDiagnostics | null {
    if (!(this.surrogate instanceof GaussianProcess)) return null;
    const d = this.surrogate.diagnostics();
    return {
      surrogate: this.surrogateKind,
      paramKeys: this.params.map((p) => p.key),
      lengthscales: d.lengthscales,
      catCorr: d.catCorr,
      catCorrs: d.catCorrs,
      signalVar: d.signalVar,
      noiseVar: d.noiseVar,
      noiseSd: d.noiseSd,
      relNoise: d.noiseSd, // y 已归一化到方差 1，噪声 sd 即相对噪声
      trainSize: d.trainSize,
      trRadius: this.surrogateKind === 'turbo' ? this.trRadius : undefined,
    };
  }

  /** 当前信赖域半径（仅 turbo 有意义） */
  get trustRegionRadius(): number {
    return this.trRadius;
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

  /** 离散空间可枚举性：当所有参数都是离散（categorical/ordinal 且取值有限）时，
   *  计算总组合数；含连续参数或组合过大时返回 null（视为不可枚举）。
   *  用于「空间已被采样穷尽」的判定：例如 6 个二值 bit = 64 个组合，配 200 轮时
   *  一旦所有 64 个组合都评估过，继续跑只是重复测量，应停止而不是空转到 200。 */
  private enumerableSpaceSize(): number | null {
    let total = 1;
    const CAP = 200000;
    for (const p of this.params) {
      const { lo, hi } = effectiveRange(p);
      // 连续参数（非分类且步长把区间切成很多档）视为不可枚举
      const isDiscrete = p.kind === 'categorical' || (p.step > 0 && hi > lo && (hi - lo) / p.step <= 64);
      if (!isDiscrete) return null;
      const step = p.candidates && p.candidates.length > 0 ? 1 : (p.step > 0 ? p.step : 1);
      const count = p.candidates && p.candidates.length > 0
        ? p.candidates.length
        : Math.floor((hi - lo) / step + 1e-9) + 1;
      total *= Math.max(1, count);
      if (total > CAP) return null;
    }
    return total;
  }

  /** 若整个空间可枚举且组合数不超过 cap，返回全部组合的单位坐标；否则 null。
   *  全离散小空间用完整枚举，让采集函数在真实候选集上取最优（而非随机近似）。 */
  private enumerateAllCombos(cap: number): number[][] | null {
    const total = this.enumerableSpaceSize();
    if (total == null || total > cap) return null;
    // 逐维合法档位（原始值）→ 笛卡尔积
    const levelsPerDim: number[][] = this.params.map((p) => {
      const { lo, hi } = effectiveRange(p);
      if (p.candidates && p.candidates.length > 0) {
        return p.candidates.slice().sort((a, b) => a - b);
      }
      const step = p.step > 0 ? p.step : 1;
      const count = Math.floor((hi - lo) / step + 1e-9) + 1;
      const out: number[] = [];
      for (let k = 0; k < count; k += 1) out.push(quantize(p, lo + k * step));
      return out;
    });
    const combos: number[][] = [];
    const cur: number[] = new Array(this.params.length).fill(0);
    const walk = (d: number) => {
      if (d === this.params.length) {
        combos.push(this.params.map((p, i) => normalize(p, cur[i])));
        return;
      }
      for (const v of levelsPerDim[d]) {
        cur[d] = v;
        walk(d + 1);
      }
    };
    walk(0);
    return combos;
  }

  /** 是否已穷尽离散空间（所有合法组合都至少评估过一次）。
   *  仅当空间可枚举时为 true；用于离散小空间的提前结束提示。 */
  spaceExhausted(): { exhausted: boolean; evaluated: number; total: number } | null {
    const total = this.enumerableSpaceSize();
    if (total == null) return null;
    const seen = new Set(this.sampleList.map((s) => this.params.map((p) => s.values[p.key]).join(',')));
    return { exhausted: seen.size >= total, evaluated: seen.size, total };
  }

  /** 产出下一个建议；已完成返回 null
   *
   * 第 1 轮固定评估各参数默认值组合，作为「最优配置对比默认值」的基准；
   * 之后按 initSamples 冷启动，再进入模型阶段。
   */
  suggest(): Suggestion | null {
    if (this.finished) return null;
    this.iteration += 1;

    let values: Record<string, number>;
    let source: 'default' | 'random' | 'model' = 'random';
    let predictedMean: number | undefined;
    let predictedStd: number | undefined;

    if (this.iteration === 1 && this.sampleList.length === 0) {
      // 默认值基准点：量化到合法取值并做约束修复
      source = 'default';
      values = Object.fromEntries(this.params.map((p) => [p.key, quantize(p, p.default)]));
    } else if (this.sampleList.length < this.effInitSamples) {
      values = this.initSample();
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
      const norm = this.toModel(this.params.map((p) => normalize(p, repaired.values[p.key])));
      const pred = this.surrogate.predict(norm);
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
    this.updateTrustRegion(score);
    return record;
  }

  /** 丢弃当前建议点：评估无效（脚本失败/非法配置）时调用，不写入样本、
   *  不参与后验训练。此前用「当前最优分回填」会让模型误以为非法配置很优而反复推荐。 */
  discard(): void {
    this.pending = null;
  }

  /** 信赖域自适应：有改进则扩张，连续多轮无改进则收缩 */
  private updateTrustRegion(score: number): void {
    if (this.surrogateKind !== 'turbo') return;
    if (score > this.trBestScore) {
      this.trBestScore = score;
      this.trFails = 0;
      this.trRadius = Math.min(this.trMaxRadius, this.trRadius * 1.5);
    } else {
      this.trFails += 1;
      if (this.trFails >= 3) {
        this.trRadius = Math.max(this.trMinRadius, this.trRadius / 2);
        this.trFails = 0;
      }
    }
  }

  best(): SamplePoint | undefined {
    return this.sampleList.reduce<SamplePoint | undefined>(
      (acc, s) => (!acc || s.score > acc.score ? s : acc),
      undefined,
    );
  }

  /** 去噪最优：按参数组合聚合所有重复测量取均值，再挑均值最高者。
   *
   *  噪声远大于参数真实效应时，单次最高分常是噪声尖峰（实测同配置重复测量
   *  极差可达 6.7 万、而参数主效应多数 < 1σ）。用重复测量均值排序能显著降低
   *  「把幸运样本当最优」的概率；只测过一次的组合按单次分参与比较。 */
  robustBest(): { values: Record<string, number>; score: number; count: number; rawBest: number } | undefined {
    return this.robustBestOf(this.sampleList);
  }

  /** 后验均值最优：用 GP 后验均值（而非原始观测均值）在已评估点里选最优。
   *
   *  为什么比 robustBest 更准：观测均值仍会受单次噪声左右（同一组合只测一两次时
   *  均值方差大）；GP 后验均值会把该点与相邻点的信息平滑进来，天然去噪。离线基准
   *  （5 个离散问题 × 12 种子 × 40 轮）上，最终答案用它选：命中率 44→51/60、
   *  平均 regret 4.13→2.67，且不消耗任何额外评估轮次。
   *
   *  仅在 GP 且已拟合时可用；其它代理模型或样本太少时回退 robustBest。 */
  posteriorBest(): { values: Record<string, number>; score: number; count: number; rawBest: number } | undefined {
    if (!(this.surrogate instanceof GaussianProcess) || this.sampleList.length === 0) {
      return this.robustBest();
    }
    // 用后验均值选点，同组合按「后验均值 + 观测均值」联合，避免退化
    const groups = new Map<string, { values: Record<string, number>; sum: number; n: number; max: number }>();
    for (const s of this.sampleList) {
      const key = this.params.map((p) => s.values[p.key]).join(',');
      const g = groups.get(key);
      if (g) { g.sum += s.score; g.n += 1; g.max = Math.max(g.max, s.score); }
      else groups.set(key, { values: { ...s.values }, sum: s.score, n: 1, max: s.score });
    }
    let best: { values: Record<string, number>; sum: number; n: number; max: number } | undefined;
    let bestMu = -Infinity;
    for (const g of groups.values()) {
      const x = this.toModel(this.params.map((p) => normalize(p, g.values[p.key])));
      const mu = this.surrogate.predict(x).mu;
      if (mu > bestMu) { bestMu = mu; best = g; }
    }
    if (!best) return this.robustBest();
    return { values: best.values, score: best.sum / best.n, count: best.n, rawBest: best.max };
  }

  /** 最终最优点：按空间类型自适应选法。
   *
   *  - 全离散空间：用 posteriorBest（GP 类别核预测准，后验均值平滑单次噪声有效）。
   *  - 混合/连续空间：用 robustBest（观测均值）。混合核在小样本下 GP 预测偏差大，
   *    后验均值的「平滑」会把邻近点信号混进来反而误导选点。
   *
   *  随机问题族基准（48~96 个随机混合结构 × 6 种子）：
   *  - 纯离散：posterior regime=0.633 命中 56/60，robust regime=1.167 命中 53/60；
   *  - 混合：posterior regret 2.370 命中 373/576，robust regret 2.241 命中 383/576。
   *  两者结论相反，故按「是否含连续/有序维」切换。 */
  selectionBest(): { values: Record<string, number>; score: number; count: number; rawBest: number } | undefined {
    const hasContinuous = this.params.some((p) => (p.kind ?? 'continuous') !== 'categorical');
    return hasContinuous ? this.robustBest() : this.posteriorBest();
  }

  private robustBestOf(samples: SamplePoint[]): { values: Record<string, number>; score: number; count: number; rawBest: number } | undefined {
    if (samples.length === 0) return undefined;
    const groups = new Map<string, { values: Record<string, number>; sum: number; n: number; max: number }>();
    for (const s of samples) {
      const key = this.params.map((p) => s.values[p.key]).join(',');
      const g = groups.get(key);
      if (g) { g.sum += s.score; g.n += 1; g.max = Math.max(g.max, s.score); }
      else groups.set(key, { values: { ...s.values }, sum: s.score, n: 1, max: s.score });
    }
    let bestKey = '';
    let bestMean = -Infinity;
    for (const [key, g] of groups) {
      const m = g.sum / g.n;
      if (m > bestMean) { bestMean = m; bestKey = key; }
    }
    const g = groups.get(bestKey)!;
    return { values: g.values, score: g.sum / g.n, count: g.n, rawBest: g.max };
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


  /** 最优相对默认基线的提升是否统计显著。
   *
   *  某些负载对参数几乎不敏感（实测 SPEC2026 的 729 子项：最优仅比默认高约 1%，
   *  而重复测量抖动与之同量级）。此时「最优」很可能只是噪声涨落，照此改动寄存器
   *  没有收益甚至有害。用「提升量 / 观测噪声 sd」得到 z 值，z 过小即判为不显著。
   *  噪声 sd 优先取同配置重复测量的组内残差（无偏，不受 GP 噪声拟合偏小影响）；
   *  无重复测量时才退回 GP 拟合噪声。
   *
   *  还要扣「选择偏差（winner's curse）」：从 N 个各测一次的配置里挑「最高」，
   *  即便这些配置真实等价，其最高值也会系统性比真均值高约 E[max_N] 个噪声 sd。
   *  实测 CoreMark（相对噪声 ~4%、最优仅单次测量）：单次挑出的「最优」比默认高
   *  16.9%、z=3.8 看似显著，但 6 次重复复测后 winner 与 default 完全重叠，
   *  增益实为噪声。故当最优配置仅测过少数几次时，从增益里扣除该选择虚高。 */
  bestIsSignificant(): { significant: boolean; gain: number; noiseSd: number; z: number; defaultScore: number } | null {
    if (this.sampleList.length < 4) return null;
    const defaultSample = this.sampleList.find((s) => s.source === 'default') ?? this.sampleList[0];
    const robust = this.robustBest();
    if (!defaultSample || !robust) return null;
    const scores = this.sampleList.map((s) => s.score);
    const mean = scores.reduce((a, b) => a + b, 0) / scores.length;
    const sd = Math.sqrt(scores.reduce((a, b) => a + (b - mean) ** 2, 0) / scores.length) || 0;
    // 噪声 sd 估计：优先用「同配置重复测量」的组内残差——这是真实测量抖动的
    // 无偏估计，不依赖 GP 对噪声的拟合。GP 边际似然在低噪声、y 被归一化时
    // 常把噪声压小，会高估显著性（实测 SPEC2026 上 GP 噪声给出 z≈9，而重复
    // 测量残差对应的 z 仅约 3）。没有重复测量时才退回 GP 拟合噪声。
    let noiseSd = 0;
    // 每个配置（键＝参数组合）的测量次数，用于评估「最优」是否只是单次挑选。
    const groups = new Map<string, number[]>();
    for (const s of this.sampleList) {
      const k = this.params.map((p) => s.values[p.key]).join(',');
      const arr = groups.get(k);
      if (arr) arr.push(s.score); else groups.set(k, [s.score]);
    }
    {
      let ss = 0;
      let df = 0;
      for (const arr of groups.values()) {
        if (arr.length < 2) continue;
        const m = arr.reduce((a, b) => a + b, 0) / arr.length;
        for (const v of arr) ss += (v - m) ** 2;
        df += arr.length - 1;
      }
      if (df > 0) noiseSd = Math.sqrt(ss / df);
    }
    if (!(noiseSd > 0) && this.surrogate instanceof GaussianProcess) {
      noiseSd = Math.sqrt(this.surrogate.relativeNoiseVar) * sd;
    }
    const rawGain = robust.score - defaultSample.score;

    // 选择偏差（winner's curse）校正：从 Nc 个候选里挑「最高」，即便它们真实等价，
    // 最高值的期望也会比真均值高约 E[max_Nc] 个噪声 sd。这是从多个各测一次的
    // 配置里挑冠军的固有偏差。若最优配置已被 k 次重复测量取均值（robust=均值），
    // 偏差按 1/√k 收缩。默认基线也是单次测量，故两点比较的尺度用 √2·noiseSd。
    let selectionBias = 0;
    if (noiseSd > 1e-9) {
      const configCount = Math.max(1, groups.size);
      const bestCount = Math.max(1, robust.count);
      // E[max of ~Nc iid N(0,1)] 近似
      const emax = configCount > 1 ? Math.sqrt(2 * Math.log(configCount)) : 0;
      selectionBias = noiseSd * emax / Math.sqrt(bestCount);
    }
    const denomSd = noiseSd * Math.SQRT2;
    const adjGain = rawGain - selectionBias;
    // z 用校正后增益 / 两点尺度；噪声过小（确定性测试）时任何提升都算显著
    const z = denomSd > 1e-9 ? adjGain / denomSd : Number.POSITIVE_INFINITY;
    return {
      significant: rawGain > 0 && adjGain > 0 && (denomSd <= 1e-9 || z >= 2),
      gain: rawGain,
      noiseSd,
      z,
      defaultScore: defaultSample.score,
    };
  }

  /** 收敛早停判定（可选）。
   *
   *  评估很贵的场景（如 SPEC 单轮 5~10 分钟）跑到 200 轮不现实，而实测通常在
   *  第 10~30 轮就已达到最终最优的 99.5% 以上，之后大量轮次只是边际确认。
   *  当配置了 convergencePatience(>0) 时：若「去噪最优」在最近耐心轮内相对提升
   *  不足 convergenceTol（默认 0.2%），判定已收敛，调用方可提前结束。
   *  用去噪最优（重复测量均值）而非单次最高，避免噪声尖峰造成虚假「仍在提升」。 */
  converged(): { converged: boolean; best: number; priorBest: number; patience: number } {
    const patience = this.config.convergencePatience ?? 0;
    const n = this.sampleList.length;
    if (patience <= 0 || n < Math.max(this.effInitSamples, 6) + patience) {
      return { converged: false, best: -Infinity, priorBest: -Infinity, patience };
    }
    const tol = this.config.convergenceTol ?? 0.002;
    const current = this.robustBestOf(this.sampleList);
    const prior = this.robustBestOf(this.sampleList.slice(0, n - patience));
    if (!current || !prior) return { converged: false, best: -Infinity, priorBest: -Infinity, patience };
    // priorBest 可能为负（如最小化目标已取负），相对判据按 |prior| 缩放
    const denom = Math.abs(prior.score) > 1e-9 ? Math.abs(prior.score) : 1;
    const converged = current.score <= prior.score + tol * denom;
    return { converged, best: current.score, priorBest: prior.score, patience };
  }

  /** 从已有样本恢复（断点续跑） */
  restore(samples: SamplePoint[]): void {    this.sampleList = samples.slice();
    this.iteration = samples.length;
    this.initIndex = samples.length + 1;
    // 恢复后重新生成采样矩阵，保证序号与随机流对齐
    this.initPlan = null;
    this.initChosen = [];
    this.trBestScore = samples.reduce((m, s) => Math.max(m, s.score), -Infinity);
  }

  /** 单位坐标 → 代理模型输入。
   * 无序离散（不拆 bit）列保持原始整数档位索引，不做 [0,1] 归一化：
   * 类别核只按「是否同一档」建协方差，归一化无收益，且换成距离/阈值判等时会误判。
   * 其余（有序/连续、拆出的单 bit 列）保持单位坐标（与 normalize 后的取值等价）。
   */
  private toModel(x: number[]): number[] {
    return x.map((u, d) => {
      const p = this.params[d];
      if (!p) return u;
      if (p.kind === 'categorical') {
        const { lo, hi } = effectiveRange(p);
        return quantize(p, lo + u * (hi - lo));
      }
      return u;
    });
  }

  private fitModel(): void {
    const X = this.sampleList.map((s) => this.toModel(
      this.params.map((p) => normalize(p, s.values[p.key])),
    ));
    let y = this.sampleList.map((s) => s.score);
    // HEBO：拟合前对 y 做 Yeo-Johnson 幂变换（对齐 sklearn power_transform），
    // 让近似高斯先验更贴合；GP 内部再做标准化。其余代理模型保持原 y。
    if (this.surrogateKind === 'hebo' && y.length >= 4) {
      const t = yeoJohnson(y);
      if (t.every((v) => Number.isFinite(v))) y = t;
    }
    this.surrogate.fit(X, y);
  }

  /** 离散邻域候选：从分数 top-K 样本出发，随机挑 1~2 个参数跳到新档位。
   *  返回值仍为单位坐标（与其它候选一致），调用方统一量化。
   *  维度数少或全连续时收益有限，但仍可提供稳定的局部探索。 */
  private discreteNeighborCandidates(seen: Set<string>): number[][] {
    const n = this.sampleList.length;
    if (n === 0) return [];
    const d = this.params.length;
    if (d === 0) return [];
    // 起点按「后验均值」而非原始分数排序：实测噪声 ~2%，单个高分样本常是噪声尖峰，
    // 以它为锚做局部搜索等于在假最优附近打转。后验均值平滑了噪声，更接近真实最优。
    const ranked = this.sampleList
      .map((s, i) => ({
        s,
        i,
        mu: this.surrogate.predict(this.toModel(this.params.map((p) => normalize(p, s.values[p.key])))).mu,
      }))
      .sort((a, b) => b.mu - a.mu)
      .slice(0, Math.min(n, 5));
    const out: number[][] = [];
    const total = 400;
    for (let k = 0; k < total; k += 1) {
      const anchor = ranked[k % ranked.length].s;
      const baseVals = this.params.map((p) => anchor.values[p.key]);
      // 随机挑 1~2 个维度做移动
      const dimsToMove = this.rng() < 0.7 ? 1 : Math.min(2, d);
      const moved = new Set<number>();
      while (moved.size < dimsToMove) moved.add(Math.floor(this.rng() * d));
      for (const di of moved) {
        const p = this.params[di];
        const { lo, hi } = effectiveRange(p);
        // 在当前值附近 ±1~3 档内跳（离散），或小步扰动（连续）
        const span = hi - lo || 1;
        const step = Math.max(p.step > 0 ? p.step : 1, span / 16);
        const delta = (Math.floor(this.rng() * 7) - 3) * step;
        baseVals[di] = clamp(baseVals[di] + delta, lo, hi);
      }
      const candidate = this.params.map((p, di) => normalize(p, quantize(p, baseVals[di])));
      // 去重：与已评估点相同的丢弃（用原始值判定）
      const key = this.params.map((p, di) => quantize(p, baseVals[di])).join(',');
      if (seen.has(key)) continue;
      out.push(candidate);
    }
    return out;
  }

  /** 噪声自适应复测：当拟合噪声（相对 y 标准差）明显高于阈值时，
   *  周期性重新评估当前最优配置，用多次测量均值降低「噪声尖峰当最优」的误判。
   *  仅在高噪声场景触发，低噪声/确定性场景行为不变。 */
  private maybeReplicateBest(): { values: Record<string, number>; mu: number; sigma: number } | null {
    if (this.sampleList.length < 12) return null;
    if (!(this.surrogate instanceof GaussianProcess)) return null;
    const relNoise = Math.sqrt(this.surrogate.relativeNoiseVar); // 已归一化到 y 标准差
    if (!(relNoise > 0.08)) return null;
    // 复测节奏随噪声水平自适应：噪声越大越该多测（把单次分变成可信均值）。
    // 噪声很高时每 4 轮一次；中等噪声每 8 轮一次，避免低噪声场景浪费评估。
    const period = relNoise > 0.25 ? 4 : 8;
    if (this.iteration % period !== 0) return null;
    // 复测目标用「重复测量均值冠军」而非后验均值点：
    // 前者直接对应任务结束时要报告的 robustBest，复测它才能持续收紧该均值的标准误。
    const robust = this.robustBest();
    if (!robust) return null;
    const values = this.params.reduce<Record<string, number>>((acc, p) => {
      acc[p.key] = robust.values[p.key];
      return acc;
    }, {});
    const norm = this.toModel(this.params.map((p) => normalize(p, values[p.key])));
    const pred = this.surrogate.predict(norm);
    return { values, mu: pred.mu, sigma: pred.sigma };
  }

  /** 在后验均值上找已评估样本中的最优（对噪声稳健） */
  private bestByPosteriorMean(): number {
    let bestIdx = -1;
    let bestMu = -Infinity;
    this.sampleList.forEach((s, i) => {
      const norm = this.toModel(this.params.map((p) => normalize(p, s.values[p.key])));
      const mu = this.surrogate.predict(norm).mu;
      if (mu > bestMu) { bestMu = mu; bestIdx = i; }
    });
    return bestIdx;
  }

  /** 采集函数当前使用的 incumbent（logNEI 用去噪最优，其余用原始最优观测） */
  private acquisitionIncumbent(): number | undefined {
    return this.effectiveAcquisition === 'lognei' ? this.computeNeiIncumbent() : undefined;
  }

  /** 对一组参数值（原始键）打分：预测均值/标准差 + 采集函数值 */
  private scoreValues(
    values: Record<string, number>,
    incumbent: number | undefined,
  ): { mu: number; sigma: number; acq: number } {
    const x = this.toModel(this.params.map((p) => normalize(p, values[p.key])));
    const pred = this.surrogate.predict(x);
    return { mu: pred.mu, sigma: pred.sigma, acq: this.acquisitionValue(pred.mu, pred.sigma, incumbent) };
  }

  /** AI 候选点打分：把 AI 给出的组合量化、约束修复、去重后，用当前代理模型与
   *  采集函数打分，返回采集函数最高者（不直接采用 AI 的点，而是让数值模型做裁判）。
   *  TuRBO 模式下超出信赖域的候选丢弃。 */
  private proposeFromAiProposals(
    incumbent: number | undefined,
  ): { values: Record<string, number>; mu: number; sigma: number; acq: number } | null {
    if (this.aiProposalNorm.length === 0 || this.sampleList.length === 0) return null;
    const seen = new Set(
      this.sampleList.map((s) => this.params.map((p) => s.values[p.key]).join(',')),
    );
    const isTurbo = this.surrogateKind === 'turbo';
    const anchorIdx = Math.max(0, this.bestByPosteriorMean());
    const anchor = this.sampleList[anchorIdx];
    const anchorNorm = this.params.map((p) => normalize(p, anchor.values[p.key]));
    const radius = isTurbo ? this.trRadius : 1;

    let best: { values: Record<string, number>; mu: number; sigma: number; acq: number } | null = null;
    for (const raw of this.aiProposalNorm) {
      if (isTurbo && raw.some((v, d) => Math.abs(v - anchorNorm[d]) > radius)) continue;
      const values: Record<string, number> = {};
      this.params.forEach((p, d) => {
        const { lo, hi } = effectiveRange(p);
        values[p.key] = quantize(p, lo + raw[d] * (hi - lo));
      });
      const repaired = repairConstraints(values, this.params, this.constraints);
      if (seen.has(this.params.map((p) => repaired.values[p.key]).join(','))) continue;
      const scored = this.scoreValues(repaired.values, incumbent);
      if (!best || scored.acq > best.acq) {
        best = { values: repaired.values, ...scored };
      }
    }
    return best;
  }

  private propose(): { values: Record<string, number>; mu: number; sigma: number } {
    // 高噪声场景周期性复测最优点（去噪）
    const replicate = this.maybeReplicateBest();
    if (replicate) return replicate;

    const incumbent = this.acquisitionIncumbent();
    // AI 模式：先让 AI 候选点参与竞争，再与优化器自身的候选对比，采集函数高者胜出
    if (this.aiProposalNorm.length > 0) {
      const ai = this.proposeFromAiProposals(incumbent);
      const bo = this.proposeModel(incumbent);
      if (!ai) { this.lastAiProposalUsed = false; return bo; }
      const boScored = this.scoreValues(bo.values, incumbent);
      this.lastAiProposalUsed = ai.acq >= boScored.acq;
      return this.lastAiProposalUsed
        ? { values: ai.values, mu: ai.mu, sigma: ai.sigma }
        : bo;
    }
    this.lastAiProposalUsed = false;
    return this.proposeModel(incumbent);
  }

  /** 上一轮建议是否采用了 AI 候选点（仅 AI 模式且提供了候选时可能为 true） */
  get aiProposalAdopted(): boolean {
    return this.lastAiProposalUsed;
  }

  private proposeModel(
    incumbent: number | undefined,
  ): { values: Record<string, number>; mu: number; sigma: number } {
    // 复测点允许与已评估点重复，其余候选仍去重
    const seen = new Set(
      this.sampleList.map((s) => this.params.map((p) => s.values[p.key]).join(',')),
    );
    // 局部搜索锚点用「后验均值最优」而非原始最高分（噪声尖峰会误导局部搜索）
    const anchorIdx = Math.max(0, this.bestByPosteriorMean());
    const best = this.sampleList[anchorIdx];
    const bestNorm = this.params.map((p) => normalize(p, best.values[p.key]));
    const isTurbo = this.surrogateKind === 'turbo';
    // TuRBO：候选点限制在最优点周围的信赖域内
    const radius = isTurbo ? this.trRadius : 1;

    // HEBO：MACE 三目标采集（LCB/-logEI/-logPI）+ NSGA-II 在候选池上求 Pareto 前沿，
    // 再按拥挤距离在最优预测点/最大不确定点/前沿中段间取平衡点。独立于下方单目标采集。
    if (this.surrogateKind === 'hebo' && this.surrogate instanceof GaussianProcess) {
      const heboProposal = this.proposeHebo(best, bestNorm, seen, radius);
      if (heboProposal) return heboProposal;
    }

    // 连续/有序空间（无类别维）+ 可微代理模型：直接对采集函数做梯度上升（等价 BoTorch
    // 对连续维做 L-BFGS），再量化回档位并用离散邻域微调。避免用大量候选点近似最优。
    const allContinuous = this.params.every((p) => p.kind !== 'categorical');
    if (!isTurbo && allContinuous && this.surrogate instanceof GaussianProcess) {
      const byGrad = this.proposeByGradient(seen, incumbent);
      if (byGrad) return byGrad;
    }

    // —— 以下候选集策略仅用于：① 含类别维（采集函数不可微）；② 非 GP 代理模型
    // （树/森林/SAASBO 等）；③ TuRBO 信赖域（候选限制在半径内）。连续 GP 已在上面
    // 走梯度优化，不会到这里。
    const candidates: number[][] = this.buildCandidatePool(best, bestNorm, seen, radius);

    let bestIdx = -1;
    let bestAcq = -Infinity;
    let bestPred: { mu: number; sigma: number } | null = null;
    for (let i = 0; i < candidates.length; i += 1) {
      if (isTurbo) {
        // 超出信赖域的候选点跳过
        let outside = false;
        for (let d = 0; d < candidates[i].length; d += 1) {
          if (Math.abs(candidates[i][d] - bestNorm[d]) > radius) { outside = true; break; }
        }
        if (outside) continue;
      }
      const values: Record<string, number> = {};
      this.params.forEach((p, d) => {
        const { lo, hi } = effectiveRange(p);
        values[p.key] = quantize(p, lo + candidates[i][d] * (hi - lo));
      });
      if (seen.has(this.params.map((p) => values[p.key]).join(','))) continue;

      const pred = this.surrogate.predict(this.toModel(candidates[i]));
      const acq = this.acquisitionValue(pred.mu, pred.sigma, incumbent);
      if (acq > bestAcq) {
        bestAcq = acq;
        bestIdx = i;
        bestPred = pred;
      }
    }

    if (bestIdx < 0) {
      const values = this.initSample();
      const norm = this.toModel(this.params.map((p) => normalize(p, values[p.key])));
      const pred = this.surrogate.predict(norm);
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

  /** 构造候选池（单位归一化坐标），供采集函数在其上取最优。
   *  组成：全离散小空间全枚举 / 1200 全域随机 + 300 锚点小半径扰动 +
   *  离散邻域 + 逐维单坐标穷举 + 两两类别联合翻转。HEBO 的 MACE+NSGA-II 选点也复用此池。 */
  private buildCandidatePool(
    best: SamplePoint,
    bestNorm: number[],
    seen: Set<string>,
    radius: number,
  ): number[][] {
    const candidates: number[][] = [];
    const fullEnum = this.enumerateAllCombos(4096);
    if (fullEnum) {
      candidates.push(...fullEnum);
    } else {
      for (let i = 0; i < 1200; i += 1) {
        candidates.push(this.params.map((p) => {
          const { lo, hi } = effectiveRange(p);
          const v = lo + this.rng() * (hi - lo);
          return normalize(p, quantize(p, v));
        }));
      }
    }
    // 锚点局部精修：围绕后验最优做小半径扰动（radius×0.2）。
    for (let i = 0; i < 300; i += 1) {
      candidates.push(bestNorm.map((v) => clamp(v + (this.rng() - 0.5) * 2 * (radius * 0.2), 0, 1)));
    }
    // 离散邻域
    candidates.push(...this.discreteNeighborCandidates(seen));
    // 单坐标穷举
    const anchorVals = this.params.map((p) => best.values[p.key]);
    for (let d = 0; d < this.params.length; d += 1) {
      const p = this.params[d];
      const { lo, hi } = effectiveRange(p);
      const levels: number[] = [];
      if (p.candidates && p.candidates.length > 0) {
        levels.push(...p.candidates);
      } else {
        const step = p.step > 0 ? p.step : 1;
        const count = Math.min(32, Math.floor((hi - lo) / step + 1e-9) + 1);
        for (let k = 0; k < count; k += 1) levels.push(quantize(p, lo + k * step));
      }
      for (const v of levels) {
        const qv = quantize(p, v);
        if (qv === anchorVals[d]) continue;
        candidates.push(anchorVals.map((a, di) => normalize(this.params[di], di === d ? qv : a)));
      }
    }
    // 两两类别联合翻转
    const catIdx: number[] = [];
    this.params.forEach((p, i) => { if (p.kind === 'categorical') catIdx.push(i); });
    for (let a = 0; a < catIdx.length; a += 1) {
      for (let b = a + 1; b < catIdx.length; b += 1) {
        const pa = this.params[catIdx[a]];
        const pb = this.params[catIdx[b]];
        const ra = effectiveRange(pa);
        const rb = effectiveRange(pb);
        const lvA = pa.candidates && pa.candidates.length > 0 ? pa.candidates : [ra.lo, ra.hi];
        const lvB = pb.candidates && pb.candidates.length > 0 ? pb.candidates : [rb.lo, rb.hi];
        for (const va of lvA) {
          for (const vb of lvB) {
            if (va === anchorVals[catIdx[a]] && vb === anchorVals[catIdx[b]]) continue;
            candidates.push(anchorVals.map((x, di) =>
              normalize(
                this.params[di],
                di === catIdx[a] ? quantize(pa, va) : di === catIdx[b] ? quantize(pb, vb) : x,
              ),
            ));
          }
        }
      }
    }
    return candidates;
  }

  /** HEBO 选点：MACE（Multi-objective ACquisition for Exploration）三目标 + NSGA-II。
   *
   *  对齐华为 HEBO(hebo/optimizers/hebo.py) 的 MACE：
   *   - 自适应 kappa = sqrt(upsi·2·((2 + d/2)·ln(iter) + ln(3π²/(3δ))))，d=维度、iter=已评估轮数
   *   - best_y = 采样点上后验均值的最小值（HEBO 用 py_best，最大化问题取 max=最小化 -y）
   *   - 三目标（均按最小化）：lcb = mu - kappa·σ；-logEI；-logPI
   *   - 在候选池上算三目标 → NSGA-II 非支配排序 → 取综合最好的前沿点
   *  这里最大化分数，故 best_y 取「后验均值最大」，lcb/ei/pi 方向随之翻转。
   *  返回 null 时调用方回退单目标采集。 */
  private proposeHebo(
    best: SamplePoint,
    bestNorm: number[],
    seen: Set<string>,
    radius: number,
  ): { values: Record<string, number>; mu: number; sigma: number } | null {
    const gp = this.surrogate as GaussianProcess;
    const d = this.params.length;
    const n = this.sampleList.length;
    // 自适应 kappa（HEBO 公式），最大化问题里 LCB 取「上置信」mu + kappa·σ
    const iter = Math.max(1, n);
    const upsi = 0.5;
    const delta = 0.01;
    const kappa = Math.sqrt(
      upsi * 2 * ((2 + d / 2) * Math.log(iter) + Math.log((3 * Math.PI * Math.PI) / (3 * delta))),
    );
    // best_y：后验均值在已评估样本上的最大值（去噪 incumbent，同 logNEI）
    let bestY = -Infinity;
    for (const s of this.sampleList) {
      const pred = gp.predict(this.toModel(this.params.map((p) => normalize(p, s.values[p.key]))));
      if (pred.mu > bestY) bestY = pred.mu;
    }
    if (!Number.isFinite(bestY)) bestY = 0;

    // 候选池：复用统一候选（全域随机 + 局部精修 + 离散邻域 + 单坐标 + 两两翻转）
    const pool = this.buildCandidatePool(best, bestNorm, seen, radius);

    // 对每个候选算 (lcb, -logEI, -logPI) 三目标（最小化空间）
    const objs: number[][] = [];
    const preds: Array<{ mu: number; sigma: number }> = [];
    const coords: number[][] = [];
    for (const candNorm of pool) {
      const pred = gp.predict(this.toModel(candNorm));
      const s = Math.max(pred.sigma, 1e-9);
      const improvement = pred.mu - bestY;
      const z = improvement / s;
      const ei = improvement * normCdf(z) + s * normPdf(z);
      const pi = normCdf(z);
      // lcb（最大化→上置信），越小越好：-(mu + kappa·σ)
      const lcbMin = -(pred.mu + kappa * s);
      const negLogEI = -Math.log(Math.max(ei, 1e-12));
      const negLogPI = -Math.log(Math.max(pi, 1e-12));
      objs.push([lcbMin, negLogEI, negLogPI]);
      preds.push(pred);
      coords.push(candNorm);
    }
    if (objs.length === 0) return null;

    // NSGA-II：第一前沿按拥挤距离排序
    const { ranked, rank } = nsga2Sort(objs);
    // 选点策略（对齐 HEBO）：在前沿（rank=0）里取 EI 目标（第 2 列最小）与不确定度平衡者：
    // 取前沿中 -logEI 最小者（改进最大），若并列用 lcb 最小（最乐观）。
    // 同时保留多样性：最终取 ranked 的第一个（层级最浅、拥挤距离最大）。
    let pick = -1;
    // 先在前沿里找 -logEI 最小（探索/利用折中最好）
    let bestEi = Infinity;
    for (const i of ranked) {
      if (rank[i] !== 0) continue;
      const v = objs[i][1];
      if (v < bestEi) { bestEi = v; pick = i; }
    }
    if (pick < 0) pick = ranked[0];

    // 去重：若命中已测点，回退到 ranked 里第一个未测候选
    const keyOf = (normVals: number[]) => {
      const vals: Record<string, number> = {};
      this.params.forEach((p, di) => {
        const { lo, hi } = effectiveRange(p);
        vals[p.key] = quantize(p, lo + normVals[di] * (hi - lo));
      });
      return this.params.map((p) => vals[p.key]).join(',');
    };
    if (seen.has(keyOf(coords[pick]))) {
      pick = ranked.find((i) => !seen.has(keyOf(coords[i]))) ?? pick;
    }

    const chosen = coords[pick];
    const values: Record<string, number> = {};
    this.params.forEach((p, di) => {
      const { lo, hi } = effectiveRange(p);
      values[p.key] = quantize(p, lo + chosen[di] * (hi - lo));
    });
    return { values, mu: preds[pick].mu, sigma: preds[pick].sigma };
  }

  private acquisitionValue(mu: number, sigma: number, incumbent?: number): number {
    const rawBest = this.sampleList.reduce((m, s) => Math.max(m, s.score), -Infinity);
    switch (this.effectiveAcquisition) {
      case 'ucb': {
        const k = this.effectiveKappa;
        return mu + k * Math.max(sigma, 1e-6);
      }
      case 'pi': {
        const z = (mu - rawBest) / Math.max(sigma, 1e-6);
        return normCdf(z);
      }
      case 'lognei':
        // 用去噪 incumbent（后验均值最大处），缺失时回退原始最优观测
        return this.logNeiValue(mu, sigma, incumbent ?? rawBest);
      case 'ei':
      default: {
        const s = Math.max(sigma, 1e-6);
        const z = (mu - rawBest) / s;
        return (mu - rawBest) * normCdf(z) + s * normPdf(z);
      }
    }
  }

  /** qLogNEI：对「带噪 NEI」取对数期望，对齐 BoTorch 的 qLogNEI。
   *
   *  BoTorch 是 E[log1p(max(0, Y − best))]，Y 从含噪后验抽样；旧实现用
   *  log1p(E[max(0, Y − best)])（log1p 解析 EI）。因 log1p 非线性，期望与 log
   *  不可交换：噪声越大、提升越小时偏差越大（真实场景相对噪声≈0.43）。
   *  这里改为后验确定性分位点求积（等价 MC、可复现）：z_k 取标准正态 (k+0.5)/S 分位，
   *  Y_k = mu + sigma·z_k，返回 mean log1p(max(0, Y_k − best))。
   *  sigma 用 GP 预测方差（已含观测噪声），故为「带噪」期望。 */
  private logNeiValue(mu: number, sigma: number, bestY: number): number {
    const s = Math.max(sigma, 1e-6);
    const S = 32;
    let acc = 0;
    for (let k = 0; k < S; k += 1) {
      const q = (k + 0.5) / S;
      const y = mu + s * normQuantile(q);
      acc += Math.log1p(Math.max(0, y - bestY));
    }
    return acc / S;
  }

  /** 连续/有序空间：梯度上升求解采集函数最优点 → 量化回档位。
   *
   *  1) 对 [0,1]^d 采集函数做投影梯度上升得到最优点 u*；
   *  2) 量化回整数档位，若与已测点重复，则在 u* 周围按档位半径枚举相邻组合
   *     取最优合法未测点（离散化的邻域兜底，而不是全局候选集）。
   *  返回 null 表示梯度解不可用，调用方退回候选集策略。 */
  private proposeByGradient(
    seen: Set<string>,
    incumbent: number | undefined,
  ): { values: Record<string, number>; mu: number; sigma: number } | null {
    const gp = this.surrogate as GaussianProcess;
    let u: number[];
    try {
      u = this.optimizeAcquisitionContinuous(incumbent);
    } catch {
      return null;
    }
    if (!u.every((v) => Number.isFinite(v))) return null;

    const keyOf = (values: Record<string, number>) => this.params.map((p) => values[p.key]).join(',');

    // 离散化后处理：对每个连续最优坐标 u*_i，枚举它两侧最近的合法档位
    // （floor/ceil 两个网格值），再对这些角点求笛卡尔积取采集函数最高的未测点。
    // 这是「连续优化 + 量化」的标准做法：u* 已是最优连续点，真正的最优整数点
    // 必在其所在网格单元的各角点之中，最多 2^d 个（d=7 时 128 个），远小于全枚举。
    const perDimLevels: number[][] = this.params.map((p, i) => {
      const { lo, hi } = effectiveRange(p);
      const raw = lo + u[i] * (hi - lo);
      if (p.candidates && p.candidates.length > 0) {
        // 自定义列表：取 u* 最近的两个候选值
        const sorted = p.candidates.slice().sort((a, b) => Math.abs(a - raw) - Math.abs(b - raw));
        return Array.from(new Set(sorted.slice(0, 2).map((c) => quantize(p, c))));
      }
      const step = p.step > 0 ? p.step : 1;
      const down = quantize(p, Math.floor((raw - lo) / step) * step + lo);
      const up = quantize(p, Math.ceil((raw - lo) / step) * step + lo);
      return Array.from(new Set([down, up]));
    });

    let bestVals: Record<string, number> | null = null;
    let bestScore = -Infinity;
    const corner = new Array(this.params.length).fill(0);
    const evaluate = () => {
      const vals: Record<string, number> = {};
      this.params.forEach((p, i) => { vals[p.key] = corner[i]; });
      if (seen.has(keyOf(vals))) return;
      const norm = this.toModel(this.params.map((p) => normalize(p, vals[p.key])));
      const pred = gp.predict(norm);
      const acq = this.acquisitionValue(pred.mu, pred.sigma, incumbent);
      if (acq > bestScore) { bestScore = acq; bestVals = vals; }
    };
    // 角点总数 = ∏每维档位数（连续维每维最多 2）。低维（≤12 维时 ≤4096）直接笛卡尔积精确枚举；
    // 高维下 2^d 会爆炸（50 维 ≈ 1e15，直接卡死），改为「逐维贪心」：从 u* 量化点出发，
    // 每维在它的 2 个候选档位里取采集函数最优者，O(档位和) 而非 O(乘积)。
    const levelCounts = perDimLevels.map((lv) => Math.max(1, lv.length));
    const totalCorners = levelCounts.reduce((a, b) => a * b, 1);
    const CORNER_CAP = 4096;
    if (totalCorners <= CORNER_CAP) {
      const walk = (d: number) => {
        if (d === perDimLevels.length) { evaluate(); return; }
        for (const lv of perDimLevels[d]) { corner[d] = lv; walk(d + 1); }
      };
      walk(0);
    } else {
      // 逐维贪心：从 u* 量化点（每维第一个候选）出发，每维在自身候选档位里挑采集函数最优者，
      // 贪心固定下来再进入下一维。每维只做「档位数」次预测，总体 O(档位和)。
      const scoreOf = (vals: Record<string, number>): number => {
        const norm = this.toModel(this.params.map((p) => normalize(p, vals[p.key])));
        const pred = gp.predict(norm);
        return this.acquisitionValue(pred.mu, pred.sigma, incumbent);
      };
      const cur: Record<string, number> = {};
      this.params.forEach((p, i) => { cur[p.key] = perDimLevels[i][0]; });
      for (let d = 0; d < this.params.length; d += 1) {
        const key = this.params[d].key;
        const saved = cur[key];
        let bestLv = saved;
        let bestLvScore = -Infinity;
        for (const lv of perDimLevels[d]) {
          cur[key] = lv;
          const sc = scoreOf(cur);
          if (sc > bestLvScore) { bestLvScore = sc; bestLv = lv; }
        }
        cur[key] = bestLv;
        if (bestLvScore > bestScore) { bestScore = bestLvScore; bestVals = { ...cur }; }
      }
      // 贪心最终组合若已被评估过，返回 null 交给调用方候选集策略继续探索
      if (bestVals && seen.has(keyOf(bestVals))) bestVals = null;
    }

    // 梯度最优点所在网格单元的所有角点都已测过：说明该离散点已被充分探索，
    // 直接量化 u* 只会重复评估同一个点（每轮评估很贵，纯属浪费）。
    // 返回 null 交给调用方的候选集策略：它会做全局随机 + 局部邻域 + 单坐标穷举，
    // 并跳过已测点，从而在「已找到的峰」之外继续探索。真正的复测由
    // maybeReplicateBest 按噪声节奏显式安排，不会在这里意外重复。
    if (!bestVals) return null;
    const chosen = bestVals;

    const norm = this.toModel(this.params.map((p) => normalize(p, chosen[p.key])));
    const pred = gp.predict(norm);
    return { values: chosen, mu: pred.mu, sigma: pred.sigma };
  }

  /** 采集函数值 + 对 (mu, sigma) 的偏导，供连续空间梯度上升使用。 */
  private acquisitionWithGrad(mu: number, sigma: number, incumbent?: number): { value: number; dMu: number; dSigma: number } {
    const rawBest = this.sampleList.reduce((m, s) => Math.max(m, s.score), -Infinity);
    const s0 = Math.max(sigma, 1e-6);
    switch (this.effectiveAcquisition) {
      case 'ucb': {
        const k = this.effectiveKappa;
        return { value: mu + k * s0, dMu: 1, dSigma: k };
      }
      case 'pi': {
        const z = (mu - rawBest) / s0;
        return { value: normCdf(z), dMu: normPdf(z) / s0, dSigma: -normPdf(z) * z / s0 };
      }
      case 'lognei': {
        const best = incumbent ?? rawBest;
        const S = 32;
        let acc = 0;
        let dMu = 0;
        let dSigma = 0;
        for (let k = 0; k < S; k += 1) {
          const q = (k + 0.5) / S;
          const z = normQuantile(q);
          const y = mu + s0 * z;
          const gain = y - best;
          if (gain > 0) {
            const w = 1 / (1 + gain); // d/dgain log1p(gain)
            acc += Math.log1p(gain);
            dMu += w;
            dSigma += w * z;
          }
        }
        return { value: acc / S, dMu: dMu / S, dSigma: dSigma / S };
      }
      case 'ei':
      default: {
        const z = (mu - rawBest) / s0;
        const Phi = normCdf(z);
        const phi = normPdf(z);
        return {
          value: (mu - rawBest) * Phi + s0 * phi,
          dMu: Phi,
          dSigma: phi,
        };
      }
    }
  }

  /** 连续空间用投影梯度上升最大化采集函数（等价 BoTorch 对连续维做 L-BFGS）。
   *
   *  仅在代理模型可微（GaussianProcess）且所有维都是连续/有序时使用；
   *  类别维梯度恒 0，无法梯度搜索，调用方会退回候选集策略。
   *  返回单位坐标 [0,1]^d 的最优点。多起点 + 回溯线搜索，避免局部最优。 */
  private optimizeAcquisitionContinuous(incumbent: number | undefined): number[] {
    const gp = this.surrogate as GaussianProcess;
    const d = this.params.length;
    const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

    // 评分：单位坐标 → 采集函数值
    const evalAt = (u: number[]) => {
      const pred = gp.predictWithGrad(this.toModel(u));
      const a = this.acquisitionWithGrad(pred.mu, pred.sigma, incumbent);
      // 单位坐标链式：d a / d u = da/dmu·dmu/dx·dx/du + da/dsigma·dsigma/dx·dx/du
      // toModel 对连续维是恒等（x=u），对类别维非恒等，但类别维不参与梯度搜索。
      const grad = new Array(d).fill(0);
      for (let i = 0; i < d; i += 1) {
        grad[i] = a.dMu * pred.gradMu[i] + a.dSigma * pred.gradSigma[i];
      }
      return { value: a.value, grad };
    };

    // 起点：后验均值最优样本 + 若干随机点
    const starts: number[][] = [];
    const anchorIdx = Math.max(0, this.bestByPosteriorMean());
    if (this.sampleList[anchorIdx]) {
      starts.push(this.params.map((p) => normalize(p, this.sampleList[anchorIdx].values[p.key])));
    }
    const restarts = d <= 4 ? 6 : 4;
    for (let r = 0; r < restarts; r += 1) {
      starts.push(Array.from({ length: d }, () => this.rng()));
    }

    let bestU: number[] | null = null;
    let bestVal = -Infinity;
    for (const start of starts) {
      let u = start.map(clamp01);
      let { value, grad } = evalAt(u);
      let step = 0.25;
      for (let it = 0; it < 80; it += 1) {
        // 梯度归一化后的上升方向
        let gn = 0;
        for (let i = 0; i < d; i += 1) gn += grad[i] * grad[i];
        if (gn < 1e-16) break;
        gn = Math.sqrt(gn);
        const dir = grad.map((g) => g / gn);
        // 回溯线搜索：投影到 [0,1] 后必须提升
        let improved = false;
        for (let bt = 0; bt < 12; bt += 1) {
          const cand = u.map((v, i) => clamp01(v + step * dir[i]));
          const ev = evalAt(cand);
          if (ev.value > value + 1e-12) {
            u = cand; value = ev.value; grad = ev.grad;
            step = Math.min(1, step * 1.5);
            improved = true;
            break;
          }
          step *= 0.5;
        }
        if (!improved) break;
      }
      if (value > bestVal) { bestVal = value; bestU = u; }
    }

    // 兜底：梯度法全失败则用锚点
    return bestU ?? this.params.map((p) => normalize(p, this.sampleList[anchorIdx]?.values[p.key] ?? p.default));
  }

  /** logNEI 的 incumbent：后验均值在已评估样本上的最大值（去噪最优点）。
   * 每个候选评分都会用到，propose() 里计算一次缓存。 */
  private computeNeiIncumbent(): number {
    let best = -Infinity;
    for (const s of this.sampleList) {
      const x = this.toModel(this.params.map((p) => normalize(p, s.values[p.key])));
      best = Math.max(best, this.surrogate.predict(x).mu);
    }
    return Number.isFinite(best) ? best : 0;
  }

  /** 冷启动采样：按配置方案产出第 initIndex 个点。
   *  全离散空间优先用「最大最小距离」填充：Halton/Sobol 先采 [0,1] 再量化，在离散
   *  小空间里会聚簇/撞点；按已选组合的汉明距离最远者挑，5 个样本就能铺满各 bit 取值。 */
  private initSample(): Record<string, number> {
    const idx = this.initIndex;
    this.initIndex += 1;
    const kind = this.config.initSampler || 'halton';
    const d = this.params.length;

    // 局部冷启动：用户给定优质起点时，前一部分冷启动点在 default 附近小半径内采样，
    // 避免把宝贵的冷启动预算撒到远离好区域的低分区（实测：好起点 539，全域冷启动仅 450）。
    const localFrac = this.config.initLocalFraction ?? 0;
    if (localFrac > 0) {
      const localCount = Math.ceil(this.effInitSamples * clamp(localFrac, 0, 1));
      if (idx <= localCount) {
        return this.localInitSample(idx, this.config.initLocalRadius ?? 0.25);
      }
    }

    // 全离散 → 最大最小汉明距离填充（仅当空间可枚举，避免连续维无意义）
    const allDiscrete = this.params.every((p) => p.kind === 'categorical');
    if (allDiscrete && this.enumerableSpaceSize() != null) {
      const spread = this.maximinDiscreteSample(idx, d);
      if (spread) return spread;
    }

    // 素数按列索引直接取会致病：低差异序列用第 k 个素数为基数时，基数越大前若干点越
    // 集中在 [0, 0.5)（如 vdc(idx, 23) 前 22 点全 < 0.5）。混合/连续空间里类别维常排在
    // 高列（如 lsu 7 维之后的 seq 在第 9 列=素数 23、dpl 在第 13 列=素数 41），冷启动阶段
    // 这些二值维恒被量化为 0、完全没翻过档，模型无法分辨它们（实机 60 轮 seq/dpl 全共线）。
    // 修复：类别维优先占用最小的素数（基 2/3/5…），保证逐点翻档、冷启动即覆盖 0/1；
    // 其余维度按原顺序取后续素数。
    const catDims: number[] = [];
    this.params.forEach((p, i) => { if ((p.kind ?? 'continuous') === 'categorical') catDims.push(i); });
    const catSet = new Set(catDims);
    const primeOrder: number[] = [...catDims, ...this.params.map((_, i) => i).filter((i) => !catSet.has(i))];
    const primeOf = new Array<number>(d);
    primeOrder.forEach((dim, rank) => { primeOf[dim] = PRIMES[rank % PRIMES.length]; });

    let unit: number[];
    if (kind === 'halton') {
      unit = this.params.map((_, i) => vdc(idx, primeOf[i]));
    } else if (kind === 'sobol') {
      unit = this.params.map((_, i) => (i >= SOBOL_DIRECTIONS.length ? vdc(idx, primeOf[i]) : sobolPoint(idx, i)));
    } else {
      // lhs / stratified：预生成整张采样矩阵后按行取
      if (!this.initPlan) this.initPlan = this.buildInitPlan(kind, d);
      unit = this.initPlan[(idx - 1) % this.initPlan.length] ?? new Array(d).fill(0.5);
    }

    const values: Record<string, number> = {};
    this.params.forEach((p, i) => {
      const { lo, hi } = effectiveRange(p);
      values[p.key] = quantize(p, lo + unit[i] * (hi - lo));
    });
    return values;
  }

  /** 全离散冷启动：从全部合法组合中挑「与已选样本最大最小汉明距离」最远的点。
   *  idx 为第几个冷启动样本（1 起）；第一个取离默认值最远的组合，之后逐步铺满。
   *  已评估样本（restore 恢复的场景）也纳入「已选」，避免与历史撞车。
   *  组合数超过 4096 时返回 null，退回序列采样。 */
  private maximinDiscreteSample(_idx: number, _d: number): Record<string, number> | null {
    // 仅对小空间启用（组合数 <= 1024）：每加一个冷启动点都要遍历全部组合×已选点，
    // 空间过大时退化为序列采样更划算。
    const combos = this.enumerateAllCombos(1024);
    if (!combos || combos.length === 0) return null;
    const keyOf = (norm: number[]) => norm.map((u, i) => {
      const p = this.params[i];
      const { lo, hi } = effectiveRange(p);
      return quantize(p, lo + u * (hi - lo));
    }).join(',');
    const keyedCombos = combos.map((c) => ({ norm: c, key: keyOf(c) }));
    const keyToNorm = new Map(keyedCombos.map((x) => [x.key, x.norm]));

    // 已选组合（历史样本 + 本批次此前冷启动点，只保留能在组合集中找到的）
    const chosen: number[][] = [];
    const pushChosen = (key: string) => { const n = keyToNorm.get(key); if (n) chosen.push(n); };
    for (const s of this.sampleList) pushChosen(this.params.map((p) => s.values[p.key]).join(','));
    for (const k of this.initChosen) pushChosen(k);
    const chosenKeySet = new Set(keyedCombos.filter((x) => chosen.some((n) => n === x.norm)).map((x) => x.key));
    for (const s of this.sampleList) chosenKeySet.add(this.params.map((p) => s.values[p.key]).join(','));
    for (const k of this.initChosen) chosenKeySet.add(k);

    const dist = (a: number[], b: number[]) => a.reduce((acc, x, i) => acc + (Math.abs(x - b[i]) > 1e-9 ? 1 : 0), 0);
    const defaultNorm = this.params.map((p) => normalize(p, p.default));
    let best: number[] | null = null;
    let bestKey = '';
    let bestScore = -Infinity;
    for (const { norm, key } of keyedCombos) {
      if (chosenKeySet.has(key)) continue;
      let score: number;
      if (chosen.length === 0) {
        score = dist(norm, defaultNorm); // 第一个：离默认值最远
      } else {
        let minD = Infinity;
        for (const other of chosen) minD = Math.min(minD, dist(norm, other));
        score = Number.isFinite(minD) ? minD : 0;
      }
      if (score > bestScore) { bestScore = score; best = norm; bestKey = key; }
    }
    if (!best) return null;
    this.initChosen.push(bestKey);
    const values: Record<string, number> = {};
    this.params.forEach((p, i) => {
      const { lo, hi } = effectiveRange(p);
      values[p.key] = quantize(p, lo + best![i] * (hi - lo));
    });
    return values;
  }

  /** 局部冷启动：围绕 default（优质起点）在小半径内采样。
   *
   *  - 连续/有序维：归一化空间 default ± radius 内随机（夹到 [0,1]），量化回档位；
   *  - 类别维：以 0.7 概率保持 default 档、0.3 概率随机翻到其它候选档，
   *    保证既集中在好区域、又能观测到类别开关的效应（否则全同档无法识别其贡献）。
   *  第 idx 个点用 idx 派生的小偏移，避免与 default 点完全重复。 */
  private localInitSample(idx: number, radius: number): Record<string, number> {
    const r = clamp(radius, 0, 1);
    const values: Record<string, number> = {};
    for (const p of this.params) {
      if (p.kind === 'categorical') {
        const cands = p.candidates && p.candidates.length > 0
          ? p.candidates
          : (() => { const { lo, hi } = effectiveRange(p); const out: number[] = []; for (let v = lo; v <= hi + 1e-9; v += (p.step || 1)) out.push(v); return out; })();
        if (cands.length <= 1) { values[p.key] = cands[0] ?? p.default; continue; }
        if (this.rng() < 0.7) {
          values[p.key] = p.default;
        } else {
          // 翻到「非 default」的随机候选档，避免与 default 同值
          const others = cands.filter((c) => c !== p.default);
          values[p.key] = others.length > 0 ? others[Math.floor(this.rng() * others.length)] : p.default;
        }
        continue;
      }
      const { lo, hi } = effectiveRange(p);
      const u0 = normalize(p, p.default);
      // 每维用 idx+1 派生不同偏移方向，低差异感更强
      const off = (this.rng() * 2 - 1) * r;
      const u = clamp(u0 + off, 0, 1);
      values[p.key] = quantize(p, lo + u * (hi - lo));
    }
    return values;
  }

  /** 生成 LHS / 分层随机采样矩阵（行=样本，列=维度），受 seed 控制可复现 */
  private buildInitPlan(kind: 'lhs' | 'stratified', d: number): number[][] {
    const n = Math.max(2, this.effInitSamples);
    const rows: number[][] = Array.from({ length: n }, () => new Array(d).fill(0));
    for (let i = 0; i < d; i += 1) {
      if (kind === 'lhs') {
        // 每维把 [0,1) 等分成 n 层，层内随机取点后随机打乱
        const strata = Array.from({ length: n }, (_, s) => (s + this.initRng()) / n);
        for (let k = strata.length - 1; k > 0; k -= 1) {
          const j = Math.floor(this.initRng() * (k + 1));
          [strata[k], strata[j]] = [strata[j], strata[k]];
        }
        for (let r = 0; r < n; r += 1) rows[r][i] = strata[r];
      } else {
        // 分层随机：每维独立随机选层，层内随机取点
        for (let r = 0; r < n; r += 1) {
          const s = Math.floor(this.initRng() * n);
          rows[r][i] = (s + this.initRng()) / n;
        }
      }
    }
    return rows;
  }
}
