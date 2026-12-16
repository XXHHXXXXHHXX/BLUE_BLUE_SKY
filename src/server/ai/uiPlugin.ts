/** UI 操控插件：让 AI 直接驱动前端界面
 *
 * 这些工具全部是「客户端工具」（clientSide: true）——服务端只声明 schema，
 * 不提供 execute。模型调用后本轮暂停，SSE 把 tool-call 推给前端；
 * 前端执行真实 UI 动作（跳转/切页/切换拓扑/选中报告/高亮配置/填表单），
 * 再把 tool-result 回传续跑，模型据此继续对话。
 *
 * 只包含「界面层」动作，不直接改服务端数据；需要改数据的仍走对应业务插件。
 */
import { z } from 'zod';
import type { AiPlugin } from './pluginTypes';

/** 已知页面路径，供模型选择 */
const PAGE_ROUTES = [
  { path: '/', label: '拓扑监控' },
  { path: '/design', label: '拓扑设计' },
  { path: '/test', label: '用例测试' },
  { path: '/test/jobs', label: '任务中心' },
  { path: '/optimize', label: '自动寻优' },
  { path: '/optimize/bayesian', label: '贝叶斯优化' },
  { path: '/optimize/multi', label: '多目标寻优' },
  { path: '/optimize/factor-mining', label: '因子挖掘' },
  { path: '/analysis', label: '数据分析' },
] as const;

export const uiPlugin: AiPlugin = {
  id: 'core.ui-control',
  name: '界面操控',
  description: '切换页面、切换拓扑、高亮配置项、切换测试标签页、打开面板（选中报告/新建分析仅分析页）',
  source: 'builtin',
  promptHint:
    '你可以直接操控界面：用户说「打开/切到某页」「切换到某个拓扑」「高亮/定位某个配置」' +
    '「帮我打开用例包库/报告管理」「切换测试标签页」时，直接调用对应界面工具，不要只给文字说明。' +
    `可用页面：${PAGE_ROUTES.map((r) => `${r.label}=${r.path}`).join('、')}。` +
    '用户需要操作某个功能却不熟悉入口时，先用 navigateTo/openPanel 带到对应页面或面板，再逐步指导或代做。',
  tools: [
    {
      name: 'navigateTo',
      description:
        `切换页面。可用路径：${PAGE_ROUTES.map((r) => `${r.path}（${r.label}）`).join('、')}`,
      clientSide: true,
      // 分析页里模型容易把「画图」误解为「跳去分析页」，直接隐藏，避免空转一轮
      excludeCapabilities: ['analysis'],
      inputSchema: z.object({
        path: z.string().describe('目标页面路径，如 /design、/test/jobs'),
      }),
    },
    {
      name: 'switchTopology',
      description:
        '切换当前拓扑（拓扑监控/设计页生效）。可先用 listTopologies 获取拓扑 ID',
      clientSide: true,
      inputSchema: z.object({
        topologyId: z.string().describe('拓扑 ID'),
      }),
    },
    {
      name: 'selectReport',
      description:
        '在数据分析页选中一份或多份报告（会同步给 AI 作为上下文）。可先用 listReports 获取报告 ID',
      clientSide: true,
      capabilities: ['analysis'],
      inputSchema: z.object({
        reportIds: z.array(z.string()).describe('报告 ID 列表'),
      }),
    },
    {
      name: 'startAnalysis',
      description:
        '在数据分析页用指定报告新建一棵分析树，并跳转到该页（用户说「帮我分析这几份报告」「基于这份报告新建分析」时使用）。' +
        '可先用 listReports 获取报告 ID。只建树，具体分析由用户后续提问或你再调用画布工具完成',
      clientSide: true,
      capabilities: ['analysis'],
      inputSchema: z.object({
        reportIds: z.array(z.string()).describe('作为分析对象的报告 ID 列表'),
        title: z.string().optional().describe('分析树标题，缺省用报告名'),
      }),
    },
    {
      name: 'highlightField',
      description:
        '高亮并滚动定位到页面上的某个配置区域，用于告诉用户「配置在哪」。' +
        'fieldKey 是页面配置区的标识，如 iteration（迭代参数）、monitor（监控命令）、advanced（高级配置）',
      clientSide: true,
      inputSchema: z.object({
        fieldKeys: z.array(z.string()).describe('要高亮的配置区标识列表'),
      }),
    },
    {
      name: 'switchTestTab',
      description: '切换用例测试页的标签页（多标签并行测试时使用）',
      clientSide: true,
      inputSchema: z.object({
        tabId: z.string().optional().describe('目标标签页 ID，缺省切到第一个'),
        tabName: z.string().optional().describe('按名称匹配标签页（tabId 优先）'),
      }),
    },
    {
      name: 'openPanel',
      description: '打开页面上的弹窗/抽屉，如用例包库、报告管理',
      clientSide: true,
      inputSchema: z.object({
        panel: z.enum(['packageLibrary', 'reportManager']).describe('要打开的面板'),
      }),
    },
  ],
};
