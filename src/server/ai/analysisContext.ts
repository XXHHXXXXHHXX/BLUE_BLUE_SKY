/** 分析请求的 system 上下文装配（路由与服务端托管研究共用，避免两处漂移）
 *
 * 把「祖先脉络 + 整树分支总览 + 工作目录提示 + 研究指令(+ 树级钉住指引)」拼成
 * 一段 extraSystem。路由（/api/ai/analyze）与后台研究任务管理器都用这里，
 * 保证前台手动对话与服务端自驱研究看到的是完全一致的上下文。
 */
import fs from 'fs';
import { collectAncestors } from './analysisTreeLogic';
import { getTree, nodeWorkspaceDir } from '../storage/analysisTreeStore';
import { ensureSamplesFiles } from './reportToCsv';
import { getReportById } from '../storage/reportStore';
import { nodeResearchDone, EMPTY_BRANCH_LEN } from '../../types/analysisTree';
import type { AnalysisTree } from '../../types/analysisTree';

/** 由树数据计算祖先脉络（各节点标题 + 每轮正文，限长，避免 system 无限膨胀） */
export function buildAncestorContext(tree: AnalysisTree, nodeId: string): string {
  const chain = collectAncestors(tree, nodeId);
  if (!chain.length) return '';
  return chain
    .slice(-30)
    .map((n) => {
      const lines = n.turns
        .map((t) => `${t.role === 'user' ? '用户' : '助手'}：${String(t.content).slice(0, 180)}`)
        .join('\n');
      return `【${n.kind === 'merge' ? '合并点' : n.kind === 'root' ? '起点' : '分析步骤'} · ${n.title}】\n${lines}`;
    })
    .join('\n\n')
    .slice(-12000);
}

/** 整树分支总览：每分支一行（状态 + 标题 + 结论摘要），供掌握全局蜘蛛网 */
export function buildTreeOverview(tree: AnalysisTree): string {
  if (tree.nodes.length <= 1) return '';
  const hasChild = new Set<string>();
  for (const n of tree.nodes) for (const p of n.parents) hasChild.add(p);
  const lines = tree.nodes
    .filter((n) => n.kind !== 'root')
    .slice(-30)
    .map((n) => {
      const len = n.turns.reduce((a, t) => a + (t.content?.length || 0), 0);
      const done = nodeResearchDone(n);
      const state = done ? '已了结' : !hasChild.has(n.id) && len < EMPTY_BRANCH_LEN ? '空/待深挖' : '进行中/有内容';
      const lastAssistant = [...n.turns].reverse().find((t) => t.role === 'assistant');
      const gist = lastAssistant ? String(lastAssistant.content).replace(/\s+/g, ' ').slice(0, 90) : '';
      return `- [${state}] ${n.title}｜${gist}`;
    });
  return lines.length ? `\n\n【整树分支总览·供你掌握全局蜘蛛网】\n${lines.join('\n')}` : '';
}

/** 工作目录提示（按真实内容描述，避免模型照着旧文案反复找文件） */
export function buildWorkspaceHint(workspaceRoot: string | undefined): string {
  if (!workspaceRoot) return '';
  try {
    ensureSamplesFiles(workspaceRoot, getReportById);
  } catch {
    /* 补写失败不影响分析 */
  }
  let files: string[] = [];
  try {
    files = fs.existsSync(workspaceRoot)
      ? fs.readdirSync(workspaceRoot).filter((f) => !f.startsWith('.')).slice(0, 30)
      : [];
  } catch {
    files = [];
  }
  let evidenceFiles: string[] = [];
  try {
    const evDir = `${workspaceRoot}/evidence`;
    if (fs.existsSync(evDir)) evidenceFiles = fs.readdirSync(evDir).filter((f) => !f.startsWith('.')).slice(0, 40);
  } catch {
    evidenceFiles = [];
  }
  const evidenceHint = evidenceFiles.length
    ? `\n【已有证据】evidence/ 目录下已有 ${evidenceFiles.length} 个文件：${evidenceFiles.join('、')}。` +
      '先用 readFile 读它们（尤其 evidence/INDEX.md 看清单）再决定还需补什么证据，不要重复取证。'
    : '';
  return (files.length
    ? `你的工作目录里有这些文件：${files.join('、')}。` +
      '分析前先用 listDataFiles 看可分析的数据（非 CSV 用 listDirectory 看全部），' +
      '再用 profileData 剖析（列类型/样本/分布/相关），然后结合用户想论证的结论选图（renderChart 等）画出，不要凭空编造数据。' +
      '若需要的文件不在列表里，再考虑用 readFile 按文件名读取。' +
      '注意：`.csv` 是每轮一行的汇总（监控列只有平均值），`.samples.csv` 是每个监控列的原始采样点长表（每点一行）；' +
      '用户问某个监控列的逐点采样、波动或要画采样曲线时，读 `.samples.csv`，或对已选报告用 getReportDataPoints（reportId+iteration+commandId）。'
    : '你的工作目录当前是空的（没有任何数据文件）。' +
      '如果用户提到报告，用 listReports + getReportDetail 取数据；需要某个监控列的逐点采样时用 getReportDataPoints（reportId+iteration+commandId）；' +
      '再决定是直接用报告数据做分析，还是建议用户在页面上先选中报告/导入数据；不要在工作目录里反复找文件。') + evidenceHint;
}

/** 自主研究指令（仅 autoResearch=true 注入；不硬编码任何具体靶心/主机名） */
export const RESEARCH_HINT =
  '【自主研究模式】你正在自主推进一个分析/排查任务，把自己当作能独立破案的侦探：\n' +
  '**自己决定方向**：先摸清当前树里已有的数据、证据（工作目录、evidence/、祖先脉络），据此判断往哪深挖，' +
  '别停下等指令、别只给建议。\n' +
  '**分叉要开成真并行（关键）**：有多个并行的假设方向时，在**同一个父节点**上 forkBranch 出多条**兄弟**分支' +
  '（fromNodeId 指回那个共同起点），各自取证、互相印证或推翻；有价值的线索用 mergeBranches 汇合继续追。' +
  '不要在上一条新分支上接着再 fork——那样会串成一条链、每层只剩一句说明、看不到真正的蜘蛛网。\n' +
  '**证据即结论**：所有远程/工具输出会自动归档进当前节点 workdir 的 evidence/；你自己的推导、对照、' +
  '关键结论用 saveEvidence 写进去。工作目录随分叉继承，后续节点能接着用。\n' +
  '**每一轮都必须交出一份结构化报告（写进回复正文，不是只放在思考里）**——只有思考没有正文=没干活。报告至少包含：\n' +
  '  · 一句话本轮结论/进展；\n' +
  '  · **实测数据**：具体数值、次数、占比、分位（p50/p95/p99/max）等，附原始证据文件名；\n' +
  '  · **表格**：关键对照/统计用 Markdown 表格呈现；\n' +
  '  · **解释**：这些数据如何支持或推翻你的判断，讲清机理与因果链；\n' +
  '  · 待验证的假设与下一步取什么证。\n' +
  '**质量底线**：结论必须建立在实测证据和真实数字上，不要用「可能、大概、看起来」这类空话糊弄，' +
  '不要把「读了一堆文件」「我先看看」当成结论；宁可少写空话、多贴实测数字和表格。\n' +
  '**自驱，不停（关键）**：每轮报告写完，立刻自问「还有没有没被验证的假设、没锁死的机理、更有力的实验」——' +
  '**有，就自己 forkBranch 开分支接着挖、或 mergeBranches 汇合后继续，不要停下等用户催**。' +
  '只有当任务确已有结论（可复现/证据充分能定性）、或用户要求结束，才在回复最后单独一行写 `【研究结束】`；' +
  '否则继续往下潜。';

/** 树级钉住指引（最高优先级，放最前，永不截断） */
export function buildGuidanceBlock(treeId: string): string | undefined {
  try {
    const g = getTree(treeId)?.guidance;
    if (g && g.trim()) {
      return (
        '【本分析树·用户钉住的指引（最高优先级，必须贯穿始终遵守）】\n' + g.trim() +
        '\n（以上指引由用户设定，任何一轮、任何分叉都必须满足；若与后续上下文冲突，以此为准。）'
      );
    }
  } catch {
    /* 读树失败不阻断 */
  }
  return undefined;
}

/** 组装一个节点一次运行所需的完整 extraSystem + workspaceRoot */
export function assembleAnalysisContext(opts: {
  treeId: string;
  nodeId: string;
  /** 优先使用客户端传入的祖先脉络；缺省按树计算 */
  ancestorOverride?: string;
  autoResearch?: boolean;
}): { extraSystem: string | undefined; workspaceRoot: string | undefined } {
  const { treeId, nodeId, ancestorOverride, autoResearch } = opts;
  const tree = getTree(treeId);
  const workspaceRoot = nodeWorkspaceDir(treeId, nodeId);

  let contextText = ancestorOverride || '';
  if (!contextText && tree) contextText = buildAncestorContext(tree, nodeId);

  const extraSystemParts = contextText
    ? '以下是本分析分支到目前为止的脉络（来自祖先节点）。请在此基础上继续分析，不要重复已完成的工作：\n' +
      contextText +
      '\n你的工作目录里保留着这些分析产出的文件，可随时读取。'
    : '';

  const workspaceHint = buildWorkspaceHint(workspaceRoot);
  const researchHint = autoResearch ? RESEARCH_HINT : undefined;
  const guidanceBlock = buildGuidanceBlock(treeId);
  const treeOverview = tree ? buildTreeOverview(tree) : '';

  const fullExtra =
    [guidanceBlock, extraSystemParts, workspaceHint, researchHint].filter(Boolean).join('\n\n') +
    (treeOverview || '');

  return { extraSystem: fullExtra.trim() ? fullExtra : undefined, workspaceRoot };
}
