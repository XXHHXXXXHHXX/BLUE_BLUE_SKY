'use client';

/** 分析会话内的画布工具执行器
 *
 * 与全局画布（executeCanvasAction → aiCanvasStore）不同：这里不写全局 store，
 * 而是把每次渲染结果累积成本节点自己的 canvas 块数组，随节点一起存进分析树。
 * 图表简单模式的 option 生成逻辑复用全局执行器，保证渲染一致。
 */
import { executeCanvasAction, normalizeFormula, isCanvasTool } from '../../utils/aiCanvasActions';
import { useAiCanvasStore, type CanvasBlock } from '../../stores/aiCanvasStore';
import type { AnalysisCanvasBlock } from '../../types/analysisTree';

/** 把全局执行器产生的块「借」出来再清掉，避免污染全局画布
 *
 * 注意 renderAnalysisResult 一次会产出多个块，因此返回 blocks 数组，
 * 调用方逐个合并（只取单块会丢掉后面的图表/表格）。
 */
export function applyCanvasTool(
  toolName: string,
  args: Record<string, unknown>,
): { ok: boolean; blocks?: AnalysisCanvasBlock[]; message?: string } {
  if (!isCanvasTool(toolName)) return { ok: false, message: '非画布工具' };

  const store = useAiCanvasStore.getState();
  // 快照整个块数组 + localStorage：执行后原样还原，避免污染全局画布与持久化
  const snapshot = store.blocks;
  let lsSnapshot: string | null = null;
  try {
    lsSnapshot = typeof window !== 'undefined' ? window.localStorage.getItem('blue_sky_ai_canvas_v1') : null;
  } catch {
    lsSnapshot = null;
  }
  const result = executeCanvasAction(toolName, args);
  const after = useAiCanvasStore.getState().blocks;
  const beforeRevision = new Map(store.blocks.map((b) => [b.id, b.revision]));
  // 新增的块 + 本次被更新的块（renderAnalysisResult 会一次新增多个块）
  const blocks = after
    .filter((b) => beforeRevision.get(b.id) !== b.revision)
    .map(toAnalysisBlock);

  // 还原全局画布到执行前（内存 + localStorage）
  useAiCanvasStore.setState({ blocks: snapshot });
  try {
    if (typeof window !== 'undefined') {
      if (lsSnapshot === null) window.localStorage.removeItem('blue_sky_ai_canvas_v1');
      else window.localStorage.setItem('blue_sky_ai_canvas_v1', lsSnapshot);
    }
  } catch {
    /* 忽略 */
  }

  if (!result.ok || blocks.length === 0) return { ok: result.ok, message: result.message };
  return { ok: true, blocks };
}

function toAnalysisBlock(b: CanvasBlock): AnalysisCanvasBlock {
  return {
    id: b.id,
    type: b.type,
    title: b.title,
    description: b.description,
    echartsOption: b.echartsOption,
    chartHeight: b.chartHeight,
    metrics: b.metrics,
    columns: b.columns,
    rows: b.rows,
    formula: b.formula ? normalizeFormula(b.formula) : undefined,
    items: b.items,
    content: b.content,
    revision: b.revision,
    createdAt: b.createdAt,
  };
}

/** 同一 id 覆盖更新，否则追加 */
export function mergeBlock(list: AnalysisCanvasBlock[], block: AnalysisCanvasBlock): AnalysisCanvasBlock[] {
  const idx = list.findIndex((b) => b.id === block.id);
  if (idx >= 0) {
    const next = [...list];
    next[idx] = block;
    return next;
  }
  return [...list, block];
}
