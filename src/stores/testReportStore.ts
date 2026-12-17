/**
 * 测试报告 Store - 服务器端存储（所有用户共享）
 * 报告统一扁平化管理，按目录层级分类
 */
import { create } from 'zustand';
import type { TestResult } from './testStore';
import { collectScoreNames } from '../utils/scoreParsing';

export interface ReportFolder {
  id: string;
  name: string;
  parentId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TestReport {
  id: string;
  name: string;
  description?: string;
  /** 所属目录 ID，未分类目录兜底 */
  folderId?: string;
  createdAt: string;
  config: {
    host: string;
    iterationParams?: Array<{ id: string; name: string; mode: 'range' | 'custom'; start: number; end: number; step: number; values: string[] }>;
    adjustmentCommands?: Array<{ id: string; name: string; target: string; sessionId: string | null; command: string; parameterName: string }>;
    // 兼容旧数据
    startPower?: number;
    endPower?: number;
    step?: number;
  };
  results: TestResult[];
  /** 摘要模式下的统计值（此时 results 为空数组） */
  resultSummary?: { count: number; scoreNames: string[]; bestScores: Record<string, number>; bestScore?: number };
  /** 关联的原始任务ID，用于日志下载 */
  jobId?: string;
  chartData?: {
    powerData: number[];
    scoreData: number[];
    /** 命名多分数序列：分数名 → 每轮数值 */
    scoreSeries?: Record<string, Array<number | null>>;
  };
  monitorResults?: Record<string, {
    commandId: string;
    commandName: string;
    dataPoints: Array<{ timestamp: string; value: number; raw: string }>;
    dataPointsCount?: number;
    averageValue: number;
  }>;
  /** 环境信息，例如 CPU、网卡、磁盘等键值对 */
  environment?: Record<string, string>;
  stageId?: string;
  stageName?: string;
  /** 自定义平均值计算范围覆盖，key 为 commandId */
  customAvgRanges?: Record<string, { avgStart?: number; avgEnd?: number }>;
}

export interface FolderTreeNode {
  key: string;
  title: string;
  children?: FolderTreeNode[];
  isLeaf?: boolean;
  data: ReportFolder;
}

const DEFAULT_FOLDER_ID = 'uncategorized';

export interface FetchReportsOptions {
  /** 目录 ID（含子目录）；为空表示全部 */
  folderId?: string | null;
  /** 搜索关键字 */
  keyword?: string;
  /** 返回条数 */
  limit?: number;
  /** 起始偏移 */
  offset?: number;
  /** 摘要模式：只回名称/配置/轮数与分数统计，不返回每轮明细（选择器、分析页用） */
  summary?: boolean;
}

interface TestReportState {
  reports: TestReport[];
  folders: ReportFolder[];
  isLoading: boolean;
  selectedFolderId: string | null;
  /** 当前查询条件下的报告总数（分页用） */
  totalReports: number;
  /** 每个目录下的报告数量（含子目录），用于目录树计数 */
  folderCounts: Record<string, number>;

  // Actions
  /** 不传参数时加载全部报告（分析页等场景）；传 folderId/limit 时按目录分页加载 */
  fetchReports: (opts?: FetchReportsOptions) => Promise<void>;
  addReport: (report: Omit<TestReport, 'id' | 'createdAt'>) => Promise<void>;
  removeReport: (id: string) => Promise<void>;
  updateReport: (id: string, data: { name?: string; description?: string; folderId?: string; environment?: Record<string, string> }) => Promise<void>;
  updateReportCustomAvgRanges: (id: string, ranges: Record<string, { avgStart?: number; avgEnd?: number }>) => Promise<{ success: boolean; message: string }>;
  moveReportToFolder: (reportId: string, folderId: string) => Promise<void>;
  getReportById: (id: string) => TestReport | undefined;
  getReportsByFolder: (folderId: string | null) => TestReport[];
  searchReports: (folderId: string | null, keyword: string) => TestReport[];
  exportReport: (id: string) => string;

  // Folder actions
  fetchFolders: () => Promise<void>;
  createFolder: (parentId: string | null, name: string) => Promise<ReportFolder>;
  renameFolder: (id: string, name: string) => Promise<void>;
  deleteFolder: (id: string) => Promise<void>;
  getDefaultFolderId: () => string;
  getFolderById: (id: string) => ReportFolder | undefined;
  getFolderTree: () => FolderTreeNode[];
  getSelectedFolderId: () => string | null;
  setSelectedFolderId: (folderId: string | null) => void;
  buildFolderTreeOptions: () => { value: string; title: string; children?: any[] }[];
}

export const DEFAULT_FOLDER_NAME = '未分类';

export function isDefaultFolder(folderId?: string | null) {
  return folderId === DEFAULT_FOLDER_ID;
}

const REPORT_SCORE_COLORS = ['#1890ff', '#52c41a', '#fa8c16', '#f5222d', '#722ed1', '#13c2c2', '#eb2f96', '#fa541c'];

// 生成ECharts配置（支持多命名分数：每个分数名一条曲线）
export const generateChartOption = (report: TestReport) => {
  const labels = report.results.map((r) => r.iterationLabel || `${r.power}`);
  const scoreNames = collectScoreNames(report.results);

  const base = {
    title: {
      text: report.name,
      subtext: `测试主机: ${report.config.host}`,
      left: 'center',
    },
    grid: {
      left: '3%',
      right: '4%',
      bottom: scoreNames.length > 1 ? '12%' : '3%',
      containLabel: true,
    },
    xAxis: {
      type: 'category' as const,
      name: '迭代',
      data: labels,
      boundaryGap: false,
    },
    yAxis: {
      type: 'value' as const,
      name: '分数',
    },
  };

  // 无命名分数：沿用单曲线「性能分数」
  if (scoreNames.length === 0) {
    return {
      ...base,
      tooltip: {
        trigger: 'axis',
        formatter: (params: any[]) => {
          const data = params[0];
          return `迭代: ${data.dataIndex + 1}<br/>参数: ${labels[data.dataIndex]}<br/>分数: ${data.value}`;
        },
      },
      series: [
        {
          name: '性能分数',
          type: 'line',
          data: report.results.map((r) => r.score),
          smooth: true,
          symbol: 'circle',
          symbolSize: 8,
          lineStyle: { width: 2, color: '#1890ff' },
          itemStyle: { color: '#1890ff' },
          areaStyle: {
            color: {
              type: 'linear',
              x: 0,
              y: 0,
              x2: 0,
              y2: 1,
              colorStops: [
                { offset: 0, color: 'rgba(24,144,255,0.3)' },
                { offset: 1, color: 'rgba(24,144,255,0.05)' },
              ],
            },
          },
        },
      ],
    };
  }

  return {
    ...base,
    tooltip: {
      trigger: 'axis',
      formatter: (params: any[]) => {
        const idx = params[0]?.dataIndex ?? 0;
        return [
          `迭代: ${idx + 1}`,
          `参数: ${labels[idx]}`,
          ...params.map((p: any) => `${p.seriesName}: ${p.value ?? '--'}`),
        ].join('<br/>');
      },
    },
    legend: { type: 'scroll', top: 28 },
    series: scoreNames.map((name, idx) => {
      const color = REPORT_SCORE_COLORS[idx % REPORT_SCORE_COLORS.length];
      return {
        name,
        type: 'line',
        data: report.results.map((r) => r.scores?.[name] ?? null),
        smooth: true,
        symbol: 'circle',
        symbolSize: 8,
        connectNulls: true,
        lineStyle: { width: 2, color },
        itemStyle: { color },
      };
    }),
  };
};

// 导出报告为JSON
export const exportReportToJSON = (report: TestReport): string => {
  return JSON.stringify(
    {
      ...report,
      exportTime: new Date().toISOString(),
      version: '1.0',
    },
    null,
    2
  );
};

// 构建 Antd Tree 需要的目录树结构（visited 防循环引用导致无限递归栈溢出）
function buildTree(folders: ReportFolder[], parentId: string | null = null, visited = new Set<string>()): FolderTreeNode[] {
  return folders
    .filter((f) => f.parentId === parentId && !visited.has(f.id))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
    .map((f) => {
      const nextVisited = new Set(visited);
      nextVisited.add(f.id);
      return {
        key: f.id,
        title: f.name,
        data: f,
        children: buildTree(folders, f.id, nextVisited),
      };
    })
    .map((node) => (node.children && node.children.length ? node : { ...node, isLeaf: true }));
}

function buildTreeOptions(folders: ReportFolder[], parentId: string | null = null, visited = new Set<string>()): { value: string; title: string; children?: any[] }[] {
  return folders
    .filter((f) => f.parentId === parentId && !visited.has(f.id))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
    .map((f) => {
      const nextVisited = new Set(visited);
      nextVisited.add(f.id);
      const children = buildTreeOptions(folders, f.id, nextVisited);
      const option: { value: string; title: string; children?: any[] } = { value: f.id, title: f.name };
      if (children.length) option.children = children;
      return option;
    });
}

export const useTestReportStore = create<TestReportState>()(
  (set, get) => ({
    reports: [],
    folders: [],
    isLoading: false,
    selectedFolderId: null,
    totalReports: 0,
    folderCounts: {},

    fetchReports: async (opts = {}) => {
      set({ isLoading: true });
      try {
        const params = new URLSearchParams();
        if (opts.folderId) params.set('folderId', opts.folderId);
        if (opts.keyword) params.set('keyword', opts.keyword);
        if (opts.limit !== undefined) params.set('limit', String(opts.limit));
        if (opts.offset !== undefined) params.set('offset', String(opts.offset));
        if (opts.summary) params.set('summary', 'true');
        const query = params.toString();

        const [reportsRes, foldersRes] = await Promise.all([
          fetch(`/api/test/reports${query ? `?${query}` : ''}`),
          fetch('/api/test/report-folders'),
        ]);
        const reportsData = await reportsRes.json();
        const foldersData = await foldersRes.json();

        if (reportsData.success && Array.isArray(reportsData.reports)) {
          set({
            reports: reportsData.reports,
            totalReports: typeof reportsData.total === 'number'
              ? reportsData.total
              : reportsData.reports.length,
            folderCounts: reportsData.folderCounts || {},
          });
        }
        if (foldersData.success && Array.isArray(foldersData.folders)) {
          set({ folders: foldersData.folders });
        }
      } catch (error) {
        console.error('Failed to fetch reports or folders:', error);
      } finally {
        set({ isLoading: false });
      }
    },

    fetchFolders: async () => {
      try {
        const res = await fetch('/api/test/report-folders');
        const data = await res.json();
        if (data.success && Array.isArray(data.folders)) {
          set({ folders: data.folders });
        }
      } catch (error) {
        console.error('Failed to fetch folders:', error);
      }
    },

    addReport: async (reportData) => {
      // 上报前剔除原始采样点，避免 list 模式长参数导致请求体/后端 JSON 超限
      const trimmedResults = reportData.results?.map((r: any) => {
        if (!r.monitorResults) return r;
        const monitorResults: Record<string, {
          commandId: string;
          commandName: string;
          dataPoints: Array<{ timestamp: string; value: number; raw: string }>;
          averageValue: number;
        }> = {};
        for (const [key, mr] of Object.entries(r.monitorResults as Record<string, {
          commandId: string;
          commandName: string;
          dataPoints: Array<{ timestamp: string; value: number; raw: string }>;
          averageValue: number;
        }>)) {
          monitorResults[key] = {
            commandId: mr.commandId,
            commandName: mr.commandName,
            averageValue: mr.averageValue,
            dataPoints: [],
          };
        }
        return { ...r, monitorResults };
      });

      const payload = {
        ...reportData,
        results: trimmedResults ?? reportData.results,
      };
      console.log('[testReportStore] addReport payload:', {
        name: payload.name,
        jobId: payload.jobId,
        stageId: payload.stageId,
        resultsCount: payload.results?.length,
        bodySize: (() => { try { return JSON.stringify(payload).length; } catch { return -1; } })(),
      });

      const response = await fetch('/api/test/reports', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      console.log('[testReportStore] addReport response status:', response.status);
      const data = await response.json();
      console.log('[testReportStore] addReport response data:', data);
      if (!data.success) {
        throw new Error(data.message || '保存失败');
      }

      // 不在此处拉取全量列表：报告管理弹窗打开时会按当前目录分页加载，
      // 避免历史报告很多时每次保存都触发一次全量请求。
    },

    removeReport: async (id) => {
      const response = await fetch(`/api/test/reports?id=${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });

      const data = await response.json();
      if (!data.success) {
        throw new Error(data.message || '删除失败');
      }

      // 本地移除，避免重新拉取列表（分页模式下由调用方决定是否刷新当前页）
      set((state) => ({
        reports: state.reports.filter((r) => r.id !== id),
        totalReports: Math.max(0, state.totalReports - 1),
      }));
    },

    updateReport: async (id, data) => {
      const response = await fetch('/api/test/reports', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, ...data }),
      });

      const resData = await response.json();
      if (!resData.success) {
        throw new Error(resData.message || '更新失败');
      }

      // 本地更新，避免重新拉取列表
      set((state) => ({
        reports: state.reports.map((r) => (r.id === id ? { ...r, ...data } : r)),
      }));
    },

    updateReportCustomAvgRanges: async (id, ranges) => {
      const response = await fetch('/api/test/reports', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, customAvgRanges: ranges }),
      });

      const resData = await response.json();
      if (resData.success) {
        set((state) => ({
          reports: state.reports.map((r) =>
            r.id === id ? { ...r, ...resData.report, customAvgRanges: resData.customAvgRanges } : r
          ),
        }));
      }
      return { success: resData.success, message: resData.message };
    },

    moveReportToFolder: async (reportId, folderId) => {
      return get().updateReport(reportId, { folderId });
    },

    getReportById: (id) => {
      return get().reports.find((r) => r.id === id);
    },

    getReportsByFolder: (folderId) => {
      const reports = get().reports;
      if (!folderId) return reports;
      const folders = get().folders;
      const descendantIds = new Set([folderId]);
      const visited = new Set<string>();
      const collect = (parentId: string) => {
        if (visited.has(parentId)) return;
        visited.add(parentId);
        for (const f of folders) {
          if (f.parentId === parentId) {
            descendantIds.add(f.id);
            collect(f.id);
          }
        }
      };
      collect(folderId);
      return reports.filter((r) => {
        const id = r.folderId || DEFAULT_FOLDER_ID;
        return descendantIds.has(id);
      });
    },

    searchReports: (folderId, keyword) => {
      const reports = get().getReportsByFolder(folderId);
      if (!keyword.trim()) return reports;

      const lowerKeyword = keyword.toLowerCase();
      return reports.filter(
        (r) =>
          r.name.toLowerCase().includes(lowerKeyword) ||
          r.description?.toLowerCase().includes(lowerKeyword) ||
          r.config.host.toLowerCase().includes(lowerKeyword)
      );
    },

    exportReport: (id) => {
      const report = get().reports.find((r) => r.id === id);
      if (!report) return '';
      return exportReportToJSON(report);
    },

    createFolder: async (parentId, name) => {
      const response = await fetch('/api/test/report-folders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ parentId, name }),
      });
      const data = await response.json();
      if (!data.success) {
        throw new Error(data.message || '创建目录失败');
      }
      await get().fetchFolders();
      return data.folder;
    },

    renameFolder: async (id, name) => {
      const response = await fetch('/api/test/report-folders', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, name }),
      });
      const data = await response.json();
      if (!data.success) {
        throw new Error(data.message || '重命名目录失败');
      }
      await get().fetchFolders();
    },

    deleteFolder: async (id) => {
      const response = await fetch(`/api/test/report-folders?id=${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      const data = await response.json();
      if (!data.success) {
        throw new Error(data.message || '删除目录失败');
      }
      // 只刷新目录树（报告列表由调用方按当前目录分页重新加载）
      await get().fetchFolders();
      // 若当前选中目录被删除，重置为未分类
      set((state) => ({
        selectedFolderId: state.selectedFolderId === id ? DEFAULT_FOLDER_ID : state.selectedFolderId,
      }));
    },

    getDefaultFolderId: () => DEFAULT_FOLDER_ID,

    getFolderById: (id) => {
      return get().folders.find((f) => f.id === id);
    },

    getFolderTree: () => {
      return buildTree(get().folders, null);
    },

    getSelectedFolderId: () => {
      return get().selectedFolderId || DEFAULT_FOLDER_ID;
    },

    setSelectedFolderId: (folderId) => {
      set({ selectedFolderId: folderId });
    },

    buildFolderTreeOptions: () => {
      return buildTreeOptions(get().folders, null);
    },
  })
);
