'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  Card,
  Table,
  Tag,
  Button,
  Space,
  Progress,
  Typography,
  Empty,
  Badge,
  Tooltip,
  Spin,
  message,
  Modal,
  Form,
  Input,
  TreeSelect,
  Popconfirm,
  Tabs,
  Select,
  DatePicker,
  Checkbox,
} from 'antd';
import {
  EyeOutlined,
  StopOutlined,
  DeleteOutlined,
  ReloadOutlined,
  ExperimentOutlined,
  ArrowLeftOutlined,
  PlayCircleOutlined,
  FileTextOutlined,
  DownloadOutlined,
} from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
import { useTestJobStore, type Job, type FetchJobsOptions } from '../../../src/stores/testJobStore';
import { useTestReportStore, type TestReport } from '../../../src/stores/testReportStore';
import useMaximizableModal from '../../../src/hooks/useMaximizableModal';
import { collectScoreNames } from '../../../src/utils/scoreParsing';
import { downloadTextFile } from '../../../src/utils/clipboard';
import { buildOptimizeExportCsv, buildOptimizeExportFilename } from '../../../src/utils/optimizeExport';
import dayjs, { type Dayjs } from 'dayjs';

const { Title, Text } = Typography;

/** 任务列表每页条数（服务端分页，避免历史任务多时一次性拉全量） */
const PAGE_SIZE = 10;

type JobCategory = 'test' | 'optimize';

/** 筛选条件（全局筛选：在归档范围内匹配，再分页） */
interface JobFilters {
  keyword: string;
  host: string;
  dateRange: [Dayjs, Dayjs] | null;
}

const EMPTY_FILTERS: JobFilters = { keyword: '', host: '', dateRange: null };

/** 判断筛选条件是否为空 */
function isFilterEmpty(f: JobFilters): boolean {
  return !f.keyword.trim() && !f.host.trim() && !f.dateRange;
}

/** 任务中心列表状态在 sessionStorage 的键：进详情再返回时用于定位回原位置 */
const LIST_STATE_KEY = 'blue_sky_jobs_list_state';

interface SavedListState {
  category: JobCategory;
  archive: string;
  filterDraft: { keyword: string; host: string; dateRange: [string, string] | null };
  filters: { keyword: string; host: string; dateRange: [string, string] | null };
  page: number;
}

function serializeFilters(f: JobFilters): SavedListState['filters'] {
  return {
    keyword: f.keyword,
    host: f.host,
    dateRange: f.dateRange ? [f.dateRange[0].toISOString(), f.dateRange[1].toISOString()] : null,
  };
}

function deserializeFilters(f?: SavedListState['filters'] | null): JobFilters {
  if (!f) return EMPTY_FILTERS;
  const range = f.dateRange;
  return {
    keyword: f.keyword || '',
    host: f.host || '',
    dateRange: range && range[0] && range[1] ? [dayjs(range[0]), dayjs(range[1])] : null,
  };
}

export default function JobListPage() {
  const router = useRouter();
  const { jobs, totalJobs, archives, isLoading, fetchJobs, abortJob, resumeJob, deleteJob, batchDeleteJobs, deleteJobsByFilter, deleteJobsByStatus } = useTestJobStore();

  // 任务分类：用例测试 / 自动寻优（贝叶斯寻优 + 因子挖掘）分开列表展示。
  // 默认用例测试；挂载后按 URL 的 ?category= 切到对应分类（避免 useSearchParams 需 Suspense 包裹）。
  const [category, setCategory] = useState<JobCategory>('test');
  // 归档范围：current=当月（默认），all=全部，YYYY-MM=指定月份
  const [archive, setArchive] = useState<string>('current');
  // 筛选草稿（输入中）与已应用条件（点击查询后生效）
  const [filterDraft, setFilterDraft] = useState<JobFilters>(EMPTY_FILTERS);
  const [filters, setFilters] = useState<JobFilters>(EMPTY_FILTERS);

  useEffect(() => {
    const param = new URLSearchParams(window.location.search).get('category');
    if (param === 'optimize') setCategory('optimize');
  }, []);
  const { addReport, buildFolderTreeOptions, getSelectedFolderId, fetchFolders } = useTestReportStore();
  const [refreshing, setRefreshing] = useState(false);
  const [selectedRowKeys, setSelectedRowKeys] = useState<React.Key[]>([]);
  /** 是否处于「全选当前筛选范围」：true 时不保存具体 ID，删除时按同一套筛选条件交给服务端解析，
   *  避免把整月上百个 ID 逐个拼进 URL / 塞进前端内存。 */
  const [selectAllScope, setSelectAllScope] = useState(false);
  const [saveModalJob, setSaveModalJob] = useState<Job | null>(null);
  const [saveLoading, setSaveLoading] = useState(false);
  const [saveForm] = Form.useForm();
  const [page, setPage] = useState(1);
  // 首次挂载时从 sessionStorage 恢复上次列表位置（从详情页返回时定位回原页面）
  const [stateRestored, setStateRestored] = useState(false);

  useEffect(() => {
    // 仅「从详情页返回」时恢复列表位置（?from=detail），从侧边栏等入口进入则用默认状态
    const params = new URLSearchParams(window.location.search);
    if (params.get('from') !== 'detail') {
      setStateRestored(true);
      return;
    }
    try {
      const raw = sessionStorage.getItem(LIST_STATE_KEY);
      if (raw) {
        const saved = JSON.parse(raw) as Partial<SavedListState>;
        if (saved.category === 'test' || saved.category === 'optimize') setCategory(saved.category);
        if (typeof saved.archive === 'string') setArchive(saved.archive);
        setFilterDraft(deserializeFilters(saved.filterDraft));
        setFilters(deserializeFilters(saved.filters));
        if (typeof saved.page === 'number' && saved.page > 0) setPage(saved.page);
      }
    } catch {
      // 忽略损坏的缓存，按默认状态展示
    }
    // 去掉 from 标记，避免之后刷新页面再次套用旧的列表位置
    params.delete('from');
    const nextUrl = `${window.location.pathname}${params.toString() ? `?${params.toString()}` : ''}`;
    window.history.replaceState(null, '', nextUrl);
    setStateRestored(true);
  }, []);

  const saveModal = useMaximizableModal({ minWidth: 700 });

  // 列表页只需要摘要（不含每轮结果明细）与当前页数据，避免历史任务多时撑爆内存
  const loadPage = useCallback(
    (targetPage: number, cat: JobCategory, arc: string, f: JobFilters) =>
      fetchJobs({
        includeLogs: false,
        includeDataPoints: false,
        summary: true,
        limit: PAGE_SIZE,
        offset: (targetPage - 1) * PAGE_SIZE,
        category: cat,
        archive: arc,
        keyword: f.keyword.trim() || undefined,
        host: f.host.trim() || undefined,
        startDate: f.dateRange ? f.dateRange[0].startOf('day').toISOString() : undefined,
        endDate: f.dateRange ? f.dateRange[1].endOf('day').toISOString() : undefined,
      }),
    [fetchJobs],
  );

  /** 当前筛选范围（不含分页），「全选当前范围」与按范围删除共用 */
  const scopeOptions = useCallback(
    (): Omit<FetchJobsOptions, 'limit' | 'offset'> => ({
      category,
      archive,
      keyword: filters.keyword.trim() || undefined,
      host: filters.host.trim() || undefined,
      startDate: filters.dateRange ? filters.dateRange[0].startOf('day').toISOString() : undefined,
      endDate: filters.dateRange ? filters.dateRange[1].endOf('day').toISOString() : undefined,
    }),
    [category, archive, filters],
  );

  /** 表头复选框：勾选=已全选当前筛选范围；半选=仅勾选了部分行（含某页全选） */
  const headerChecked = selectAllScope;
  const headerIndeterminate = !selectAllScope && selectedRowKeys.length > 0;

  /** 表头复选框点击：进入/退出「全选当前筛选范围」 */
  const handleToggleSelectAll = () => {
    if (headerChecked) {
      setSelectAllScope(false);
      setSelectedRowKeys([]);
      return;
    }
    setSelectAllScope(true);
    // 把当前页可见行标为选中，让勾选态一目了然
    setSelectedRowKeys(jobs.map((j) => j.id));
  };

  // 「全选范围」状态下翻页/轮询刷新时，把当前页的行标为选中，避免视觉上像没选中
  useEffect(() => {
    if (!selectAllScope) return;
    setSelectedRowKeys((prev) => {
      const next = jobs.map((j) => j.id);
      return next.length === prev.length && next.every((id, i) => id === prev[i]) ? prev : next;
    });
  }, [selectAllScope, jobs]);

  useEffect(() => {
    if (!stateRestored) return;
    loadPage(page, category, archive, filters);
    // 自动刷新（只刷新当前页）。标签页隐藏时跳过：
    // 浏览器会把后台定时器节流到分钟级，继续请求只会白占服务端（每 3 秒一次全量筛选），
    // 切回前台时立即补一次，数据不会陈旧。
    const interval = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      loadPage(page, category, archive, filters);
    }, 3000);
    const onVisible = () => {
      if (!document.hidden) loadPage(page, category, archive, filters);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [loadPage, page, category, archive, filters, stateRestored]);

  // 进入详情前记录当前列表位置，返回任务中心时据此恢复
  const goToDetail = (id: string) => {
    try {
      const state: SavedListState = {
        category,
        archive,
        filterDraft: serializeFilters(filterDraft),
        filters: serializeFilters(filters),
        page,
      };
      sessionStorage.setItem(LIST_STATE_KEY, JSON.stringify(state));
    } catch {
      // 忽略存储失败，仍可正常跳转
    }
    router.push(`/test/jobs/${id}`);
  };

  // 切换分类时回到第一页并清空选择，同时同步 URL 便于刷新保持
  const handleCategoryChange = (next: string) => {
    const cat = next as JobCategory;
    setCategory(cat);
    setPage(1);
    clearSelection();
    // 切换分类后归档清单会变化，回到「当月」
    setArchive('current');
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      url.searchParams.set('category', cat);
      window.history.replaceState(null, '', url.toString());
    }
  };

  // 应用筛选：全局匹配后回到第一页
  const handleApplyFilters = () => {
    setFilters(filterDraft);
    setPage(1);
    clearSelection();
  };

  // 重置筛选
  const handleResetFilters = () => {
    setFilterDraft(EMPTY_FILTERS);
    setFilters(EMPTY_FILTERS);
    setPage(1);
    clearSelection();
  };

  // 总数变化导致当前页越界时回到最后一页（totalJobs 为 0 说明数据尚未加载，避免把恢复的页码重置为 1）
  useEffect(() => {
    if (!stateRestored || totalJobs <= 0) return;
    const maxPage = Math.max(1, Math.ceil(totalJobs / PAGE_SIZE));
    if (page > maxPage) setPage(maxPage);
  }, [totalJobs, page, stateRestored]);

  const handleRefresh = async () => {
    setRefreshing(true);
    await loadPage(page, category, archive, filters);
    setRefreshing(false);
  };

  const handleAbort = async (id: string) => {
    await abortJob(id);
    message.info('已发送中止请求');
  };

  const handleResume = async (id: string) => {
    try {
      await resumeJob(id);
      message.success('任务已恢复，将保留已完成的数据并从中止处继续执行');
    } catch (err) {
      message.error(err instanceof Error ? err.message : '恢复任务失败');
    }
  };

  const handleDelete = async (id: string) => {
    await deleteJob(id);
    message.success('已删除任务');
  };

  /** 导出寻优任务已测参数组合与真实分数（列表为摘要模式，需按需拉取完整结果） */
  const handleExport = async (job: Job) => {
    try {
      const res = await fetch(
        `/api/test/jobs/${job.id}?includeLogs=false&includeDataPoints=false&includeConfig=true&includeResults=true`,
      );
      const data = await res.json();
      if (!data.success || !data.job) {
        throw new Error(data.message || '获取任务结果失败');
      }
      const fullJob = data.job as Job;
      const csv = buildOptimizeExportCsv(fullJob);
      if (!csv) {
        message.warning('该任务没有可导出的参数定义');
        return;
      }
      if (fullJob.results.filter((r) => r.status === 'success').length === 0) {
        message.warning('没有已实测的有效结果可导出');
        return;
      }
      downloadTextFile(csv, buildOptimizeExportFilename(fullJob), 'text/csv;charset=utf-8');
    } catch (err) {
      message.error(err instanceof Error ? err.message : '导出失败');
    }
  };

  /** 清空选择（含「全选当前范围」标志），切换分类/归档/筛选时调用 */
  const clearSelection = () => {
    setSelectedRowKeys([]);
    setSelectAllScope(false);
  };

  /** 要删除的任务数：全选范围时取服务端总数，否则取已选行数 */
  const deleteCount = selectAllScope ? totalJobs : selectedRowKeys.length;

  const handleBatchDelete = async () => {
    if (selectAllScope) {
      // 服务端按同一套筛选条件解析目标集合，并跳过运行中的任务
      try {
        const result = await deleteJobsByFilter(scopeOptions());
        clearSelection();
        if (result.deleted.length > 0) {
          message.success(
            `已删除 ${result.deleted.length} 个任务${result.skipped > 0 ? `，跳过 ${result.skipped} 个运行中任务` : ''}`,
          );
        } else {
          message.info('当前筛选范围内没有可删除的任务');
        }
      } catch (err) {
        message.error(err instanceof Error ? err.message : '删除失败');
      }
      return;
    }
    if (selectedRowKeys.length === 0) {
      message.warning('请先选择要删除的任务');
      return;
    }
    const result = await batchDeleteJobs(selectedRowKeys as string[]);
    clearSelection();
    if (result.deleted.length > 0) {
      message.success(`已删除 ${result.deleted.length} 个任务`);
    }
    if (result.failed.length > 0) {
      message.warning(`${result.failed.length} 个任务不存在`);
    }
  };

  const handleClearFailedJobs = async () => {
    const result = await deleteJobsByStatus(['error', 'aborted'], category);
    if (result.deleted.length > 0) {
      message.success(`已清空 ${result.deleted.length} 个失败任务`);
    } else {
      message.info('没有可清空的失败任务');
    }
  };

  const handleSaveReport = async (job: Job) => {
    setSaveModalJob(job);
    fetchFolders();
    saveForm.setFieldsValue({
      name: `${job.name} 报告`,
      description: '',
      folderId: getSelectedFolderId() || 'uncategorized',
    });
  };

  const handleSaveReportSubmit = async () => {
    if (!saveModalJob) return;
    const values = await saveForm.validateFields();
    setSaveLoading(true);
    try {
      // 列表页使用摘要模式（不含每轮结果明细），保存报告前按需拉取该任务的完整结果
      let fullJob = saveModalJob;
      if (saveModalJob.resultSummary || fullJob.results.length === 0) {
        // 保存报告不需要内联采样点：服务端按 jobId 从磁盘读取，避免超大任务序列化超限
        const res = await fetch(
          `/api/test/jobs/${saveModalJob.id}?includeLogs=false&includeDataPoints=false`
        );
        const data = await res.json();
        if (!data.success || !data.job) {
          throw new Error(data.message || '获取任务结果失败');
        }
        fullJob = data.job as Job;
      }
      const stages = fullJob.config.stages;
      const isPipeline = stages && stages.length > 0;
      if (isPipeline) {
        let savedCount = 0;
        for (const stage of stages.slice().sort((a, b) => a.order - b.order)) {
          const sr = fullJob.stageResults?.[stage.id];
          // 阶段明细优先取 job.results 里带 stageId 的行（服务端已剔除重复的阶段结果）
          const stageRows = fullJob.results.filter((r) => r.stageId === stage.id);
          const stageResultRows = stageRows.length > 0 ? stageRows : (sr?.results || []);
          if (stageResultRows.length === 0) continue;
          await addReport({
            name: `${values.name} - ${stage.name}`,
            description: values.description,
            folderId: values.folderId,
            config: {
              host: fullJob.config.host,
              iterationParams: stage.iterationParams,
              adjustmentCommands: (stage.adjustmentCommands || []).map((cmd) => ({
                ...cmd,
                sessionId: cmd.sessionId ?? null,
              })),
            },
            results: stageResultRows as TestReport['results'],
            jobId: fullJob.id,
            stageId: stage.id,
            stageName: stage.name,
          });
          savedCount++;
        }
        if (savedCount > 0) {
          message.success(`已保存 ${savedCount} 个阶段报告`);
        } else {
          message.warning('没有可保存的阶段报告');
        }
      } else {
        if (fullJob.results.length === 0) {
          message.warning('没有可保存的结果');
          setSaveLoading(false);
          return;
        }
        await addReport({
          name: values.name,
          description: values.description,
          folderId: values.folderId,
          config: fullJob.config as TestReport['config'],
          results: fullJob.results as TestReport['results'],
          jobId: fullJob.id,
        });
        message.success('报告已保存');
      }
      setSaveModalJob(null);
      saveForm.resetFields();
    } catch (err) {
      console.error('[JobListPage] Save report failed:', err);
      message.error('保存报告失败: ' + (err instanceof Error ? err.message : String(err)));
    } finally {
      setSaveLoading(false);
    }
  };

  const getStatusTag = (status: Job['status']) => {
    switch (status) {
      case 'running':
        return <Badge status="processing" text="运行中" />;
      case 'queued':
        return <Badge status="default" color="orange" text="排队中" />;
      case 'pending':
        return <Badge status="warning" text="等待中" />;
      case 'completed':
        return <Badge status="success" text="已完成" />;
      case 'aborted':
        return <Badge status="default" text="已中止" />;
      case 'error':
        return <Badge status="error" text="出错" />;
      default:
        return <Badge status="default" text={status} />;
    }
  };

  const columns: ColumnsType<Job> = [
    {
      title: '任务名称',
      dataIndex: 'name',
      key: 'name',
      width: 220,
      render: (name, record) => (
        <Space direction="vertical" size={0}>
          <Text strong>{name}</Text>
          <Text type="secondary" style={{ fontSize: 11 }}>{record.id}</Text>
        </Space>
      ),
    },
    {
      title: '目标主机',
      dataIndex: ['config', 'host'],
      key: 'host',
      width: 140,
      render: (host) => <Tag color="blue">{host}</Tag>,
    },
    {
      title: '状态',
      dataIndex: 'status',
      key: 'status',
      width: 190,
      render: (status, record) => (
        <Space direction="vertical" size={0}>
          {getStatusTag(status)}
          {record.status === 'queued' && (
            <Text type="secondary" style={{ fontSize: 11 }}>
              等待主机 {record.config?.host || ''} 空闲后自动开始
            </Text>
          )}
          {record.status === 'pending' && record.scheduledStartAt && (
            <Text type="secondary" style={{ fontSize: 11 }}>
              定时 {new Date(record.scheduledStartAt).toLocaleString()}
            </Text>
          )}
        </Space>
      ),
    },
    {
      title: '进度',
      key: 'progress',
      width: 200,
      render: (_, record) => {
        const { currentIteration, totalIterations, currentLabel } = record.progress;
        const percent = totalIterations > 0 ? Math.round((currentIteration / totalIterations) * 100) : 0;
        return (
          <Space direction="vertical" size={2} style={{ width: '100%' }}>
            <Progress
              percent={percent}
              size="small"
              status={record.status === 'error' ? 'exception' : record.status === 'running' ? 'active' : 'success'}
            />
            <Text type="secondary" style={{ fontSize: 11 }}>
              {currentIteration} / {totalIterations} {currentLabel ? `(${currentLabel})` : ''}
            </Text>
          </Space>
        );
      },
    },
    {
      title: '结果',
      key: 'results',
      width: 120,
      render: (_, record) => {
        // 摘要模式：使用服务端返回的统计值，避免把每轮结果明细拉到前端
        const summary = record.resultSummary;
        const successCount = summary ? summary.successCount : record.results.filter(r => r.status === 'success').length;
        const errorCount = summary ? summary.errorCount : record.results.filter(r => r.status === 'error').length;
        return (
          <Space>
            <Tag color="success">成功 {successCount}</Tag>
            {errorCount > 0 && <Tag color="error">失败 {errorCount}</Tag>}
          </Space>
        );
      },
    },
    {
      title: '分数',
      key: 'scores',
      width: 220,
      render: (_, record) => {
        const summary = record.resultSummary;
        if (summary) {
          if (summary.successCount === 0) return '-';
          if (summary.scoreNames.length === 0) {
            return <Text strong style={{ color: '#52c41a' }}>最高 {summary.bestScore}</Text>;
          }
          return (
            <Space size={[4, 4]} wrap>
              {summary.scoreNames.map((name) => {
                const best = summary.bestScores[name];
                return (
                  <Tag key={name} color="green">
                    {name}: <strong>{Number.isFinite(best) ? best : '-'}</strong>
                  </Tag>
                );
              })}
            </Space>
          );
        }
        const successResults = record.results.filter((r) => r.status === 'success');
        if (successResults.length === 0) return '-';
        const names = collectScoreNames(successResults);
        if (names.length === 0) {
          const best = Math.max(...successResults.map((r) => r.score));
          return <Text strong style={{ color: '#52c41a' }}>最高 {best}</Text>;
        }
        // 每个命名分数取所有迭代中的最大值
        return (
          <Space size={[4, 4]} wrap>
            {names.map((name) => {
              const best = Math.max(
                ...successResults.map((r) => r.scores?.[name] ?? -Infinity),
              );
              return (
                <Tag key={name} color="green">
                  {name}: <strong>{Number.isFinite(best) ? best : '-'}</strong>
                </Tag>
              );
            })}
          </Space>
        );
      },
    },
    {
      title: '创建时间',
      dataIndex: 'createdAt',
      key: 'createdAt',
      width: 170,
      render: (time) => new Date(time).toLocaleString(),
    },
    {
      title: '操作',
      key: 'action',
      width: 180,
      fixed: 'right',
      render: (_, record) => (
        <Space>
          <Tooltip title="查看详情">
            <Button
              type="primary"
              ghost
              size="small"
              icon={<EyeOutlined />}
              onClick={() => goToDetail(record.id)}
            >
              查看
            </Button>
          </Tooltip>
          {record.status === 'aborted' && (
            <Tooltip title="恢复任务">
              <Button
                type="primary"
                size="small"
                icon={<PlayCircleOutlined />}
                onClick={() => handleResume(record.id)}
              >
                恢复
              </Button>
            </Tooltip>
          )}
          {(record.status === 'running' || record.status === 'pending' || record.status === 'queued') && (
            <Tooltip title={record.status === 'queued' ? '取消排队' : '中止任务'}>
              <Button
                danger
                size="small"
                icon={<StopOutlined />}
                onClick={() => handleAbort(record.id)}
              >
                {record.status === 'queued' ? '取消排队' : '中止'}
              </Button>
            </Tooltip>
          )}
          {(record.status === 'completed' || record.status === 'aborted' || record.status === 'error') &&
            record.config.kind !== 'optimization' && record.config.kind !== 'factor-mining' &&
            (record.resultSummary ? record.resultSummary.totalCount > 0 : record.results.length > 0) && (
            <Tooltip title="保存已跑完的结果为报告">
              <Button
                size="small"
                icon={<FileTextOutlined />}
                onClick={() => handleSaveReport(record)}
              >
                保存报告
              </Button>
            </Tooltip>
          )}
          {(record.status === 'completed' || record.status === 'aborted') &&
            (record.config.kind === 'optimization' || record.config.kind === 'factor-mining') && (
            <Tooltip title="导出已测参数值与真实分数（CSV）">
              <Button
                size="small"
                icon={<DownloadOutlined />}
                onClick={() => handleExport(record)}
              >
                导出
              </Button>
            </Tooltip>
          )}
          {(record.status === 'completed' || record.status === 'error' || record.status === 'aborted') && (
            <Tooltip title="删除任务">
              <Button
                size="small"
                icon={<DeleteOutlined />}
                onClick={() => handleDelete(record.id)}
              >
                删除
              </Button>
            </Tooltip>
          )}
        </Space>
      ),
    },
  ];

  return (
    <div style={{ padding: 16, height: '100%', overflow: 'auto' }}>
      <div style={{ marginBottom: 12 }}>
        <Button
          icon={<ArrowLeftOutlined />}
          onClick={() => router.push(category === 'optimize' ? '/optimize' : '/test')}
        >
          {category === 'optimize' ? '返回自动寻优' : '返回测试页面'}
        </Button>
      </div>
      <Card
        title={
          <Space>
            <ExperimentOutlined />
            <Title level={4} style={{ margin: 0 }}>任务中心</Title>
          </Space>
        }
        extra={
          <Space>
            {deleteCount > 0 && (
              <Popconfirm
                title={
                  selectAllScope
                    ? `确定删除当前筛选范围的全部 ${deleteCount} 个任务吗？相关数据（如采样点）也将被清理`
                    : `确定删除选中的 ${deleteCount} 个任务吗？相关数据（如采样点）也将被清理`
                }
                onConfirm={handleBatchDelete}
                okText="确定"
                cancelText="取消"
              >
                <Button danger size="small" icon={<DeleteOutlined />}>
                  {selectAllScope
                    ? `删除当前筛选全部 (${deleteCount})`
                    : `删除选中 (${deleteCount})`}
                </Button>
              </Popconfirm>
            )}
            <Popconfirm
              title={`确定清空当前分类（${category === 'optimize' ? '自动寻优' : '用例测试'}）所有失败（error/aborted）的任务吗？相关数据（如采样点）也将被清理`}
              onConfirm={handleClearFailedJobs}
              okText="确定"
              cancelText="取消"
            >
              <Button size="small" danger icon={<DeleteOutlined />}>
                清空失败任务
              </Button>
            </Popconfirm>
            <Button
              icon={<ReloadOutlined spin={refreshing} />}
              onClick={handleRefresh}
              loading={refreshing}
            >
              刷新
            </Button>
          </Space>
        }
      >
        <Tabs
          activeKey={category}
          onChange={handleCategoryChange}
          items={[
            { key: 'test', label: '用例测试' },
            { key: 'optimize', label: '自动寻优' },
          ]}
          tabBarStyle={{ marginBottom: 12 }}
        />
        {/* 归档 + 全局筛选：按月份归档历史任务，筛选在归档范围内全局匹配后分页 */}
        <Space wrap style={{ marginBottom: 12 }}>
          <Space size={4}>
            <Text type="secondary">归档</Text>
            <Select
              value={archive}
              onChange={(v) => { setArchive(v); setPage(1); clearSelection(); }}
              style={{ width: 200 }}
              options={[
                { value: 'current', label: '当月（不归档）' },
                { value: 'all', label: '全部任务' },
                ...archives
                  .filter((a) => !a.current)
                  .map((a) => ({ value: a.key, label: `${a.label}（${a.count}）` })),
              ]}
            />
          </Space>
          <Input
            allowClear
            placeholder="关键字：任务名 / ID / 主机"
            value={filterDraft.keyword}
            onChange={(e) => setFilterDraft((f) => ({ ...f, keyword: e.target.value }))}
            onPressEnter={handleApplyFilters}
            style={{ width: 220 }}
          />
          <Input
            allowClear
            placeholder="机器 IP"
            value={filterDraft.host}
            onChange={(e) => setFilterDraft((f) => ({ ...f, host: e.target.value }))}
            onPressEnter={handleApplyFilters}
            style={{ width: 160 }}
          />
          <DatePicker.RangePicker
            value={filterDraft.dateRange}
            onChange={(range) => setFilterDraft((f) => ({
              ...f,
              dateRange: range && range[0] && range[1] ? [range[0], range[1]] : null,
            }))}
            placeholder={['开始日期', '结束日期']}
          />
          <Button type="primary" onClick={handleApplyFilters}>查询</Button>
          {!isFilterEmpty(filters) && (
            <Button onClick={handleResetFilters}>重置</Button>
          )}
        </Space>
        <Spin spinning={isLoading && jobs.length === 0}>
          {jobs.length === 0 ? (
            <Empty description={category === 'optimize' ? '暂无自动寻优任务' : '暂无用例测试任务'} />
          ) : (
            <Table
              columns={columns}
              dataSource={jobs}
              rowKey="id"
              rowSelection={{
                selectedRowKeys,
                // 手动勾选任意行时退出「全选范围」语义，回到按行选择
                onChange: (keys) => {
                  setSelectAllScope(false);
                  setSelectedRowKeys(keys);
                },
                // 表头复选框：选中当前筛选范围（如整月归档）的全部任务，而不是仅当前页
                columnTitle: (
                  <Checkbox
                    checked={headerChecked}
                    indeterminate={headerIndeterminate}
                    disabled={totalJobs === 0}
                    onChange={handleToggleSelectAll}
                  />
                ),
              }}
              pagination={{
                current: page,
                pageSize: PAGE_SIZE,
                total: totalJobs || jobs.length,
                showSizeChanger: false,
                showTotal: (total) => `共 ${total} 个任务`,
                onChange: (nextPage) => setPage(nextPage),
              }}
              scroll={{ x: 1000 }}
              size="small"
            />
          )}
        </Spin>
      </Card>

      <Modal
        title={saveModal.renderTitle('保存测试报告')}
        open={!!saveModalJob}
        onCancel={() => {
          setSaveModalJob(null);
          saveForm.resetFields();
        }}
        onOk={handleSaveReportSubmit}
        confirmLoading={saveLoading}
        width={saveModal.width}
        style={saveModal.style}
        styles={{ body: saveModal.bodyStyle }}
        destroyOnClose
      >
        <Form form={saveForm} layout="vertical">
          <Form.Item
            name="name"
            label="报告名称"
            rules={[{ required: true, message: '请输入报告名称' }]}
          >
            <Input placeholder="例如：功耗迭代测试报告" />
          </Form.Item>
          <Form.Item
            name="folderId"
            label="保存目录"
            rules={[{ required: true, message: '请选择保存目录' }]}
          >
            <TreeSelect
              treeData={buildFolderTreeOptions()}
              placeholder="请选择保存目录"
              treeDefaultExpandAll
              allowClear={false}
              style={{ width: '100%' }}
            />
          </Form.Item>
          <Form.Item name="description" label="描述">
            <Input.TextArea placeholder="可选：添加测试说明" rows={3} />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
