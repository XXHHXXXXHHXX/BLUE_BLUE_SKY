/** 合并分支工作目录时的 reports-index 合并规则（纯函数，便于单测）
 *
 * 场景：两个分支都分析过同名报告（或各自回灌过报告），合并目录时数据文件
 * 不能互相覆盖——重名的文件会被改名成 `X.csv.merged-abcd`。索引也必须
 * 跟着改名，否则目录里有这份文件，AI 却按索引看不到它（等于丢数据）。
 *
 * 规则：
 * - 重名文件按 renames 映射改名后入索引；
 * - 同一份报告（同 id）只保留一条（两边数据相同，硬链接本来就是一份）；
 * - 其余按最终文件名去重：后加入的不覆盖已有条目。
 */

export interface ReportIndexEntry {
  id?: string;
  csv?: string;
  [k: string]: unknown;
}

/** 合并两份索引；renames: 原文件名 → 合并后的新文件名 */
export function mergeReportIndexEntries(
  dstEntries: ReportIndexEntry[],
  srcEntries: ReportIndexEntry[],
  renames: Map<string, string> = new Map(),
): ReportIndexEntry[] {
  const byName = new Map<string, ReportIndexEntry>();
  const byId = new Set<string>();
  for (const e of dstEntries) {
    if (!e?.csv) continue;
    byName.set(String(e.csv), e);
    if (e.id) byId.add(String(e.id));
  }
  for (const e of srcEntries) {
    if (!e?.csv) continue;
    if (e.id && byId.has(String(e.id))) continue;
    const csv = renames.get(String(e.csv)) || String(e.csv);
    if (byName.has(csv)) continue;
    // 数据文件改名后，索引里的引用也要改（samples 与 json 同样按 stem 推导）
    const renamed: ReportIndexEntry = { ...e, csv };
    for (const key of ['samples', 'json'] as const) {
      const old = e[key];
      if (typeof old === 'string') {
        const target = renames.get(old);
        if (target) renamed[key] = target;
      }
    }
    byName.set(csv, renamed);
    if (e.id) byId.add(String(e.id));
  }
  return Array.from(byName.values());
}
