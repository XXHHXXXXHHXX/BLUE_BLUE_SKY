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
  createdAt: number;
}

export interface AnalysisTree {
  id: string;
  title: string;
  reportIds: string[];
  nodes: AnalysisTreeNode[];
  createdAt: number;
  updatedAt: number;
}
