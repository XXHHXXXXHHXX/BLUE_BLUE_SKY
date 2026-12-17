/** 数据剖析（scipilot 理念的轻量实现）
 *
 * 拿到工作区里的 CSV 后，先看清楚「数据长什么样」再决定画什么图：
 * - 每列类型（数值/类别/时间/ID）
 * - 样本量、缺失率
 * - 数值列描述统计 + 偏度
 * - 类别列取值分布
 * - 数值列之间相关系数
 * - 选图建议与常见错误拦截（小样本画均值柱、双 Y 轴、饼图等）
 *
 * 这是给 AI 用的「先思考」工具，输出结构化事实供它判断。
 */
import fs from 'fs';
import path from 'path';
import { getWorkspaceRoot, resolveSafePath } from './fsTools';

export interface ColumnProfile {
  name: string;
  type: 'number' | 'category' | 'datetime' | 'id';
  nonNull: number;
  missing: number;
  missingRate: number;
  unique: number;
  // 数值列
  min?: number;
  max?: number;
  mean?: number;
  median?: number;
  std?: number;
  skew?: number;
  // 类别列
  topValues?: Array<{ value: string; count: number }>;
}

export interface DataProfile {
  file: string;
  rows: number;
  columns: number;
  profiles: ColumnProfile[];
  correlations?: Array<{ a: string; b: string; r: number }>;
  /** 内容完全相同的列（常见的重复采集列，画图时只保留一列） */
  duplicateColumns?: Array<{ keep: string; duplicates: string[] }>;
  /** 数值列两两之间的单峰/拐点特征，帮助选图与判断最优区间 */
  relationships?: Array<{ x: string; y: string; shape: 'linear' | 'peak' | 'valley' | 'flat'; bestX?: number; peakY?: number; r: number }>;
  suggestions: string[];
  warnings: string[];
}

/** 简易 CSV 解析（支持引号与转义） */
export function parseCsv(text: string): { headers: string[]; rows: string[][] } {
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
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field); field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length) { row.push(field); if (row.length > 1 || row[0] !== '') rows.push(row); }
  const headers = rows.shift() || [];
  return { headers: headers.map((h) => h.trim()), rows };
}

function isNumeric(v: string): boolean {
  if (v === '' || v === null) return false;
  return !isNaN(Number(v));
}

function median(arr: number[]): number {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function stdDev(arr: number[], mean: number): number {
  if (arr.length < 2) return 0;
  return Math.sqrt(arr.reduce((a, v) => a + (v - mean) ** 2, 0) / (arr.length - 1));
}

function skewness(arr: number[], mean: number, sd: number): number {
  if (arr.length < 3 || sd === 0) return 0;
  const n = arr.length;
  return (n / ((n - 1) * (n - 2))) * arr.reduce((a, v) => a + ((v - mean) / sd) ** 3, 0);
}

function pearson(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  if (n < 2) return 0;
  const ma = a.reduce((x, y) => x + y, 0) / n;
  const mb = b.reduce((x, y) => x + y, 0) / n;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] - ma;
    const y = b[i] - mb;
    num += x * y; da += x * x; db += y * y;
  }
  return da && db ? num / Math.sqrt(da * db) : 0;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2})?)?$/;

export function profileCsv(fileLabel: string, text: string): DataProfile {
  const { headers, rows } = parseCsv(text);
  const profiles: ColumnProfile[] = headers.map((name, ci) => {
    const raw = rows.map((r) => (r[ci] ?? '').trim());
    const nonNullVals = raw.filter((v) => v !== '');
    const numericVals = nonNullVals.filter(isNumeric).map(Number);
    const isDatetime = nonNullVals.length > 0 && nonNullVals.every((v) => DATE_RE.test(v));
    const uniqueSet = new Set(nonNullVals);

    // 数值列范围先单次遍历求出：大 CSV（十万行级）用 Math.min(...arr) 展开会撞参数个数上限
    let numMin = Infinity;
    let numMax = -Infinity;
    for (const v of numericVals) {
      if (v < numMin) numMin = v;
      if (v > numMax) numMax = v;
    }

    let type: ColumnProfile['type'] = 'category';
    if (isDatetime) type = 'datetime';
    else if (nonNullVals.length > 0 && numericVals.length === nonNullVals.length) {
      // 全数值：唯一值≈行数且为整数递增视为 id
      const allInt = numericVals.every((v) => Number.isInteger(v));
      const looksId = allInt && uniqueSet.size === nonNullVals.length && uniqueSet.size > 3
        && numMax - numMin === uniqueSet.size - 1;
      type = looksId ? 'id' : 'number';
    } else if (uniqueSet.size <= 2) type = 'category';

    const p: ColumnProfile = {
      name,
      type,
      nonNull: nonNullVals.length,
      missing: raw.length - nonNullVals.length,
      missingRate: raw.length ? +( (raw.length - nonNullVals.length) / raw.length * 100).toFixed(1) : 0,
      unique: uniqueSet.size,
    };

    if (type === 'number' && numericVals.length) {
      const mean = numericVals.reduce((a, b) => a + b, 0) / numericVals.length;
      const sd = stdDev(numericVals, mean);
      p.min = +numMin.toFixed(4);
      p.max = +numMax.toFixed(4);
      p.mean = +mean.toFixed(4);
      p.median = +median(numericVals).toFixed(4);
      p.std = +sd.toFixed(4);
      p.skew = +skewness(numericVals, mean, sd).toFixed(3);
    } else if (uniqueSet.size && uniqueSet.size <= 30) {
      const counts = new Map<string, number>();
      for (const v of nonNullVals) counts.set(v, (counts.get(v) || 0) + 1);
      p.topValues = [...counts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10)
        .map(([value, count]) => ({ value, count }));
    }
    return p;
  });

  // 相关性（数值列两两）
  const numericCols = profiles.filter((p) => p.type === 'number');
  let correlations: DataProfile['correlations'];
  if (numericCols.length >= 2) {
    correlations = [];
    for (let i = 0; i < numericCols.length; i++) {
      for (let j = i + 1; j < numericCols.length; j++) {
        const ai = headers.indexOf(numericCols[i].name);
        const bj = headers.indexOf(numericCols[j].name);
        const av: number[] = [];
        const bv: number[] = [];
        for (const r of rows) {
          const x = (r[ai] ?? '').trim();
          const y = (r[bj] ?? '').trim();
          if (isNumeric(x) && isNumeric(y)) { av.push(Number(x)); bv.push(Number(y)); }
        }
        correlations.push({ a: numericCols[i].name, b: numericCols[j].name, r: +pearson(av, bv).toFixed(3) });
      }
    }
    correlations.sort((a, b) => Math.abs(b.r) - Math.abs(a.r));
    correlations = correlations.slice(0, 12);
  }

  // 重复列：内容完全相同（数值也相同）的列只保留第一列
  const duplicateColumns: Array<{ keep: string; duplicates: string[] }> = [];
  const seenCols = new Map<string, string>();
  for (let ci = 0; ci < headers.length; ci++) {
    const signature = rows.map((r) => (r[ci] ?? '').trim()).join('');
    if (seenCols.has(signature)) {
      const keep = seenCols.get(signature)!;
      const entry = duplicateColumns.find((d) => d.keep === keep);
      if (entry) entry.duplicates.push(headers[ci]);
      else duplicateColumns.push({ keep, duplicates: [headers[ci]] });
    } else {
      seenCols.set(signature, headers[ci]);
    }
  }

  // 数值列两两关系：判断线性 / 单峰（有最优区间）/ 单谷 / 平坦
  const relationships: NonNullable<DataProfile['relationships']> = [];
  // 只保留 i<j 的组合（双向会重复）；跳过重复列
  const duplicateNames = new Set(duplicateColumns.flatMap((d) => d.duplicates));
  for (let i = 0; i < numericCols.length; i++) {
    for (let j = i + 1; j < numericCols.length; j++) {
      const xName = numericCols[i].name;
      const yName = numericCols[j].name;
      if (duplicateNames.has(xName) || duplicateNames.has(yName)) continue;
      const xi = headers.indexOf(xName);
      const yi = headers.indexOf(yName);
      const pairs: Array<[number, number]> = [];
      for (const r of rows) {
        const x = (r[xi] ?? '').trim();
        const y = (r[yi] ?? '').trim();
        if (isNumeric(x) && isNumeric(y)) pairs.push([Number(x), Number(y)]);
      }
      if (pairs.length < 5) continue;
      pairs.sort((a, b) => a[0] - b[0]);
      const rxy = pearson(pairs.map((p) => p[0]), pairs.map((p) => p[1]));
      // 按 x 分箱看 y 均值走向，识别单峰/单谷
      const buckets = new Map<number, number[]>();
      const uniqueX = [...new Set(pairs.map((p) => p[0]))];
      const span = uniqueX.length;
      for (const [x, y] of pairs) {
        const idx = span <= 8 ? uniqueX.indexOf(x) : Math.floor(((x - uniqueX[0]) / (uniqueX[span - 1] - uniqueX[0] || 1)) * 7);
        if (!buckets.has(idx)) buckets.set(idx, []);
        buckets.get(idx)!.push(y);
      }
      const means = [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([, ys]) => ys.reduce((a, b) => a + b, 0) / ys.length);
      let shape: 'linear' | 'peak' | 'valley' | 'flat' = 'linear';
      let bestX: number | undefined;
      let peakY: number | undefined;
      if (means.length >= 3) {
        const maxIdx = means.indexOf(Math.max(...means));
        const minIdx = means.indexOf(Math.min(...means));
        const range = Math.max(...means) - Math.min(...means);
        const avg = means.reduce((a, b) => a + b, 0) / means.length;
        if (range < Math.abs(avg) * 0.03) shape = 'flat';
        else if (maxIdx > 0 && maxIdx < means.length - 1 && Math.abs(rxy) < 0.85) {
          shape = 'peak';
          const key = [...buckets.keys()].sort((a, b) => a - b)[maxIdx];
          bestX = uniqueX[Math.min(uniqueX.length - 1, Math.max(0, Math.round((key / Math.max(1, buckets.size - 1)) * (uniqueX.length - 1))))] ?? undefined;
          peakY = +Math.max(...means).toFixed(4);
        } else if (minIdx > 0 && minIdx < means.length - 1 && Math.abs(rxy) < 0.85) {
          shape = 'valley';
        }
      }
      if (shape !== 'linear' || Math.abs(rxy) >= 0.5) {
        relationships.push({ x: xName, y: yName, shape, bestX, peakY, r: +rxy.toFixed(3) });
      }
    }
  }

  // 建议与警告
  const suggestions: string[] = [];
  const warnings: string[] = [];
  const n = rows.length;
  if (n < 5) warnings.push(`样本量很小（n=${n}），避免用均值柱状图掩盖分布，优先散点或逐点展示。`);
  if (n >= 8 && numericCols.length >= 1) suggestions.push('可用散点图或折线图展示数值关系与趋势。');
  if (profiles.some((p) => p.type === 'category' && (p.unique || 0) >= 2 && (p.unique || 0) <= 8)) {
    suggestions.push('存在少量类别的分组列，适合分组柱状图或分组箱线图对比。');
  }
  if ((correlations || []).some((c) => Math.abs(c.r) >= 0.6)) {
    suggestions.push('存在较强相关性的数值列对，适合散点图 + 拟合线展示。');
  }
  const skewed = numericCols.filter((p) => Math.abs(p.skew || 0) > 1);
  if (skewed.length) warnings.push(`列 ${skewed.map((p) => p.name).join('、')} 高度偏态，考虑对数轴或中位数。`);
  if (numericCols.length >= 3) warnings.push('避免双 Y 轴；维度太多时建议拆成多个子图。');
  if (duplicateColumns.length) {
    warnings.push(
      '存在内容完全相同的重复列：' +
        duplicateColumns.map((d) => `${d.keep} = ${d.duplicates.join('/')}`).join('；') +
        '。分析时只保留一列，避免重复计入。',
    );
  }
  const relSuggestions = new Set<string>();
  for (const rel of relationships.filter((x) => x.shape === 'peak' || x.shape === 'valley')) {
    const text =
      rel.shape === 'peak' && rel.bestX !== undefined
        ? `${rel.y} 随 ${rel.x} 呈单峰关系（约在 ${rel.x}=${rel.bestX} 附近见顶，峰值约 ${rel.peakY}），` +
          '适合散点图 + 分箱均值折线，并在结论里指出最优区间，不要简单说「正相关」。'
        : `${rel.y} 随 ${rel.x} 呈单谷关系，注意存在低谷区间。`;
    if (!relSuggestions.has(text)) {
      relSuggestions.add(text);
      suggestions.push(text);
    }
  }
  warnings.push('避免饼图表达连续分布；超过 8 类不建议用饼图。');

  return {
    file: fileLabel,
    rows: n,
    columns: headers.length,
    profiles,
    correlations,
    duplicateColumns: duplicateColumns.length ? duplicateColumns : undefined,
    relationships: relationships.length ? relationships : undefined,
    suggestions,
    warnings,
  };
}

/** 读取工作区里某个 CSV 文件并剖析 */
export function profileWorkspaceFile(relPath: string): DataProfile | { error: string } {
  const abs = resolveSafePath(relPath);
  if (!abs) return { error: '路径越界' };
  if (!fs.existsSync(abs)) return { error: `文件不存在: ${relPath}` };
  if (fs.statSync(abs).size > 8 * 1024 * 1024) return { error: '文件过大（>8MB）' };
  const text = fs.readFileSync(abs, 'utf-8');
  return profileCsv(relPath, text);
}

/** 列出工作区所有 CSV（递归子目录，最多 500 条），便于 AI 选择 */
export function listWorkspaceCsv(): string[] {
  const root = getWorkspaceRoot();
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 4 || out.length >= 500) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of entries) {
      if (out.length >= 500) return;
      const full = path.join(dir, d.name);
      if (d.isDirectory()) walk(full, depth + 1);
      else if (d.name.toLowerCase().endsWith('.csv')) {
        out.push(path.relative(root, full).replace(/\\/g, '/'));
      }
    }
  };
  walk(root, 0);
  return out.sort((a, b) => a.localeCompare(b));
}

