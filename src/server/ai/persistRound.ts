/** 服务端「一轮分析」落库 + 证据入库工作目录
 *
 * 目标（生成式 UI 架构）：分析产生的对话正文、画布块、步骤轨迹一律由服务端
 * 生成并落在分析树里；前端只读后端数据做展示。工作目录里同步留一份可复查的证据：
 *   - analysis-log.md ：本轮用户问题 + 助手结论（追加）
 *   - evidence.json   ：本轮画布块 + 调用的工具（追加到数组）
 *
 * 节点归属：AI 若在本轮分叉/合并过（finalNodeId !== initialNodeId），结论属于新节点，
 * 直接并入该节点；否则按「是否产出了分析」决定新建子节点还是并入当前节点
 * （与旧前端 commitTurn 的语义保持一致）。
 */
import fs from 'fs';
import path from 'path';
import { loadTrees, upsertTree, nodeWorkspaceDir, seedWorkspace } from '../storage/analysisTreeStore';
import { writeFileCoW } from '../storage/workspaceCow';
import { newId } from './analysisTreeLogic';
import { EMPTY_BRANCH_LEN, nodeTextLen } from '../../types/analysisTree';
import type { AnalysisCanvasBlock, AnalysisStep, AnalysisTree, AnalysisTreeNode } from '../../types/analysisTree';

export interface PersistRoundInput {
  treeId: string;
  /** 请求开始时的节点（用户提问所在节点） */
  initialNodeId: string;
  /** 本轮结束时 AI 实际所在节点（分叉/合并后会变） */
  finalNodeId: string;
  userText: string;
  assistantText: string;
  steps?: AnalysisStep[];
  canvas?: AnalysisCanvasBlock[];
  executedTools?: string[];
  /** 本轮画布标题（AI 可选） */
  canvasTitle?: string;
}

export interface PersistRoundResult {
  nodeId: string;
  created: boolean;
}

/** 追加写文本文件（不存在则创建） */
function appendText(filePath: string, text: string) {
  let prev = '';
  try {
    if (fs.existsSync(filePath)) prev = fs.readFileSync(filePath, 'utf-8');
  } catch {
    prev = '';
  }
  writeFileCoW(filePath, prev + text, 'utf-8');
}

/** 把本轮证据写进工作目录：结论追加到 analysis-log.md，画布/工具追加到 evidence.json */
function writeWorkspaceEvidence(dir: string, input: PersistRoundInput) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    return;
  }
  const stamp = new Date().toISOString();
  const logEntry =
    `\n## ${stamp}\n\n### 用户\n${input.userText || '（无）'}\n\n### 助手\n${input.assistantText || '（未返回文本）'}\n`;
  try {
    appendText(path.join(dir, 'analysis-log.md'), logEntry);
  } catch {
    /* 证据落盘失败不影响本轮回复 */
  }

  const evidenceFile = path.join(dir, 'evidence.json');
  let list: unknown[] = [];
  try {
    if (fs.existsSync(evidenceFile)) {
      const parsed = JSON.parse(fs.readFileSync(evidenceFile, 'utf-8'));
      if (Array.isArray(parsed)) list = parsed;
    }
  } catch {
    list = [];
  }
  list.push({
    createdAt: stamp,
    userText: input.userText,
    tools: input.executedTools || [],
    canvasTitle: input.canvasTitle,
    canvas: input.canvas || [],
  });
  try {
    writeFileCoW(evidenceFile, JSON.stringify(list, null, 2), 'utf-8');
  } catch {
    /* 同上 */
  }
}

/** 把一组画布块按 id 覆盖合并进节点已有画布 */
function mergeCanvas(
  existing: AnalysisCanvasBlock[] | undefined,
  incoming: AnalysisCanvasBlock[],
): AnalysisCanvasBlock[] {
  const out = [...(existing || [])];
  for (const block of incoming) {
    const idx = out.findIndex((b) => b.id === block.id);
    if (idx >= 0) out[idx] = block;
    else out.push(block);
  }
  return out;
}

/** 正文为空时的兜底快照：从步骤轨迹拼「本轮做了什么」，避免落库成空白节点 */
function summarizeStepsFallback(steps?: AnalysisStep[], tools?: string[]): string {
  const toolLine = tools && tools.length ? `本轮调用工具：${[...new Set(tools)].join('、')}。` : '';
  const recent = (steps || [])
    .filter((s) => (s.type === 'result' || s.type === 'tool') && s.detail)
    .slice(-6)
    .map((s) => `- [${s.type}${s.toolName ? ' ' + s.toolName : ''}] ${String(s.detail).replace(/\s+/g, ' ').slice(0, 160)}`);
  const body = recent.length ? `最近动作：\n${recent.join('\n')}` : '';
  const text = `${toolLine}${body}`.trim();
  return text || '本轮未产生可展示的结论。';
}

/** 是否「刚 fork 的空叶子」：非根、没有子节点、正文很少（只有一句 fork note）。
 * 这种节点上继续研究，结论应并入它本身，而不是再挂子节点。 */
function isFreshEmptyLeaf(node: AnalysisTreeNode, tree: AnalysisTree): boolean {
  if (!node || node.kind === 'root') return false;
  if (node.parents.length === 0) return false;
  const hasChild = tree.nodes.some((n) => n.parents.includes(node.id));
  if (hasChild) return false;
  return nodeTextLen(node) < EMPTY_BRANCH_LEN;
}

/**
 * 落本轮结果到节点并写工作目录。找不到树/节点时静默返回（避免打断流收尾）。
 */
export function persistRoundToNode(input: PersistRoundInput): PersistRoundResult | null {
  const tree = loadTrees().find((t) => t.id === input.treeId);
  if (!tree) return null;
  const finalNode = tree.nodes.find((n) => n.id === input.finalNodeId);
  const initialNode = tree.nodes.find((n) => n.id === input.initialNodeId) || finalNode;
  if (!initialNode) return null;

  // 兜底：正文为空时不要写死「（未返回文本）」（实测被轮数截断时会这样，导致节点看起来没干活）。
  // 用步骤轨迹拼一段「本轮做了什么」的快照，至少让用户和下一轮能接续。
  const assistantText = input.assistantText?.trim() || summarizeStepsFallback(input.steps, input.executedTools);
  const turns = [
    { role: 'user' as const, content: input.userText, createdAt: Date.now() },
    { role: 'assistant' as const, content: assistantText, createdAt: Date.now() },
  ];
  const steps = input.steps && input.steps.length ? input.steps : undefined;
  const canvas = input.canvas || [];
  const producedAnalysis = canvas.length > 0 || (input.executedTools || []).length > 0;
  const aiCreated = input.finalNodeId !== input.initialNodeId;

  // 运行数据实际落在 finalNodeId 的工作目录（分叉时工作区已切到新节点）；未分叉则两者相同
  const dataDir = nodeWorkspaceDir(tree.id, input.finalNodeId);
  writeWorkspaceEvidence(dataDir, input);

  let nodes = tree.nodes;
  let attachId: string;
  let created = false;

  if (aiCreated && finalNode) {
    // AI 本轮分叉/合并出的节点：结论与画布并入该节点
    attachId = finalNode.id;
    nodes = nodes.map((n) =>
      n.id === attachId
        ? {
            ...n,
            turns: [...n.turns, ...turns],
            canvas: mergeCanvas(n.canvas, canvas),
            steps: steps ? [...(n.steps || []), ...steps] : n.steps,
          }
        : n,
    );
  } else if (
    producedAnalysis &&
    // 若当前起点本身是个「刚 fork 的空分支」（几乎没内容、且是叶子）——把本轮结论直接**并入该分支本体**，
    // 而不是再挂一个子节点。否则守卫续跑填充分支时，内容会落到"你宣告结束了…"这种子节点里，
    // 分支本体永远空着、标题也难看（实测踩过）。
    isFreshEmptyLeaf(initialNode, tree)
  ) {
    attachId = initialNode.id;
    nodes = nodes.map((n) =>
      n.id === attachId
        ? {
            ...n,
            // 空分支原本只有一句 fork note（assistant）；保留它、追加本轮 user+assistant
            turns: [...n.turns, ...turns],
            canvas: mergeCanvas(n.canvas, canvas),
            steps: steps ? [...(n.steps || []), ...steps] : n.steps,
          }
        : n,
    );
  } else if (producedAnalysis) {
    // 产出分析的对话：新开一个子节点挂在当前节点下（与旧行为一致），工作目录克隆父节点证据
    const child: AnalysisTreeNode = {
      id: newId('n'),
      parents: [initialNode.id],
      kind: 'turn',
      title: input.userText.length > 16 ? `${input.userText.slice(0, 16)}…` : input.userText || '分析',
      turns,
      canvas,
      steps,
      createdAt: Date.now(),
    };
    const childDir = nodeWorkspaceDir(tree.id, child.id);
    try {
      seedWorkspace(dataDir, childDir);
    } catch {
      /* 克隆失败不影响 */
    }
    nodes = [...nodes, child];
    attachId = child.id;
    created = true;
  } else {
    // 纯询问/解释（没产出画布也没调用工具）：并入当前节点，别把树撑深
    attachId = initialNode.id;
    nodes = nodes.map((n) =>
      n.id === attachId
        ? {
            ...n,
            turns: [...n.turns, ...turns],
            canvas: mergeCanvas(n.canvas, canvas),
            steps: steps ? [...(n.steps || []), ...steps] : n.steps,
          }
        : n,
    );
  }

  const next: AnalysisTree = { ...tree, nodes, updatedAt: Date.now() };
  upsertTree(next);
  return { nodeId: attachId, created };
}
