/** 数据分析树（DAG）类型
 *
 * 一棵树代表一个分析工作区，节点是「一次有分析结果的对话」。
 * - parents 为空 = 根节点；多个 parents = 分支合并出的融合节点
 * - 每个节点拥有独立的工作目录（workspace），fork 时复制父节点目录
 * - 节点的模型上下文 = 所有祖先节点对话的摘要串接
 */

export interface AnalysisTurn {
  role: 'user' | 'assistant';
  content: string;
  createdAt: number;
}

/** 一次工具调用/思考步骤（用于实时思维链与历史回放） */
export interface AnalysisStep {
  /** step = 一段思考/文本；tool = 工具调用；result = 工具结果；approval = 待确认 */
  type: 'step' | 'tool' | 'result' | 'approval';
  /** 工具名（tool/result/approval） */
  toolName?: string;
  /** 工具参数或结果摘要（字符串化，限长） */
  detail?: string;
  /** 与 tool-call 对应的 id，便于 UI 成对展示 */
  toolCallId?: string;
  /** 工具是否成功（result） */
  ok?: boolean;
  createdAt: number;
}

/** 画布块（与 aiCanvasStore.CanvasBlock 结构一致，这里避免跨端依赖只做宽松存储） */
export interface AnalysisCanvasBlock {
  id: string;
  type: string;
  title?: string;
  description?: string;
  echartsOption?: Record<string, unknown>;
  chartHeight?: number;
  metrics?: Array<{ label: string; value: string | number; unit?: string; delta?: number; color?: string }>;
  columns?: Array<{ key: string; title: string; align?: 'left' | 'center' | 'right' }>;
  rows?: Array<Record<string, unknown>>;
  formula?: string;
  items?: Array<{ title: string; description?: string; status?: string; extra?: string }>;
  content?: string;
  revision: number;
  createdAt: number;
}

export interface AnalysisTreeNode {
  id: string;
  /** 父节点；空数组表示根；多个表示合并节点 */
  parents: string[];
  kind: 'root' | 'turn' | 'merge';
  title: string;
  /** 该节点自身的对话轮次（用户提问 + AI 分析回答） */
  turns: AnalysisTurn[];
  /** 该节点产出时的画布快照 */
  canvas: AnalysisCanvasBlock[];
  /** 该节点的 Agent 过程轨迹（思考/工具调用/结果），用于实时展示与历史回放 */
  steps?: AnalysisStep[];
  /** 模型在结案时对该分支「结论重要性」的评估分数（0~100，越高越有价值）。
   *  仅【研究结束】的已结案分支才会写入，供拓扑按价值高→低排序。 */
  valueScore?: number;
  /** 与 valueScore 配套的分级（高/中/低/无），也由模型给出 */
  valueTier?: 'high' | 'mid' | 'low' | 'none';
  /** 模型写的一句话评估理由 */
  valueNote?: string;
  createdAt: number;
}

/** 分析树目录（归档） */
export interface AnalysisFolder {
  id: string;
  name: string;
  parentId: string | null;
  createdAt: number;
}

export interface AnalysisTree {
  id: string;
  title: string;
  reportIds: string[];
  nodes: AnalysisTreeNode[];
  createdAt: number;
  updatedAt: number;
  /** 创建者 clientId（服务器全局可见，用于显示归属） */
  ownerClientId?: string;
  /** 创建者展示名（可选，缺省用 clientId 简写） */
  ownerName?: string;
  /** 所属目录；null/缺省表示未分类 */
  folderId?: string | null;
  /** 树级"钉住指引"：用户的研究守则/目标/限制/目标机器等。
   *  每次请求都无条件拼进 system 最前面、永不参与历史截断，所有分支（单/并行）都遵守，
   *  长分支也不会遗忘最初的约束。 */
  guidance?: string;
}

/** 自主研究单任务并发度上限（同时并行深挖的分支数）。
 *  前后端共用同一常量，避免两处硬编码漂移。 */
export const MAX_RESEARCH_CONCURRENCY = 32;

/** 「空立项」正文长度阈值（字符数）：某节点正文少于它视为「只有一句立项、还没深挖」。
 *  研究挑活（pickTask 优先回填空立项）、落库（空叶子并入本体）、总览状态都用这一处，
 *  避免 320 这个魔法数在三处各写一份、改一处忘另一处导致判定不一致。 */
export const EMPTY_BRANCH_LEN = 320;

/** 节点正文总长度（所有轮 content 之和） */
export function nodeTextLen(node: AnalysisTreeNode): number {
  return node.turns.reduce((a, t) => a + (t.content?.length || 0), 0);
}

/** 该节点是否「已研究结束」：**只看助手轮**是否出现【研究结束】标记。
 *  坑：自主研究的用户提示词本身写着「…才写【研究结束】」，若扫全部轮（含 user）会把
 *  正常继续的分支误判为已结束（实测 21/29 叶子被误判 → 整棵树挑不到活干、彻底卡死）。
 *  因此必须只认 assistant 轮的标记。前后端共用这一处，避免再漂移。 */
export function nodeResearchDone(node: AnalysisTreeNode): boolean {
  return node.turns.some((t) => t.role === 'assistant' && /【研究结束】/.test(t.content || ''));
}
