/** 参数编码层：把「无序离散」参数转成优化器可搜索的维度，并在建议后还原成原始档位。
 *
 * 无序离散有两种搜索形态，由参数上的 splitBits 决定（用户二选一）：
 * - splitBits=true：把 N 档拆成 ⌈log2(N)⌉ 个单 bit 维度（bit-field 手动拆列）。
 *   适合档位本身就是位标志组合、且各 bit 物理语义独立的场景。
 * - splitBits=false（默认）：整列作为 1 个类别维度，GP 用相等核建模。
 *   适合 00/01/10/11 这类「整体编码、按位无共享语义」的枚举（避免虚假的按位共性，
 *   也避免 4 态被拆成 2 个 2 态后落入保留/非法编码）。
 *
 * 有序/连续（默认 kind）原样保留，GP 内部归一化到 [0,1]，
 * suggest 时再量化回原始步长（见 bayesCore.quantize）。
 * 拆出的 bit 维度 key 形如 `${原始key}::b${i}`，还原时按下标拼回。
 */
import type { ParamSpec } from './bayesCore';

const BIT_SEP = '::b';

export interface ParamEncoding {
  /** 优化器实际搜索的展开参数空间 */
  expanded: ParamSpec[];
  /** 原始参数（用于 run.sh 位置参数、占位符、展示、落库） */
  original: ParamSpec[];
  /** 原始值 → 展开空间值 */
  encode(originalValues: Record<string, number>): Record<string, number>;
  /** 展开空间值 → 原始值（还原为可写入的整数档位） */
  decode(expandedValues: Record<string, number>): Record<string, number>;
  /** 判断展开 key 是否为某原始参数拆出的 bit 维度 */
  isBitKey(key: string): boolean;
}

interface CatGroup {
  /** 合法候选档位（升序去重） */
  cands: number[];
  /** 搜索形态：bits=拆单 bit；single=整列一个类别维度；none=单一取值无维度 */
  mode: 'bits' | 'single' | 'none';
  /** 拆出的 bit 数（mode='bits' 时） */
  bits: number;
  /** 拆出的 bit 维度 key（低位在前） */
  bitKeys: string[];
}

/** 参数可取的候选值：优先用自定义候选列表，否则按 min..max 步长生成 */
function candidatesOfSpec(p: ParamSpec): number[] {
  if (p.candidates && p.candidates.length > 0) {
    return Array.from(new Set(p.candidates.map((v) => Number(v)).filter((v) => Number.isFinite(v))))
      .sort((a, b) => a - b);
  }
  const out: number[] = [];
  const step = p.step > 0 ? p.step : 1;
  for (let v = p.min; v <= p.max + 1e-9; v += step) {
    out.push(Math.round(v * 1e6) / 1e6);
  }
  return out;
}

function bitAt(index: number, i: number): number {
  return Math.floor(index / 2 ** i) % 2;
}

/** 原始值 → 最近候选下标 */
function indexOfValue(cands: number[], raw: number): number {
  const exact = cands.indexOf(raw);
  if (exact >= 0) return exact;
  let best = 0;
  let bestDist = Infinity;
  cands.forEach((c, i) => {
    const d = Math.abs(c - raw);
    if (d < bestDist) { bestDist = d; best = i; }
  });
  return best;
}

/** 构造参数编码方案 */
export function buildParamEncoding(params: ParamSpec[]): ParamEncoding {
  const expanded: ParamSpec[] = [];
  const groups = new Map<string, CatGroup>();
  const bitKeys = new Set<string>();

  for (const p of params) {
    if (p.kind === 'categorical') {
      const cands = candidatesOfSpec(p);
      if (cands.length <= 1) {
        // 单一取值：常量，不产生搜索维度
        groups.set(p.key, { cands, mode: 'none', bits: 0, bitKeys: [] });
        continue;
      }
      const idx0 = Math.max(0, indexOfValue(cands, p.default));

      if (p.splitBits) {
        const bits = Math.ceil(Math.log2(cands.length));
        const keys: string[] = [];
        for (let i = 0; i < bits; i += 1) {
          const key = `${p.key}${BIT_SEP}${i}`;
          keys.push(key);
          bitKeys.add(key);
          expanded.push({
            key,
            label: `${p.label}.b${i}`,
            group: p.group,
            min: 0,
            max: 1,
            step: 1,
            default: bitAt(idx0, i),
            // 单 bit 视为有序 0/1：GP 在 [0,1] 上的 Matérn 与二值相等核结构一致
            kind: 'ordinal',
          });
        }
        groups.set(p.key, { cands, mode: 'bits', bits, bitKeys: keys });
      } else {
        // 不拆：整列作为 1 个类别维度，取值 0..N-1，GP 用相等核
        expanded.push({
          key: p.key,
          label: p.label,
          group: p.group,
          min: 0,
          max: cands.length - 1,
          step: 1,
          default: idx0,
          candidates: cands.map((_, i) => i),
          kind: 'categorical',
        });
        groups.set(p.key, { cands, mode: 'single', bits: 0, bitKeys: [] });
      }
    } else {
      // 有序 / 连续：原样保留（GP 内部归一化到 [0,1]），统一按 ordinal 处理
      expanded.push({ ...p, kind: 'ordinal' });
    }
  }

  const encode = (originalValues: Record<string, number>): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const p of params) {
      const g = groups.get(p.key);
      if (p.kind === 'categorical' && g) {
        if (g.mode === 'none') continue;
        const idx = indexOfValue(g.cands, Number(originalValues[p.key]));
        if (g.mode === 'single') {
          out[p.key] = idx;
          continue;
        }
        for (let i = 0; i < g.bits; i += 1) {
          out[`${p.key}${BIT_SEP}${i}`] = bitAt(idx, i);
        }
        continue;
      }
      out[p.key] = Number(originalValues[p.key]);
    }
    return out;
  };

  const decode = (expandedValues: Record<string, number>): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const p of params) {
      const g = groups.get(p.key);
      if (p.kind === 'categorical' && g) {
        if (g.mode === 'none') {
          out[p.key] = g.cands[0] ?? p.default;
          continue;
        }
        let idx: number;
        if (g.mode === 'single') {
          idx = Math.round(Number(expandedValues[p.key]) || 0);
        } else {
          idx = 0;
          for (let i = 0; i < g.bits; i += 1) {
            const bit = Number(expandedValues[`${p.key}${BIT_SEP}${i}`]) >= 0.5 ? 1 : 0;
            idx += bit * 2 ** i;
          }
        }
        // 越界（候选数非 2 的幂 / 非法索引）时夹到合法范围，保证可写入
        if (!Number.isFinite(idx) || idx < 0) idx = 0;
        if (idx >= g.cands.length) idx = g.cands.length - 1;
        out[p.key] = g.cands[idx];
        continue;
      }
      // 有序/连续：展开值已是量化后的原始取值，直接透传
      out[p.key] = Number(expandedValues[p.key]);
    }
    return out;
  };

  return {
    expanded,
    original: params,
    encode,
    decode,
    isBitKey: (key: string) => bitKeys.has(key),
  };
}
