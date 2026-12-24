/** 流水线结果按阶段分组（纯函数，便于单测）
 *
 * 流水线每个阶段都会从 iteration=1 重新编号，因此 iteration 不是全局唯一的：
 * 把多阶段结果混成一份报告会把「阶段 A 第 1 轮」和「阶段 B 第 1 轮」画成相邻点，
 * 采样点文件名（只带 iteration）也会互相覆盖。落报告时必须按 stageId 分组。
 *
 * 规则：
 * - 非流水线任务（没有阶段）全部归入同一个空 group；
 * - 保持结果原顺序（Map 插入顺序 = 首次出现的顺序）；
 * - stageId 缺失时归入空 key（旧数据兼容）。
 */

export function groupResultsByStage<T extends { stageId?: string }>(
  results: T[],
  isPipeline: boolean,
): Array<{ stageId: string; results: T[] }> {
  const groups = new Map<string, T[]>();
  for (const r of results) {
    const key = isPipeline ? String(r.stageId ?? '') : '';
    const list = groups.get(key);
    if (list) list.push(r);
    else groups.set(key, [r]);
  }
  return Array.from(groups, ([stageId, list]) => ({ stageId, results: list }));
}
