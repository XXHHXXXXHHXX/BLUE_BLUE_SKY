/** 数据分析插件：先剖析再画图的「思考」工具 + 工作目录数据清单
 *
 * 借鉴 scipilot-figure-skill 的理念：不要上来就画，先看数据（类型/样本/分布/相关），
 * 再结合论证目标选图；并主动拦截常见画图错误。
 */
import { z } from 'zod';
import type { AiPlugin } from './pluginTypes';
import { profileWorkspaceFile, listWorkspaceCsv } from './dataProfile';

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
    '可直接 readFile 读取，用 profileData 传 csv 的相对路径做剖析。画图用画布工具 renderChart 等。',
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
  ],
};
