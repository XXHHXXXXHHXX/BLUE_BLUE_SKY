'use client';

import React, { useState, useEffect, useRef } from 'react';
import {
  Card,
  Form,
  InputNumber,
  Button,
  Space,
  Tag,
  message,
  Row,
  Col,
  Tooltip,
  Alert,
  Divider,
  Table,
  Progress,
  Badge,
  Select,
  Radio,
  Descriptions,
  Input,
  Empty,
  Modal,
  Switch,
  Tabs,
  Dropdown,
  TreeSelect,
  Spin,
  Popconfirm,
} from 'antd';
import {
  PlayCircleOutlined,
  QuestionCircleOutlined,
  CheckCircleOutlined,
  StopOutlined,
  SyncOutlined,
  DatabaseOutlined,
  AppstoreOutlined,
  SaveOutlined,
  LineChartOutlined,
  FileTextOutlined,
  MinusCircleOutlined,
  PlusOutlined,
  SafetyOutlined,
  DesktopOutlined,
  SettingOutlined,
  DeleteOutlined,
  ArrowUpOutlined,
  ArrowDownOutlined,
  ReloadOutlined,
  ExclamationCircleOutlined,
} from '@ant-design/icons';
import type { UploadFile } from 'antd/es/upload';
import type { ColumnsType } from 'antd/es/table';
import ReactECharts from 'echarts-for-react';
import { bindYAxisWheelZoom } from '../../utils/chartWheelZoom';
import { getScrollLegend, tooltipBase, formatAxisTooltip } from '../../utils/monitorChartFormat';
import { useTestStore, type TestTab, type TestResult, type IterationParameter, type AdjustmentCommand, type PipelineStage, type MonitorCommand } from '../../stores/testStore';
import { useTestPackageStore } from '../../stores/testPackageStore';
import { useTestReportStore, generateChartOption } from '../../stores/testReportStore';
import { useTestIterationConfigStore, type SavedTestConfig } from '../../stores/testIterationConfigStore';
import ConfigTemplateSelect from './ConfigTemplateSelect';
import { mergeIterationConfigs, describeMerge } from '../../utils/configTemplateMerge';
import GroupedSelect from './GroupedSelect';
import { useBMCSessionStore } from '../../stores/bmcSessionStore';
import { useTestJobStore, type Job, type PipelineStage as ServerPipelineStage } from '../../stores/testJobStore';
import { useTestPipelineTemplateStore, type PipelineStageTemplateData } from '../../stores/testPipelineTemplateStore';
import TestPackageLibrary from './TestPackageLibrary';
import TestReportManager from './TestReportManager';
import MonitorConfigPanel from './MonitorConfigPanel';
import HuoyanConfigPanel, { validateHuoyanConfig } from './HuoyanConfigPanel';
import useMaximizableModal from '../../hooks/useMaximizableModal';
import ScoreDisplay from './ScoreDisplay';
import { getClientId } from '../../utils/clientId';
import { highlightFields } from '../../utils/highlightField';
import { stripMonitorSeriesSuffix } from '../../utils/monitorKeys';
import { validateSerialMonitorConfig } from '../../types/serial';

const { Option } = Select;

type UploadMode = 'upload' | 'library';

interface PowerTestPanelProps {
  tab: TestTab;
}

/** 计算笛卡尔积总迭代次数（支持从高到低和自定义列表） */
const calculateTotalIterations = (params: IterationParameter[]): number => {
  if (params.length === 0) return 0;
  return params.reduce((total, p) => {
    if (p.mode === 'custom') {
      const count = (p.values || []).filter(v => v.trim() !== '').length;
      return total * Math.max(count, 0);
    }
    if (p.step <= 0) return 0;
    const diff = Math.abs(p.end - p.start);
    const count = Math.floor(diff / p.step) + 1;
    return total * count;
  }, 1);
};

/** 校验定时启动时间；返回错误提示，合法时返回 null */
const validateScheduledStartAt = (iso?: string | null): string | null => {
  if (!iso) return null;
  const ts = new Date(iso).getTime();
  if (!Number.isFinite(ts)) return '定时启动时间格式无效';
  if (ts <= Date.now()) return '定时启动时间必须晚于当前时间';
  return null;
};

/** ISO 时间 → datetime-local 输入框需要的本地时间格式（YYYY-MM-DDTHH:mm） */
const toLocalDateTimeValue = (iso?: string | null): string => {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

const PowerTestPanel: React.FC<PowerTestPanelProps> = ({ tab }) => {
  const {
    addShellOutput,
    appendShellOutput,
    setTestStatus,
    setPowerTestConfig,
    addTestResult,
    clearTestResults,
    setCurrentIteration,
    setIsRunningTest,
    setHeartbeatConfig,
    setAlertWebhook,
    setLogMonitorConfig,
    setPipelineMode,
    setPipelineStages,
    addPipelineStage,
    removePipelineStage,
    updatePipelineStage,
    setPipelineCurrentStageIndex,
  } = useTestStore();

  const {
    getPackageById,
    fetchPackages,
    packages: allPackages,
    groups: packageGroups,
    renamePackage,
    addGroup: addPackageGroup,
    renameGroup: renamePackageGroup,
    removeGroup: removePackageGroup,
    assignPackagesToGroup,
    removePackage,
  } = useTestPackageStore();
  const { addReport, buildFolderTreeOptions, getSelectedFolderId, fetchFolders } = useTestReportStore();
  const { startJob, abortJob, getRunningJobForTab } = useTestJobStore();
  const { configs: savedConfigs, fetchConfigs, addConfig } = useTestIterationConfigStore();
  const {
    templates: pipelineTemplates,
    isLoading: isLoadingTemplates,
    fetchTemplates,
    addTemplate,
    removeTemplate,
    groups: pipelineTemplateGroups,
    renameTemplate,
    addGroup: addPipelineGroup,
    renameGroup: renamePipelineGroup,
    removeGroup: removePipelineGroup,
    assignTemplatesToGroup,
  } = useTestPipelineTemplateStore();
  const { sessions: bmcSessions } = useBMCSessionStore();

  const [, setFileList] = useState<UploadFile[]>([]);
  // abortController 已废弃，后台任务通过 /api/test/jobs/[id]/abort 中止
  const [uploadMode, setUploadMode] = useState<UploadMode>('upload');
  const [isLoadingPackage, setIsLoadingPackage] = useState(false);
  const [isLibraryOpen, setIsLibraryOpen] = useState(false);
  const [isReportManagerOpen, setIsReportManagerOpen] = useState(false);
  const [isChartModalOpen, setIsChartModalOpen] = useState(false);
  const [saveReportForm] = Form.useForm();
  const [isSaveModalOpen, setIsSaveModalOpen] = useState(false);
  const [selectedLibraryPackageId, setSelectedLibraryPackageId] = useState<string | null>(null);
  const [editingStageMonitor, setEditingStageMonitor] = useState<{
    stageId: string;
    stageName: string;
    commands: MonitorCommand[];
  } | null>(null);
  const [saveConfigForm] = Form.useForm();
  const [isSaveConfigModalOpen, setIsSaveConfigModalOpen] = useState(false);
  const [selectedConfigId, setSelectedConfigId] = useState<string | null>(null);
  const [savePipelineTemplateForm] = Form.useForm();
  const [isSavePipelineTemplateModalOpen, setIsSavePipelineTemplateModalOpen] = useState(false);
  const [selectedPipelineTemplateId, setSelectedPipelineTemplateId] = useState<string | null>(null);
  const [monitorDetailModal, setMonitorDetailModal] = useState<{
    open: boolean;
    commandId: string;
    commandName: string;
    iteration: number;
    power: number;
    iterationLabel: string;
    dataPoints: Array<{ timestamp: string; value: number; raw: string }>;
    /** 采样点已落盘、内存被清空时，弹窗打开后按需拉取 */
    loading?: boolean;
    total?: number;
    /** 流水线阶段：采样点按 stage 分目录落盘 */
    stageId?: string;
  } | null>(null);

  const chartModal = useMaximizableModal({ minWidth: 1000 });
  const saveReportModal = useMaximizableModal({ minWidth: 700 });
  const saveConfigModal = useMaximizableModal({ minWidth: 700 });
  const detailModal = useMaximizableModal({ minWidth: 1100, minPageSize: 100, maxPageSize: 200 });
  const stageMonitorModal = useMaximizableModal({ minWidth: 1000 });

  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [activeJob, setActiveJob] = useState<Job | null>(null);
  const lastJobIdRef = useRef<string | null>(null);
  // 同步 activeJobId 到 ref，供 visibilitychange 等事件回调读取最新值，避免闭包捕获旧值
  const activeJobIdRef = useRef<string | null>(null);

  // 采样点在每轮结束时已落盘并从内存清空（只留 dataPointsCount），
  // 详情弹窗打开时按需从分页接口拉取，避免显示空曲线。
  const monitorDetailLoadedRef = useRef<string | null>(null);
  const detailOpen = monitorDetailModal?.open ?? false;
  const detailIteration = monitorDetailModal?.iteration;
  const detailCommandId = monitorDetailModal?.commandId;
  const detailStageId = monitorDetailModal?.stageId;
  const detailPointCount = monitorDetailModal?.dataPoints.length ?? 0;
  useEffect(() => {
    if (!detailOpen || detailIteration === undefined || !detailCommandId) return;
    if (detailPointCount > 0) return;
    const jobId = activeJobId || lastJobIdRef.current;
    if (!jobId) return;

    // 同一次打开只拉一次，避免 setState 触发本 effect 重跑后重复请求
    const requestKey = `${jobId}|${detailStageId || ''}|${detailIteration}|${detailCommandId}`;
    if (monitorDetailLoadedRef.current === requestKey) return;
    monitorDetailLoadedRef.current = requestKey;

    // 不依赖本 effect 的 cleanup 取消请求：setState 会让 effect 重跑，
    // cleanup 若置 cancelled 会丢掉正在返回的响应（弹窗卡在加载中）。
    const load = async () => {
      setMonitorDetailModal((prev) => (prev ? { ...prev, loading: true } : prev));
      try {
        const params = new URLSearchParams({
          iteration: String(detailIteration),
          commandId: detailCommandId,
          offset: '0',
          limit: '5000',
        });
        if (detailStageId) params.set('stageId', detailStageId);
        const res = await fetch(`/api/test/jobs/${jobId}/monitor-data?${params.toString()}`);
        const json = await res.json();
        const points: Array<{ timestamp: string; value: number; raw: string }> = json.success
          ? json.data.dataPoints
          : [];
        const total = json.success ? Number(json.data.total) || 0 : 0;
        setMonitorDetailModal((prev) =>
          prev && prev.iteration === detailIteration && prev.commandId === detailCommandId
            ? { ...prev, dataPoints: points, total, loading: false }
            : prev
        );
      } catch (err) {
        console.error('加载采样点失败:', err);
        monitorDetailLoadedRef.current = null;
        setMonitorDetailModal((prev) => (prev ? { ...prev, loading: false } : prev));
      }
    };

    load();
  }, [detailOpen, detailIteration, detailCommandId, detailStageId, detailPointCount, activeJobId]);

  // 保存报告弹窗打开时拉取目录，并默认选中最近使用的目录
  useEffect(() => {
    if (isSaveModalOpen) {
      fetchFolders();
      saveReportForm.setFieldsValue({
        folderId: getSelectedFolderId() || 'uncategorized',
      });
    }
  }, [isSaveModalOpen, fetchFolders, saveReportForm, getSelectedFolderId]);
  const processedLogCountRef = useRef(0);
  // 已处理的最大日志序号（服务端 seq），用于增量拉取日志
  const lastLogSeqRef = useRef(-1);
  const processedResultCountRef = useRef(0);
  // 结果明细不随每秒轮询传输：记录已拉取结果的迭代进度与终态结果标记
  const lastResultFetchIterationRef = useRef(-1);
  // 流水线各阶段可能从第 1 轮重新编号，需同时跟踪阶段变化
  const lastResultFetchStageRef = useRef<number | undefined>(undefined);
  const terminalResultsLoadedRef = useRef(false);
  const prevJobStatusRef = useRef<string | null>(null);
  const isAbortingRef = useRef(false);
  // 指向轮询函数的引用，供页面重新可见时立即触发一次状态同步
  const pollJobStatusRef = useRef<(() => Promise<void>) | null>(null);

  // 加载已保存的配置列表
  useEffect(() => {
    fetchConfigs('iteration');
  }, [fetchConfigs]);

  // 加载流水线模板列表
  useEffect(() => {
    fetchTemplates();
  }, [fetchTemplates]);

  // 预加载用例包库数据，避免页面刷新后下拉列表为空
  useEffect(() => {
    fetchPackages();
  }, [fetchPackages]);


  // 切换标签页时重置本组件的运行时状态，避免新标签页继承旧任务/临时配置
  useEffect(() => {
    setFileList([]);
    setUploadMode('upload');
    setIsLoadingPackage(false);
    setIsLibraryOpen(false);
    setIsReportManagerOpen(false);
    setIsChartModalOpen(false);
    setIsSaveModalOpen(false);
    setSelectedLibraryPackageId(null);
    setEditingStageMonitor(null);
    setIsSaveConfigModalOpen(false);
    setSelectedConfigId(null);
    setIsSavePipelineTemplateModalOpen(false);
    setSelectedPipelineTemplateId(null);
    setMonitorDetailModal(null);
    setActiveJobId(null);
    setActiveJob(null);
    lastJobIdRef.current = null;
    processedLogCountRef.current = 0;
    lastLogSeqRef.current = -1;
    processedResultCountRef.current = 0;
    lastResultFetchIterationRef.current = -1;
    lastResultFetchStageRef.current = undefined;
    terminalResultsLoadedRef.current = false;
    prevJobStatusRef.current = null;
    isAbortingRef.current = false;
    saveReportForm.resetFields();
    saveConfigForm.resetFields();
    savePipelineTemplateForm.resetFields();
  }, [tab.id, saveReportForm, saveConfigForm, savePipelineTemplateForm]);

  // 保持 activeJobIdRef 与 activeJobId 同步，避免事件回调闭包捕获过期值
  useEffect(() => {
    activeJobIdRef.current = activeJobId;
  }, [activeJobId]);

  /** 把服务端结果增量合并进本地（服务端结果变少时整体重建，避免残留）
   *  isDelta=true 表示 job.results 只含服务端返回的新增行（resultsOffset 分页），不再按本地条数切片 */
  const applyJobResults = (job: Job, isDelta = false) => {
    if (!isDelta && job.results.length < processedResultCountRef.current) {
      clearTestResults(tab.id);
      processedResultCountRef.current = 0;
    }
    const newResults = isDelta ? job.results : job.results.slice(processedResultCountRef.current);
    for (const r of newResults) {
      addTestResult(tab.id, {
        iteration: r.iteration,
        power: r.power,
        score: r.score,
        scores: r.scores,
        status: r.status,
        message: r.message,
        timestamp: r.timestamp,
        iterationValues: r.iterationValues,
        iterationLabel: r.iterationLabel,
        monitorResults: r.monitorResults,
        logArchivePath: r.logArchivePath,
        stageId: r.stageId,
        stageName: r.stageName,
      });
    }
    processedResultCountRef.current = isDelta
      ? processedResultCountRef.current + newResults.length
      : job.results.length;
  };

  // 页面加载时：检测当前主机是否有运行中的后台任务，自动恢复查看
  useEffect(() => {
    const restoreRunningJob = async () => {
      try {
        // 只取摘要 + 第一页，避免历史任务多时把全量结果明细拉进内存
        const res = await fetch('/api/test/jobs?includeLogs=false&includeDataPoints=false&summary=true&limit=200');
        const data = await res.json();
        if (!data.success) return;
        // 只恢复当前浏览器客户端自己创建的任务，避免多人共用同一后台任务导致混乱
        const myClientId = getClientId();
        // 属于其它「仍存在的标签页」的任务不能被本标签页抢占：
        // 否则在同一主机上新建标签页准备排队跑第二个任务时，会被自动关联到前一个任务。
        // 任务所属标签页已不存在（如页面刷新后标签页 id 丢失）时仍允许恢复。
        const existingTabIds = new Set(useTestStore.getState().tabs.map((t) => t.id));
        const runningJob = data.jobs.find(
          (j: Job) =>
            j.clientId === myClientId &&
            j.config.host === tab.sshConfig.host &&
            (j.status === 'running' || j.status === 'pending' || j.status === 'queued') &&
            (!j.tabId || j.tabId === tab.id || !existingTabIds.has(j.tabId))
        );
        if (runningJob) {
          // 已关联该任务且正在轮询时，避免重复恢复日志/结果导致重复输出
          if (activeJobIdRef.current === runningJob.id && tab.isRunningTest) {
            return;
          }
          // 摘要列表不含结果明细与日志，按需拉取该任务的完整数据用于恢复
          const detailRes = await fetch(`/api/test/jobs/${runningJob.id}?includeDataPoints=false`);
          const detailData = await detailRes.json();
          if (!detailData.success || !detailData.job) return;
          const fullJob = detailData.job as Job;
          setActiveJobId(runningJob.id);
          setIsRunningTest(tab.id, true);
          setTestStatus(tab.id, 'testing');
          setCurrentIteration(tab.id, runningJob.progress.currentIteration);
          // 先清空本地结果再按服务端结果重建，避免恢复任务清除数据后本地仍残留旧结果造成重复
          clearTestResults(tab.id);
          processedResultCountRef.current = 0;
          applyJobResults(fullJob);
          lastResultFetchIterationRef.current = runningJob.progress.currentIteration;
          lastResultFetchStageRef.current = runningJob.config.currentStageIndex;
          terminalResultsLoadedRef.current = false;
          // 恢复日志输出（简略恢复最近 50 条避免刷屏）
          const recentLogs = fullJob.logs.slice(-50);
          const restoreOutputs: string[] = [];
          for (const log of recentLogs) {
            const timeStr = new Date(log.timestamp).toLocaleTimeString();
            switch (log.type) {
              case 'stdout':
                restoreOutputs.push(`[远程主机] ${log.message}`);
                break;
              case 'stderr':
                restoreOutputs.push(`[远程主机-错误] ${log.message}`);
                break;
              default:
                restoreOutputs.push(`[${timeStr}] ${log.message}`);
                break;
            }
          }
          if (restoreOutputs.length > 0) {
            appendShellOutput(tab.id, restoreOutputs);
          }
          processedLogCountRef.current = fullJob.logs.length;
          lastLogSeqRef.current = fullJob.logs.reduce(
            (acc, log) => (typeof log.seq === 'number' && log.seq > acc ? log.seq : acc),
            -1,
          );
          prevJobStatusRef.current = runningJob.status;
          const pendingHint = runningJob.status === 'pending' && runningJob.scheduledStartAt
            ? `（定时任务，将于 ${new Date(runningJob.scheduledStartAt).toLocaleString()} 自动开始）`
            : runningJob.status === 'queued'
              ? '（目标主机正在执行其他任务，已排队等待）'
              : '';
          addShellOutput(tab.id, `[${new Date().toLocaleTimeString()}] 已恢复关联到后台任务 [${runningJob.id}]${pendingHint}`);
        } else if (activeJobIdRef.current || tab.isRunningTest) {
          // 当前主机没有运行中的后台任务，但标签页仍被标记为运行中：
          // 说明任务已在页面隐藏/离开期间结束，主动同步清理运行状态，避免一直显示“运行中”
          const prevJob = lastJobIdRef.current
            ? data.jobs.find((j: Job) => j.id === lastJobIdRef.current)
            : undefined;
          let finalStatus: TestTab['testStatus'] = tab.testResults.length > 0 ? 'completed' : 'idle';
          if (prevJob) {
            if (prevJob.status === 'error') {
              finalStatus = 'error';
            } else if (prevJob.status === 'aborted' || prevJob.status === 'completed') {
              finalStatus = 'completed';
            }
          }
          setTestStatus(tab.id, finalStatus);
          setIsRunningTest(tab.id, false);
          setActiveJobId(null);
          setActiveJob(null);
          prevJobStatusRef.current = null;
          isAbortingRef.current = false;
          if (activeJobIdRef.current) {
            addShellOutput(tab.id, `[${new Date().toLocaleTimeString()}] 后台任务已结束，运行状态已同步`);
          }
        }
      } catch (err) {
        console.error('恢复运行中任务失败:', err);
      }
    };
    restoreRunningJob();

    // 监听页面可见性变化：页面重新可见时，若有活跃轮询则立即同步一次状态
    //（浏览器在后台标签页会节流 setInterval，导致返回时状态更新滞后）；
    // 若没有活跃轮询，则重新检测当前主机是否有运行中的后台任务
    const handleVisibilityChange = () => {
      if (document.hidden) return;
      if (activeJobIdRef.current) {
        pollJobStatusRef.current?.();
      } else {
        restoreRunningJob();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id, tab.sshConfig.host]);

  // 轮询活跃任务状态
  useEffect(() => {
    if (!activeJobId) return;

    const poll = async () => {
      try {
        // 增量拉取日志（只取上次之后的新日志），采样点已在落盘时从内存剔除，无需再传；
        // 结果明细也不随每秒轮询传输（大任务可达数十 MB），只在迭代推进/终态时单独拉一次
        const res = await fetch(
          `/api/test/jobs/${activeJobId}?includeDataPoints=false&includeResults=false&includeConfig=false&logsAfterSeq=${lastLogSeqRef.current}`
        );
        const data = await res.json();
        if (!data.success) return;

        const job = data.job as Job;
        // 轮询取的是轻量 config（阶段明细被清空）：进度要用当前阶段的 iterationParams，
        // 因此保留已有的完整配置，不让轮询覆盖。
        setActiveJob((prev) => (prev ? { ...job, config: prev.config } : job));

        // 处理新增日志（job.logs 已是增量部分，批量添加，减少渲染次数）
        const newLogs = job.logs;
        if (newLogs.length > 0) {
          const shellOutputs: string[] = [];
          for (const log of newLogs) {
            const timeStr = new Date(log.timestamp).toLocaleTimeString();
            switch (log.type) {
              case 'start':
              case 'info':
                shellOutputs.push(`[${timeStr}] ${log.message}`);
                break;
              case 'stdout':
                shellOutputs.push(`[远程主机] ${log.message}`);
                break;
              case 'stderr':
                shellOutputs.push(`[远程主机-错误] ${log.message}`);
                break;
              case 'monitor_sample':
                {
                  // 直接从 store 读取最新状态，避免闭包捕获旧值
                  const currentTab = useTestStore.getState().tabs.find((t) => t.id === tab.id);
                  if (!currentTab?.muteMonitorOutput) {
                    shellOutputs.push(`[${timeStr}] [监控] ${log.message}`);
                  }
                }
                break;
              case 'iteration_start':
                setCurrentIteration(tab.id, job.progress.currentIteration);
                shellOutputs.push(`\n[${timeStr}] >>> ${log.message}`);
                break;
              case 'iteration_end':
                shellOutputs.push(`[${timeStr}] <<< ${log.message}`);
                break;
              case 'iteration_error':
                shellOutputs.push(`[${timeStr}] ${log.message}`);
                break;
              case 'complete':
                shellOutputs.push(`\n[${timeStr}] ====== ${log.message} ======`);
                break;
              case 'error':
                shellOutputs.push(`[${timeStr}] 错误: ${log.message}`);
                break;
              default:
                shellOutputs.push(`[${timeStr}] ${log.message}`);
                break;
            }
          }
          if (shellOutputs.length > 0) {
            appendShellOutput(tab.id, shellOutputs);
          }
          // 记录已处理的最大日志序号，下次只拉取新增部分
          lastLogSeqRef.current = newLogs.reduce(
            (acc, log) => (typeof log.seq === 'number' && log.seq > acc ? log.seq : acc),
            lastLogSeqRef.current,
          );
        }

        // 同步流水线当前阶段和各阶段状态
        if (tab.pipelineMode && job.config.currentStageIndex !== undefined) {
          setPipelineCurrentStageIndex(tab.id, job.config.currentStageIndex);
          if (job.stageResults) {
            for (const sr of Object.values(job.stageResults)) {
              updatePipelineStage(tab.id, sr.stageId, { status: sr.status });
            }
          }
        }

        // 结果明细不随每秒轮询传输：迭代推进或进入终态时，单独拉一次完整结果
        const stageIdx = job.config.currentStageIndex;
        const iterChanged = job.progress.currentIteration !== lastResultFetchIterationRef.current
          || stageIdx !== lastResultFetchStageRef.current;
        const terminal = job.status === 'completed' || job.status === 'error' || job.status === 'aborted';
        if (iterChanged || (terminal && !terminalResultsLoadedRef.current)) {
          lastResultFetchIterationRef.current = job.progress.currentIteration;
          lastResultFetchStageRef.current = stageIdx;
          if (terminal) terminalResultsLoadedRef.current = true;
          try {
            // 只取本地还没有的轮次（大任务 900+ 轮，每轮都重传几十 MB 没必要）；
            // 服务端结果比本地少（任务被恢复/清空）时改为整体重取
            const fetchResults = async (offset: number) => {
              const res = await fetch(
                `/api/test/jobs/${activeJobId}?includeLogs=false&includeDataPoints=false&includeConfig=false&resultsOffset=${offset}`
              );
              return res.json();
            };
            const loaded = processedResultCountRef.current;
            let fullData = await fetchResults(loaded);
            if (fullData.success && fullData.job) {
              let fullJob = fullData.job as Job;
              let delta = true;
              if (typeof fullData.resultsTotal === 'number' && fullData.resultsTotal < loaded) {
                fullData = await fetchResults(0);
                if (!fullData.success || !fullData.job) throw new Error('refetch failed');
                fullJob = fullData.job as Job;
                delta = false;
              }
              applyJobResults(fullJob, delta);
            }
          } catch (fullErr) {
            console.error('拉取任务完整结果失败:', fullErr);
          }
        }

        // 处理状态变化
        if (prevJobStatusRef.current !== job.status) {
          prevJobStatusRef.current = job.status;
          if (job.status === 'completed') {
            message.success('迭代测试完成');
            setTestStatus(tab.id, 'completed');
            setIsRunningTest(tab.id, false);
            setActiveJobId(null);
            isAbortingRef.current = false;
            addShellOutput(tab.id, `[${new Date().toLocaleTimeString()}] 任务已完成`);
          } else if (job.status === 'error') {
            message.error(job.errorMessage || '测试执行出错');
            setTestStatus(tab.id, 'error');
            setIsRunningTest(tab.id, false);
            setActiveJobId(null);
            isAbortingRef.current = false;
            addShellOutput(tab.id, `[${new Date().toLocaleTimeString()}] 任务执行出错: ${job.errorMessage || '未知错误'}`);
          } else if (job.status === 'aborted') {
            message.info('测试已中止');
            setIsRunningTest(tab.id, false);
            setActiveJobId(null);
            isAbortingRef.current = false;
            addShellOutput(tab.id, `[${new Date().toLocaleTimeString()}] 测试已中止`);
          }
        }

        // 如果正在中止但任务还在运行，显示等待提示
        if (isAbortingRef.current && job.status === 'running') {
          addShellOutput(tab.id, `[${new Date().toLocaleTimeString()}] 等待当前命令结束后停止...`);
        }
      } catch (err) {
        console.error('轮询任务状态失败:', err);
      }
    };

    pollJobStatusRef.current = poll;
    const interval = setInterval(() => {
      // 后台标签页不轮询（浏览器本身也会节流）；切回前台时由 visibilitychange 立即补一次
      if (typeof document !== 'undefined' && document.hidden) return;
      void poll();
    }, 1000);
    return () => {
      clearInterval(interval);
      if (pollJobStatusRef.current === poll) {
        pollJobStatusRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeJobId, tab.id]);

  // 用例包列表（搜索由分组选择器内部完成）
  const packages = allPackages;
  const searchedPackages = allPackages;

  // 用例包下拉选项（分组选择器使用；搜索在组件内完成，这里传全量）
  const packageSelectOptions = allPackages.map((pkg) => ({
    value: pkg.id,
    name: pkg.name,
    searchText: `${pkg.name} ${pkg.description} ${pkg.filename}`,
    groupId: pkg.groupId ?? null,
    canRename: !pkg.builtin,
    canDelete: !pkg.builtin,
    label: (
      <Space>
        <span>{pkg.name}</span>
        {pkg.builtin && <Tag color="blue">内置</Tag>}
        <Tag style={{ fontSize: 10 }}>{pkg.size}</Tag>
        <span style={{ color: '#999', fontSize: 12 }}>{pkg.filename}</span>
      </Space>
    ),
  }));

  // 流水线模板下拉选项（分组选择器使用）
  const pipelineTemplateSelectOptions = pipelineTemplates.map((template) => ({
    value: template.id,
    name: template.name,
    searchText: `${template.name} ${template.description || ''}`,
    groupId: template.groupId ?? null,
    label: (
      <Space>
        <span>{template.name}</span>
        <Tag style={{ fontSize: 10 }}>{template.stages.length} 阶段</Tag>
        {template.description && (
          <span style={{ color: '#999', fontSize: 12 }}>{template.description}</span>
        )}
      </Space>
    ),
  }));

  // 加载选中的测试包（从用例包库选择：仅记录ID，部署时由服务器端直接加载，不下载到本机）
  const loadPackageFromLibrary = async (packageId: string) => {
    const pkg = packages.find(p => p.id === packageId);
    if (!pkg) return;

    setIsLoadingPackage(true);
    try {
      addShellOutput(tab.id, `[${new Date().toLocaleTimeString()}] 已选用例包: ${pkg.name}（部署时由服务器直接加载，不会下载到本机）`);

      setPowerTestConfig(tab.id, { packageFile: null });
      setSelectedLibraryPackageId(packageId);
      message.success(`已选用例包: ${pkg.name}`);
      addShellOutput(tab.id, `[${new Date().toLocaleTimeString()}] 用例包选择完成`);
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : '加载失败';
      message.error(`加载测试包失败: ${errorMsg}`);
      addShellOutput(tab.id, `[${new Date().toLocaleTimeString()}] 加载测试包失败: ${errorMsg}`);
      setSelectedLibraryPackageId(null);
    } finally {
      setIsLoadingPackage(false);
    }
  };

  /** 校验失败：提示错误并高亮闪烁需要补充的配置区域，避免用户在长配置页里找不到 */
  const failValidation = (msg: string, fieldKeys?: string | string[]) => {
    message.error(msg);
    if (fieldKeys) highlightFields(Array.isArray(fieldKeys) ? fieldKeys : [fieldKeys]);
  };

  const handleStartTest = async () => {
    if (!tab.isSSHConnected) {
      failValidation('请先连接SSH', 'ssh');
      return;
    }

    const scheduleError = validateScheduledStartAt(tab.powerTestConfig.scheduledStartAt);
    if (scheduleError) {
      failValidation(scheduleError, 'schedule');
      return;
    }

    const { iterationParams, adjustmentCommands, packageFile, monitorCommands } = tab.powerTestConfig;

    // 验证迭代参数
    if (iterationParams.length === 0) {
      failValidation('请至少配置一个迭代参数', 'iteration');
      return;
    }
    for (const param of iterationParams) {
      if (!param.name.trim()) {
        failValidation('请填写所有迭代参数的名称', 'iteration');
        return;
      }
      if (param.mode === 'custom') {
        const validValues = (param.values || []).filter(v => v.trim() !== '');
        if (validValues.length === 0) {
          failValidation(`参数 [${param.name}] 的自定义值列表不能为空`, 'iteration');
          return;
        }
      } else {
        if (param.step <= 0) {
          failValidation(`参数 [${param.name}] 的步长必须大于0`, 'iteration');
          return;
        }
        if (param.start === param.end) {
          failValidation(`参数 [${param.name}] 的起始值和终止值不能相同`, 'iteration');
          return;
        }
      }
    }

    // 验证调整命令
    for (const cmd of adjustmentCommands) {
      if (!cmd.name.trim()) {
        failValidation('请填写所有调整命令的名称', 'iteration');
        return;
      }
      if (!cmd.command.trim()) {
        failValidation(`调整命令 [${cmd.name}] 未填写命令内容`, 'iteration');
        return;
      }
      if (!cmd.parameterName.trim()) {
        failValidation(`调整命令 [${cmd.name}] 未选择关联参数`, 'iteration');
        return;
      }
    }

    // 验证监控命令配置
    const enabledMonitors = monitorCommands.filter(c => c.enabled);
    for (const monitor of enabledMonitors) {
      if (!monitor.name.trim()) {
        failValidation('请填写所有启用的监控命令名称', 'monitor');
        return;
      }
      if (monitor.serial) {
        if (monitor.target !== 'bmc') {
          failValidation(`监控命令 [${monitor.name}] 串口模式必须使用 BMC 会话`, ['monitor', 'bmc']);
          return;
        }
        const serialError = validateSerialMonitorConfig(monitor.serial);
        if (serialError) {
          failValidation(`监控命令 [${monitor.name}] ${serialError}`, 'monitor');
          return;
        }
      } else if (monitor.continuous) {
        if (!monitor.startCommand?.trim()) {
          failValidation(`监控命令 [${monitor.name}] 持续模式已启用，请填写启动命令`, 'monitor');
          return;
        }
        if (!monitor.fetchCommand?.trim()) {
          failValidation(`监控命令 [${monitor.name}] 持续模式已启用，请填写结束命令`, 'monitor');
          return;
        }
      } else if (!monitor.command.trim()) {
        failValidation(`监控命令 [${monitor.name}] 未填写命令内容`, 'monitor');
        return;
      }
    }

    // 验证日志监控配置
    const logMonitor = tab.powerTestConfig.logMonitorConfig;
    if (logMonitor.enabled) {
      if ((logMonitor.mode || 'interval') === 'continuous') {
        if (!logMonitor.startCommand?.trim()) {
          failValidation('日志监控持续模式已启用，请填写启动命令', 'logMonitor');
          return;
        }
        if (!logMonitor.fetchCommand?.trim()) {
          failValidation('日志监控持续模式已启用，请填写获取命令', 'logMonitor');
          return;
        }
      } else {
        if (!logMonitor.command.trim()) {
          failValidation('日志监控已启用，请填写日志获取命令', 'logMonitor');
          return;
        }
        if (logMonitor.interval < 0.1) {
          failValidation('日志监控间隔必须大于等于0.1秒', 'logMonitor');
          return;
        }
      }
    }

    // 验证 BMC 统一会话（如果有任何命令使用了 BMC 目标）
    const hasBmcTarget =
      adjustmentCommands.some((cmd) => cmd.target === 'bmc') ||
      enabledMonitors.some((cmd) => cmd.target === 'bmc') ||
      (logMonitor.enabled && logMonitor.target === 'bmc');

    if (hasBmcTarget) {
      if (!tab.powerTestConfig.globalBmcSessionId) {
        failValidation('有命令选择了 BMC 目标，请在 BMC 会话区域选择统一的 BMC 会话', 'bmc');
        return;
      }
      const globalSession = bmcSessions.find((s) => s.id === tab.powerTestConfig.globalBmcSessionId);
      if (!globalSession) {
        failValidation('统一的 BMC 会话不存在，请重新选择', 'bmc');
        return;
      }
    }

    if (!packageFile && !selectedLibraryPackageId) {
      failValidation('请先从用例包库选择测试包或上传测试包', 'package');
      return;
    }

    if (selectedLibraryPackageId) {
      const pkg = getPackageById(selectedLibraryPackageId);
      if (pkg?.requiredEnvVars && pkg.requiredEnvVars.length > 0) {
        for (const envKey of pkg.requiredEnvVars) {
          const envValue = tab.powerTestConfig.envVars.find(e => e.key === envKey)?.value;
          // 用户未填写时回退用例包声明的默认值
          if (!envValue?.trim() && !pkg.envVarDefaults?.[envKey]?.trim()) {
            failValidation(`用例包要求填写环境变量 "${envKey}"`, ['package', 'envVars']);
            return;
          }
        }
      }
    }

    const totalIterations = calculateTotalIterations(iterationParams);

    clearTestResults(tab.id);
    setIsRunningTest(tab.id, true);
    setTestStatus(tab.id, 'testing');

    addShellOutput(tab.id, `\n[${new Date().toLocaleTimeString()}] ====== 开始迭代测试 ======`);
    addShellOutput(tab.id, `[${new Date().toLocaleTimeString()}] 迭代参数:`);
    iterationParams.forEach(p => {
      if (p.mode === 'custom') {
        addShellOutput(tab.id, `[${new Date().toLocaleTimeString()}]   ${p.name}: [${p.values.filter(v => v.trim() !== '').join(', ')}]`);
      } else {
        addShellOutput(tab.id, `[${new Date().toLocaleTimeString()}]   ${p.name}: ${p.start} ~ ${p.end}, 步长 ${p.step}`);
      }
    });
    addShellOutput(tab.id, `[${new Date().toLocaleTimeString()}] 总迭代次数: ${totalIterations}`);
    addShellOutput(tab.id, `[${new Date().toLocaleTimeString()}] 目标主机: ${tab.sshConfig.host}`);
    addShellOutput(tab.id, `[${new Date().toLocaleTimeString()}] 测试包: ${selectedLibraryPackageId ? (getPackageById(selectedLibraryPackageId)?.name || selectedLibraryPackageId) : packageFile!.name}`);

    const envVars = tab.powerTestConfig.envVars.filter(e => e.key.trim());
    // 必填环境变量：用户未填写的补上用例包默认值
    if (selectedLibraryPackageId) {
      const pkg = getPackageById(selectedLibraryPackageId);
      for (const envKey of pkg?.requiredEnvVars ?? []) {
        const defaultValue = pkg?.envVarDefaults?.[envKey]?.trim();
        if (!defaultValue) continue;
        const existing = envVars.find(e => e.key === envKey);
        if (!existing) {
          envVars.push({ key: envKey, value: defaultValue });
        } else if (!existing.value.trim()) {
          existing.value = defaultValue;
        }
      }
    }
    if (envVars.length > 0) {
      addShellOutput(tab.id, `[${new Date().toLocaleTimeString()}] 自定义环境变量:`);
      envVars.forEach(e => {
        addShellOutput(tab.id, `[${new Date().toLocaleTimeString()}]   ${e.key}=${e.value}`);
      });
    }

    if (adjustmentCommands.length > 0) {
      addShellOutput(tab.id, `[${new Date().toLocaleTimeString()}] 调整命令:`);
      adjustmentCommands.forEach(cmd => {
        addShellOutput(tab.id, `[${new Date().toLocaleTimeString()}]   [${cmd.name}] 目标: ${cmd.target}, 参数: {{${cmd.parameterName}}}`);
      });
    }

    try {
      addShellOutput(tab.id, `[${new Date().toLocaleTimeString()}] 正在上传并部署测试包...`);

      const deployFormData = new FormData();
      if (selectedLibraryPackageId) {
        // 用例包来自库：由服务器端按ID直接加载部署，不经过浏览器下载
        deployFormData.append('packageId', selectedLibraryPackageId);
      } else {
        deployFormData.append('file', packageFile as File);
      }
      deployFormData.append('host', tab.sshConfig.host);
      deployFormData.append('port', tab.sshConfig.port.toString());
      deployFormData.append('username', tab.sshConfig.username);
      deployFormData.append('password', tab.sshConfig.password);

      const deployResponse = await fetch('/api/test/power-test-deploy', {
        method: 'POST',
        body: deployFormData,
      });

      if (!deployResponse.ok) {
        throw new Error('部署测试包失败');
      }

      const deployResult = await deployResponse.json();
      if (!deployResult.success) {
        throw new Error(deployResult.message || '部署失败');
      }

      addShellOutput(tab.id, `[${new Date().toLocaleTimeString()}] 测试包部署完成: ${deployResult.remotePath}`);
      addShellOutput(tab.id, `[${new Date().toLocaleTimeString()}] 创建后台任务，测试将在服务器端持续运行...`);

      // 展开 BMC 会话凭据（统一从 globalBmcSessionId 解析）
      const globalBmcSession = tab.powerTestConfig.globalBmcSessionId
        ? bmcSessions.find((s) => s.id === tab.powerTestConfig.globalBmcSessionId)
        : null;

      const resolvedAdjustmentCommands = tab.powerTestConfig.adjustmentCommands.map((cmd) => {
        if (cmd.target === 'bmc' && globalBmcSession) {
          return {
            ...cmd,
            bmcConfig: {
              host: globalBmcSession.ip,
              port: globalBmcSession.port || 22,
              username: globalBmcSession.username,
              password: globalBmcSession.password,
            },
          };
        }
        const c = { ...cmd };
        if (c.sessionId === null) {
          (c as any).sessionId = undefined;
        }
        return c;
      });

      const resolvedMonitorCommands = tab.powerTestConfig.monitorCommands.map((cmd) => {
        if (cmd.target === 'bmc' && globalBmcSession) {
          return {
            ...cmd,
            bmcConfig: {
              host: globalBmcSession.ip,
              port: globalBmcSession.port || 22,
              username: globalBmcSession.username,
              password: globalBmcSession.password,
            },
          };
        }
        return { ...cmd };
      });

      // 展开日志监控 BMC 凭据（统一从 globalBmcSessionId 解析）
      const resolvedLogMonitor = { ...logMonitor };
      if (logMonitor.enabled && logMonitor.target === 'bmc' && globalBmcSession) {
        (resolvedLogMonitor as any).bmcConfig = {
          host: globalBmcSession.ip,
          port: globalBmcSession.port || 22,
          username: globalBmcSession.username,
          password: globalBmcSession.password,
        };
      }

      const scheduledStartAt = tab.powerTestConfig.scheduledStartAt || undefined;
      const job = await startJob({
        name: tab.powerTestConfig.jobName || `${selectedLibraryPackageId ? (getPackageById(selectedLibraryPackageId)?.name || '用例包') : (packageFile ? packageFile.name : '默认名称')} - ${new Date().toLocaleDateString()}`,
        tabId: tab.id,
        clientId: getClientId(),
        scheduledStartAt,
        config: {
          host: tab.sshConfig.host,
          port: tab.sshConfig.port,
          username: tab.sshConfig.username,
          password: tab.sshConfig.password,
          // 记录本次部署目录与用例包来源：恢复任务时若 /tmp 已被清理，可自动重新部署
          remotePath: deployResult.remotePath,
          packageLibraryId: deployResult.packageLibraryId || selectedLibraryPackageId || undefined,
          packageArchivePath: deployResult.packageArchivePath || undefined,
          packageFileName: deployResult.packageFileName || undefined,
          iterationParams,
          adjustmentCommands: resolvedAdjustmentCommands as any,
          envVars,
          monitorCommands: resolvedMonitorCommands,
          heartbeatEnabled: tab.powerTestConfig.heartbeatEnabled,
          heartbeatInterval: tab.powerTestConfig.heartbeatInterval,
          heartbeatMaxFailures: tab.powerTestConfig.heartbeatMaxFailures,
          alertWebhook: tab.powerTestConfig.alertWebhook,
          logMonitorConfig: resolvedLogMonitor,
        },
      });

      if (job) {
        setActiveJobId(job.id);
        lastJobIdRef.current = job.id;
        processedLogCountRef.current = 0;
        lastLogSeqRef.current = -1;
        processedResultCountRef.current = 0;
        lastResultFetchIterationRef.current = -1;
        lastResultFetchStageRef.current = undefined;
        terminalResultsLoadedRef.current = false;
        prevJobStatusRef.current = job.status;
        const scheduleHint = job.scheduledStartAt
          ? `，将于 ${new Date(job.scheduledStartAt).toLocaleString()} 自动开始`
          : job.status === 'queued'
            ? '，目标主机正在执行其他任务，已进入排队'
            : '，正在运行中';
        addShellOutput(tab.id, `[${new Date().toLocaleTimeString()}] 后台任务已创建 [${job.id}]${scheduleHint}...`);
        if (job.scheduledStartAt) {
          message.success(`定时任务已创建，将于 ${new Date(job.scheduledStartAt).toLocaleString()} 自动开始`);
        } else if (job.status === 'queued') {
          message.info('目标主机正在执行其他任务，新任务已排队，前面的任务完成后会自动开始');
        }
      } else {
        throw new Error('创建后台任务失败');
      }
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : '测试执行失败';
      message.error(errorMsg);
      addShellOutput(tab.id, `[${new Date().toLocaleTimeString()}] 错误: ${errorMsg}`);
      setTestStatus(tab.id, 'error');
      setIsRunningTest(tab.id, false);
      setActiveJobId(null);
    }
  };

  const handleStartPipeline = async () => {
    if (!tab.isSSHConnected) {
      failValidation('请先连接SSH', 'ssh');
      return;
    }

    const scheduleError = validateScheduledStartAt(tab.powerTestConfig.scheduledStartAt);
    if (scheduleError) {
      failValidation(scheduleError, 'schedule');
      return;
    }

    const stages = tab.pipelineStages || [];
    if (stages.length === 0) {
      failValidation('请至少添加一个流水线阶段', 'package');
      return;
    }

    for (const stage of stages) {
      const stageKey = `stage-${stage.id}`;
      if (!stage.name.trim()) {
        failValidation('请填写所有阶段名称', stageKey);
        return;
      }
      // 火眼阶段：不部署用例包，改为校验火眼配置与目标机绑定
      if (stage.packageMode === 'huoyan') {
        const huoyanError = validateHuoyanConfig(stage.huoyan);
        if (huoyanError) {
          failValidation(`阶段 [${stage.name}] ${huoyanError}`, stageKey);
          return;
        }
        const missingBinding = (stage.huoyan?.bindings || []).find((b) => !b.target_name);
        if (missingBinding) {
          failValidation(`阶段 [${stage.name}] 请为角色 "${missingBinding.role}" 选择火眼目标机`, stageKey);
          return;
        }
        continue;
      }
      if (stage.packageSource === 'library' && !stage.packageLibraryId) {
        failValidation(`阶段 [${stage.name}] 未选择用例包`, stageKey);
        return;
      }
      if (stage.packageLibraryId) {
        const pkg = searchedPackages.find((p) => p.id === stage.packageLibraryId);
        if (pkg?.requiredEnvVars && pkg.requiredEnvVars.length > 0) {
          for (const envKey of pkg.requiredEnvVars) {
            // 用户未填写时回退用例包声明的默认值
            if (!stage.requiredEnvVarValues?.[envKey]?.trim() && !pkg.envVarDefaults?.[envKey]?.trim()) {
              failValidation(`阶段 [${stage.name}] 的用例包要求填写环境变量 "${envKey}"`, stageKey);
              return;
            }
          }
        }
      }
      const stageMonitors = stage.monitorCommands ?? [];
      const enabledStageMonitors = stageMonitors.filter((c) => c.enabled);
      for (const monitor of enabledStageMonitors) {
        if (!monitor.name.trim()) {
          failValidation(`阶段 [${stage.name}] 的监控命令存在空名称`, stageKey);
          return;
        }
        // 串口模式：校验 BMC 会话与串口命令（与单阶段校验保持一致）
        if (monitor.serial) {
          if (monitor.target !== 'bmc') {
            failValidation(`阶段 [${stage.name}] 的监控命令 [${monitor.name}] 串口模式必须使用 BMC 会话`, [stageKey, 'bmc']);
            return;
          }
          const serialError = validateSerialMonitorConfig(monitor.serial);
          if (serialError) {
            failValidation(`阶段 [${stage.name}] 的监控命令 [${monitor.name}] ${serialError}`, stageKey);
            return;
          }
        } else if (monitor.continuous) {
          // 持续模式：校验启动命令与结束命令
          if (!monitor.startCommand?.trim()) {
            failValidation(`阶段 [${stage.name}] 的监控命令 [${monitor.name}] 持续模式已启用，请填写启动命令`, stageKey);
            return;
          }
          if (!monitor.fetchCommand?.trim()) {
            failValidation(`阶段 [${stage.name}] 的监控命令 [${monitor.name}] 持续模式已启用，请填写结束命令`, stageKey);
            return;
          }
        } else if (!monitor.command.trim()) {
          failValidation(`阶段 [${stage.name}] 的监控命令 [${monitor.name || '未命名'}] 未填写命令`, stageKey);
          return;
        }
      }
    }

    clearTestResults(tab.id);
    setIsRunningTest(tab.id, true);
    setTestStatus(tab.id, 'testing');
    setPipelineCurrentStageIndex(tab.id, 0);

    addShellOutput(tab.id, `\n[${new Date().toLocaleTimeString()}] ====== 开始流水线测试（共 ${stages.length} 个阶段） ======`);

    try {
      const serverStages: ServerPipelineStage[] = [];

      for (let i = 0; i < stages.length; i++) {
        const stage = stages[i];

        // 火眼阶段：不部署用例包，直接提交阶段配置
        if (stage.packageMode === 'huoyan') {
          const huoyan = stage.huoyan!;
          // 解析阶段迭代配置模板（可拼接）：每轮先下发调整命令，再提交火眼用例
          const stageTemplateIds = (stage.configTemplateIds || []).filter(Boolean);
          const stageTemplates = stageTemplateIds
            .map((id) => savedConfigs.find((c) => c.id === id && c.configType === 'iteration'))
            .filter((c): c is SavedTestConfig => !!c);
          const mergedStageTemplate = stageTemplates.length > 0 ? mergeIterationConfigs(stageTemplates).value : null;
          const singleTemplate = stage.configTemplateId
            ? savedConfigs.find((c) => c.id === stage.configTemplateId)
            : null;
          const template = mergedStageTemplate ?? singleTemplate;
          const iterationParams = template?.iterationParams ?? tab.powerTestConfig.iterationParams;
          const adjustmentCommands = template?.adjustmentCommands ?? tab.powerTestConfig.adjustmentCommands;
          const logMonitorConfig = template?.logMonitorConfig ?? tab.powerTestConfig.logMonitorConfig;
          const globalBmcSessionId = template?.globalBmcSessionId ?? tab.powerTestConfig.globalBmcSessionId;
          const envVars = (template?.envVars ?? tab.powerTestConfig.envVars).filter((e) => e.key.trim());

          const globalBmcSession = globalBmcSessionId
            ? bmcSessions.find((s) => s.id === globalBmcSessionId)
            : null;

          const resolvedAdjustmentCommands = adjustmentCommands.map((cmd) => {
            if (cmd.target === 'bmc' && globalBmcSession) {
              return {
                ...cmd,
                bmcConfig: {
                  host: globalBmcSession.ip,
                  port: globalBmcSession.port || 22,
                  username: globalBmcSession.username,
                  password: globalBmcSession.password,
                },
              };
            }
            const c = { ...cmd };
            if (c.sessionId === null) (c as any).sessionId = undefined;
            return c;
          });

          const stageMonitorCommands = (stage.monitorCommands ?? tab.powerTestConfig.monitorCommands).map((cmd) => {
            if (cmd.target === 'bmc' && globalBmcSession) {
              return {
                ...cmd,
                bmcConfig: {
                  host: globalBmcSession.ip,
                  port: globalBmcSession.port || 22,
                  username: globalBmcSession.username,
                  password: globalBmcSession.password,
                },
              };
            }
            return { ...cmd };
          });

          const resolvedLogMonitor = { ...logMonitorConfig };
          if (resolvedLogMonitor.enabled && resolvedLogMonitor.target === 'bmc' && globalBmcSession) {
            (resolvedLogMonitor as any).bmcConfig = {
              host: globalBmcSession.ip,
              port: globalBmcSession.port || 22,
              username: globalBmcSession.username,
              password: globalBmcSession.password,
            };
          }

          const stageTotal = calculateTotalIterations(iterationParams);
          addShellOutput(
            tab.id,
            `[${new Date().toLocaleTimeString()}] 阶段 ${i + 1}/${stages.length}: ${stage.name} - 火眼模式（用例: ${huoyan.definitionName || huoyan.definitionId}，超时: ${huoyan.timeoutHours ?? 12} 小时${stageTotal > 1 ? `，${stageTotal} 轮迭代` : ''}）`,
          );
          serverStages.push({
            id: stage.id,
            name: stage.name,
            order: i,
            remotePath: '',
            packageMode: 'huoyan',
            huoyan,
            iterationParams,
            adjustmentCommands: resolvedAdjustmentCommands as any,
            monitorCommands: stageMonitorCommands as any,
            envVars,
            heartbeatEnabled: tab.powerTestConfig.heartbeatEnabled,
            heartbeatInterval: tab.powerTestConfig.heartbeatInterval,
            heartbeatMaxFailures: tab.powerTestConfig.heartbeatMaxFailures,
            alertWebhook: tab.powerTestConfig.alertWebhook,
            logMonitorConfig: resolvedLogMonitor as any,
            globalBmcSessionId,
            suppressMonitorLogs: tab.muteMonitorOutput,
          } as any);
          updatePipelineStage(tab.id, stage.id, { status: 'pending' });
          continue;
        }

        addShellOutput(tab.id, `[${new Date().toLocaleTimeString()}] 阶段 ${i + 1}/${stages.length}: ${stage.name} - 正在部署用例包...`);

        const deployFormData = new FormData();
        if (stage.packageSource === 'library' && stage.packageLibraryId) {
          // 用例包来自库：由服务器端按ID直接加载部署，不经过浏览器下载
          deployFormData.append('packageId', stage.packageLibraryId);
        } else {
          if (!stage.packageFile) {
            throw new Error(`阶段 [${stage.name}] 无法获取用例包`);
          }
          deployFormData.append('file', stage.packageFile);
        }
        deployFormData.append('host', tab.sshConfig.host);
        deployFormData.append('port', tab.sshConfig.port.toString());
        deployFormData.append('username', tab.sshConfig.username);
        deployFormData.append('password', tab.sshConfig.password);

        const deployResponse = await fetch('/api/test/power-test-deploy', {
          method: 'POST',
          body: deployFormData,
        });
        if (!deployResponse.ok) {
          throw new Error(`阶段 [${stage.name}] 部署用例包失败`);
        }
        const deployResult = await deployResponse.json();
        if (!deployResult.success) {
          throw new Error(deployResult.message || `阶段 [${stage.name}] 部署失败`);
        }

        // 解析阶段配置：阶段独立配置 > 配置模板（可拼接多个）> 当前标签页配置
        const stageTemplateIds = (stage.configTemplateIds || []).filter(Boolean);
        const stageTemplates = stageTemplateIds
          .map((id) => savedConfigs.find((c) => c.id === id && c.configType === 'iteration'))
          .filter((c): c is SavedTestConfig => !!c);
        const mergedStageTemplate = stageTemplates.length > 0 ? mergeIterationConfigs(stageTemplates).value : null;
        const singleTemplate = stage.configTemplateId
          ? savedConfigs.find((c) => c.id === stage.configTemplateId)
          : null;
        const template = mergedStageTemplate ?? singleTemplate;
        const baseEnvVars = stage.envVars ?? template?.envVars ?? tab.powerTestConfig.envVars;
        // 必填环境变量：用户填写优先，未填写时回退用例包声明的默认值
        const stagePkg = stage.packageLibraryId
          ? searchedPackages.find((p) => p.id === stage.packageLibraryId)
          : undefined;
        const requiredEnvVarEntries = (stagePkg?.requiredEnvVars ?? [])
          .map((key) => {
            const typed = stage.requiredEnvVarValues?.[key]?.trim();
            const value = typed || stagePkg?.envVarDefaults?.[key]?.trim() || '';
            return [key, value] as const;
          })
          .filter(([, v]) => v);
        // 合并时必填变量覆盖同名的模板变量，避免默认值/填写值被旧模板值盖掉
        const requiredKeys = new Set(requiredEnvVarEntries.map(([key]) => key));
        const mergedEnvVars = [
          ...baseEnvVars.filter((e) => !requiredKeys.has(e.key)),
          ...requiredEnvVarEntries.map(([key, value]) => ({ key, value })),
        ];
        const baseConfig = {
          iterationParams: template?.iterationParams ?? tab.powerTestConfig.iterationParams,
          adjustmentCommands: template?.adjustmentCommands ?? tab.powerTestConfig.adjustmentCommands,
          // 迭代配置模板不携带监控命令，拼接结果同样没有
          monitorCommands:
            stage.monitorCommands ?? singleTemplate?.monitorCommands ?? tab.powerTestConfig.monitorCommands,
          envVars: mergedEnvVars,
          logMonitorConfig: template?.logMonitorConfig ?? tab.powerTestConfig.logMonitorConfig,
          globalBmcSessionId: template?.globalBmcSessionId ?? tab.powerTestConfig.globalBmcSessionId,
        };

        const globalBmcSession = baseConfig.globalBmcSessionId
          ? bmcSessions.find((s) => s.id === baseConfig.globalBmcSessionId)
          : null;

        const resolvedAdjustmentCommands = baseConfig.adjustmentCommands.map((cmd) => {
          if (cmd.target === 'bmc' && globalBmcSession) {
            return {
              ...cmd,
              bmcConfig: {
                host: globalBmcSession.ip,
                port: globalBmcSession.port || 22,
                username: globalBmcSession.username,
                password: globalBmcSession.password,
              },
            };
          }
          const c = { ...cmd };
          if (c.sessionId === null) {
            (c as any).sessionId = undefined;
          }
          return c;
        });

        const resolvedMonitorCommands = baseConfig.monitorCommands.map((cmd) => {
          if (cmd.target === 'bmc' && globalBmcSession) {
            return {
              ...cmd,
              bmcConfig: {
                host: globalBmcSession.ip,
                port: globalBmcSession.port || 22,
                username: globalBmcSession.username,
                password: globalBmcSession.password,
              },
            };
          }
          return { ...cmd };
        });

        const resolvedLogMonitor = { ...baseConfig.logMonitorConfig };
        if (resolvedLogMonitor.enabled && resolvedLogMonitor.target === 'bmc' && globalBmcSession) {
          (resolvedLogMonitor as any).bmcConfig = {
            host: globalBmcSession.ip,
            port: globalBmcSession.port || 22,
            username: globalBmcSession.username,
            password: globalBmcSession.password,
          };
        }

        serverStages.push({
          id: stage.id,
          name: stage.name,
          order: i,
          remotePath: deployResult.remotePath,
          // 该阶段用例包来源：恢复时若远程目录已丢失，据此重新部署
          packageLibraryId: deployResult.packageLibraryId || stage.packageLibraryId || undefined,
          packageArchivePath: deployResult.packageArchivePath || undefined,
          packageFileName: deployResult.packageFileName || undefined,
          iterationParams: baseConfig.iterationParams,
          adjustmentCommands: resolvedAdjustmentCommands as any,
          monitorCommands: resolvedMonitorCommands as any,
          envVars: baseConfig.envVars?.filter((e) => e.key.trim()) || [],
          heartbeatEnabled: tab.powerTestConfig.heartbeatEnabled,
          heartbeatInterval: tab.powerTestConfig.heartbeatInterval,
          heartbeatMaxFailures: tab.powerTestConfig.heartbeatMaxFailures,
          alertWebhook: tab.powerTestConfig.alertWebhook,
          logMonitorConfig: resolvedLogMonitor as any,
          globalBmcSessionId: baseConfig.globalBmcSessionId,
          suppressMonitorLogs: tab.muteMonitorOutput,
        } as any);

        updatePipelineStage(tab.id, stage.id, { remotePath: deployResult.remotePath, status: 'pending' });
      }

      const job = await startJob({
        name: tab.powerTestConfig.jobName || `${tab.name} - 流水线 - ${new Date().toLocaleString()}`,
        tabId: tab.id,
        clientId: getClientId(),
        scheduledStartAt: tab.powerTestConfig.scheduledStartAt || undefined,
        config: {
          host: tab.sshConfig.host,
          port: tab.sshConfig.port,
          username: tab.sshConfig.username,
          password: tab.sshConfig.password,
          iterationParams: [],
          adjustmentCommands: [],
          stages: serverStages,
        },
      });

      if (job) {
        setActiveJobId(job.id);
        lastJobIdRef.current = job.id;
        processedLogCountRef.current = 0;
        lastLogSeqRef.current = -1;
        processedResultCountRef.current = 0;
        lastResultFetchIterationRef.current = -1;
        lastResultFetchStageRef.current = undefined;
        terminalResultsLoadedRef.current = false;
        prevJobStatusRef.current = job.status;
        const scheduleHint = job.scheduledStartAt
          ? `，将于 ${new Date(job.scheduledStartAt).toLocaleString()} 自动开始`
          : job.status === 'queued'
            ? '，目标主机正在执行其他任务，已进入排队'
            : '，正在运行中';
        addShellOutput(tab.id, `[${new Date().toLocaleTimeString()}] 流水线后台任务已创建 [${job.id}]${scheduleHint}...`);
        if (job.scheduledStartAt) {
          message.success(`定时流水线任务已创建，将于 ${new Date(job.scheduledStartAt).toLocaleString()} 自动开始`);
        } else if (job.status === 'queued') {
          message.info('目标主机正在执行其他任务，流水线任务已排队，前面的任务完成后会自动开始');
        }
      } else {
        throw new Error('创建流水线后台任务失败');
      }
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : '流水线执行失败';
      message.error(errorMsg);
      addShellOutput(tab.id, `[${new Date().toLocaleTimeString()}] 错误: ${errorMsg}`);
      setTestStatus(tab.id, 'error');
      setIsRunningTest(tab.id, false);
      setActiveJobId(null);
    }
  };

  /** 火眼模式：把用例提交到火眼平台队列执行，蓝天只负责监控采集 */
  const handleStartHuoyan = async () => {
    const huoyanConfig = tab.powerTestConfig.huoyanConfig;
    const configError = validateHuoyanConfig(huoyanConfig);
    if (configError) {
      failValidation(configError, 'huoyan');
      return;
    }
    if (!huoyanConfig) return;

    const scheduleError = validateScheduledStartAt(tab.powerTestConfig.scheduledStartAt);
    if (scheduleError) {
      failValidation(scheduleError, 'schedule');
      return;
    }

    // 目标机绑定必须完整（火眼按 role 找机器）
    const missingBinding = (huoyanConfig.bindings || []).find((b) => !b.target_name);
    if (missingBinding) {
      failValidation(`请为角色 "${missingBinding.role}" 选择火眼目标机`, 'huoyan');
      return;
    }

    // 火眼平台负责跑用例，但监控采集仍由蓝天通过 SSH 执行
    if (!tab.isSSHConnected) {
      failValidation('请先连接目标机 SSH（火眼模式仍需要 SSH 采集监控数据）', 'ssh');
      return;
    }

    // 监控命令若指定了 BMC 目标，需要统一 BMC 会话
    const enabledMonitors = tab.powerTestConfig.monitorCommands.filter((c) => c.enabled);
    if (enabledMonitors.some((c) => c.target === 'bmc') && !tab.powerTestConfig.globalBmcSessionId) {
      failValidation('有监控命令选择了 BMC 目标，请在 BMC 会话区域选择统一的 BMC 会话', ['monitor', 'bmc']);
      return;
    }

    clearTestResults(tab.id);
    setIsRunningTest(tab.id, true);
    setTestStatus(tab.id, 'testing');
    addShellOutput(tab.id, `\n[${new Date().toLocaleTimeString()}] ====== 开始火眼任务 ======`);
    addShellOutput(tab.id, `[${new Date().toLocaleTimeString()}] 队列: ${huoyanConfig.queueId}`);
    addShellOutput(tab.id, `[${new Date().toLocaleTimeString()}] 用例: ${huoyanConfig.definitionName || huoyanConfig.definitionId}`);
    addShellOutput(
      tab.id,
      `[${new Date().toLocaleTimeString()}] 参数: ${huoyanConfig.arguments.map((a) => `${a.name}=${String(a.value)}`).join(', ') || '(无)'}`,
    );

    try {
      const globalBmcSession = tab.powerTestConfig.globalBmcSessionId
        ? bmcSessions.find((s) => s.id === tab.powerTestConfig.globalBmcSessionId)
        : null;

      const resolvedMonitorCommands = tab.powerTestConfig.monitorCommands.map((cmd) => {
        if (cmd.target === 'bmc' && globalBmcSession) {
          return {
            ...cmd,
            bmcConfig: {
              host: globalBmcSession.ip,
              port: globalBmcSession.port || 22,
              username: globalBmcSession.username,
              password: globalBmcSession.password,
            },
          };
        }
        return { ...cmd };
      });

      // 火眼模式也复用迭代配置模板：每轮先下发调整命令，再提交火眼用例
      const resolvedAdjustmentCommands = tab.powerTestConfig.adjustmentCommands.map((cmd) => {
        if (cmd.target === 'bmc' && globalBmcSession) {
          return {
            ...cmd,
            bmcConfig: {
              host: globalBmcSession.ip,
              port: globalBmcSession.port || 22,
              username: globalBmcSession.username,
              password: globalBmcSession.password,
            },
          };
        }
        const c = { ...cmd };
        if (c.sessionId === null) {
          (c as any).sessionId = undefined;
        }
        return c;
      });

      const resolvedLogMonitor = { ...tab.powerTestConfig.logMonitorConfig };
      if (resolvedLogMonitor.enabled && resolvedLogMonitor.target === 'bmc' && globalBmcSession) {
        (resolvedLogMonitor as any).bmcConfig = {
          host: globalBmcSession.ip,
          port: globalBmcSession.port || 22,
          username: globalBmcSession.username,
          password: globalBmcSession.password,
        };
      }

      const totalIterations = calculateTotalIterations(tab.powerTestConfig.iterationParams);
      if (totalIterations > 1) {
        addShellOutput(tab.id, `[${new Date().toLocaleTimeString()}] 迭代配置: 共 ${totalIterations} 轮，每轮先下发调整命令再提交火眼用例`);
      }

      const job = await startJob({
        name: tab.powerTestConfig.jobName || `${huoyanConfig.definitionName || '火眼用例'} - ${new Date().toLocaleDateString()}`,
        tabId: tab.id,
        clientId: getClientId(),
        scheduledStartAt: tab.powerTestConfig.scheduledStartAt || undefined,
        config: {
          // 火眼模式不部署用例包，但监控命令需要目标机的 SSH 信息
          host: tab.sshConfig.host,
          port: tab.sshConfig.port,
          username: tab.sshConfig.username,
          password: tab.sshConfig.password,
          iterationParams: tab.powerTestConfig.iterationParams,
          adjustmentCommands: resolvedAdjustmentCommands as any,
          envVars: tab.powerTestConfig.envVars.filter((e) => e.key.trim()),
          monitorCommands: resolvedMonitorCommands,
          heartbeatEnabled: tab.powerTestConfig.heartbeatEnabled,
          heartbeatInterval: tab.powerTestConfig.heartbeatInterval,
          heartbeatMaxFailures: tab.powerTestConfig.heartbeatMaxFailures,
          alertWebhook: tab.powerTestConfig.alertWebhook,
          logMonitorConfig: resolvedLogMonitor,
          globalBmcSessionId: tab.powerTestConfig.globalBmcSessionId,
          huoyan: huoyanConfig,
        },
      });

      if (job) {
        setActiveJobId(job.id);
        lastJobIdRef.current = job.id;
        processedLogCountRef.current = 0;
        lastLogSeqRef.current = -1;
        processedResultCountRef.current = 0;
        lastResultFetchIterationRef.current = -1;
        lastResultFetchStageRef.current = undefined;
        terminalResultsLoadedRef.current = false;
        prevJobStatusRef.current = job.status;
        const scheduleHint = job.scheduledStartAt
          ? `，将于 ${new Date(job.scheduledStartAt).toLocaleString()} 自动开始`
          : job.status === 'queued'
            ? '，目标主机正在执行其他任务，已进入排队'
            : '，正在运行中';
        addShellOutput(tab.id, `[${new Date().toLocaleTimeString()}] 火眼后台任务已创建 [${job.id}]${scheduleHint}...`);
        if (job.status === 'queued') {
          message.info('目标主机正在执行其他任务，火眼任务已排队，前面的任务完成后会自动开始');
        }
      } else {
        throw new Error('创建火眼后台任务失败');
      }
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : '火眼任务执行失败';
      message.error(errorMsg);
      addShellOutput(tab.id, `[${new Date().toLocaleTimeString()}] 错误: ${errorMsg}`);
      setTestStatus(tab.id, 'error');
      setIsRunningTest(tab.id, false);
      setActiveJobId(null);
    }
  };

  const handleSaveAllStageReports = async () => {
    const jobId = lastJobIdRef.current;
    if (!jobId) {
      message.error('未找到流水线任务');
      return;
    }
    try {
      // 保存报告不需要内联采样点：服务端会按 jobId 从磁盘读取采样点写入报告目录，
      // 避免把整份带采样点的任务序列化导致 Invalid string length
      const res = await fetch(`/api/test/jobs/${jobId}?includeLogs=false&includeDataPoints=false`);
      const data = await res.json();
      if (!data.success || !data.job) {
        throw new Error('获取流水线任务失败');
      }
      const job = data.job as Job;
      if (!job.config.stages || (!job.stageResults && job.results.length === 0)) {
        throw new Error('没有可保存的流水线结果');
      }

      let savedCount = 0;
      for (const stage of job.config.stages) {
        const sr = job.stageResults?.[stage.id];
        // 阶段明细优先取 job.results 里带 stageId 的行（服务端已剔除与顶层结果重复的阶段结果）
        const stageRows = job.results.filter((r) => r.stageId === stage.id);
        const stageResultRows = stageRows.length > 0 ? stageRows : (sr?.results || []);
        if (!sr || sr.status !== 'completed') continue;
        if (stageResultRows.length === 0) continue;
        await addReport({
          name: `${tab.name} - ${stage.name}`,
          description: `流水线阶段报告：${stage.name}`,
          folderId: getSelectedFolderId() || 'uncategorized',
          config: {
            host: tab.sshConfig.host,
            iterationParams: stage.iterationParams,
            adjustmentCommands: stage.adjustmentCommands.map(cmd => ({
              id: cmd.id,
              name: cmd.name,
              target: cmd.target,
              sessionId: cmd.sessionId ?? null,
              command: cmd.command,
              parameterName: cmd.parameterName,
            })),
          },
          results: stageResultRows,
          jobId,
          stageId: stage.id,
          stageName: stage.name,
        });
        savedCount++;
      }
      message.success(`已保存 ${savedCount} 个阶段报告`);
    } catch (error) {
      const msg = error instanceof Error ? error.message : '保存阶段报告失败';
      message.error(msg);
    }
  };

  const handleStopTest = () => {
    // 优先用当前关联的任务；页面刷新/恢复后 activeJobId 可能为空，回退到该标签页的运行中任务，
    // 避免点了停止却什么都没发给服务端（火眼模式下就表现为「没通知火眼平台」）
    const jobId = activeJobId || getRunningJobForTab(tab.id)?.id;
    if (!jobId) {
      message.warning('没有找到运行中的任务');
      return;
    }
    isAbortingRef.current = true;
    abortJob(jobId);
    const hasHuoyanStage = (tab.pipelineStages || []).some((s) => s.packageMode === 'huoyan');
    addShellOutput(
      tab.id,
      tab.powerTestConfig.packageMode === 'huoyan' || hasHuoyanStage
        ? `[${new Date().toLocaleTimeString()}] 正在中止任务，若当前为火眼用例已请求火眼平台停止...`
        : `[${new Date().toLocaleTimeString()}] 正在中止后台任务，等待当前命令结束...`,
    );
  };

  // 获取某个参数对应的调整命令（通过 paramId 一一对应，兼容旧配置按索引回退）
  const getAdjustmentCommandForParam = (paramId: string, index: number): AdjustmentCommand | undefined => {
    // 优先通过 paramId 匹配（新配置）
    const byParamId = tab.powerTestConfig.adjustmentCommands.find(c => c.paramId === paramId);
    if (byParamId) return byParamId;
    // 回退：按数组索引匹配（兼容旧配置或无 paramId 的情况）
    return tab.powerTestConfig.adjustmentCommands[index];
  };

  // 添加迭代参数（自动创建对应的调整命令）
  const addIterationParam = () => {
    const now = Date.now();
    const paramId = `param-${now}`;
    const newParam: IterationParameter = {
      id: paramId,
      name: '',
      mode: 'range',
      start: 0,
      end: 100,
      step: 10,
      values: [],
    };
    const newCmd: AdjustmentCommand = {
      id: `cmd-${now}`,
      name: '',
      target: 'host',
      sessionId: null,
      command: '',
      parameterName: newParam.name,
      paramId: paramId,
    };
    setPowerTestConfig(tab.id, {
      iterationParams: [...tab.powerTestConfig.iterationParams, newParam],
      adjustmentCommands: [...tab.powerTestConfig.adjustmentCommands, newCmd],
    });
  };

  // 删除迭代参数（同时删除对应的调整命令）
  const removeIterationParam = (paramId: string) => {
    const newParams = tab.powerTestConfig.iterationParams.filter(p => p.id !== paramId);
    const newCommands = tab.powerTestConfig.adjustmentCommands.filter(c => c.paramId !== paramId);
    setPowerTestConfig(tab.id, {
      iterationParams: newParams,
      adjustmentCommands: newCommands,
    });
  };

  // 移动迭代参数位置（同时移动对应的调整命令）
  const moveIterationParam = (paramId: string, direction: 'up' | 'down') => {
    const params = tab.powerTestConfig.iterationParams;
    const commands = tab.powerTestConfig.adjustmentCommands;
    const index = params.findIndex(p => p.id === paramId);
    if (index === -1) return;
    const newIndex = direction === 'up' ? index - 1 : index + 1;
    if (newIndex < 0 || newIndex >= params.length) return;

    const newParams = [...params];
    [newParams[index], newParams[newIndex]] = [newParams[newIndex], newParams[index]];

    const newCommands = [...commands];
    [newCommands[index], newCommands[newIndex]] = [newCommands[newIndex], newCommands[index]];

    setPowerTestConfig(tab.id, {
      iterationParams: newParams,
      adjustmentCommands: newCommands,
    });
  };

  // 更新迭代参数
  const updateIterationParam = (id: string, updates: Partial<IterationParameter>) => {
    const newParams = tab.powerTestConfig.iterationParams.map(p =>
      p.id === id ? { ...p, ...updates } : p
    );
    // 同步更新对应调整命令的 parameterName（通过 paramId 匹配，不依赖名称）
    const newCommands = tab.powerTestConfig.adjustmentCommands.map(c =>
      c.paramId === id && updates.name !== undefined ? { ...c, parameterName: updates.name } : c
    );
    setPowerTestConfig(tab.id, {
      iterationParams: newParams,
      adjustmentCommands: newCommands,
    });
  };

  // 更新某个参数对应的调整命令
  const updateAdjustmentCommandForParam = (paramId: string, updates: Partial<AdjustmentCommand>) => {
    setPowerTestConfig(tab.id, {
      adjustmentCommands: tab.powerTestConfig.adjustmentCommands.map(c =>
        c.paramId === paramId ? { ...c, ...updates } : c
      ),
    });
  };

  // 加载保存的配置
  const handleLoadConfig = (configId: string) => {
    const config = savedConfigs.find(
      (c) => c.id === configId && c.configType === 'iteration'
    );
    if (!config) return;

    // 兼容旧配置：为没有 paramId 的调整命令补全 paramId（按数组索引一一对应）
    const fixedAdjustmentCommands = config.adjustmentCommands.map((cmd, index) => ({
      ...cmd,
      paramId: cmd.paramId || config.iterationParams[index]?.id || '',
    }));

    // 兼容旧配置：为没有 mode 的迭代参数补充默认值
    const fixedIterationParams = config.iterationParams.map((p) => ({
      ...p,
      mode: (p as any).mode || 'range',
      values: (p as any).values || [],
    }));

    // 按需覆盖，没有的配置字段保持当前值不变
    // 注意：迭代配置模板永远不会覆盖监控命令，监控命令由独立的监控配置模板管理
    const updates: Partial<TestTab['powerTestConfig']> = {
      iterationParams: fixedIterationParams,
      adjustmentCommands: fixedAdjustmentCommands,
      envVars: config.envVars,
    };

    if (config.logMonitorConfig !== undefined) {
      updates.logMonitorConfig = config.logMonitorConfig;
    }

    // 兼容旧配置：从未设置 globalBmcSessionId 的命令中提取 sessionId
    if (config.globalBmcSessionId !== undefined) {
      updates.globalBmcSessionId = config.globalBmcSessionId;
    } else {
      const firstBmcCmd =
        config.adjustmentCommands.find((c) => c.target === 'bmc' && c.sessionId);
      if (firstBmcCmd) {
        updates.globalBmcSessionId = firstBmcCmd.sessionId;
      }
    }

    setPowerTestConfig(tab.id, updates);
    setSelectedConfigId(configId);
    message.success(`已加载配置: ${config.name}`);
  };

  /** 拼接多个迭代参数配置模板：按顺序合并参数与调整命令，重映射 paramId */
  const handleMergeConfigs = (configs: SavedTestConfig[]) => {
    const result = mergeIterationConfigs(configs);
    const merged = result.value;
    const updates: Partial<TestTab['powerTestConfig']> = {
      iterationParams: merged.iterationParams,
      adjustmentCommands: merged.adjustmentCommands,
      envVars: merged.envVars,
    };
    if (merged.logMonitorConfig !== undefined) {
      updates.logMonitorConfig = merged.logMonitorConfig;
    }
    if (merged.globalBmcSessionId !== undefined) {
      updates.globalBmcSessionId = merged.globalBmcSessionId;
    }
    setPowerTestConfig(tab.id, updates);
    // 拼接结果不是单一模板，清空单选值避免误导
    setSelectedConfigId(null);
    message.success(describeMerge(result, 'iteration'));
  };

  // 保存当前配置
  const handleSaveConfig = async () => {
    const values = await saveConfigForm.validateFields();
    try {
      await addConfig({
        name: values.name,
        description: values.description,
        configType: 'iteration',
        iterationParams: tab.powerTestConfig.iterationParams,
        adjustmentCommands: tab.powerTestConfig.adjustmentCommands,
        envVars: tab.powerTestConfig.envVars,
        logMonitorConfig: tab.powerTestConfig.logMonitorConfig,
        globalBmcSessionId: tab.powerTestConfig.globalBmcSessionId,
      });
      message.success('配置已保存');
      setIsSaveConfigModalOpen(false);
      saveConfigForm.resetFields();
      await fetchConfigs('iteration');
    } catch {
      message.error('保存配置失败');
    }
  };

  // 序列化流水线阶段（去掉 File 等运行时对象，保留可复用配置）
  const serializePipelineStages = (): PipelineStageTemplateData[] => {
    return (tab.pipelineStages || []).map((stage) => ({
      id: `stage-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name: stage.name,
      order: stage.order,
      packageSource: stage.packageSource,
      packageLibraryId: stage.packageLibraryId,
      packageFileName: stage.packageFileName,
      configTemplateId: stage.configTemplateId ?? null,
      configTemplateIds: stage.configTemplateIds,
      monitorCommands: stage.monitorCommands,
      envVars: stage.envVars,
      requiredEnvVarValues: stage.requiredEnvVarValues,
      packageMode: stage.packageMode,
      huoyan: stage.huoyan,
    }));
  };

  // 加载流水线模板到当前标签页
  const handleLoadPipelineTemplate = (templateId: string) => {
    const template = pipelineTemplates.find((t) => t.id === templateId);
    if (!template) return;
    if (template.stages.length === 0) {
      message.error('模板中没有流水线阶段');
      return;
    }
    const stages: PipelineStage[] = template.stages.map((s) => ({
      id: s.id,
      name: s.name,
      order: s.order,
      packageSource: s.packageSource,
      packageLibraryId: s.packageLibraryId,
      packageFileName: s.packageFileName,
      configTemplateId: s.configTemplateId ?? null,
      configTemplateIds: s.configTemplateIds,
      monitorCommands: s.monitorCommands,
      envVars: s.envVars,
      requiredEnvVarValues: s.requiredEnvVarValues,
      packageMode: s.packageMode,
      huoyan: s.huoyan,
    }));
    setPipelineStages(tab.id, stages);
    setSelectedPipelineTemplateId(templateId);
    message.success(`已加载流水线模板: ${template.name}`);
  };

  // 保存当前流水线为模板
  const handleSavePipelineTemplate = async () => {
    const values = await savePipelineTemplateForm.validateFields();
    const stages = serializePipelineStages();
    if (stages.length === 0) {
      message.error('当前没有可保存的流水线阶段');
      return;
    }
    try {
      await addTemplate({
        name: values.name,
        description: values.description,
        stages,
      });
      message.success('流水线模板已保存');
      setIsSavePipelineTemplateModalOpen(false);
      savePipelineTemplateForm.resetFields();
      await fetchTemplates();
    } catch {
      message.error('保存流水线模板失败');
    }
  };

  // 删除流水线模板
  const handleDeletePipelineTemplate = async (templateId: string) => {
    try {
      await removeTemplate(templateId);
      if (selectedPipelineTemplateId === templateId) {
        setSelectedPipelineTemplateId(null);
      }
      message.success('流水线模板已删除');
    } catch {
      message.error('删除流水线模板失败');
    }
  };

  // 恢复默认流水线阶段（重置为单个空白阶段，清空模板选择）
  const handleRestoreDefaultPipelineStages = () => {
    const defaultStage: PipelineStage = {
      id: `stage-${Date.now()}`,
      name: '阶段 1',
      order: 0,
      packageSource: 'library',
      packageFileName: '',
      configTemplateId: null,
      envVars: [],
      monitorCommands: [],
      requiredEnvVarValues: {},
    };
    setPipelineStages(tab.id, [defaultStage]);
    setSelectedPipelineTemplateId(null);
    setPipelineCurrentStageIndex(tab.id, 0);
    message.success('流水线阶段已恢复默认');
  };

  const totalIterations = calculateTotalIterations(tab.powerTestConfig.iterationParams);

  // 流水线模式下进度按当前阶段的迭代总数计算；优先从运行中的任务读取阶段配置
  const currentStageIndex = tab.pipelineCurrentStageIndex ?? 0;
  const activePipelineStage = tab.pipelineMode
    ? (activeJob?.config.stages?.[activeJob.config.currentStageIndex ?? currentStageIndex] ?? tab.pipelineStages?.[currentStageIndex])
    : undefined;
  const stageIsHuoyan = tab.pipelineMode && (activePipelineStage as any)?.packageMode === 'huoyan';
  const stageTotalIterations = stageIsHuoyan
    ? 1
    : tab.pipelineMode && activePipelineStage && Array.isArray((activePipelineStage as any).iterationParams)
    ? calculateTotalIterations((activePipelineStage as any).iterationParams)
    : totalIterations;
  const progress = stageTotalIterations > 0 ? Math.round((tab.currentIteration / stageTotalIterations) * 100) : 0;

  const hasStageInfo = tab.testResults.some((r) => r.stageName);
  const columns: ColumnsType<TestResult> = [
    {
      title: '迭代次数',
      dataIndex: 'iteration',
      key: 'iteration',
      width: 90,
    },
    {
      title: '迭代参数',
      dataIndex: 'iterationLabel',
      key: 'iterationLabel',
      width: 200,
      render: (label) => {
        if (!label) return '-';
        const text = String(label);
        return (
          <Tooltip title={text} placement="topLeft">
            <span style={{ display: 'inline-block', maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {text}
            </span>
          </Tooltip>
        );
      },
    },
    ...(hasStageInfo
      ? [
          {
            title: '阶段',
            dataIndex: 'stageName',
            key: 'stageName',
            width: 140,
            render: (name: string | undefined) => name || '-',
          },
        ]
      : []),
    {
      title: '分数 (Score)',
      dataIndex: 'score',
      key: 'score',
      width: 240,
      render: (score, record) => (
        <ScoreDisplay score={score} scores={record.scores} failed={record.status === 'error'} compact />
      ),
    },
    {
      title: '状态',
      dataIndex: 'status',
      key: 'status',
      width: 80,
      render: (status) => {
        if (status === 'success') return <Badge status="success" text="成功" />;
        if (status === 'error') return <Badge status="error" text="失败" />;
        return <Badge status="processing" text="运行中" />;
      },
    },
    {
      title: '消息',
      dataIndex: 'message',
      key: 'message',
      ellipsis: true,
    },
    {
      title: '日志',
      key: 'logs',
      width: 100,
      render: (_: unknown, record: TestResult) => {
        if (record.logArchivePath) {
          return (
            <Button
              type="link"
              size="small"
              icon={<FileTextOutlined />}
              onClick={() => {
                const jobId = activeJobId || lastJobIdRef.current;
                if (jobId) {
                  const stageParam = record.stageId ? `&stageId=${record.stageId}` : '';
                  window.open(`/api/test/logs/download?jobId=${jobId}&iteration=${record.iteration}${stageParam}`);
                }
              }}
            >
              下载
            </Button>
          );
        }
        return '-';
      },
    },
  ];

  // 获取所有监控命令ID
  const allMonitorCommandIds = React.useMemo(() => {
    const ids = new Set<string>();
    tab.testResults.forEach(r => {
      if (r.monitorResults) {
        Object.keys(r.monitorResults).forEach(id => ids.add(id));
      }
    });
    return Array.from(ids);
  }, [tab.testResults]);

  // 将监控命令ID按原始命令分组（list模式的虚拟commandId归并到同一组）
  const monitorGroups = React.useMemo(() => {
    const groups: Record<string, { originalId: string; name: string; colIds: string[] }> = {};
    // 基于当前配置构建分组骨架
    tab.powerTestConfig.monitorCommands.forEach(cmd => {
      if (cmd.enabled) {
        groups[cmd.id] = { originalId: cmd.id, name: cmd.name, colIds: [] };
      }
    });
    // 将结果中的 commandId 分配到对应分组
    allMonitorCommandIds.forEach(id => {
      const originalId = stripMonitorSeriesSuffix(id);
      if (!groups[originalId]) {
        groups[originalId] = { originalId, name: originalId, colIds: [] };
      }
      if (!groups[originalId].colIds.includes(id)) {
        groups[originalId].colIds.push(id);
      }
    });
    // 按原始命令id排序，保持稳定性
    return Object.values(groups)
      .filter(g => g.colIds.length > 0)
      .sort((a, b) => a.originalId.localeCompare(b.originalId));
  }, [allMonitorCommandIds, tab.powerTestConfig.monitorCommands]);

  const COLORS = ['#52c41a', '#1890ff', '#fa8c16', '#f5222d', '#722ed1', '#13c2c2', '#eb2f96', '#fa541c'];

  // 为一组监控命令生成跨迭代的图表配置（平均值），支持多曲线
  const generateMonitorChartOption = (commandIds: string[]) => {
    const relevantResults = tab.testResults.filter(r =>
      commandIds.some(id => r.monitorResults?.[id])
    );

    const seriesList = commandIds.map(id => {
      const firstResult = tab.testResults.find(r => r.monitorResults?.[id]);
      const fullName = firstResult?.monitorResults?.[id].commandName || id;
      const shortName = fullName.includes(' - ') ? fullName.split(' - ').pop()! : fullName;
      return { id, name: shortName, fullName };
    });

    const groupName = seriesList[0]?.fullName.split(' - ')[0] || '监控';

    return {
      title: { text: `${groupName} - 跨迭代平均值趋势`, left: 'center', textStyle: { fontSize: 14 } },
      tooltip: {
        ...tooltipBase,
        formatter: (params: any[]) => formatAxisTooltip(params, (idx) => relevantResults[idx]),
      },
      legend: getScrollLegend(seriesList.map(s => s.name)),
      grid: { left: '3%', right: '4%', bottom: '15%', containLabel: true },
      xAxis: {
        type: 'category',
        name: '迭代',
        data: relevantResults.map(r => `${r.iteration}\n(${r.iterationLabel || `功耗=${r.power}`})`),
      },
      yAxis: { type: 'value', name: '平均值' },
      series: seriesList.map((s, idx) => {
        const color = COLORS[idx % COLORS.length];
        const data = relevantResults.map(r => {
          const mr = r.monitorResults?.[s.id];
          return mr ? mr.averageValue : null;
        });
        return {
          name: s.name,
          type: 'line',
          data,
          smooth: true,
          symbol: 'circle',
          symbolSize: 6,
          lineStyle: { width: 2, color },
          itemStyle: { color },
          areaStyle: {
            color: {
              type: 'linear',
              x: 0, y: 0, x2: 0, y2: 1,
              colorStops: [
                { offset: 0, color: color + '33' },
                { offset: 1, color: color + '0D' },
              ],
            },
          },
        };
      }),
    };
  };

  // 为一组监控命令生成分数/平均值趋势图，支持多曲线
  const generateMonitorScoreRatioChartOption = (commandIds: string[]) => {
    const relevantResults = tab.testResults.filter(r =>
      commandIds.some(id => r.monitorResults?.[id]) && r.score > 0
    );

    const seriesList = commandIds.map(id => {
      const firstResult = tab.testResults.find(r => r.monitorResults?.[id]);
      const fullName = firstResult?.monitorResults?.[id].commandName || id;
      const shortName = fullName.includes(' - ') ? fullName.split(' - ').pop()! : fullName;
      return { id, name: shortName, fullName };
    });

    const groupName = seriesList[0]?.fullName.split(' - ')[0] || '监控';

    return {
      title: { text: `${groupName} - 分数/平均值趋势`, left: 'center', textStyle: { fontSize: 14 } },
      tooltip: {
        ...tooltipBase,
        formatter: (params: any[]) => formatAxisTooltip(
          params,
          (idx) => relevantResults[idx],
          (ctx) => `分数: ${ctx?.score}<br/>`
        ),
      },
      legend: getScrollLegend(seriesList.map(s => s.name)),
      grid: { left: '3%', right: '4%', bottom: '15%', containLabel: true },
      xAxis: {
        type: 'category',
        name: '迭代',
        data: relevantResults.map(r => `${r.iteration}\n(${r.iterationLabel || `功耗=${r.power}`})`),
      },
      yAxis: { type: 'value', name: '分数/平均值' },
      series: seriesList.map((s, idx) => {
        const color = COLORS[idx % COLORS.length];
        const data = relevantResults.map(r => {
          const mr = r.monitorResults?.[s.id];
          return mr && mr.averageValue > 0 ? r.score / mr.averageValue : null;
        });
        return {
          name: s.name,
          type: 'line',
          data,
          smooth: true,
          symbol: 'circle',
          symbolSize: 6,
          lineStyle: { width: 2, color },
          itemStyle: { color },
          areaStyle: {
            color: {
              type: 'linear',
              x: 0, y: 0, x2: 0, y2: 1,
              colorStops: [
                { offset: 0, color: color + '33' },
                { offset: 1, color: color + '0D' },
              ],
            },
          },
        };
      }),
    };
  };

  // 生成单次迭代采样点曲线图配置
  const generateIterationDetailChartOption = (commandName: string, dataPoints: Array<{ timestamp: string; value: number; raw: string }>) => {
    const validPoints = dataPoints.map((p, idx) => ({ idx, value: p.value ?? 0 })).filter(p => !isNaN(p.value));
    return {
      title: { text: `${commandName} - 单次迭代采样详情`, left: 'center', textStyle: { fontSize: 14 } },
      tooltip: { trigger: 'axis', formatter: (params: any[]) => {
        const p = params[0];
        const dp = dataPoints[p.dataIndex];
        return `采样点: ${p.dataIndex + 1}<br/>时间: ${new Date(dp.timestamp).toLocaleTimeString()}<br/>值: ${p.value}`;
      }},
      grid: { left: '3%', right: '4%', bottom: '3%', containLabel: true },
      xAxis: {
        type: 'category',
        name: '采样点序号',
        data: validPoints.map(p => `${p.idx + 1}`),
      },
      yAxis: { type: 'value', name: '监控值' },
      series: [{
        name: commandName,
        type: 'line',
        data: validPoints.map(p => p.value),
        smooth: true,
        symbol: 'circle',
        symbolSize: 6,
        lineStyle: { width: 2, color: '#1890ff' },
        itemStyle: { color: '#1890ff' },
      }],
    };
  };

  const TestHelpContent = (
    <div style={{ maxWidth: 500 }}>
      <p><strong>迭代测试说明：</strong></p>
      <ol style={{ paddingLeft: 16 }}>
        <li>配置一个或多个迭代参数（支持范围模式或自定义列表模式）</li>
        <li>配置调整命令（可选），用于在每次迭代前调整系统参数</li>
        <li>准备测试压缩包（.zip/.tar/.tar.gz）</li>
        <li>压缩包根目录必须包含 <code>run.sh</code> 脚本</li>
        <li>系统按多层 for 循环遍历所有参数组合，每次调用 <code>run.sh</code></li>
        <li>run.sh 执行完成后需输出 JSON 格式的结果</li>
      </ol>

      <Divider style={{ margin: '8px 0' }} />

      <p><strong>run.sh 要求：</strong></p>
      <ul style={{ paddingLeft: 16 }}>
        <li>接收位置参数：按参数顺序传递的参数值</li>
        <li>可通过环境变量读取所有参数值（参数名=值）</li>
        <li>兼容环境变量：BLUE_SKY_POWER（第一个参数值）、BLUE_SKY_ITERATION（迭代序号）、BLUE_SKY_HOST（目标测试主机 IP/域名）、BLUE_SKY_PORT（SSH 端口，默认 22）</li>
        <li>最后输出 JSON 格式结果到 stdout</li>
      </ul>

      <Divider style={{ margin: '8px 0' }} />

      <p><strong>调整命令占位符：</strong></p>
      <div style={{ color: '#666', fontSize: 12 }}>
        命令中使用 <code>{'{{参数名}}'}</code> 作为占位符，系统会在每次迭代时自动替换为当前参数值。
        例如命令 <code>ipmitool power cap {'{{功耗}}'}</code>，当功耗参数为 100 时，实际执行 <code>ipmitool power cap 100</code>。
      </div>

      <Divider style={{ margin: '8px 0' }} />

      <p><strong>run.sh 示例：</strong></p>
      <pre style={{ background: '#1e1e1e', color: '#d4d4d4', padding: 8, borderRadius: 4, fontSize: 11, border: '1px solid #333' }}>
{`#!/bin/bash
# run.sh - 迭代测试脚本
# 参数 $1, $2, ...: 按顺序传递的参数值
# 环境变量: 参数名=值, BLUE_SKY_POWER, BLUE_SKY_ITERATION, BLUE_SKY_HOST, BLUE_SKY_PORT

echo "开始测试，参数: $1, $2"
echo "环境变量: 功耗=$功耗, 电压=$电压"
echo "目标主机: $BLUE_SKY_HOST:$BLUE_SKY_PORT"

# 在这里执行你的测试...
sleep 1

# 模拟计算得分
SCORE=$((10000 / ($1 + 1) + RANDOM % 100))
CPU_SCORE=$((SCORE + 50))
MEM_SCORE=$((SCORE - 30))

# 必须输出 JSON 格式结果（最后一行）
# 单分数：
echo "{\"score\": \${SCORE}}"

# 或者命名多分数（推荐，可同时返回多个指标）：
# echo "{\"scores\": {\"CPU性能\": \${CPU_SCORE}, \"内存带宽\": \${MEM_SCORE}}}"`}
      </pre>

      <Divider style={{ margin: '8px 0' }} />

      <p><strong>输出格式要求：</strong></p>
      <pre style={{ background: '#1e1e1e', color: '#d4d4d4', padding: 8, borderRadius: 4, fontSize: 11, border: '1px solid #333' }}>
{`// 方式一：单分数（向后兼容）
{
  "score": 1234
}

// 方式二：命名多分数（名称可自定义，会显示在表格/图表/报告/导出中）
{
  "scores": {
    "CPU性能": 1234,
    "内存带宽": 980,
    "IO吞吐": 512
  }
}

// 方式三：主分数 + 明细（score 作为主分数，scores 作为各指标）
{
  "score": 1234,
  "scores": { "CPU性能": 1234, "内存带宽": 980 }
}`}
      </pre>
      <p style={{ fontSize: 12, color: '#8c8c8c', marginTop: 4 }}>
        说明：脚本最后一行输出 JSON 即可，系统会自下而上查找第一条有效记录。
        使用 <code>scores</code> 时，若未提供 <code>score</code>，主分数默认取第一个命名分数的值。
      </p>
    </div>
  );

  return (
    <div style={{ padding: 16 }}>
      <Alert
        message="迭代测试"
        description="系统控制多参数组合迭代过程，支持多层for循环式的参数遍历，自动收集性能分数"
        type="info"
        showIcon
        style={{ marginBottom: 16 }}
      />

      <Row gutter={24}>
        <Col span={8}>
          {/* 火眼模式同样需要迭代配置模板：每轮先下发调整命令，再提交火眼用例 */}
          <>
          {/* 配置模板保存/加载 */}
          <Card title="配置模板" size="small" style={{ marginBottom: 16 }}>
            <Space direction="vertical" style={{ width: '100%' }}>
              <ConfigTemplateSelect
                configType="iteration"
                value={selectedConfigId}
                onChange={(config) => {
                  if (config) {
                    handleLoadConfig(config.id);
                  } else {
                    setSelectedConfigId(null);
                  }
                }}
                placeholder="选择已保存的配置模板"
                disabled={tab.isRunningTest}
                enableMerge
                onMerge={handleMergeConfigs}
              />
              <Space style={{ width: '100%', justifyContent: 'space-between' }}>
                <Button
                  type="dashed"
                  size="small"
                  icon={<SaveOutlined />}
                  onClick={() => setIsSaveConfigModalOpen(true)}
                >
                  保存当前配置
                </Button>
              </Space>
            </Space>
          </Card>

          <Card
            data-field-key="iteration"
            title="迭代参数与调整命令"
            size="small"
            extra={
              <Button
                type="link"
                size="small"
                icon={<ReloadOutlined />}
                onClick={() => {
                  const now = Date.now();
                  const paramId = `param-${now}`;
                  setPowerTestConfig(tab.id, {
                    iterationParams: [
                      { id: paramId, name: '功耗', mode: 'range', start: 100, end: 500, step: 50, values: [] },
                    ],
                    adjustmentCommands: [
                      {
                        id: `cmd-${now}`,
                        name: 'BMC功耗调整',
                        target: 'bmc',
                        sessionId: null,
                        parameterName: '功耗',
                        paramId,
                        command: `bash -l -c 'mdbctl call Smc_CpuBrdSMC_010101 bmc.kepler.Chip.BlockIO Write 0 0x00008A00 1 0x4 && (printf "powerCap 1 {{功耗}}\\r\\n"; sleep 5) | ipmcset -t sol -d activate -v 1 0; mdbctl call Smc_CpuBrdSMC_010101 bmc.kepler.Chip.BlockIO Write 0 0x00008A00 1 0x9 && (printf "powerCap 1 {{功耗}}\\r\\n"; sleep 5) | ipmcset -t sol -d activate -v 1 0'`,
                      },
                    ],
                  });
                  setSelectedConfigId(null);
                  message.success('已恢复默认迭代参数');
                }}
                disabled={tab.isRunningTest}
              >
                恢复默认
              </Button>
            }
          >
            <div style={{ marginBottom: 12 }}>
              <div style={{ color: '#666', fontSize: 12, marginBottom: 8 }}>
                每个迭代参数对应一条调整命令，测试时按多层 for 循环进行组合迭代
              </div>

              {tab.powerTestConfig.iterationParams.map((param, index) => {
                const cmd = getAdjustmentCommandForParam(param.id, index);
                return (
                  <div
                    key={param.id}
                    style={{
                      border: '1px solid #d9d9d9',
                      borderRadius: 6,
                      padding: 12,
                      marginBottom: 12,
                      background: '#fff',
                    }}
                  >
                    {/* 参数头部 */}
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                      <span style={{ fontWeight: 'bold', fontSize: 13, color: '#1890ff' }}>
                        参数 {index + 1}{param.name ? `: ${param.name}` : ''}
                      </span>
                      <Space>
                        <Button
                          type="link"
                          size="small"
                          icon={<ArrowUpOutlined />}
                          onClick={() => moveIterationParam(param.id, 'up')}
                          disabled={tab.isRunningTest || index === 0}
                        >
                          上移
                        </Button>
                        <Button
                          type="link"
                          size="small"
                          icon={<ArrowDownOutlined />}
                          onClick={() => moveIterationParam(param.id, 'down')}
                          disabled={tab.isRunningTest || index === tab.powerTestConfig.iterationParams.length - 1}
                        >
                          下移
                        </Button>
                        <Button
                          type="link"
                          danger
                          size="small"
                          icon={<MinusCircleOutlined />}
                          onClick={() => removeIterationParam(param.id)}
                          disabled={tab.isRunningTest}
                        >
                          删除
                        </Button>
                      </Space>
                    </div>

                    {/* 参数配置 */}
                    <Form layout="vertical" size="small">
                      <Row gutter={8}>
                        <Col span={24}>
                          <Form.Item style={{ marginBottom: 6 }} label={<span style={{ fontSize: 12 }}>参数名称</span>}>
                            <Input
                              size="small"
                              placeholder="如：功耗、电压"
                              value={param.name}
                              onChange={(e) => updateIterationParam(param.id, { name: e.target.value })}
                              disabled={tab.isRunningTest}
                            />
                          </Form.Item>
                        </Col>
                      </Row>
                      <Row gutter={8}>
                        <Col span={24}>
                          <Form.Item style={{ marginBottom: 6 }}>
                            <Radio.Group
                              size="small"
                              value={param.mode}
                              onChange={(e) => updateIterationParam(param.id, { mode: e.target.value })}
                              disabled={tab.isRunningTest}
                            >
                              <Radio value="range">范围模式</Radio>
                              <Radio value="custom">自定义列表</Radio>
                            </Radio.Group>
                          </Form.Item>
                        </Col>
                      </Row>
                      {param.mode === 'range' ? (
                        <Row gutter={8}>
                          <Col span={8}>
                            <Form.Item style={{ marginBottom: 6 }} label={<span style={{ fontSize: 12 }}>起始</span>}>
                              <InputNumber
                                size="small"
                                style={{ width: '100%' }}
                                placeholder="起始"
                                value={param.start}
                                onChange={(val) => updateIterationParam(param.id, { start: val || 0 })}
                                disabled={tab.isRunningTest}
                              />
                            </Form.Item>
                          </Col>
                          <Col span={8}>
                            <Form.Item style={{ marginBottom: 6 }} label={<span style={{ fontSize: 12 }}>终止</span>}>
                              <InputNumber
                                size="small"
                                style={{ width: '100%' }}
                                placeholder="终止"
                                value={param.end}
                                onChange={(val) => updateIterationParam(param.id, { end: val || 0 })}
                                disabled={tab.isRunningTest}
                              />
                            </Form.Item>
                          </Col>
                          <Col span={8}>
                            <Form.Item style={{ marginBottom: 6 }} label={<span style={{ fontSize: 12 }}>步长</span>}>
                              <InputNumber
                                size="small"
                                style={{ width: '100%' }}
                                placeholder="步长"
                                min={1}
                                value={param.step}
                                onChange={(val) => updateIterationParam(param.id, { step: val || 1 })}
                                disabled={tab.isRunningTest}
                              />
                            </Form.Item>
                          </Col>
                        </Row>
                      ) : (
                        <div>
                          {(param.values || []).map((val, valIdx) => (
                            <Row gutter={8} key={valIdx} style={{ marginBottom: 6 }}>
                              <Col span={20}>
                                <Input
                                  size="small"
                                  placeholder={`值 ${valIdx + 1}`}
                                  value={val}
                                  onChange={(e) => {
                                    const newValues = [...(param.values || [])];
                                    newValues[valIdx] = e.target.value;
                                    updateIterationParam(param.id, { values: newValues });
                                  }}
                                  disabled={tab.isRunningTest}
                                />
                              </Col>
                              <Col span={4}>
                                <Button
                                  type="link"
                                  danger
                                  size="small"
                                  icon={<MinusCircleOutlined />}
                                  onClick={() => {
                                    const newValues = (param.values || []).filter((_, i) => i !== valIdx);
                                    updateIterationParam(param.id, { values: newValues });
                                  }}
                                  disabled={tab.isRunningTest}
                                />
                              </Col>
                            </Row>
                          ))}
                          <Button
                            type="dashed"
                            size="small"
                            block
                            icon={<PlusOutlined />}
                            onClick={() => {
                              updateIterationParam(param.id, { values: [...(param.values || []), ''] });
                            }}
                            disabled={tab.isRunningTest}
                            style={{ marginTop: 4 }}
                          >
                            添加值
                          </Button>
                        </div>
                      )}
                    </Form>

                    {/* 对应的调整命令 */}
                    {cmd && (
                      <div
                        style={{
                          marginTop: 8,
                          padding: 10,
                          borderRadius: 4,
                          background: '#f6ffed',
                          border: '1px solid #b7eb8f',
                        }}
                      >
                        <div style={{ fontWeight: 'bold', fontSize: 12, color: '#52c41a', marginBottom: 8 }}>
                          调整命令
                        </div>
                        <Form layout="vertical" size="small">
                          <Row gutter={8}>
                            <Col span={12}>
                              <Form.Item style={{ marginBottom: 4 }}>
                                <Input
                                  size="small"
                                  placeholder="命令名称"
                                  value={cmd.name}
                                  onChange={(e) => updateAdjustmentCommandForParam(param.id, { name: e.target.value })}
                                  disabled={tab.isRunningTest}
                                />
                              </Form.Item>
                            </Col>
                            <Col span={12}>
                              <Form.Item style={{ marginBottom: 4 }}>
                                <Select
                                  size="small"
                                  placeholder="执行目标"
                                  value={cmd.target}
                                  onChange={(value) => updateAdjustmentCommandForParam(param.id, { target: value })}
                                  disabled={tab.isRunningTest}
                                  style={{ width: '100%' }}
                                >
                                  <Option value="host">远程主机</Option>
                                  <Option value="bmc">BMC</Option>
                                </Select>
                              </Form.Item>
                            </Col>
                          </Row>
                          {cmd.target === 'bmc' && (
                            <div style={{ marginBottom: 4, fontSize: 12, color: '#666' }}>
                              {tab.powerTestConfig.globalBmcSessionId ? (
                                <Tag color="green">
                                  <SafetyOutlined /> 使用统一 BMC 会话
                                </Tag>
                              ) : (
                                <Tag color="warning">
                                  <SafetyOutlined /> 未选择统一 BMC 会话
                                </Tag>
                              )}
                            </div>
                          )}
                          <Form.Item style={{ marginBottom: 0 }}>
                            <Input.TextArea
                              size="small"
                              rows={2}
                              placeholder={`命令模板，使用 {{${param.name || '参数名'}}} 作为占位符`}
                              value={cmd.command}
                              onChange={(e) => updateAdjustmentCommandForParam(param.id, { command: e.target.value })}
                              disabled={tab.isRunningTest}
                            />
                          </Form.Item>
                        </Form>
                      </div>
                    )}
                  </div>
                );
              })}
              <Button
                type="dashed"
                size="small"
                block
                icon={<PlusOutlined />}
                onClick={addIterationParam}
                disabled={tab.isRunningTest}
              >
                添加迭代参数（含调整命令）
              </Button>
              <div style={{ color: '#666', fontSize: 12, marginTop: 8, textAlign: 'center' }}>
                预计迭代次数: <strong>{totalIterations}</strong> 次
              </div>
            </div>

          </Card>
          </>


          <MonitorConfigPanel
            tabId={tab.id}
            disabled={tab.isRunningTest}
            globalBmcSessionId={tab.powerTestConfig.globalBmcSessionId}
          />

          {/* 心跳检测与告警配置 */}
          <Card data-field-key="advanced" title="高级配置" size="small" style={{ marginTop: 16 }}>
            <div style={{ marginBottom: 12 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                <span style={{ fontWeight: 'bold', fontSize: 13 }}>
                  <SyncOutlined style={{ marginRight: 6, color: '#1890ff' }} />
                  服务器心跳检测
                </span>
                <Switch
                  size="small"
                  checked={tab.powerTestConfig.heartbeatEnabled}
                  onChange={(checked) => setHeartbeatConfig(tab.id, { heartbeatEnabled: checked })}
                  disabled={tab.isRunningTest}
                />
              </div>
              <div style={{ color: '#666', fontSize: 12, marginBottom: 8 }}>
                测试执行期间定期检测服务器连通性，连续失败达到阈值则自动中止测试
              </div>
              {tab.powerTestConfig.heartbeatEnabled && (
                <Row gutter={8}>
                  <Col span={12}>
                    <Form.Item style={{ marginBottom: 4 }} label={<span style={{ fontSize: 12 }}>检测间隔（秒）</span>}>
                      <InputNumber
                        size="small"
                        style={{ width: '100%' }}
                        min={3}
                        max={300}
                        value={tab.powerTestConfig.heartbeatInterval}
                        onChange={(val) => setHeartbeatConfig(tab.id, { heartbeatInterval: val || 10 })}
                        disabled={tab.isRunningTest}
                      />
                    </Form.Item>
                  </Col>
                  <Col span={12}>
                    <Form.Item style={{ marginBottom: 4 }} label={<span style={{ fontSize: 12 }}>最大失败次数</span>}>
                      <InputNumber
                        size="small"
                        style={{ width: '100%' }}
                        min={1}
                        max={10}
                        value={tab.powerTestConfig.heartbeatMaxFailures}
                        onChange={(val) => setHeartbeatConfig(tab.id, { heartbeatMaxFailures: val || 3 })}
                        disabled={tab.isRunningTest}
                      />
                    </Form.Item>
                  </Col>
                </Row>
              )}
            </div>

            <Divider style={{ margin: '8px 0' }} />

            <div>
              <div style={{ fontWeight: 'bold', fontSize: 13, marginBottom: 8 }}>
                <SafetyOutlined style={{ marginRight: 6, color: '#fa8c16' }} />
                告警通知
              </div>
              <div style={{ color: '#666', fontSize: 12, marginBottom: 8 }}>
                配置 webhook 地址，用于测试发生意外时的告警通知（预留功能，当前不会触发实际请求）
              </div>
              <Form.Item style={{ marginBottom: 0 }}>
                <Input
                  size="small"
                  placeholder="https://hooks.example.com/webhook/xxx"
                  value={tab.powerTestConfig.alertWebhook}
                  onChange={(e) => setAlertWebhook(tab.id, e.target.value)}
                  disabled={tab.isRunningTest}
                />
              </Form.Item>
            </div>

            <Divider style={{ margin: '8px 0' }} />

            {/* 日志监控配置 */}
            <div data-field-key="logMonitor">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                <span style={{ fontWeight: 'bold', fontSize: 13 }}>
                  <FileTextOutlined style={{ marginRight: 6, color: '#52c41a' }} />
                  日志监控
                </span>
                <Switch
                  size="small"
                  checked={tab.powerTestConfig.logMonitorConfig.enabled}
                  onChange={(checked) => setLogMonitorConfig(tab.id, { enabled: checked })}
                  disabled={tab.isRunningTest}
                />
              </div>
              <div style={{ color: '#666', fontSize: 12, marginBottom: 8 }}>
                间隔模式：每次迭代期间按设定间隔执行命令获取日志；持续模式：迭代开始前执行启动命令持续运行，迭代结束后执行获取命令取回结果。本轮迭代结束后自动打包成压缩包供下载
              </div>
              {tab.powerTestConfig.logMonitorConfig.enabled && (
                <Space direction="vertical" style={{ width: '100%' }} size="small">
                  <Row gutter={8}>
                    <Col span={12}>
                      <Select
                        size="small"
                        style={{ width: '100%' }}
                        value={tab.powerTestConfig.logMonitorConfig.mode || 'interval'}
                        onChange={(value) => setLogMonitorConfig(tab.id, { mode: value })}
                        disabled={tab.isRunningTest}
                      >
                        <Option value="interval">间隔轮询</Option>
                        <Option value="continuous">持续模式</Option>
                      </Select>
                    </Col>
                    <Col span={12}>
                      <Select
                        size="small"
                        style={{ width: '100%' }}
                        value={tab.powerTestConfig.logMonitorConfig.target}
                        onChange={(value) =>
                          setLogMonitorConfig(tab.id, {
                            target: value,
                            sessionId: value === 'host' ? null : tab.powerTestConfig.logMonitorConfig.sessionId,
                          })
                        }
                        disabled={tab.isRunningTest}
                      >
                        <Option value="host">
                          <Space>
                            <DesktopOutlined />
                            远程主机
                          </Space>
                        </Option>
                        <Option value="bmc">
                          <Space>
                            <SafetyOutlined />
                            BMC
                          </Space>
                        </Option>
                      </Select>
                    </Col>
                  </Row>
                  {(tab.powerTestConfig.logMonitorConfig.mode || 'interval') === 'interval' ? (
                    <>
                      <Input.TextArea
                        size="small"
                        rows={2}
                        placeholder="日志获取命令，例如：tail -n 100 /var/log/messages"
                        value={tab.powerTestConfig.logMonitorConfig.command}
                        onChange={(e) => setLogMonitorConfig(tab.id, { command: e.target.value })}
                        disabled={tab.isRunningTest}
                      />
                      <Row gutter={8}>
                        <Col span={12}>
                          <Space>
                            <span style={{ color: '#666', fontSize: 12 }}>间隔</span>
                            <InputNumber
                              size="small"
                              min={0.1}
                              max={300}
                              value={tab.powerTestConfig.logMonitorConfig.interval}
                              onChange={(val) => setLogMonitorConfig(tab.id, { interval: val || 0.1 })}
                              disabled={tab.isRunningTest}
                              style={{ width: 70 }}
                            />
                            <span style={{ color: '#666', fontSize: 12 }}>秒</span>
                          </Space>
                        </Col>
                      </Row>
                    </>
                  ) : (
                    <>
                      <Input.TextArea
                        size="small"
                        rows={2}
                        placeholder="启动命令（迭代开始前执行，可持续运行），例如：perf record -C 250 -o cpu250.data"
                        value={tab.powerTestConfig.logMonitorConfig.startCommand || ''}
                        onChange={(e) => setLogMonitorConfig(tab.id, { startCommand: e.target.value })}
                        disabled={tab.isRunningTest}
                      />
                      <Input.TextArea
                        size="small"
                        rows={2}
                        placeholder="获取命令（迭代结束后执行取回结果），例如：cat cpu250.data"
                        value={tab.powerTestConfig.logMonitorConfig.fetchCommand || ''}
                        onChange={(e) => setLogMonitorConfig(tab.id, { fetchCommand: e.target.value })}
                        disabled={tab.isRunningTest}
                      />
                    </>
                  )}
                  {tab.powerTestConfig.logMonitorConfig.target === 'bmc' && (
                    <div style={{ fontSize: 12, color: '#666' }}>
                      {tab.powerTestConfig.globalBmcSessionId ? (
                        <Tag color="green">
                          <SafetyOutlined /> 使用统一 BMC 会话
                        </Tag>
                      ) : (
                        <Tag color="warning">
                          <SafetyOutlined /> 未选择统一 BMC 会话
                        </Tag>
                      )}
                    </div>
                  )}
                </Space>
              )}
            </div>
          </Card>
        </Col>

        <Col span={16}>
          <Card
            data-field-key="package"
            title={
              <Space>
                <span>测试包选择</span>
                <Tooltip title={TestHelpContent} placement="topLeft">
                  <QuestionCircleOutlined style={{ color: '#1890ff', cursor: 'help' }} />
                </Tooltip>
              </Space>
            }
            extra={
              <Button
                type="primary"
                ghost
                size="small"
                icon={<AppstoreOutlined />}
                onClick={() => setIsLibraryOpen(true)}
              >
                用例包库
              </Button>
            }
            size="small"
          >
            <div style={{ marginBottom: 12 }}>
              <Space size="middle">
                {/* 流水线模式下每个阶段各自选择执行方式，顶层模式选择不适用 */}
                {!tab.pipelineMode && (
                  <Radio.Group
                    size="small"
                    value={tab.powerTestConfig.packageMode || 'local'}
                    onChange={(e) => setPowerTestConfig(tab.id, { packageMode: e.target.value })}
                    disabled={tab.isRunningTest}
                  >
                    <Radio.Button value="local">本地用例包</Radio.Button>
                    <Radio.Button value="huoyan">火眼模式</Radio.Button>
                  </Radio.Group>
                )}
                <Switch
                  checked={tab.pipelineMode}
                  onChange={(checked) => setPipelineMode(tab.id, checked)}
                  disabled={tab.isRunningTest}
                  checkedChildren="流水线模式"
                  unCheckedChildren="单阶段模式"
                />
              </Space>
            </div>

            {tab.pipelineMode ? (
              <div>
                {/* 流水线模板：保存/选择/删除 */}
                <Card size="small" style={{ marginBottom: 12, background: '#fafafa' }}>
                  <Space direction="vertical" style={{ width: '100%' }}>
                    <div style={{ fontWeight: 'bold', fontSize: 13 }}>
                      流水线模板
                    </div>
                    <GroupedSelect
                      size="small"
                      placeholder="选择已保存的流水线模板"
                      value={selectedPipelineTemplateId}
                      onChange={(value) => {
                        if (value) {
                          handleLoadPipelineTemplate(value);
                        } else {
                          setSelectedPipelineTemplateId(null);
                        }
                      }}
                      disabled={isLoadingTemplates}
                      groups={pipelineTemplateGroups}
                      options={pipelineTemplateSelectOptions}
                      manageTitle="流水线模板管理"
                      itemDeleteTitle="确定删除该流水线模板吗？"
                      renderItemExtra={(id) => {
                        const tpl = pipelineTemplates.find((t) => t.id === id);
                        return tpl ? <Tag style={{ fontSize: 10 }}>{tpl.stages.length} 阶段</Tag> : null;
                      }}
                      onCreateGroup={addPipelineGroup}
                      onAssignGroup={assignTemplatesToGroup}
                      onRenameItem={renameTemplate}
                      onRenameGroup={renamePipelineGroup}
                      onDeleteGroup={removePipelineGroup}
                      onDeleteItem={async (id) => {
                        await removeTemplate(id);
                        if (selectedPipelineTemplateId === id) setSelectedPipelineTemplateId(null);
                      }}
                    />
                    <Space style={{ width: '100%', justifyContent: 'space-between' }}>
                      <Button
                        type="dashed"
                        size="small"
                        icon={<SaveOutlined />}
                        disabled={tab.isRunningTest || (tab.pipelineStages || []).length === 0}
                        onClick={() => setIsSavePipelineTemplateModalOpen(true)}
                      >
                        保存当前流水线为模板
                      </Button>
                      {selectedPipelineTemplateId && (
                        <Popconfirm
                          title="确定删除该流水线模板吗？"
                          description="删除后不可恢复"
                          okText="删除"
                          okButtonProps={{ danger: true }}
                          cancelText="取消"
                          onConfirm={() => handleDeletePipelineTemplate(selectedPipelineTemplateId)}
                        >
                          <Button danger size="small" icon={<DeleteOutlined />}>
                            删除模板
                          </Button>
                        </Popconfirm>
                      )}
                    </Space>
                  </Space>
                </Card>

                <div
                  style={{
                    marginBottom: 8,
                    fontWeight: 'bold',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                  }}
                >
                  <span>流水线阶段（共 {(tab.pipelineStages || []).length} 个）</span>
                  <Popconfirm
                    title="恢复默认流水线阶段？"
                    description="将清空当前所有阶段及其配置，重置为单个空白阶段"
                    okText="恢复默认"
                    cancelText="取消"
                    onConfirm={handleRestoreDefaultPipelineStages}
                    disabled={tab.isRunningTest}
                  >
                    <Button
                      size="small"
                      icon={<ReloadOutlined />}
                      disabled={tab.isRunningTest}
                    >
                      恢复默认
                    </Button>
                  </Popconfirm>
                </div>
                <Space direction="vertical" style={{ width: '100%' }}>
                  {(tab.pipelineStages || []).map((stage, index) => (
                    <Card
                      key={stage.id}
                      data-field-key={`stage-${stage.id}`}
                      size="small"
                      title={
                        <Space>
                          <span>阶段 {index + 1}</span>
                          <Input
                            size="small"
                            placeholder="阶段名称"
                            value={stage.name}
                            onChange={(e) => updatePipelineStage(tab.id, stage.id, { name: e.target.value })}
                            disabled={tab.isRunningTest}
                            style={{ width: 160 }}
                          />
                        </Space>
                      }
                      extra={
                        <Space>
                          <Button
                            size="small"
                            icon={<ArrowUpOutlined />}
                            disabled={index === 0 || tab.isRunningTest}
                            onClick={() => {
                              const stages = [...(tab.pipelineStages || [])];
                              [stages[index - 1], stages[index]] = [stages[index], stages[index - 1]];
                              setPipelineStages(tab.id, stages);
                            }}
                          />
                          <Button
                            size="small"
                            icon={<ArrowDownOutlined />}
                            disabled={index === (tab.pipelineStages || []).length - 1 || tab.isRunningTest}
                            onClick={() => {
                              const stages = [...(tab.pipelineStages || [])];
                              [stages[index], stages[index + 1]] = [stages[index + 1], stages[index]];
                              setPipelineStages(tab.id, stages);
                            }}
                          />
                          <Button
                            size="small"
                            danger
                            icon={<DeleteOutlined />}
                            disabled={tab.isRunningTest}
                            onClick={() => removePipelineStage(tab.id, stage.id)}
                          />
                        </Space>
                      }
                    >
                      <Space direction="vertical" style={{ width: '100%' }}>
                        <Radio.Group
                          size="small"
                          value={stage.packageMode || 'local'}
                          onChange={(e) =>
                            updatePipelineStage(tab.id, stage.id, {
                              packageMode: e.target.value,
                              ...(e.target.value === 'huoyan'
                                ? { packageFile: undefined, packageFileName: '', packageLibraryId: undefined }
                                : { huoyan: undefined }),
                            })
                          }
                          disabled={tab.isRunningTest}
                        >
                          <Radio.Button value="local">本地用例包</Radio.Button>
                          <Radio.Button value="huoyan">火眼模式</Radio.Button>
                        </Radio.Group>

                        {stage.packageMode === 'huoyan' ? (
                          <>
                          <HuoyanConfigPanel
                            value={stage.huoyan}
                            onChange={(huoyan) => updatePipelineStage(tab.id, stage.id, { huoyan })}
                            disabled={tab.isRunningTest}
                          />
                          {/* 火眼阶段同样支持迭代配置模板：每轮先下发调整命令，再提交火眼用例 */}
                          <div style={{ marginTop: 8 }}>
                            <ConfigTemplateSelect
                              configType="iteration"
                              value={stage.configTemplateId}
                              onChange={(config) => {
                                updatePipelineStage(tab.id, stage.id, {
                                  configTemplateId: config ? config.id : null,
                                  configTemplateIds: undefined,
                                });
                              }}
                              enableMerge
                              onMerge={(configs) => {
                                updatePipelineStage(tab.id, stage.id, {
                                  configTemplateIds: configs.map((c) => c.id),
                                  configTemplateId: null,
                                });
                                message.success(`已拼接 ${configs.length} 个迭代配置模板`);
                              }}
                              placeholder="选择迭代配置模板（可选）"
                              disabled={tab.isRunningTest}
                              showManage={false}
                            />
                            {stage.configTemplateIds && stage.configTemplateIds.length > 0 && (
                              <div style={{ fontSize: 12, color: '#1677ff', marginTop: 4 }}>
                                已拼接：{stage.configTemplateIds
                                  .map((id) => savedConfigs.find((c) => c.id === id)?.name)
                                  .filter(Boolean)
                                  .join(' → ')}
                              </div>
                            )}
                          </div>
                          </>
                        ) : (
                        <>
                        <div style={{ marginBottom: 8 }}>
                          <GroupedSelect
                            placeholder="选择用例包"
                            value={stage.packageLibraryId ?? null}
                            onChange={(value) => {
                              const pkg = allPackages.find((p) => p.id === value);
                              updatePipelineStage(tab.id, stage.id, {
                                packageSource: 'library',
                                packageLibraryId: value ?? undefined,
                                packageFileName: pkg?.filename ?? '',
                              });
                            }}
                            disabled={tab.isRunningTest}
                            groups={packageGroups}
                            options={packageSelectOptions}
                            manageTitle="用例包管理"
                            itemDeleteTitle="确定删除该用例包吗？"
                            renderItemExtra={(id) => {
                              const pkg = allPackages.find((p) => p.id === id);
                              return pkg ? <Tag style={{ fontSize: 10 }}>{pkg.size}</Tag> : null;
                            }}
                            onCreateGroup={addPackageGroup}
                            onAssignGroup={assignPackagesToGroup}
                            onRenameItem={renamePackage}
                            onRenameGroup={renamePackageGroup}
                            onDeleteGroup={removePackageGroup}
                            onDeleteItem={async (id) => {
                              await removePackage(id);
                            }}
                          />
                        </div>

                        {(() => {
                          const selectedPkg = searchedPackages.find((p) => p.id === stage.packageLibraryId);
                          const requiredEnvVars = selectedPkg?.requiredEnvVars;
                          if (!requiredEnvVars || requiredEnvVars.length === 0) return null;
                          return (
                            <div style={{ marginBottom: 8, padding: '8px', background: '#fffbe6', borderRadius: 4, border: '1px solid #ffe58f' }}>
                              <div style={{ fontWeight: 500, marginBottom: 8, fontSize: 12 }}>
                                <ExclamationCircleOutlined /> 用例包要求配置以下环境变量：
                              </div>
                              {requiredEnvVars.map((envKey) => (
                                <div key={envKey} style={{ marginBottom: 6 }}>
                                  <Space size="small">
                                    <span style={{ width: 100, fontSize: 12 }}>{envKey}:</span>
                                    <Input
                                      size="small"
                                      placeholder={
                                        selectedPkg?.envVarDefaults?.[envKey]?.trim()
                                          ? `默认: ${selectedPkg.envVarDefaults[envKey]}`
                                          : `请填写 ${envKey}`
                                      }
                                      value={stage.requiredEnvVarValues?.[envKey] || ''}
                                      onChange={(e) => {
                                        updatePipelineStage(tab.id, stage.id, {
                                          requiredEnvVarValues: {
                                            ...(stage.requiredEnvVarValues || {}),
                                            [envKey]: e.target.value,
                                          },
                                        });
                                      }}
                                      disabled={tab.isRunningTest}
                                      style={{ flex: 1 }}
                                    />
                                  </Space>
                                </div>
                              ))}
                            </div>
                          );
                        })()}

                        <div style={{ marginBottom: 8 }}>
                          <div style={{ fontWeight: 500, marginBottom: 6, fontSize: 12 }}>
                            <SettingOutlined style={{ marginRight: 4 }} />
                            阶段环境变量
                            {stage.envVars === undefined && (
                              <span style={{ color: '#999', fontWeight: 400, marginLeft: 6 }}>
                                （未配置时沿用模板或标签页环境变量）
                              </span>
                            )}
                          </div>
                          {(stage.envVars || []).map((env, envIndex) => (
                            <Row key={envIndex} gutter={6} style={{ marginBottom: 6 }}>
                              <Col span={9}>
                                <Input
                                  size="small"
                                  placeholder="变量名"
                                  value={env.key}
                                  onChange={(e) => {
                                    const list = [...(stage.envVars || [])];
                                    list[envIndex] = { ...list[envIndex], key: e.target.value };
                                    updatePipelineStage(tab.id, stage.id, { envVars: list });
                                  }}
                                  disabled={tab.isRunningTest}
                                />
                              </Col>
                              <Col span={11}>
                                <Input
                                  size="small"
                                  placeholder="变量值"
                                  value={env.value}
                                  onChange={(e) => {
                                    const list = [...(stage.envVars || [])];
                                    list[envIndex] = { ...list[envIndex], value: e.target.value };
                                    updatePipelineStage(tab.id, stage.id, { envVars: list });
                                  }}
                                  disabled={tab.isRunningTest}
                                />
                              </Col>
                              <Col span={4}>
                                <Button
                                  type="link"
                                  danger
                                  size="small"
                                  icon={<MinusCircleOutlined />}
                                  disabled={tab.isRunningTest}
                                  onClick={() => {
                                    const list = (stage.envVars || []).filter((_, i) => i !== envIndex);
                                    updatePipelineStage(tab.id, stage.id, { envVars: list });
                                  }}
                                />
                              </Col>
                            </Row>
                          ))}
                          <Button
                            type="dashed"
                            size="small"
                            icon={<PlusOutlined />}
                            disabled={tab.isRunningTest}
                            onClick={() => {
                              updatePipelineStage(tab.id, stage.id, {
                                envVars: [...(stage.envVars || []), { key: '', value: '' }],
                              });
                            }}
                            style={{ width: '100%' }}
                          >
                            添加环境变量
                          </Button>
                        </div>

                        <div style={{ marginBottom: 8 }}>
                          <ConfigTemplateSelect
                            configType="iteration"
                            value={stage.configTemplateId}
                            onChange={(config) => {
                              updatePipelineStage(tab.id, stage.id, {
                                configTemplateId: config ? config.id : null,
                                // 单选会覆盖拼接结果，避免两套配置同时生效
                                configTemplateIds: undefined,
                              });
                            }}
                            enableMerge
                            onMerge={(configs) => {
                              updatePipelineStage(tab.id, stage.id, {
                                configTemplateIds: configs.map((c) => c.id),
                                configTemplateId: null,
                              });
                              message.success(`已拼接 ${configs.length} 个迭代配置模板`);
                            }}
                            placeholder="选择配置模板（可选）"
                            disabled={tab.isRunningTest}
                            showManage={false}
                          />
                          {stage.configTemplateIds && stage.configTemplateIds.length > 0 && (
                            <div style={{ fontSize: 12, color: '#1677ff', marginTop: 4 }}>
                              已拼接：{stage.configTemplateIds
                                .map((id) => savedConfigs.find((c) => c.id === id)?.name)
                                .filter(Boolean)
                                .join(' → ')}
                            </div>
                          )}
                        </div>
                        </>
                        )}

                        <Button
                          block
                          size="small"
                          type={stage.monitorCommands && stage.monitorCommands.length > 0 ? 'primary' : 'dashed'}
                          icon={<DesktopOutlined />}
                          disabled={tab.isRunningTest}
                          onClick={() =>
                            setEditingStageMonitor({
                              stageId: stage.id,
                              stageName: stage.name,
                              commands: stage.monitorCommands ? [...stage.monitorCommands] : [],
                            })
                          }
                        >
                          {stage.monitorCommands && stage.monitorCommands.filter((c) => c.enabled).length > 0
                            ? `已配置监控命令 (${stage.monitorCommands.filter((c) => c.enabled).length} 启用)`
                            : '配置阶段监控命令'}
                        </Button>

                        {stage.status && (
                          <Tag
                            color={
                              stage.status === 'completed'
                                ? 'success'
                                : stage.status === 'error'
                                ? 'error'
                                : stage.status === 'running'
                                ? 'processing'
                                : 'default'
                            }
                            style={{ fontSize: 12 }}
                          >
                            {stage.status === 'completed' && '已完成'}
                            {stage.status === 'running' && '运行中'}
                            {stage.status === 'error' && '失败'}
                            {stage.status === 'pending' && '待执行'}
                            {stage.status === 'skipped' && '已跳过'}
                          </Tag>
                        )}
                      </Space>
                    </Card>
                  ))}
                  <Button
                    type="dashed"
                    block
                    icon={<PlusOutlined />}
                    disabled={tab.isRunningTest}
                    onClick={() => {
                      const newStage: PipelineStage = {
                        id: `stage-${Date.now()}`,
                        name: `阶段 ${(tab.pipelineStages || []).length + 1}`,
                        order: (tab.pipelineStages || []).length,
                        packageSource: 'library',
                        packageFileName: '',
                      };
                      addPipelineStage(tab.id, newStage);
                    }}
                  >
                    添加阶段
                  </Button>
                </Space>
              </div>
            ) : tab.powerTestConfig.packageMode === 'huoyan' ? (
              <HuoyanConfigPanel
                value={tab.powerTestConfig.huoyanConfig}
                onChange={(huoyanConfig) => setPowerTestConfig(tab.id, { huoyanConfig })}
                disabled={tab.isRunningTest}
              />
            ) : (
              <>
                <div style={{ marginBottom: 12 }}>
                  <GroupedSelect
                    placeholder="请从用例包库选择测试包"
                    value={selectedLibraryPackageId}
                    onChange={(value) => {
                      if (value) {
                        loadPackageFromLibrary(value);
                      } else {
                        setSelectedLibraryPackageId(null);
                      }
                    }}
                    disabled={tab.isRunningTest || isLoadingPackage}
                    groups={packageGroups}
                    options={packageSelectOptions}
                    manageTitle="用例包管理"
                    itemDeleteTitle="确定删除该用例包吗？"
                    renderItemExtra={(id) => {
                      const pkg = allPackages.find((p) => p.id === id);
                      return pkg ? <Tag style={{ fontSize: 10 }}>{pkg.size}</Tag> : null;
                    }}
                    onCreateGroup={addPackageGroup}
                    onAssignGroup={assignPackagesToGroup}
                    onRenameItem={renamePackage}
                    onRenameGroup={renamePackageGroup}
                    onDeleteGroup={removePackageGroup}
                    onDeleteItem={async (id) => {
                      await removePackage(id);
                    }}
                  />
                </div>

                {selectedLibraryPackageId && (
                  <div style={{ marginTop: 12 }}>
                    {(() => {
                      const pkg = getPackageById(selectedLibraryPackageId);
                      return pkg ? (
                        <Descriptions size="small" column={1} bordered>
                          <Descriptions.Item label="描述">{pkg.description}</Descriptions.Item>
                          <Descriptions.Item label="文件名">{pkg.filename}</Descriptions.Item>
                          <Descriptions.Item label="更新时间">{pkg.updatedAt}</Descriptions.Item>
                        </Descriptions>
                      ) : null;
                    })()}
                  </div>
                )}

                {tab.powerTestConfig.packageFile && (
                  <div style={{ marginTop: 12 }}>
                    <Tag icon={<CheckCircleOutlined />} color="success">
                      已选择: {tab.powerTestConfig.packageFile.name}
                    </Tag>
                  </div>
                )}

                <div style={{ marginTop: 12 }}>
                  <Space size="small">
                    <span style={{ fontSize: 12, color: '#666' }}>任务名称（可选）:</span>
                    <Input
                      size="small"
                      placeholder={uploadMode === 'library' && selectedLibraryPackageId
                        ? `${getPackageById(selectedLibraryPackageId)?.name || '用例包'} - ${new Date().toLocaleDateString()}`
                        : tab.powerTestConfig.packageFile ? `${tab.powerTestConfig.packageFile.name} - ${new Date().toLocaleDateString()}` : '默认名称'}
                      value={tab.powerTestConfig.jobName || ''}
                      onChange={(e) => {
                        setPowerTestConfig(tab.id, { jobName: e.target.value || undefined });
                      }}
                      disabled={tab.isRunningTest}
                      style={{ width: 280 }}
                    />
                  </Space>
                </div>
              </>
            )}

            {/* 环境变量配置 - 测试包选择成功后显示（流水线模式下在各自阶段内独立配置） */}
            {!tab.pipelineMode && (tab.powerTestConfig.packageFile || selectedLibraryPackageId) && (
              <div data-field-key="envVars" style={{ marginTop: 16 }}>
                <Divider style={{ margin: '8px 0 12px' }} />
                <div style={{ fontWeight: 'bold', marginBottom: 8, fontSize: 14 }}>
                  <DatabaseOutlined style={{ marginRight: 6 }} />
                  环境变量配置
                </div>
                <div style={{ color: '#666', fontSize: 12, marginBottom: 8 }}>
                  自定义环境变量将在运行 run.sh 前注入，脚本中可通过 $变量名 读取
                </div>
                {(() => {
                  const selectedPkg = selectedLibraryPackageId ? getPackageById(selectedLibraryPackageId) : null;
                  const requiredEnvVars = selectedPkg?.requiredEnvVars;
                  if (requiredEnvVars && requiredEnvVars.length > 0) {
                    return (
                      <div style={{ marginBottom: 12, padding: '8px', background: '#fffbe6', borderRadius: 4, border: '1px solid #ffe58f' }}>
                        <div style={{ fontWeight: 500, marginBottom: 8, fontSize: 12 }}>
                          <ExclamationCircleOutlined /> 用例包要求配置以下环境变量（可留空使用默认值）：
                        </div>
                        {requiredEnvVars.map((envKey) => (
                          <div key={envKey} style={{ marginBottom: 6 }}>
                            <Space size="small">
                              <span style={{ width: 100, fontSize: 12 }}>{envKey}:</span>
                              <Input
                                size="small"
                                placeholder={
                                  selectedPkg?.envVarDefaults?.[envKey]?.trim()
                                    ? `默认: ${selectedPkg.envVarDefaults[envKey]}`
                                    : `请填写 ${envKey}`
                                }
                                value={tab.powerTestConfig.envVars.find(e => e.key === envKey)?.value || ''}
                                onChange={(e) => {
                                  const existing = tab.powerTestConfig.envVars.find(existing => existing.key === envKey);
                                  if (existing) {
                                    const newEnvVars = tab.powerTestConfig.envVars.map(existing => 
                                      existing.key === envKey ? { ...existing, value: e.target.value } : existing
                                    );
                                    setPowerTestConfig(tab.id, { envVars: newEnvVars });
                                  } else {
                                    setPowerTestConfig(tab.id, {
                                      envVars: [...tab.powerTestConfig.envVars, { key: envKey, value: e.target.value }],
                                    });
                                  }
                                }}
                                disabled={tab.isRunningTest}
                                style={{ flex: 1 }}
                              />
                            </Space>
                          </div>
                        ))}
                      </div>
                    );
                  }
                  return null;
                })()}
                {tab.powerTestConfig.envVars.map((env, index) => (
                  <Row key={index} gutter={8} style={{ marginBottom: 8 }}>
                    <Col span={10}>
                      <Input
                        placeholder="变量名"
                        size="small"
                        value={env.key}
                        onChange={(e) => {
                          const newEnvVars = [...tab.powerTestConfig.envVars];
                          newEnvVars[index] = { ...newEnvVars[index], key: e.target.value };
                          setPowerTestConfig(tab.id, { envVars: newEnvVars });
                        }}
                        disabled={tab.isRunningTest}
                      />
                    </Col>
                    <Col span={10}>
                      <Input
                        placeholder="变量值"
                        size="small"
                        value={env.value}
                        onChange={(e) => {
                          const newEnvVars = [...tab.powerTestConfig.envVars];
                          newEnvVars[index] = { ...newEnvVars[index], value: e.target.value };
                          setPowerTestConfig(tab.id, { envVars: newEnvVars });
                        }}
                        disabled={tab.isRunningTest}
                      />
                    </Col>
                    <Col span={4}>
                      <Button
                        type="link"
                        danger
                        size="small"
                        icon={<MinusCircleOutlined />}
                        onClick={() => {
                          const newEnvVars = tab.powerTestConfig.envVars.filter((_, i) => i !== index);
                          setPowerTestConfig(tab.id, { envVars: newEnvVars });
                        }}
                        disabled={tab.isRunningTest}
                      >
                        删除
                      </Button>
                    </Col>
                  </Row>
                ))}
                <Button
                  type="dashed"
                  size="small"
                  icon={<PlusOutlined />}
                  onClick={() => {
                    setPowerTestConfig(tab.id, {
                      envVars: [...tab.powerTestConfig.envVars, { key: '', value: '' }],
                    });
                  }}
                  disabled={tab.isRunningTest}
                  style={{ width: '100%' }}
                >
                  添加环境变量
                </Button>
              </div>
            )}

            <Divider style={{ margin: '16px 0' }} />

            <div style={{ textAlign: 'center' }}>
              {tab.isRunningTest ? (
                <Button
                  type="primary"
                  danger
                  size="large"
                  icon={<StopOutlined />}
                  onClick={handleStopTest}
                >
                  停止测试
                </Button>
              ) : (
                <>
                  <Space direction="vertical" size="small" style={{ marginBottom: 8, width: '100%' }}>
                    <Space size="small">
                      <span style={{ fontSize: 12, color: '#666' }}>任务名称（可选）:</span>
                      <Input
                        size="small"
                        placeholder={tab.pipelineMode
                          ? `${tab.name} - 流水线 - ${new Date().toLocaleString()}`
                          : `${tab.name} - ${new Date().toLocaleString()}`}
                        value={tab.powerTestConfig.jobName || ''}
                        onChange={(e) => {
                          setPowerTestConfig(tab.id, { jobName: e.target.value || undefined });
                        }}
                        disabled={tab.isRunningTest}
                        style={{ width: 300 }}
                      />
                    </Space>
                    <Space size="small" data-field-key="schedule">
                      <span style={{ fontSize: 12, color: '#666' }}>定时启动:</span>
                      <Input
                        size="small"
                        type="datetime-local"
                        value={toLocalDateTimeValue(tab.powerTestConfig.scheduledStartAt)}
                        onChange={(e) => {
                          const raw = e.target.value;
                          setPowerTestConfig(tab.id, {
                            scheduledStartAt: raw ? new Date(raw).toISOString() : null,
                          });
                        }}
                        disabled={tab.isRunningTest}
                        style={{ width: 210 }}
                      />
                      {tab.powerTestConfig.scheduledStartAt && (
                        <Button
                          size="small"
                          type="text"
                          onClick={() => setPowerTestConfig(tab.id, { scheduledStartAt: null })}
                          disabled={tab.isRunningTest}
                        >
                          清除
                        </Button>
                      )}
                    </Space>
                    {tab.powerTestConfig.scheduledStartAt && (
                      <span style={{ fontSize: 11, color: '#fa8c16' }}>
                        将于 {new Date(tab.powerTestConfig.scheduledStartAt).toLocaleString()} 自动开始，在此之前任务处于「等待中」
                      </span>
                    )}
                  </Space>
                  <Button
                    type="primary"
                    size="large"
                    icon={<PlayCircleOutlined />}
                    onClick={
                      tab.pipelineMode
                        ? handleStartPipeline
                        : tab.powerTestConfig.packageMode === 'huoyan'
                        ? handleStartHuoyan
                        : handleStartTest
                    }
                  >
                    {tab.pipelineMode
                      ? (tab.powerTestConfig.scheduledStartAt ? '定时流水线测试' : '开始流水线测试')
                      : tab.powerTestConfig.packageMode === 'huoyan'
                      ? (tab.powerTestConfig.scheduledStartAt ? '定时火眼任务' : '开始火眼任务')
                      : (tab.powerTestConfig.scheduledStartAt ? '定时迭代测试' : '开始迭代测试')}
                  </Button>
                </>
              )}
            </div>

            {tab.isRunningTest && (
              <div style={{ marginTop: 16 }}>
                <Progress percent={progress} status="active" />
                <div style={{ textAlign: 'center', color: '#666' }}>
                  {tab.pipelineMode ? (
                    <>阶段 {((tab.pipelineCurrentStageIndex || 0) + 1)} / {(tab.pipelineStages || []).length} · 迭代 {tab.currentIteration} / {stageTotalIterations}</>
                  ) : (
                    <>当前进度: {tab.currentIteration} / {totalIterations}</>
                  )}
                </div>
              </div>
            )}
          </Card>
        </Col>
      </Row>

      {tab.testResults.length > 0 && (
        <Card
          title={
            <Space>
              <SyncOutlined spin={tab.isRunningTest} />
              <span>测试结果</span>
              {tab.isRunningTest && (
                <Tag color="processing">测试中...</Tag>
              )}
              {!tab.isRunningTest && (
                <>
                  <Button
                    size="small"
                    icon={<LineChartOutlined />}
                    onClick={() => setIsChartModalOpen(true)}
                  >
                    查看时序图
                  </Button>
                  <Button
                    size="small"
                    type="primary"
                    icon={<SaveOutlined />}
                    onClick={() => setIsSaveModalOpen(true)}
                  >
                    保存报告
                  </Button>
                  {tab.pipelineMode && (
                    <Button
                      size="small"
                      type="primary"
                      icon={<SaveOutlined />}
                      onClick={handleSaveAllStageReports}
                    >
                      保存全部阶段报告
                    </Button>
                  )}
                </>
              )}
            </Space>
          }
          extra={
            <Space>
              <Button
                type="link"
                icon={<FileTextOutlined />}
                onClick={() => setIsReportManagerOpen(true)}
              >
                报告管理
              </Button>
            </Space>
          }
          size="small"
          style={{ marginTop: 16 }}
        >
          <Table
            columns={columns}
            dataSource={tab.testResults}
            size="small"
            pagination={false}
            rowKey="iteration"
            scroll={{ y: 300 }}
          />

          {/* 监控数据展示 */}
          {monitorGroups.length > 0 && (
            <>
              <Divider style={{ margin: '16px 0' }} />
              <div style={{ fontWeight: 'bold', marginBottom: 12, fontSize: 14 }}>
                <DesktopOutlined style={{ marginRight: 6 }} />
                监控数据
              </div>
              <Tabs
                size="small"
                items={monitorGroups.map(group => {
                  return {
                    key: group.originalId,
                    label: group.name,
                    children: (
                      <Space direction="vertical" style={{ width: '100%' }}>
                        <ReactECharts
                          option={generateMonitorChartOption(group.colIds)}
                          style={{ height: 260 }}
                          onChartReady={bindYAxisWheelZoom}
                        />
                        <ReactECharts
                          option={generateMonitorScoreRatioChartOption(group.colIds)}
                          style={{ height: 260 }}
                          onChartReady={bindYAxisWheelZoom}
                        />
                        <Table
                          size="small"
                          pagination={false}
                          columns={[
                            { title: '迭代', dataIndex: 'iteration', width: 70 },
                            { title: '迭代参数', dataIndex: 'iterationLabel', width: 150, render: (v: string) => (
                              <Tooltip title={v} placement="topLeft">
                                <span style={{ display: 'inline-block', maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                  {v}
                                </span>
                              </Tooltip>
                            ) },
                            ...group.colIds.map(colId => {
                              const firstResult = tab.testResults.find(r => r.monitorResults?.[colId]);
                              const colName = firstResult?.monitorResults?.[colId].commandName.split(' - ').pop() || colId;
                              return {
                                title: colName,
                                key: colId,
                                width: 130,
                                render: (_: unknown, record: any) => {
                                  const mr = record.monitorResults?.[colId];
                                  if (!mr) return '-';
                                  const ratio = mr.averageValue > 0 && record.score > 0 ? (record.score / mr.averageValue).toFixed(4) : '-';
                                  return (
                                    <div style={{ textAlign: 'center' }}>
                                      <div style={{ fontWeight: 'bold', color: '#52c41a', fontSize: 12 }}>{mr.averageValue.toFixed(4)}</div>
                                      <div style={{ fontSize: 11, color: '#fa8c16' }}>÷{ratio}</div>
                                    </div>
                                  );
                                },
                              };
                            }),
                            {
                              title: '操作',
                              key: 'action',
                              width: Math.max(80, group.colIds.length * 55),
                              fixed: 'right',
                              render: (_: unknown, record: any) => {
                                const result = tab.testResults.find(r => r.iteration === record.iteration);
                                if (!result) return null;
                                const menuItems = group.colIds
                                  .map(colId => {
                                    const mr = result.monitorResults?.[colId];
                                    if (!mr) return null;
                                    const colName = mr.commandName.split(' - ').pop() || colId;
                                    return {
                                      key: colId,
                                      label: colName,
                                      onClick: () => {
                                        monitorDetailLoadedRef.current = null;
                                        setMonitorDetailModal({
                                          open: true,
                                          commandId: colId,
                                          commandName: mr.commandName,
                                          iteration: record.iteration,
                                          power: record.power,
                                          iterationLabel: result.iterationLabel || `功耗=${record.power}`,
                                          dataPoints: mr.dataPoints,
                                          total: mr.dataPoints.length > 0 ? mr.dataPoints.length : (mr.dataPointsCount ?? 0),
                                          stageId: result.stageId,
                                        });
                                      },
                                    };
                                  })
                                  .filter((item): item is NonNullable<typeof item> => item !== null);
                                if (group.colIds.length === 1) {
                                  const colId = group.colIds[0];
                                  const mr = result.monitorResults?.[colId];
                                  if (!mr) return null;
                                  return (
                                    <Button
                                      type="link"
                                      size="small"
                                      icon={<LineChartOutlined />}
                                      onClick={() => {
                                        monitorDetailLoadedRef.current = null;
                                        setMonitorDetailModal({
                                          open: true,
                                          commandId: colId,
                                          commandName: mr.commandName,
                                          iteration: record.iteration,
                                          power: record.power,
                                          iterationLabel: result.iterationLabel || `功耗=${record.power}`,
                                          dataPoints: mr.dataPoints,
                                          total: mr.dataPoints.length > 0 ? mr.dataPoints.length : (mr.dataPointsCount ?? 0),
                                          stageId: result.stageId,
                                        });
                                      }}
                                    >
                                      查看详情
                                    </Button>
                                  );
                                }
                                return (
                                  <Dropdown menu={{ items: menuItems }}>
                                    <Button type="link" size="small" icon={<LineChartOutlined />}>
                                      查看详情
                                    </Button>
                                  </Dropdown>
                                );
                              },
                            },
                          ]}
                          dataSource={tab.testResults
                            .filter(r => group.colIds.some(id => r.monitorResults?.[id]))
                            .map(r => ({
                              ...r,
                              key: r.iteration,
                            }))}
                          rowKey="iteration"
                          scroll={{ y: 200, x: group.colIds.length > 4 ? 800 : undefined }}
                        />
                      </Space>
                    ),
                  };
                })}
              />
            </>
          )}
        </Card>
      )}

      {/* 时序图弹窗 */}
      <Modal
        title={chartModal.renderTitle('迭代-性能时序图')}
        open={isChartModalOpen}
        onCancel={() => setIsChartModalOpen(false)}
        width={chartModal.width}
        style={chartModal.style}
        styles={{ body: chartModal.bodyStyle }}
        footer={[
          <Button key="close" onClick={() => setIsChartModalOpen(false)}>
            关闭
          </Button>,
        ]}
      >
        {tab.testResults.length > 0 && (
          <>
            <div style={{ marginBottom: 16 }}>
              <Tag>主机: {tab.sshConfig.host}</Tag>
              <Tag>迭代次数: {tab.testResults.length}</Tag>
            </div>
            <ReactECharts
              onChartReady={bindYAxisWheelZoom}
              option={generateChartOption({
                id: '',
                name: '迭代测试结果',
                createdAt: '',
                config: {
                  host: tab.sshConfig.host,
                },
                results: tab.testResults,
              })}
              style={{ height: 400 }}
            />
          </>
        )}
      </Modal>

      {/* 保存报告弹窗 */}
      <Modal
        title={saveReportModal.renderTitle('保存测试报告')}
        open={isSaveModalOpen}
        onCancel={() => setIsSaveModalOpen(false)}
        onOk={async () => {
          const values = await saveReportForm.validateFields();
          try {
            await addReport({
              name: values.name,
              description: values.description,
              folderId: values.folderId,
              config: {
                host: tab.sshConfig.host,
                iterationParams: tab.powerTestConfig.iterationParams,
                adjustmentCommands: tab.powerTestConfig.adjustmentCommands,
              },
              results: tab.testResults,
              jobId: lastJobIdRef.current || undefined,
            });
            message.success('报告已保存');
            setIsSaveModalOpen(false);
            saveReportForm.resetFields();
          } catch {
            message.error('保存报告失败');
          }
        }}
        width={saveReportModal.width}
        style={saveReportModal.style}
        styles={{ body: saveReportModal.bodyStyle }}
      >
        <Form form={saveReportForm} layout="vertical">
          <Form.Item
            name="name"
            label="报告名称"
            rules={[{ required: true, message: '请输入报告名称' }]}
          >
            <Input placeholder="例如：迭代测试-192.168.1.100" />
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
          <Form.Item
            name="description"
            label="描述"
          >
            <Input.TextArea placeholder="可选：添加测试说明" rows={3} />
          </Form.Item>
          <Form.Item>
            <div style={{ color: '#666' }}>
              <div>测试主机: {tab.sshConfig.host}</div>
              <div>数据点: {tab.testResults.length} 个</div>
              <div>迭代参数: {tab.powerTestConfig.iterationParams.map(p => p.name).join(', ')}</div>
            </div>
          </Form.Item>
        </Form>
      </Modal>

      {/* 保存流水线模板弹窗 */}
      <Modal
        title="保存流水线模板"
        open={isSavePipelineTemplateModalOpen}
        onCancel={() => setIsSavePipelineTemplateModalOpen(false)}
        onOk={handleSavePipelineTemplate}
        width={500}
      >
        <Form form={savePipelineTemplateForm} layout="vertical">
          <Form.Item
            name="name"
            label="模板名称"
            rules={[{ required: true, message: '请输入模板名称' }]}
          >
            <Input placeholder="例如：标准功耗+电压流水线" />
          </Form.Item>
          <Form.Item
            name="description"
            label="描述"
          >
            <Input.TextArea placeholder="可选：添加模板说明" rows={3} />
          </Form.Item>
          <Alert
            type="info"
            showIcon
            message={`将保存当前 ${(tab.pipelineStages || []).length} 个流水线阶段配置（用例包选择、环境变量、监控命令、必填环境变量值等）`}
          />
        </Form>
      </Modal>

      {/* 保存配置弹窗 */}
      <Modal
        title={saveConfigModal.renderTitle('保存测试配置')}
        open={isSaveConfigModalOpen}
        onCancel={() => setIsSaveConfigModalOpen(false)}
        onOk={handleSaveConfig}
        width={saveConfigModal.width}
        style={saveConfigModal.style}
        styles={{ body: saveConfigModal.bodyStyle }}
      >
        <Form form={saveConfigForm} layout="vertical">
          <Form.Item
            name="name"
            label="配置名称"
            rules={[{ required: true, message: '请输入配置名称' }]}
          >
            <Input placeholder="例如：标准功耗+电压迭代" />
          </Form.Item>
          <Form.Item
            name="description"
            label="描述"
          >
            <Input.TextArea placeholder="可选：添加配置说明" rows={3} />
          </Form.Item>
        </Form>
      </Modal>

      {/* 单次迭代采样点详情弹窗 */}
      <Modal
        title={detailModal.renderTitle(
          monitorDetailModal ? `${monitorDetailModal.commandName} - 第 ${monitorDetailModal.iteration} 轮采样详情` : ''
        )}
        open={monitorDetailModal?.open || false}
        onCancel={() => setMonitorDetailModal(null)}
        width={detailModal.width}
        style={detailModal.style}
        styles={{ body: detailModal.bodyStyle }}
        footer={[
          <Button key="close" onClick={() => setMonitorDetailModal(null)}>
            关闭
          </Button>,
        ]}
      >
        {monitorDetailModal && (
          <Spin spinning={!!monitorDetailModal.loading} tip="加载采样点...">
            <div style={{ marginBottom: 16 }}>
              <Tag>迭代: {monitorDetailModal.iteration}</Tag>
              <Tag>参数: {monitorDetailModal.iterationLabel}</Tag>
              <Tag>采样点数: {monitorDetailModal.total ?? monitorDetailModal.dataPoints.length}</Tag>
            </div>
            {monitorDetailModal.dataPoints.length === 0 ? (
              !monitorDetailModal.loading && <Empty description="暂无采样点数据" style={{ margin: '24px 0' }} />
            ) : (
              <>
                <ReactECharts
                  option={generateIterationDetailChartOption(monitorDetailModal.commandName, monitorDetailModal.dataPoints)}
                  style={{ height: 400 }}
                  onChartReady={bindYAxisWheelZoom}
                />
                <Table
                  size="small"
                  pagination={false}
                  columns={[
                    { title: '序号', dataIndex: 'idx', width: 70, render: (v: number) => v + 1 },
                    { title: '时间', dataIndex: 'timestamp', width: 180, render: (v: string) => new Date(v).toLocaleTimeString() },
                    { title: '监控值', dataIndex: 'value', width: 100, render: (v: number | null) => (!isNaN(v ?? 0) ? (v ?? 0).toFixed(4) : '0') },
                    { title: '原始输出', dataIndex: 'raw', ellipsis: true },
                  ]}
                  dataSource={monitorDetailModal.dataPoints.map((p, idx) => ({ ...p, idx, key: idx }))}
                  scroll={{ x: 'max-content', y: detailModal.isMaximized ? 420 : 250 }}
                />
              </>
            )}
          </Spin>
        )}
      </Modal>

      <TestPackageLibrary
        visible={isLibraryOpen}
        onClose={() => setIsLibraryOpen(false)}
      />

      <TestReportManager
        visible={isReportManagerOpen}
        onClose={() => setIsReportManagerOpen(false)}
      />

      <Modal
        title={stageMonitorModal.renderTitle(`配置监控命令 - ${editingStageMonitor?.stageName || ''}`)}
        open={!!editingStageMonitor}
        onCancel={() => setEditingStageMonitor(null)}
        onOk={() => {
          if (editingStageMonitor) {
            updatePipelineStage(tab.id, editingStageMonitor.stageId, {
              monitorCommands: editingStageMonitor.commands,
            });
          }
          setEditingStageMonitor(null);
        }}
        width={stageMonitorModal.width}
        style={stageMonitorModal.style}
        styles={{ body: stageMonitorModal.bodyStyle }}
        destroyOnClose
      >
        {editingStageMonitor && (
          <MonitorConfigPanel
            tabId={tab.id}
            commands={editingStageMonitor.commands}
            onChange={(commands) =>
              setEditingStageMonitor((prev) => (prev ? { ...prev, commands } : null))
            }
            globalBmcSessionId={tab.powerTestConfig.globalBmcSessionId}
            disabled={tab.isRunningTest}
          />
        )}
      </Modal>

    </div>
  );
};

export default PowerTestPanel;
