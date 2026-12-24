/** 报告写入工作目录时的文件名分配（纯函数，便于单测）
 *
 * 背景：文件名由报告名推导，同名报告（例如「分析补充实验」重复命名）会算出
 * 同一个 `<name>.csv`，后写入的把先写入的数据覆盖掉，索引又按文件名去重，
 * 最终目录里少了一份数据但没人报错。
 *
 * 规则：
 * - 同一份报告（同 id）重写时沿用原文件名（覆盖自己）；
 * - 文件名已被**其他**报告占用时，追加报告 id 后缀区分；
 * - 本批次内也要互相避让。
 */

export interface ReportFileEntry {
  id?: string;
  csv?: string;
}

/** 文件名安全化（与写入侧一致） */
export function safeReportName(name: string): string {
  return (name || 'report').replace(/[\\/:*?"<>|]/g, '_').slice(0, 80);
}

/** 为一份报告分配互不冲突的文件名主干（不含扩展名） */
export function assignReportFileStem(
  report: { id: string; name: string },
  existing: ReportFileEntry[],
  taken: Set<string>,
): string {
  const base = safeReportName(report.name);
  const owner = new Map<string, string>();
  for (const e of existing) if (e.csv) owner.set(e.csv, String(e.id || ''));
  const conflict = (csvName: string) => {
    const holder = owner.get(csvName);
    if (holder && holder !== report.id) return true;
    return taken.has(csvName) && holder !== report.id;
  };
  let stem = base;
  if (conflict(`${stem}.csv`)) {
    const suffix = String(report.id).replace(/[^A-Za-z0-9_-]/g, '').slice(-8);
    stem = `${base} (${suffix})`;
    let n = 2;
    while (conflict(`${stem}.csv`)) stem = `${base} (${suffix}-${n++})`;
  }
  return stem;
}
