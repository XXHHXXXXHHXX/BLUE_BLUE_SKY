/** 分组效应分析（纯函数，便于单测）
 *
 * 数据分析里最高频的一步：给定数值目标列（如 score / 吞吐），想知道「哪个参数/分组列
 * 真正决定它」。Agent 过去每次都手写 python 脚本按列分组求均值/极差/η²，既慢又容易写错。
 *
 * 这里一次性算清：对每个「分组列」（类别 / id / 低基数数值），
 *  - 每组的目标均值、标准差、样本数、极差
 *  - between-group 方差占比 η²（= 组间平方和 / 总平方和，0~1，越大说明该列解释了越多目标方差）
 *  - 组内平均标准差（噪声估计）与组间离散程度对比
 * 并按 η² 从大到小排序，直接回答「哪个列影响最大」。
 */
/** 轻量 CSV 解析（与 dataProfile.parseCsv 语义一致，支持引号转义）
 *
 * 这里不直接 import dataProfile：Node 的 type-strip 测试运行要求运行时 import 带扩展名，
 * 而 Next 构建要求不带；内联一份小解析器让本模块零运行时依赖、可被单测直接加载。
 */
function parseCsvBasic(text: string): { headers: string[]; rows: string[][] } {
  const rows: string[][] = [];
  let field = '';
  let row: string[] = [];
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else field += ch;
  }
  if (field !== '' || row.length) { row.push(field); if (row.length > 1 || row[0] !== '') rows.push(row); }
  const headers = (rows.shift() || []).map((h) => h.trim());
  return { headers, rows };
}

export interface GroupLevel {
  value: string;
  count: number;
  mean: number;
  std: number;
  min: number;
  max: number;
}

export interface GroupAnalysis {
  /** 分组列名 */
  groupBy: string;
  /** η²：组间平方和 / 总平方和，0~1，越大目标方差被该列解释得越多 */
  etaSquared: number;
  /** 组内平均标准差（越小说明同组越稳定、差异越可能是真效应） */
  withinStd: number;
  /** 各组目标均值的极差（max(mean) - min(mean)） */
  meanRange: number;
  levels: GroupLevel[];
  /** 解释：这个分组列看起来是否真的影响目标 */
  verdict: 'strong' | 'weak' | 'none';
}

export interface GroupStatsResult {
  file: string;
  target: string;
  rows: number;
  /** 按 η² 降序 */
  groups: GroupAnalysis[];
  note: string;
}

const isNumeric = (v: string) => v !== '' && v !== null && !isNaN(Number(v));

function meanStd(xs: number[]): { mean: number; std: number } {
  if (!xs.length) return { mean: 0, std: 0 };
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  if (xs.length < 2) return { mean, std: 0 };
  const v = xs.reduce((a, x) => a + (x - mean) ** 2, 0) / (xs.length - 1);
  return { mean, std: Math.sqrt(v) };
}

/** 判断某列适合做分组：类别 / id / 低基数整数数值（唯一值 ≤ maxLevels） */
export function isGroupable(values: string[], maxLevels = 20): boolean {
  const nonNull = values.map((v) => v.trim()).filter((v) => v !== '');
  if (!nonNull.length) return false;
  const uniq = new Set(nonNull);
  // 分组列必须有 2 个以上取值；且取值数不宜太多（否则每组样本太少、η² 虚高）
  if (uniq.size < 2 || uniq.size > maxLevels) return false;
  // 数值列若几乎每行唯一，是连续量而非分组，排除
  if (uniq.size > nonNull.length * 0.5) return false;
  return true;
}

/** 对单列做分组分析：按 groupBy 分组，统计 target 的分布与 η² */
export function analyzeOneGroup(
  groupValues: string[],
  targetValues: number[],
): Omit<GroupAnalysis, 'groupBy'> {
  const buckets = new Map<string, number[]>();
  for (let i = 0; i < groupValues.length; i++) {
    const t = targetValues[i];
    if (!Number.isFinite(t)) continue;
    const g = groupValues[i].trim();
    if (g === '') continue;
    if (!buckets.has(g)) buckets.set(g, []);
    buckets.get(g)!.push(t);
  }
  const all = [...buckets.values()].flat();
  if (all.length < 2 || buckets.size < 2) {
    return { etaSquared: 0, withinStd: 0, meanRange: 0, levels: [], verdict: 'none' };
  }
  const grandMean = all.reduce((a, b) => a + b, 0) / all.length;
  // 总平方和
  const ssTotal = all.reduce((a, x) => a + (x - grandMean) ** 2, 0);
  let ssBetween = 0;
  let withinStdSum = 0;
  const levels: GroupLevel[] = [];
  for (const [value, xs] of buckets) {
    const { mean, std } = meanStd(xs);
    ssBetween += xs.length * (mean - grandMean) ** 2;
    withinStdSum += std;
    levels.push({
      value,
      count: xs.length,
      mean: +mean.toFixed(4),
      std: +std.toFixed(4),
      min: +Math.min(...xs).toFixed(4),
      max: +Math.max(...xs).toFixed(4),
    });
  }
  levels.sort((a, b) => {
    // 数值型分组按数字排，其余按均值降序
    if (isNumeric(a.value) && isNumeric(b.value)) return Number(a.value) - Number(b.value);
    return b.mean - a.mean;
  });
  const etaSquared = ssTotal > 0 ? ssBetween / ssTotal : 0;
  const withinStd = withinStdSum / buckets.size;
  const means = levels.map((l) => l.mean);
  const meanRange = Math.max(...means) - Math.min(...means);
  // strong：解释了 ≥ 50% 方差；weak：5%~50%；none：<5%
  const verdict: GroupAnalysis['verdict'] =
    etaSquared >= 0.5 ? 'strong' : etaSquared >= 0.05 ? 'weak' : 'none';
  return {
    etaSquared: +etaSquared.toFixed(4),
    withinStd: +withinStd.toFixed(4),
    meanRange: +meanRange.toFixed(4),
    levels,
    verdict,
  };
}

/** 对一组行做「每个可分组列 vs 目标」的 η² 分析，按 η² 降序并截断 */
function computeGroups(
  headers: string[],
  rows: string[][],
  targetIdx: number,
  maxLevels: number,
  maxGroupColumns: number,
  skipCols: Set<number>,
): GroupAnalysis[] {
  const targetValues = rows.map((r) => Number((r[targetIdx] ?? '').trim()));
  const groups: GroupAnalysis[] = [];
  for (let ci = 0; ci < headers.length; ci++) {
    if (ci === targetIdx || skipCols.has(ci)) continue;
    const name = headers[ci];
    const colValues = rows.map((r) => (r[ci] ?? '').trim());
    if (!isGroupable(colValues, maxLevels)) continue;
    const stats = analyzeOneGroup(colValues, targetValues);
    if (stats.levels.length === 0) continue;
    groups.push({ groupBy: name, ...stats });
  }
  groups.sort((a, b) => b.etaSquared - a.etaSquared);
  return groups.slice(0, maxGroupColumns);
}

/** 读 CSV 文本，对 target 列与全部可分组列做分组效应分析，按 η² 排序 */
export function analyzeGroupEffects(
  fileLabel: string,
  text: string,
  target: string,
  options: { maxLevels?: number; maxGroupColumns?: number } = {},
): GroupStatsResult | { error: string } {
  const { headers, rows } = parseCsvBasic(text);
  const targetIdx = headers.indexOf(target);
  if (targetIdx === -1) {
    return { error: `找不到目标列 "${target}"，可选列：${headers.join(', ')}` };
  }
  const maxLevels = options.maxLevels ?? 20;
  const maxGroupColumns = options.maxGroupColumns ?? 8;
  const groups = computeGroups(headers, rows, targetIdx, maxLevels, maxGroupColumns, new Set());

  if (!groups.length) {
    return { error: `没有找到适合分组的列（唯一取值需在 2~${maxLevels} 之间）` };
  }

  const top = groups[0];
  const note =
    `按 η²（目标方差被分组列解释的比例）从大到小：` +
    groups.map((g) => `${g.groupBy}=${(g.etaSquared * 100).toFixed(1)}%`).join('，') +
    `。` +
    (top && top.verdict === 'strong'
      ? `「${top.groupBy}」是主要影响因素（η²=${top.etaSquared}）；其余列 η² 很小的基本可忽略。`
      : `没有单一列解释了大部分方差（最高 ${top?.groupBy}=${top?.etaSquared}），可能多因素共同作用或目标主要由噪声/未记录变量决定。`);

  return { file: fileLabel, target, rows: rows.length, groups, note };
}

/** 某个块内，其余分组列的效应 */
export interface BlockEffect {
  /** 块分组列（如 number） */
  blockBy: string;
  /** 块取值 */
  blockValue: string;
  count: number;
  /** 块内目标均值 */
  targetMean: number;
  /** 块内目标标准差（判断这个块本身波动是否大） */
  targetStd: number;
  /** 块内各分组列按 η² 降序 */
  groups: GroupAnalysis[];
  note: string;
}

export interface BlockStatsResult {
  file: string;
  target: string;
  blockBy: string;
  /** 按块内最大 η² 降序（最可能藏效应的块排前面） */
  blocks: BlockEffect[];
  note: string;
}

/** 块内效应分析：先按 blockBy 切块，再在每个块内重算其余列对 target 的 η²
 *
 * 动机：当某个主导列（如 number/工况）吃掉了总方差（η²≈1）时，其余参数的真实效应
 * 会被总体均值淹没——总体 η² 全是 0，但在某些块内部某参数可能强影响目标。
 * 这正是「参数是否有效」类问题里最容易漏掉的局部效应（辛普森悖论式）。
 */
export function analyzeGroupEffectsWithinBlocks(
  fileLabel: string,
  text: string,
  target: string,
  blockBy: string,
  options: { maxLevels?: number; maxGroupColumns?: number; maxBlockLevels?: number } = {},
): BlockStatsResult | { error: string } {
  const { headers, rows } = parseCsvBasic(text);
  const targetIdx = headers.indexOf(target);
  const blockIdx = headers.indexOf(blockBy);
  if (targetIdx === -1) return { error: `找不到目标列 "${target}"，可选列：${headers.join(', ')}` };
  if (blockIdx === -1) return { error: `找不到块分组列 "${blockBy}"，可选列：${headers.join(', ')}` };
  const maxLevels = options.maxLevels ?? 20;
  const maxGroupColumns = options.maxGroupColumns ?? 8;
  const maxBlockLevels = options.maxBlockLevels ?? 30;

  const blockValues = rows.map((r) => (r[blockIdx] ?? '').trim());
  const uniq = new Set(blockValues.filter((v) => v !== ''));
  if (uniq.size < 2) return { error: `块分组列 "${blockBy}" 只有 1 个取值，无法切块` };
  if (uniq.size > maxBlockLevels) {
    return { error: `块分组列 "${blockBy}" 取值过多（${uniq.size} > ${maxBlockLevels}），不适合切块` };
  }

  const buckets = new Map<string, string[][]>();
  for (let i = 0; i < rows.length; i++) {
    const v = blockValues[i];
    if (v === '') continue;
    if (!buckets.has(v)) buckets.set(v, []);
    buckets.get(v)!.push(rows[i]);
  }

  const skip = new Set([blockIdx]);
  const blocks: BlockEffect[] = [];
  for (const [blockValue, blockRows] of buckets) {
    const ts = blockRows.map((r) => Number((r[targetIdx] ?? '').trim())).filter(Number.isFinite);
    const { mean, std } = meanStd(ts);
    const groups = computeGroups(headers, blockRows, targetIdx, maxLevels, maxGroupColumns, skip);
    // 只给最强的那个分组列保留 levels 明细，其余列只留 η²/verdict，避免载荷过大（10 块×多列×多档会爆）
    for (let i = 1; i < groups.length; i++) groups[i] = { ...groups[i], levels: [] };
    const top = groups[0];
    const note = top
      ? top.verdict === 'strong'
        ? `块内「${top.groupBy}」强烈影响目标（η²=${top.etaSquared}，组间均值跨度 ${top.meanRange}）`
        : `块内有小幅效应「${top.groupBy}」（η²=${top.etaSquared}）`
      : '块内没有可分组列或样本不足';
    blocks.push({
      blockBy,
      blockValue,
      count: blockRows.length,
      targetMean: +mean.toFixed(4),
      targetStd: +std.toFixed(4),
      groups,
      note,
    });
  }

  // 块内最大 η² 降序：最可能藏真实效应的块排前面
  blocks.sort((a, b) => (b.groups[0]?.etaSquared ?? 0) - (a.groups[0]?.etaSquared ?? 0));
  // 但数值型 block 取值仍按原顺序展示更直观，这里保留效应排序并在 note 里点名
  const flagged = blocks.filter((b) => b.groups[0]?.verdict === 'strong');
  const note = flagged.length
    ? `在 ${blocks.length} 个「${blockBy}」块中，有 ${flagged.length} 个块内存在强效应：` +
      flagged
        .map((b) => `${blockBy}=${b.blockValue} 处「${b.groups[0].groupBy}」η²=${b.groups[0].etaSquared}`)
        .join('；') +
      `。说明这些参数并非全局有效，只是在特定工况下才起作用（总体均值会掩盖它）。`
    : `所有「${blockBy}」块内都没有强效应（最高 η²=${blocks[0]?.groups[0]?.etaSquared ?? 0}），参数可能是真无效。`;

  return { file: fileLabel, target, blockBy, blocks, note };
}
