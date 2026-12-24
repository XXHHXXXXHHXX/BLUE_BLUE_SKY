/** 长表抽样步长（纯逻辑，便于单测）
 *
 * 报告采样点长表可能上千万行（真实最大 1000 万点、约 800MB），
 * 拼完整字符串会撑爆内存，也超出文件工具的读取上限。
 * 超过上限时按等间距抽样：保留整体形状，首行与末行尽量保留语义。
 */
export function sampleStride(totalRows: number, maxRows: number): number {
  if (!Number.isFinite(totalRows) || totalRows <= 0) return 1;
  if (!Number.isFinite(maxRows) || maxRows <= 1) return 1;
  if (totalRows <= maxRows) return 1;
  return Math.ceil(totalRows / maxRows);
}

/** 第 i 行（从 0 开始）是否保留 */
export function keepSampleRow(index: number, stride: number): boolean {
  if (stride <= 1) return true;
  return index % stride === 0;
}
