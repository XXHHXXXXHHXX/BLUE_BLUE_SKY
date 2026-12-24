/** 数据分析插件：先剖析再画图的「思考」工具 + 工作目录数据清单
 *
 * 借鉴 scipilot-figure-skill 的理念：不要上来就画，先看数据（类型/样本/分布/相关），
 * 再结合论证目标选图；并主动拦截常见画图错误。
 */
import { z } from 'zod';
import fs from 'fs';
import type { AiPlugin } from './pluginTypes';
import { profileWorkspaceFile, listWorkspaceCsv } from './dataProfile';
import { analyzeGroupEffects, analyzeGroupEffectsWithinBlocks } from './dataGroupStats';
import { resolveSafePath } from './fsTools';

/** 安全读取工作区 CSV：越界/不存在/过大都返回错误对象 */
function readWorkspaceCsv(file: string): { text: string } | { error: string } {
  const abs = resolveSafePath(file);
  if (!abs) return { error: '路径越界' };
  if (!fs.existsSync(abs)) return { error: `文件不存在: ${file}` };
  if (fs.statSync(abs).size > 8 * 1024 * 1024) return { error: '文件过大（>8MB）' };
  return { text: fs.readFileSync(abs, 'utf-8') };
}

export const dataPlugin: AiPlugin = {
  id: 'core.data-analysis',
  name: '数据分析',
  description: '剖析工作区数据（列类型/样本/分布/相关性）并给出选图建议',
  source: 'builtin',
  // 依赖分析树节点工作目录，仅数据分析页启用
  capabilities: ['analysis'],
  promptHint:
    '分析数据前先调用 profileData 看清数据：列类型、样本量、缺失、偏态、分组、相关性，再决定画什么图。' +
    '样本量很小（< 30）时不要下强结论，优先用散点/逐点图展示原始数据，并在文字里说明样本局限。' +
    '如果 listDataFiles 返回空，先用 listDirectory 看工作区实际有哪些文件（可能是用户上传的 Excel/JSON），再决定读取方式；' +
    '工作区确实没有数据时，明确告诉用户「工作目录没有数据文件」，并给出如何导入（选择报告或上传文件）的步骤，不要继续盲找。' +
    '不要上来就画。选图时主动拦截经典错误：小样本不要画均值柱（用散点/逐点），不要用双 Y 轴，' +
    '饼图只用于不超过 5~6 类的占比，Y 轴不要不当截断，类别不要连成折线。' +
    '工作目录里通常有 reports-index.json 以及每份报告的 .csv/.json/.samples.csv：' +
    '`.csv` 是每轮一行的汇总（监控列只有平均值），`.samples.csv` 是原始采样点长表（每点一行，' +
    '列含 iteration/commandId/commandName/index/timestamp/value/averageValue）。' +
    '用户要看某个监控列的详细采样、逐点波动或画采样曲线时，必须读 `.samples.csv`，不要拿均值当逐点数据。' +
    '可直接 readFile 读取，用 profileData 传 csv 的相对路径做剖析。画图用画布工具 renderChart 等。' +
    '当问题涉及「哪个参数/因素真正影响目标（score/吞吐）」「参数是否有效」时，优先用 analyzeGroups ' +
    '（传 file 与 target 列）：它按 η² 直接给出各分组列对目标方差的解释比例并排序，' +
    '不必每次手写脚本按列分组算均值和方差。' +
    '注意一个常见陷阱：若某个主导列（如 number / 工况 ID）的 η²≈1，它会把其他参数的真实效应淹没，' +
    '导致总体 η² 全为 0。这时应改用 analyzeGroupsWithinBlocks（传 blockBy=该主导列），' +
    '在每个块内单独重算其余参数的 η²：局部强效应（如只在某个 number 块里 l2 才有效）会被直接标出来，' +
    '不必手写 python 逐块交叉表。',
  tools: [
    {
      name: 'profileData',
      description:
        '剖析工作区里的一个 CSV 文件：返回每列类型、样本量、缺失率、数值列描述统计与偏度、类别分布、数值列相关系数，以及选图建议与常见错误警告。',
      inputSchema: z.object({
        file: z.string().describe('CSV 文件相对工作区根的路径，例如 "报告A.csv"'),
      }),
      execute: async (args) => {
        const file = String(args.file || '').trim();
        if (!file) return { error: '缺少 file' };
        return profileWorkspaceFile(file);
      },
    },
    {
      name: 'listDataFiles',
      description: '列出当前工作目录里所有可作为分析输入的数据文件（CSV）',
      inputSchema: z.object({}),
      execute: async () => ({ files: listWorkspaceCsv() }),
    },
    {
      name: 'analyzeGroups',
      description:
        '分组效应分析：给定数值目标列（如 score / 吞吐），自动对每个「分组列」（参数/类别/低基数数值，如 number、l2_ceiling）' +
        '计算每组统计与 η²（该列解释了目标方差的多少比例），按 η² 从大到小排序，直接回答「哪个参数真正决定目标、哪个无效」。' +
        '比手写脚本按列分组更可靠；回答「参数是否影响」「哪个因素最重要」类问题时优先用它。',
      inputSchema: z.object({
        file: z.string().describe('CSV 文件相对工作区根的路径'),
        target: z.string().describe('数值目标列名，例如 score 或 total_gflops'),
        maxLevels: z.number().int().min(2).max(50).optional().describe('分组列最多几个取值，默认 20'),
      }),
      execute: async (args) => {
        const file = String(args.file || '').trim();
        const target = String(args.target || '').trim();
        if (!file) return { error: '缺少 file' };
        if (!target) return { error: '缺少 target（目标数值列名）' };
        const read = readWorkspaceCsv(file);
        if ('error' in read) return read;
        return analyzeGroupEffects(file, read.text, target, {
          maxLevels: typeof args.maxLevels === 'number' ? args.maxLevels : undefined,
        });
      },
    },
    {
      name: 'analyzeGroupsWithinBlocks',
      description:
        '块内效应分析：先用 blockBy（如 number / 工况 / 批次）把数据切成若干块，再在每个块内重算其余分组列对 target 的 η²，' +
        '直接暴露「被主导列淹没的局部效应」。适合总体 η² 显示某主导列≈1、其他参数全≈0 时，判断这些参数是否只在特定工况下才有效。' +
        '返回每块的样本量、目标均值/标准差、块内各列 η²，并把存在强效应的块排前面。',
      inputSchema: z.object({
        file: z.string().describe('CSV 文件相对工作区根的路径'),
        target: z.string().describe('数值目标列名，例如 score'),
        blockBy: z.string().describe('用于切块的主导列名，例如 number（工况/批次 id）'),
        maxLevels: z.number().int().min(2).max(50).optional().describe('块内分组列最多几个取值，默认 20'),
        maxBlockLevels: z.number().int().min(2).max(200).optional().describe('切块列最多几个取值，默认 30'),
      }),
      execute: async (args) => {
        const file = String(args.file || '').trim();
        const target = String(args.target || '').trim();
        const blockBy = String(args.blockBy || '').trim();
        if (!file) return { error: '缺少 file' };
        if (!target) return { error: '缺少 target（目标数值列名）' };
        if (!blockBy) return { error: '缺少 blockBy（切块列名）' };
        const read = readWorkspaceCsv(file);
        if ('error' in read) return read;
        return analyzeGroupEffectsWithinBlocks(file, read.text, target, blockBy, {
          maxLevels: typeof args.maxLevels === 'number' ? args.maxLevels : undefined,
          maxBlockLevels: typeof args.maxBlockLevels === 'number' ? args.maxBlockLevels : undefined,
        });
      },
    },
  ],
};
