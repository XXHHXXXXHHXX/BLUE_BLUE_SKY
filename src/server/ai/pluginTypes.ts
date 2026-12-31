/** AI 插件协议
 *
 * 一个「插件」是若干工具的集合，按插件维度整体启停。
 * - builtin：代码内置（报告查询、智能分析、联网、导出等）
 * - declarative：`.data/ai-plugins/*.json` 声明式 HTTP 工具，无需改代码即可扩展
 */
import type { z } from 'zod';
import type { AnalysisCanvasBlock, AnalysisStep } from '../../types/analysisTree';

export type PluginSource = 'builtin' | 'declarative';

/** 能力场景：不填 = 所有场景；analysis = 仅数据分析页（含画布/数据剖析等专用工具） */
export type ToolCapability = 'analysis';

/** 工具执行上下文
 *
 * 一次 Agent 运行内所有工具共享同一个对象实例，因此这里的状态是**运行级**的：
 * AI 分叉出新分支后可以就地改 `nodeId`，后续工具（回灌报告/加数据）自动落到新分支。
 * 比 AsyncLocalStorage 可靠：工具回调的执行时机不由我们控制，ALS 上下文可能丢失。
 */
export interface AiToolContext {
  /** 发起请求的浏览器 clientId（用于归属隔离） */
  clientId?: string;
  /** 数据分析页的分析树 / 当前节点：树操作与实验工具据此定位分支 */
  treeId?: string;
  nodeId?: string;
  /** 蓝天系统自身的 base url（从进入的请求推导），供 AI 通过 OpenAPI 调自身后端时拼请求 */
  baseUrl?: string;
  /** 请求开始时选中的节点（AI 分叉/合并会改 nodeId，落库需要知道「这一轮从哪来」） */
  initialNodeId?: string;
  /** 本轮「分叉起点」：fork 不传 fromNodeId 时的默认父节点。
   *  初始 = initialNodeId；fork 后保持不变（同轮再 fork 仍从起点开兄弟分支，不串成一条链）。
   *  与滚动指针 nodeId 区分开，正是为了根除「立项套立项的糖葫芦」。 */
  forkOriginId?: string;
  /** 本轮累计的画布块：画布工具在服务端生成并落在这里，流结束时统一落库/写工作目录 */
  canvas?: AnalysisCanvasBlock[];
  /** 画布标题（AI 可设置） */
  canvasTitle?: string;
  /** 画布工具在服务端产出新块时的回调（stream 用它实时推给前端做纯展示） */
  onCanvasBlock?: (block: AnalysisCanvasBlock, toolName: string) => void;
  /** 本轮累积的对话与步骤，流结束时整体落库到节点 */
  round?: {
    userText: string;
    assistantText: string;
    steps: AnalysisStep[];
    executedTools: string[];
  };
}

/** 构造工具上下文：审批续跑的历史转换与 pi 工具循环共用同一份取值 */
export function createToolContext(src: {
  clientId?: string;
  treeId?: string;
  nodeId?: string;
  baseUrl?: string;
}): AiToolContext {
  return {
    clientId: src.clientId,
    treeId: src.treeId,
    nodeId: src.nodeId,
    initialNodeId: src.nodeId,
    forkOriginId: src.nodeId,
    baseUrl: src.baseUrl,
  };
}

/** 单个工具定义（与 ai 包的 tool() 解耦，便于单测） */
export interface AiToolSpec {
  name: string;
  description: string;
  inputSchema: z.ZodTypeAny;
  /** 客户端工具由浏览器执行，服务端不提供 execute */
  execute?: (args: Record<string, unknown>, ctx: AiToolContext) => Promise<unknown>;
  /** 会改变系统状态的写操作：默认需用户确认后才执行（bypass 模式下自动放行） */
  requiresApproval?: boolean;
  /** 客户端工具：由浏览器执行（导航/切页/选中/高亮等），服务端不执行 */
  clientSide?: boolean;
  /** 仅在这些场景注册；不填表示所有场景。用于把画布/剖析等专用工具限制在数据分析页 */
  capabilities?: ToolCapability[];
  /** 在这些场景里隐藏。用于「通用工具但在某个场景明显只会添乱」的情况（如分析页里跳转回分析页） */
  excludeCapabilities?: ToolCapability[];
}

export interface AiPlugin {
  id: string;
  name: string;
  description: string;
  source: PluginSource;
  /** declarative 插件的来源文件名 */
  file?: string;
  tools: AiToolSpec[];
  /** 追加到 system prompt 的说明（可选） */
  promptHint?: string;
  /** 仅在这些场景启用；不填表示所有场景 */
  capabilities?: ToolCapability[];
}

/** 插件在管理接口里的展示形态（不含执行函数） */
export interface AiPluginSummary {
  id: string;
  name: string;
  description: string;
  source: PluginSource;
  file?: string;
  enabled: boolean;
  toolNames: string[];
  promptHint?: string;
  /** declarative 插件加载失败时的错误信息 */
  error?: string;
}
