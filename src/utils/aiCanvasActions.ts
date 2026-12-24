/** AI 可视化画布执行器（浏览器侧）
 *
 * 画布块的**生成逻辑**在 `src/utils/canvasBlocks.ts`（前后端共用，纯数据变换），
 * 这里只负责把生成结果写入浏览器 store 以便实时渲染。
 * 数据分析页的画布其实由服务端生成并落库，前端只做展示——这里保留给
 * 全局画布/无头场景复用同一份构建逻辑，避免两套实现漂移。
 */
import { useAiCanvasStore, type CanvasBlockType } from '../stores/aiCanvasStore';
import { buildCanvasBlocks } from './canvasBlocks';

export { normalizeFormula } from './canvasBlocks';

export interface CanvasActionResult {
  ok: boolean;
  message: string;
  detail?: unknown;
}

/** 画布类工具名（用于在流式事件中识别并即时执行） */
export const CANVAS_TOOL_NAMES = new Set([
  'renderChart',
  'renderMetrics',
  'renderTable',
  'renderFormula',
  'renderTimeline',
  'renderMarkdown',
  'renderAnalysisResult',
  'setCanvasTitle',
  'clearCanvas',
]);

export function isCanvasTool(name: string): boolean {
  return CANVAS_TOOL_NAMES.has(name);
}

/** 执行一个画布工具；未知工具返回 ok:false */
export function executeCanvasAction(
  toolName: string,
  args: Record<string, unknown>,
): CanvasActionResult {
  const built = buildCanvasBlocks(toolName, args);

  if (built.canvasAction?.type === 'setTitle') {
    useAiCanvasStore.getState().setTitle(built.canvasAction.title);
    return { ok: true, message: built.message };
  }
  if (built.canvasAction?.type === 'clear') {
    useAiCanvasStore.getState().clear();
    return { ok: true, message: built.message };
  }

  if (!built.ok) return { ok: false, message: built.message };

  const store = useAiCanvasStore.getState();
  for (const block of built.blocks) {
    store.upsertBlock(block as Parameters<typeof store.upsertBlock>[0] & { type: CanvasBlockType });
  }
  return {
    ok: true,
    message: built.message,
    detail: { ids: built.blocks.map((b) => b.id) },
  };
}
