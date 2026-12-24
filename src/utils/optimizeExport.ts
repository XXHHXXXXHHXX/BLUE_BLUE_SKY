/** 自动寻优任务结果导出
 *
 * 导出 CSV：第一行是参数名 + 分数列名，之后每行是一组已实测的参数值与真实分数。
 * - 贝叶斯/因子挖掘：参数取 job.config.optimization|factorMining.params，分数取 result.score
 * - 多目标寻优：没有单一分数，分数列取各目标项（result.objectiveValues）的真实值
 */
import type { Job } from '../stores/testJobStore';

function csvCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

interface ExportSpec {
  /** 参数列：key → 显示名 */
  params: Array<{ key: string; label: string }>;
  /** 分数列：显示名 + 取值函数 */
  scores: Array<{ label: string; value: (r: Job['results'][number]) => number | undefined }>;
}

function buildSpec(job: Job): ExportSpec | null {
  const kind = job.config.kind;
  if (kind === 'optimization') {
    const opt = job.config.optimization;
    if (!opt) return null;
    const params = opt.params.map((p) => ({ key: p.key, label: p.label || p.key }));
    if (opt.algorithm === 'multi') {
      const terms = opt.multi?.terms ?? [];
      return {
        params,
        // 多目标：每个目标项一列，取真实观测值
        scores: terms.map((t) => ({
          label: t.label || t.key,
          value: (r) => r.objectiveValues?.[t.key],
        })),
      };
    }
    return { params, scores: [{ label: '分数', value: (r) => r.score }] };
  }
  if (kind === 'factor-mining') {
    const fm = job.config.factorMining;
    if (!fm) return null;
    return {
      params: fm.params.map((p) => ({ key: p.key, label: p.label || p.key })),
      scores: [{ label: '分数', value: (r) => r.score }],
    };
  }
  return null;
}

/** 生成导出 CSV 文本；无可用参数定义时返回 null */
export function buildOptimizeExportCsv(job: Job): string | null {
  const spec = buildSpec(job);
  if (!spec) return null;
  const rows = job.results
    .filter((r) => r.status === 'success')
    .slice()
    .sort((a, b) => a.iteration - b.iteration);

  const header = [...spec.params.map((p) => p.label), ...spec.scores.map((s) => s.label)];
  const lines = [header.map(csvCell).join(',')];
  for (const r of rows) {
    const cells: unknown[] = [
      ...spec.params.map((p) => r.iterationValues?.[p.key] ?? ''),
      ...spec.scores.map((s) => s.value(r) ?? ''),
    ];
    lines.push(cells.map(csvCell).join(','));
  }
  return lines.join('\n');
}

/** 导出文件名：任务名（去掉非法字符）+ 日期 */
export function buildOptimizeExportFilename(job: Job): string {
  const safe = (job.name || 'optimize').replace(/[\\/:*?"<>|]/g, '_').slice(0, 80);
  const date = new Date().toISOString().slice(0, 10);
  return `${safe}-${date}.csv`;
}
