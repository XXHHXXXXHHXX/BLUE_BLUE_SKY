/** NSGA-II 非支配排序 + 拥挤距离（纯计算，无依赖）
 *
 * 用于 HEBO 的 MACE 采集函数选点：MACE 输出多个目标（LCB / -logEI / -logPI），
 * 在候选池上做非支配排序取 Pareto 前沿，再按拥挤距离保留多样性。
 * 对齐 HEBO(开源/pymoo) 用 NSGA2 在多目标采集空间求前沿的做法。
 *
 * 全部按「最小化」约定：目标值越小越好。调用方负责把「越大越好」的目标取负。
 */

export interface Nsga2Result {
  /** 第一前沿（Pareto 最优）的下标，已按拥挤距离降序 */
  front: number[];
  /** 所有个体按前沿层级 + 拥挤距离排序后的下标（第 0 层在前） */
  ranked: number[];
  /** 每个下标的 Pareto 层级（0=第一前沿） */
  rank: number[];
  /** 每个下标的拥挤距离（边界为 +Infinity） */
  crowding: number[];
}

/** 判断 a 是否支配 b（最小化空间）：a 各维 ≤ b 且至少一维 < */
function dominates(a: number[], b: number[]): boolean {
  let le = true;
  let lt = false;
  for (let d = 0; d < a.length; d += 1) {
    if (a[d] > b[d] + 1e-12) { le = false; break; }
    if (a[d] < b[d] - 1e-12) lt = true;
  }
  return le && lt;
}

/** 非支配排序：返回每个个体的 Pareto 层级 */
function nonDominatedRank(points: number[][]): number[] {
  const n = points.length;
  const rank = new Array(n).fill(0);
  if (n === 0) return rank;
  const dominatesList: number[][] = Array.from({ length: n }, () => []);
  const dominatedCount = new Array(n).fill(0);
  const firstFront: number[] = [];

  for (let i = 0; i < n; i += 1) {
    for (let j = i + 1; j < n; j += 1) {
      if (dominates(points[i], points[j])) {
        dominatesList[i].push(j);
        dominatedCount[j] += 1;
      } else if (dominates(points[j], points[i])) {
        dominatesList[j].push(i);
        dominatedCount[i] += 1;
      }
    }
  }
  for (let i = 0; i < n; i += 1) if (dominatedCount[i] === 0) firstFront.push(i);

  let current = firstFront;
  let level = 0;
  while (current.length > 0) {
    for (const i of current) rank[i] = level;
    const next: number[] = [];
    for (const i of current) {
      for (const j of dominatesList[i]) {
        dominatedCount[j] -= 1;
        if (dominatedCount[j] === 0) next.push(j);
      }
    }
    current = next;
    level += 1;
  }
  return rank;
}

/** 计算一批个体（同一前沿）的拥挤距离 */
function crowdingDistance(points: number[][], members: number[]): Map<number, number> {
  const dist = new Map<number, number>();
  for (const i of members) dist.set(i, 0);
  if (members.length === 0) return dist;
  if (members.length <= 2) {
    for (const i of members) dist.set(i, Number.POSITIVE_INFINITY);
    return dist;
  }
  const dim = points[members[0]].length;
  for (let d = 0; d < dim; d += 1) {
    const sorted = members.slice().sort((a, b) => points[a][d] - points[b][d]);
    const lo = points[sorted[0]][d];
    const hi = points[sorted[sorted.length - 1]][d];
    const span = hi - lo || 1;
    // 边界个体拥挤距离设为无穷大，保证被保留
    dist.set(sorted[0], Number.POSITIVE_INFINITY);
    dist.set(sorted[sorted.length - 1], Number.POSITIVE_INFINITY);
    for (let k = 1; k < sorted.length - 1; k += 1) {
      const prev = dist.get(sorted[k]) ?? 0;
      if (prev === Number.POSITIVE_INFINITY) continue;
      dist.set(sorted[k], prev + (points[sorted[k + 1]][d] - points[sorted[k - 1]][d]) / span);
    }
  }
  return dist;
}

/** 对一批多目标点做 NSGA-II 排序（最小化空间）。
 *  points[i] 为第 i 个个体的目标向量；返回各前沿层级、拥挤距离与排序下标。 */
export function nsga2Sort(points: number[][]): Nsga2Result {
  const n = points.length;
  if (n === 0) return { front: [], ranked: [], rank: [], crowding: [] };
  const rank = nonDominatedRank(points);
  const maxRank = Math.max(...rank);
  const crowding = new Array(n).fill(0);

  // 按层级分组，分别算拥挤距离
  for (let level = 0; level <= maxRank; level += 1) {
    const members: number[] = [];
    for (let i = 0; i < n; i += 1) if (rank[i] === level) members.push(i);
    const cd = crowdingDistance(points, members);
    for (const i of members) crowding[i] = cd.get(i) ?? 0;
  }

  // 排序：先层级升序，再拥挤距离降序（Infinity 最前）
  const ranked = Array.from({ length: n }, (_, i) => i).sort((a, b) => {
    if (rank[a] !== rank[b]) return rank[a] - rank[b];
    const ca = crowding[a];
    const cb = crowding[b];
    if (ca === cb) return a - b;
    return cb - ca; // 拥挤距离大者靠前
  });
  const front = ranked.filter((i) => rank[i] === 0);
  return { front, ranked, rank, crowding };
}

/** 从候选点中按 NSGA-II 选出若干（取第一前沿、按拥挤距离多样化的前 k 个） */
export function nsga2Select(points: number[][], k: number): number[] {
  const res = nsga2Sort(points);
  return res.ranked.slice(0, Math.max(0, k));
}
