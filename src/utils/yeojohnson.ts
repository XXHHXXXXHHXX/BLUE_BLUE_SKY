/** Yeo-Johnson 幂变换（对齐 sklearn.preprocessing.power_transform(method='yeo-johnson')）
 *
 * HEBO 在拟合 GP 前把目标 y 做 Yeo-Johnson 变换，让近似高斯的先验更匹配、
 * 提升 GP 拟合质量（HEBO gpy 模型配置 warp=True）。这里实现单参数最大似然选择 λ：
 * 在一组 λ 上网格搜索 + 用 Shapiro 风格的偏度/峰度近似挑最“正态”的 λ。
 *
 * 变换定义（sklearn）：
 *   x >= 0:  λ≠0 → ((x+1)^λ − 1)/λ ；λ=0 → ln(x+1)
 *   x <  0:  λ≠2 → −((−x+1)^(2−λ) − 1)/(2−λ) ；λ=2 → −ln(−x+1)
 */

function yjForward(x: number, lambda: number): number {
  if (x >= 0) {
    if (Math.abs(lambda) < 1e-8) return Math.log(x + 1);
    return (Math.pow(x + 1, lambda) - 1) / lambda;
  }
  const xa = -x;
  if (Math.abs(lambda - 2) < 1e-8) return -Math.log(xa + 1);
  return -(Math.pow(xa + 1, 2 - lambda) - 1) / (2 - lambda);
}

/** 偏度（三阶标准矩） */
function skewness(v: number[]): number {
  const n = v.length;
  if (n < 3) return 0;
  const mean = v.reduce((a, b) => a + b, 0) / n;
  const m2 = v.reduce((a, b) => a + (b - mean) ** 2, 0) / n;
  const m3 = v.reduce((a, b) => a + (b - mean) ** 3, 0) / n;
  const sd = Math.sqrt(m2) || 1;
  return m3 / (sd ** 3);
}

/** 峰度（四阶标准矩 − 3） */
function kurtosis(v: number[]): number {
  const n = v.length;
  if (n < 4) return 0;
  const mean = v.reduce((a, b) => a + b, 0) / n;
  const m2 = v.reduce((a, b) => a + (b - mean) ** 2, 0) / n;
  const m4 = v.reduce((a, b) => a + (b - mean) ** 4, 0) / n;
  return m4 / ((m2 || 1) ** 2) - 3;
}

/** 返回 Yeo-Johnson 变换后的数组（λ 由网格搜索使偏度+峰度最接近 0 选出）。
 *  样本过少或变换失败时原样返回。 */
export function yeoJohnson(y: number[]): number[] {
  if (y.length < 4) return y.slice();
  const lambdas: number[] = [];
  for (let l = -1; l <= 2.0001; l += 0.1) lambdas.push(Math.round(l * 10) / 10);
  let bestLambda = 1;
  let bestScore = Infinity;
  for (const lam of lambdas) {
    const t = y.map((v) => yjForward(v, lam));
    let finite = true;
    for (const v of t) if (!Number.isFinite(v)) { finite = false; break; }
    if (!finite) continue;
    // 目标：偏度接近 0、超额峰度接近 0
    const sc = Math.abs(skewness(t)) + Math.abs(kurtosis(t)) * 0.5;
    if (sc < bestScore) { bestScore = sc; bestLambda = lam; }
  }
  const out = y.map((v) => yjForward(v, bestLambda));
  return out.every((v) => Number.isFinite(v)) ? out : y.slice();
}
