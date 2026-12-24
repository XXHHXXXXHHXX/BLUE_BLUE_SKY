/** 复用历史任务环境时的「只改一部分」合并逻辑（纯函数，便于单测）
 *
 * 提示词向 AI 承诺的是「iterationParams/monitorCommands 只描述要改的部分」，
 * 所以不能整组替换：没提到的参数/监控命令要沿用源任务，提到的按名字覆盖。
 * 整组替换会让 AI 只写一个参数时把其余参数静默丢掉，跑出来的实验与预期不符。
 */

interface Named {
  name?: string;
}

/** 按 name 合并：源任务里未提及的保持原样，提及的用新定义（保持源顺序，新项追加）
 *
 * 新定义里缺省的字段沿用源任务同名的值（例如只改 end，不想丢掉 start/step）。
 */
export function mergeByName<T extends Named, U extends Named>(
  source: T[] | undefined,
  patch: U[] | undefined,
): Array<T | U> | undefined {
  if (!Array.isArray(patch) || patch.length === 0) return source;
  const src = Array.isArray(source) ? source : [];
  const patchByName = new Map<string, U>();
  for (const item of patch) {
    const name = String(item?.name ?? '').trim();
    if (name) patchByName.set(name, item);
  }
  const out: Array<T | U> = [];
  const used = new Set<string>();
  for (const item of src) {
    const name = String(item?.name ?? '').trim();
    const replacement = patchByName.get(name);
    if (replacement) {
      // 新定义优先；未给出的字段回落到源任务（只改一个字段时不至于把其余字段清空）
      out.push({ ...item, ...stripEmpty(replacement) } as T | U);
      used.add(name);
    } else {
      out.push(item);
    }
  }
  for (const item of patch) {
    const name = String(item?.name ?? '').trim();
    if (!name || used.has(name)) continue;
    // 源任务里没有这个参数的 id，保留 AI 给的定义（createTestJob 不要求参数 id 唯一）
    out.push(item);
  }
  return out;
}

interface ParamLike extends Named {
  start?: number;
  end?: number;
  step?: number;
}

/** 补齐迭代参数的缺省数值字段（合并完成后调用）
 *
 * AI 没给 start/end/step 时要落到旧默认值（0/0/1），
 * 而不是把 undefined 带进 jobRunner（那里直接做算术，会得到 NaN）。
 */
export function fillParamDefaults<T extends ParamLike>(params: T[] | undefined): T[] | undefined {
  if (!Array.isArray(params)) return params;
  return params.map((p) => ({
    ...p,
    start: typeof p.start === 'number' && Number.isFinite(p.start) ? p.start : 0,
    end: typeof p.end === 'number' && Number.isFinite(p.end) ? p.end : 0,
    step: typeof p.step === 'number' && Number.isFinite(p.step) && p.step > 0 ? p.step : 1,
  }));
}

/** 去掉值为 undefined 的键，避免覆盖源任务的已有字段 */
function stripEmpty<T extends Named>(item: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(item as Record<string, unknown>)) {
    if (value !== undefined) out[key] = value;
  }
  return out as Partial<T>;
}
