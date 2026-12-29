/** 分析树操作插件（仅数据分析场景）
 *
 * 让 Agent 能自己研究：在需要补数据/换方向时，主动从当前分支分叉、
 * 把不同方向的结论合并，而不是只能被动等用户点按钮。
 *
 * 所有写操作都标 requiresApproval：树是用户看得见的研究结构，
 * 擅自删分支/合并会让用户失去对研究脉络的掌控，必须先确认。
 */
import { z } from 'zod';
import type { AiPlugin } from './pluginTypes';
import {
  describeTree,
  forkBranch,
  mergeBranches,
  deleteBranch,
  renameNode,
  addReportsToNode,
  TreeOpError,
} from './treeOps';
import { nodeWorkspaceDir } from '../storage/analysisTreeStore';
import { setRequestWorkspaceRoot } from './workspaceContext';

/** 统一错误映射：TreeOpError 是业务拒绝，其余是内部异常 */
function asError(err: unknown): { error: string } {
  if (err instanceof TreeOpError) return { error: err.message };
  return { error: err instanceof Error ? err.message : '分析树操作失败' };
}

export const analysisTreePlugin: AiPlugin = {
  id: 'core.analysis-tree',
  name: '分析树分支',
  description: '查看/分叉/合并/删除分析树分支，并往分支工作目录追加报告数据',
  source: 'builtin',
  capabilities: ['analysis'],
  promptHint:
    '你可以操作分析树：getTreeStructure 看整棵树的节点与分支，forkBranch 从一个节点开出新方向，' +
    'mergeBranches 把多个分支的结论合到一起继续研究，addReportsToBranch 把已有报告的数据写进某个分支。' +
    '分叉前先用一句话说明「这条分支要验证什么」，把它写进 forkBranch 的 note；' +
    '合并只在两条分支都产出了可比较的结论时做，并在 title 里写清楚合并在研究什么。' +
    '树结构是给用户看的研究脉络：不要为了试一个想法就到处分叉，也不要删除用户已有的分支；' +
    '删分支、合并、改名这类操作会弹确认框，直接调用即可，由用户决定是否执行。',
  tools: [
    {
      name: 'getTreeStructure',
      description:
        '查看分析树结构：每个节点的 id、标题、父/子节点、工作目录里的数据文件、最后一条分析结论。默认查看当前所在的树',
      inputSchema: z.object({
        treeId: z.string().optional().describe('分析树 id，默认当前所在的树'),
      }),
      execute: async (args, ctx) => {
        const treeId = String(args.treeId || ctx.treeId || '');
        if (!treeId) return { error: '缺少 treeId（当前不在任何分析树中）' };
        const info = describeTree(treeId);
        if (!info) return { error: `分析树不存在: ${treeId}` };
        return { ...info, currentNodeId: ctx.nodeId };
      },
    },
    {
      name: 'forkBranch',
      description:
        '从某个节点开一条新分支（复制该节点的工作目录数据），用于并行研究另一个方向。' +
        '**要建真正的并行蜘蛛网：从同一个父节点（通常用 fromNodeId 指回分叉起点）连开多条兄弟分支，' +
        '不要在上一条新分支上接着再 fork（那样会串成一条链、每层只剩一句说明）。** 需用户确认',
      requiresApproval: true,
      inputSchema: z.object({
        fromNodeId: z.string().optional().describe('从哪个节点分叉，默认当前节点'),
        title: z.string().optional().describe('新分支标题，写清楚这条分支在研究什么'),
        note: z
          .string()
          .optional()
          .describe('写进新分支的说明：要验证的假设、需要补充什么数据、预期看什么指标'),
        treeId: z.string().optional().describe('分析树 id，默认当前所在的树'),
      }),
      execute: async (args, ctx) => {
        try {
          const treeId = String(args.treeId || ctx.treeId || '');
          // 默认父节点用「分叉起点」(forkOriginId，本轮固定)，**不是**滚动指针 ctx.nodeId。
          // 旧实现默认取 ctx.nodeId，而 fork 后 ctx.nodeId 会指向刚建的新节点——于是同轮第二次
          // fork 就默认挂在刚建的立项节点下，递归串成「立项→立项→…」糖葫芦。改用固定起点后，
          // 同轮连开的多条分支都是同一父节点下的兄弟分支，不再套娃。
          const fromNodeId = String(args.fromNodeId || ctx.forkOriginId || ctx.nodeId || '');
          if (!treeId) return { error: '缺少 treeId（当前不在任何分析树中）' };
          if (!fromNodeId) return { error: '缺少 fromNodeId（当前没有选中节点）' };
          const result = forkBranch(
            treeId,
            fromNodeId,
            typeof args.title === 'string' ? args.title : undefined,
            typeof args.note === 'string' ? args.note : undefined,
          );
          // 分叉后把本请求的工作区切到新分支：后续 readFile/profileData/writeFile
          // 都作用在新分支的数据副本上，不会污染源节点
          const switched = setRequestWorkspaceRoot(nodeWorkspaceDir(treeId, result.newNodeId));
          // 同一请求内后续工具（回灌报告/加数据）也要落到新分支
          ctx.nodeId = result.newNodeId;
          // 关键：forkOriginId 故意**不**更新，保持本轮分叉起点不变，后续 fork 继续从起点开兄弟。
          return {
            success: true,
            newNodeId: result.newNodeId,
            workspaceSwitched: switched,
            message:
              `已从 ${fromNodeId} 分叉出新分支 ${result.newNodeId}` +
              (switched ? '，当前工作目录已切到新分支，后续分析在新分支上进行' : ''),
          };
        } catch (err) {
          return asError(err);
        }
      },
    },
    {
      name: 'mergeBranches',
      description:
        '把多个分支合并成一个融合节点（融合它们的工作目录数据与结论），用于把不同方向的研究合到一起。需用户确认',
      requiresApproval: true,
      inputSchema: z.object({
        nodeIds: z.array(z.string()).describe('要合并的节点 id（至少两个）'),
        title: z.string().optional().describe('合并节点标题，写清楚这次合并要研究什么'),
        treeId: z.string().optional().describe('分析树 id，默认当前所在的树'),
      }),
      execute: async (args, ctx) => {
        try {
          const treeId = String(args.treeId || ctx.treeId || '');
          if (!treeId) return { error: '缺少 treeId（当前不在任何分析树中）' };
          const nodeIds = Array.isArray(args.nodeIds) ? args.nodeIds.map(String) : [];
          const result = mergeBranches(treeId, nodeIds, [], typeof args.title === 'string' ? args.title : undefined);
          // 合并后继续在合并节点上研究：工作区切到融合目录（包含双方数据副本）
          const switched = setRequestWorkspaceRoot(nodeWorkspaceDir(treeId, result.newNodeId));
          // 同一请求内后续工具（回灌报告/加数据）也要落到新分支
          ctx.nodeId = result.newNodeId;
          return {
            success: true,
            newNodeId: result.newNodeId,
            workspaceSwitched: switched,
            message:
              `已合并 ${nodeIds.length} 个分支为 ${result.newNodeId}` +
              (switched ? '，当前工作目录已切到合并节点' : ''),
          };
        } catch (err) {
          return asError(err);
        }
      },
    },
    {
      name: 'addReportsToBranch',
      description:
        '把已有报告的数据（CSV/JSON/采样点长表）写进某个节点的工作目录，供该分支后续分析。需用户确认',
      requiresApproval: true,
      inputSchema: z.object({
        reportIds: z.array(z.string()).describe('报告 id 列表，可先用 listReports 获取'),
        nodeId: z.string().optional().describe('写入哪个节点，默认当前节点'),
        treeId: z.string().optional().describe('分析树 id，默认当前所在的树'),
      }),
      execute: async (args, ctx) => {
        try {
          const treeId = String(args.treeId || ctx.treeId || '');
          const nodeId = String(args.nodeId || ctx.nodeId || '');
          if (!treeId) return { error: '缺少 treeId（当前不在任何分析树中）' };
          if (!nodeId) return { error: '缺少 nodeId（当前没有选中节点）' };
          const reportIds = Array.isArray(args.reportIds) ? args.reportIds.map(String) : [];
          const result = addReportsToNode(treeId, nodeId, reportIds);
          return {
            success: true,
            added: result.added,
            skipped: result.skipped,
            ...(result.missing?.length ? { missing: result.missing } : {}),
            message: [
              result.added.length > 0 ? `已写入 ${result.added.length} 份报告数据到节点 ${nodeId}` : '',
              result.skipped > 0 ? `${result.skipped} 份已在当前节点，未重复写入` : '',
              result.missing?.length ? `${result.missing.length} 份报告不存在：${result.missing.join('、')}` : '',
            ]
              .filter(Boolean)
              .join('；') || '没有可写入的报告',
          };
        } catch (err) {
          return asError(err);
        }
      },
    },
    {
      name: 'renameBranch',
      description: '重命名某个分析节点，让树上的标题能直接看出这条分支在研究什么。需用户确认',
      requiresApproval: true,
      inputSchema: z.object({
        title: z.string().describe('新标题（不超过 40 字）'),
        nodeId: z.string().optional().describe('要改名的节点，默认当前节点'),
        treeId: z.string().optional().describe('分析树 id，默认当前所在的树'),
      }),
      execute: async (args, ctx) => {
        try {
          const treeId = String(args.treeId || ctx.treeId || '');
          const nodeId = String(args.nodeId || ctx.nodeId || '');
          if (!treeId) return { error: '缺少 treeId（当前不在任何分析树中）' };
          if (!nodeId) return { error: '缺少 nodeId（当前没有选中节点）' };
          renameNode(treeId, nodeId, String(args.title || ''));
          return { success: true, message: `节点 ${nodeId} 已改名为「${String(args.title)}」` };
        } catch (err) {
          return asError(err);
        }
      },
    },
    {
      name: 'deleteBranch',
      description: '删除某个节点及其全部下游分支（工作目录一并清理）。需用户确认',
      requiresApproval: true,
      inputSchema: z.object({
        nodeId: z.string().describe('要删除的分支起点节点 id'),
        treeId: z.string().optional().describe('分析树 id，默认当前所在的树'),
      }),
      execute: async (args, ctx) => {
        try {
          const treeId = String(args.treeId || ctx.treeId || '');
          if (!treeId) return { error: '缺少 treeId（当前不在任何分析树中）' };
          const result = deleteBranch(treeId, String(args.nodeId || ''));
          // 删掉的正好是本轮所在分支时，上下文里的 nodeId/工作目录都指向已不存在的节点，
          // 后续工具（回灌/读写文件）会全部失败。落回一个幸存节点（优先根节点）。
          let movedTo: string | undefined;
          if (ctx.nodeId && result.removed.includes(ctx.nodeId)) {
            const info = describeTree(treeId);
            const alive = info?.nodes.filter((n) => !result.removed.includes(n.id)) || [];
            const fallback = alive.find((n) => n.kind === 'root') || alive[0];
            if (fallback) {
              movedTo = fallback.id;
              ctx.nodeId = fallback.id;
              setRequestWorkspaceRoot(nodeWorkspaceDir(treeId, fallback.id));
            }
          }
          return {
            success: true,
            removed: result.removed,
            ...(movedTo ? { currentNodeId: movedTo } : {}),
            message:
              `已删除 ${result.removed.length} 个节点` +
              (movedTo ? `；当前节点已切到 ${movedTo}` : ''),
          };
        } catch (err) {
          return asError(err);
        }
      },
    },
  ],
};
