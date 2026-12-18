'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import {
  Card,
  Button,
  Space,
  Tag,
  Progress,
  Typography,
  Descriptions,
  Table,
  Badge,
  Spin,
  message,
  Row,
  Col,
  Form,
  Input,
  Modal,
  TreeSelect,
  Tabs,
  Empty,
} from 'antd';
import {
  ArrowLeftOutlined,
  StopOutlined,
  PlayCircleOutlined,
  ExperimentOutlined,
  DesktopOutlined,
  CodeOutlined,
  LineChartOutlined,
  SyncOutlined,
  SaveOutlined,
} from '@ant-design/icons';
import { useTestJobStore, type Job } from '../../../../src/stores/testJobStore';
import { useTestReportStore } from '../../../../src/stores/testReportStore';
import useMaximizableModal from '../../../../src/hooks/useMaximizableModal';
import ShellTerminal from '../../../../src/components/test/ShellTerminal';
import JobResultDisplay from '../../../../src/components/test/JobResultDisplay';
import PipelineStageEditor from '../../../../src/components/test/PipelineStageEditor';
import OptimizationResultView from '../../../../src/components/optimize/OptimizationResultView';
import MultiObjectiveResultView from '../../../../src/components/optimize/MultiObjectiveResultView';
import FactorMiningResultView from '../../../../src/components/optimize/FactorMiningResultView';

const { Title, Text } = Typography;

/** 终端输出缓冲上限（行），防止长时间运行累积撑爆浏览器内存 */
const MAX_SHELL_OUTPUT_LINES = 2000;

export default function JobDetailPage() {
  const params = useParams();
  const router = useRouter();
  const jobId = params.id as string;
  const { getJobById, abortJob, resumeJob, jobs } = useTestJobStore();

  const [job, setJob] = useState<Job | null>(null);
  const jobRef = useRef<Job | null>(job);
  const [isShellVisible, setIsShellVisible] = useState(true);
  const [loading, setLoading] = useState(true);
  const [isSaveModalOpen, setIsSaveModalOpen] = useState(false);
  const [saveReportForm] = Form.useForm();
  const saveModal = useMaximizableModal({ minWidth: 700 });
  const prevStatusRef = useRef<string | null>(null);
  // 已处理的最大日志序号（服务端 seq），用于增量拉取，避免每秒传输全量日志
  const lastLogSeqRef = useRef<number>(-1);
  const [shellOutput, setShellOutput] = useState<string[]>([]);

  /** 已加载到的迭代进度与终态结果标记：用于判断是否需要重新拉完整结果 */
  const lastIterationRef = useRef<number>(-1);
  const terminalResultsLoadedRef = useRef(false);

  /** 增量拉取结果（不含日志）：只取本地还没有的轮次，避免大任务每轮重传几十 MB */
  const loadFullResults = async () => {
    try {
      const loaded = jobRef.current?.results.length ?? 0;
      const fetchResults = async (offset: number) => {
        const res = await fetch(
          `/api/test/jobs/${jobId}?includeLogs=false&includeDataPoints=false&includeConfig=false&resultsOffset=${offset}`
        );
        return res.json();
      };
      let data = await fetchResults(loaded);
      if (!data.success || !data.job) return;
      let full = data.job as Job;
      const total = typeof data.resultsTotal === 'number' ? data.resultsTotal : full.results.length + loaded;
      let replace = total < loaded;
      if (replace) {
        // 服务端结果比本地少（任务被恢复/重建）时整体重取一次
        data = await fetchResults(0);
        if (!data.success || !data.job) return;
        full = data.job as Job;
        replace = true;
      }
      setJob((prev) => {
        if (!prev) return full;
        return {
          ...prev,
          results: replace ? full.results : [...prev.results, ...full.results],
          stageResults: full.stageResults,
        };
      });
    } catch (err) {
      console.error('Failed to load full results:', err);
    }
  };

  const refetchJob = async () => {
    try {
      // 同样使用增量日志，避免与轮询合并时重复追加
      const res = await fetch(
        `/api/test/jobs/${jobId}?includeLogs=true&includeDataPoints=false&logsAfterSeq=${lastLogSeqRef.current}`
      );
      const data = await res.json();
      if (data.success && data.job) {
        const fetched = data.job as Job;
        setJob((prev) => {
          if (!prev) return fetched;
          return { ...fetched, logs: [...prev.logs, ...(fetched.logs || [])] };
        });
        lastLogSeqRef.current = (fetched.logs || []).reduce(
          (acc, log) => (typeof log.seq === 'number' && log.seq > acc ? log.seq : acc),
          lastLogSeqRef.current,
        );
      }
    } catch (err) {
      console.error('Failed to refetch job:', err);
    }
  };

  useEffect(() => {
    jobRef.current = job;
  }, [job]);

  const { addReport, buildFolderTreeOptions, getSelectedFolderId, fetchFolders } = useTestReportStore();

  // 初始加载 + 轮询
  useEffect(() => {
    if (!jobId) return;

    let interval: NodeJS.Timeout | null = null;

    const isTerminal = (status: Job['status']) =>
      status === 'completed' || status === 'error' || status === 'aborted';

    const poll = async () => {
      // 标签页隐藏时不做无意义轮询（服务端仍在跑，切回前台下一次 tick 自动补齐）
      if (typeof document !== 'undefined' && document.hidden) return;
      try {
        // 增量拉取：只取上次之后的新日志（首次 lastLogSeqRef=-1 时取全量，仍受服务端上限约束）。
        // 结果明细默认不随每秒轮询传输（大任务可达数十 MB），只在迭代推进/终态时单独拉一次。
        const res = await fetch(
          `/api/test/jobs/${jobId}?includeLogs=true&includeDataPoints=false&includeResults=false&includeConfig=false&logsAfterSeq=${lastLogSeqRef.current}`
        );
        const data = await res.json();
        if (!data.success) return;

        const fetchedJob = data.job as Job;
        // 增量模式下 fetchedJob.logs 只包含新增日志，合并进已有 job，避免覆盖导致日志丢失
        setJob((prev) => {
          if (!prev) return fetchedJob;
          return {
            ...fetchedJob,
            // 轮询取的是轻量 config（阶段明细被清空），保留首帧的完整配置
            config: prev.config,
            results: prev.results,
            stageResults: prev.stageResults,
            logs: [...prev.logs, ...(fetchedJob.logs || [])],
          };
        });
        setLoading(false);

        // 迭代推进或进入终态时，拉一次完整结果（含本轮明细）
        const iterChanged = fetchedJob.progress.currentIteration !== lastIterationRef.current;
        const terminal = isTerminal(fetchedJob.status);
        if (iterChanged || (terminal && !terminalResultsLoadedRef.current)) {
          lastIterationRef.current = fetchedJob.progress.currentIteration;
          if (terminal) terminalResultsLoadedRef.current = true;
          void loadFullResults();
        }

        // 处理新增日志并推送到 shell 输出
        if (fetchedJob.logs && fetchedJob.logs.length > 0) {
          const newLogs = fetchedJob.logs;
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
                  shellOutputs.push(`[${timeStr}] [监控] ${log.message}`);
                  break;
                case 'iteration_start':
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
              // 限制终端缓冲行数，避免长时间运行把浏览器内存撑爆
              setShellOutput(prev => {
                const next = [...prev, ...shellOutputs];
                return next.length > MAX_SHELL_OUTPUT_LINES
                  ? next.slice(-MAX_SHELL_OUTPUT_LINES)
                  : next;
              });
            }
            // 记录已处理的最大日志序号，下次只拉取新增部分
            const maxSeq = newLogs.reduce(
              (acc, log) => (typeof log.seq === 'number' && log.seq > acc ? log.seq : acc),
              lastLogSeqRef.current,
            );
            lastLogSeqRef.current = maxSeq;
          }
        }

        // 状态变化提示
        if (prevStatusRef.current !== fetchedJob.status) {
          prevStatusRef.current = fetchedJob.status;
          if (fetchedJob.status === 'completed') {
            message.success('任务已完成');
          } else if (fetchedJob.status === 'error') {
            message.error(fetchedJob.errorMessage || '任务执行出错');
          } else if (fetchedJob.status === 'aborted') {
            message.info('任务已中止');
          }
        }

        // 任务到达终态时停止轮询，避免持续拉取大对象
        if (isTerminal(fetchedJob.status) && interval) {
          clearInterval(interval);
          interval = null;
        }
      } catch (err) {
        console.error('轮询任务失败:', err);
      }
    };

    poll();
    interval = setInterval(poll, 1000);
    return () => {
      if (interval) clearInterval(interval);
    };
  }, [jobId]);

  // 从全局 store 同步（当其他页面操作任务时），按 updatedAt 判断是否需要更新
  // 使用 ref 避免在每次 poll 更新 job 时都触发该 effect，减少渲染抖动
  useEffect(() => {
    const storeJob = getJobById(jobId);
    if (!storeJob) return;
    // 列表页 store 中的数据是摘要（results 被清空），不能用来覆盖详情页的完整结果
    if (storeJob.resultSummary) return;
    const currentJob = jobRef.current;
    if (!currentJob || new Date(storeJob.updatedAt) > new Date(currentJob.updatedAt)) {
      setJob(storeJob);
    }
  }, [jobId, getJobById, jobs]);

  const handleAbort = async () => {
    if (!job) return;
    await abortJob(job.id);
    message.info('已发送中止请求');
  };

  const handleResume = async () => {
    if (!job) return;
    try {
      await resumeJob(job.id);
      message.success('任务已恢复，已清除中止阶段的数据并从该阶段第 1 轮重新执行');
    } catch (err) {
      message.error(err instanceof Error ? err.message : '恢复任务失败');
    }
  };

  const handleSaveReport = async () => {
    if (!job) return;
    const stages = job.config.stages;
    const isPipeline = stages && stages.length > 0;
    if (isPipeline) {
      // 服务端下发的阶段结果已剔除与 job.results 重复的行，需两处都看
      const hasStageResults = job.results.length > 0
        || (job.stageResults && Object.values(job.stageResults).some(sr => sr.results.length > 0));
      if (!hasStageResults) return;
    } else {
      if (job.results.length === 0) return;
    }
    setIsSaveModalOpen(true);
    fetchFolders();
    saveReportForm.setFieldsValue({
      name: `${job.name} 报告`,
      folderId: getSelectedFolderId() || 'uncategorized',
    });
  };

  const doSaveReport = async (values: { name: string; description?: string; folderId: string }) => {
    if (!job) return;
    try {
      const stages = job.config.stages;
      const isPipeline = stages && stages.length > 0;
      if (isPipeline) {
        let savedCount = 0;
        for (const stage of stages.slice().sort((a, b) => a.order - b.order)) {
          const sr = job.stageResults?.[stage.id];
          // 阶段明细优先取 job.results 里带 stageId 的行（服务端已剔除重复的阶段结果）
          const stageRows = job.results.filter((r) => r.stageId === stage.id);
          const results = stageRows.length > 0 ? stageRows : (sr?.results || []);
          if (results.length === 0) continue;
          await addReport({
            name: `${values.name} - ${stage.name}`,
            description: values.description,
            folderId: values.folderId,
            config: {
              host: job.config.host,
              iterationParams: stage.iterationParams,
              adjustmentCommands: (stage.adjustmentCommands || []).map((cmd) => ({
                ...cmd,
                sessionId: cmd.sessionId ?? null,
              })),
            },
            results: results as any,
            jobId: job.id,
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
        if (job.results.length === 0) {
          message.warning('没有可保存的结果');
          return;
        }
        await addReport({
          name: values.name,
          description: values.description,
          folderId: values.folderId,
          config: {
            host: job.config.host,
            iterationParams: job.config.iterationParams,
            adjustmentCommands: (job.config.adjustmentCommands || []).map((cmd) => ({
              ...cmd,
              sessionId: cmd.sessionId ?? null,
            })),
          },
          results: job.results as any,
          jobId: job.id,
        });
        message.success('报告已保存');
      }
      setIsSaveModalOpen(false);
      saveReportForm.resetFields();
    } catch (err) {
      console.error('[JobDetailPage] Save report failed:', err);
      message.error('保存报告失败: ' + (err instanceof Error ? err.message : String(err)));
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

  // 必须在所有早期 return 之前调用 Hook
  const percent = useMemo(() => {
    if (!job) return 0;
    return job.progress.totalIterations > 0
      ? Math.round((job.progress.currentIteration / job.progress.totalIterations) * 100)
      : 0;
  }, [job]);

  // 构造兼容 ShellTerminal 的 tab 对象（ShellTerminal 实际从 store 读取 shellOutput，这里无需包含 logs）
  const mockTab = useMemo(() => {
    if (!job) return null;
    return {
      id: job.id,
      name: job.name,
      sshConfig: {
        host: job.config.host,
        port: job.config.port,
        username: job.config.username,
        password: '',
      },
      isSSHConnected: true,
      isTestingConnection: false,
      testStatus: job.status === 'running' || job.status === 'pending' || job.status === 'queued' ? 'testing' :
                  job.status === 'completed' ? 'completed' :
                  job.status === 'error' ? 'error' : 'idle',
      testError: job.errorMessage || null,
      powerTestConfig: {
        iterationParams: job.config.iterationParams,
        adjustmentCommands: job.config.adjustmentCommands.map(cmd => ({
          id: cmd.id,
          name: cmd.name,
          target: cmd.target,
          sessionId: null,
          command: cmd.command,
          parameterName: cmd.parameterName,
          paramId: '',
        })),
        packageFile: null,
        envVars: job.config.envVars || [],
        monitorCommands: job.config.monitorCommands?.map(cmd => ({
          id: cmd.id,
          name: cmd.name,
          command: cmd.command,
          target: cmd.target,
          sessionId: null,
          interval: cmd.interval,
          enabled: cmd.enabled,
          mode: cmd.mode,
          columns: cmd.columns,
          jumpThreshold: cmd.jumpThreshold,
          jumpThresholdType: cmd.jumpThresholdType,
          skipJumps: cmd.skipJumps,
          skipFirst: cmd.skipFirst,
          takeLast: cmd.takeLast,
          skipLast: cmd.skipLast,
        })) || [],
        globalBmcSessionId: job.config.globalBmcSessionId || null,
      },
      testResults: job.results.map(r => ({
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
      })),
      currentIteration: job.progress.currentIteration,
      isRunningTest: job.status === 'running' || job.status === 'pending' || job.status === 'queued',
    };
  }, [job]);

  // 寻优任务：结果展示走专用视图（收敛曲线/最优配置/参数重要性/采样记录）
  const isOptimizationJob = job?.config.kind === 'optimization';
  // 因子挖掘任务：结果展示走三阶段专用视图（主效应/交互/采样记录）
  const isFactorMiningJob = job?.config.kind === 'factor-mining';
  const isSpecialOptimizeJob = isOptimizationJob || isFactorMiningJob;

  // 流水线阶段：按 order 排序，详情页按阶段分页展示结果
  const pipelineStages = useMemo(() => {
    const stages = job?.config.stages;
    if (!stages || stages.length === 0) return [];
    return stages.slice().sort((a, b) => a.order - b.order);
  }, [job]);

  // 每个阶段的展示数据：优先使用 job.results 中带 stageId 的明细（运行中实时更新），
  // 历史数据缺失 stageId 时回退到 stageResults
  const stageResultEntries = useMemo(() => {
    if (!job || pipelineStages.length === 0) return [];
    return pipelineStages.map((stage, index) => {
      const sr = job.stageResults?.[stage.id];
      const filtered = job.results.filter((r) => r.stageId === stage.id);
      const results = filtered.length > 0 ? filtered : (sr?.results || []);
      // 阶段状态缺失时（如运行中尚未回写 stageResults）按当前阶段索引推断
      const status = sr?.status
        || (job.status === 'running' && (job.config.currentStageIndex ?? 0) === index ? 'running' : undefined);
      return { stage, status, errorMessage: sr?.errorMessage, results };
    });
  }, [job, pipelineStages]);

  const stageStatusTag = (status?: string) => {
    switch (status) {
      case 'completed':
        return <Tag color="green">已完成</Tag>;
      case 'running':
        return <Tag color="processing">运行中</Tag>;
      case 'error':
        return <Tag color="red">出错</Tag>;
      case 'skipped':
        return <Tag>已跳过</Tag>;
      default:
        return <Tag>等待中</Tag>;
    }
  };

  // 阶段配置：结果展示/图表需要该阶段自己的迭代参数与监控命令
  const buildStageConfig = (stage: NonNullable<Job['config']['stages']>[number]) => ({
    ...job!.config,
    iterationParams: stage.iterationParams,
    adjustmentCommands: stage.adjustmentCommands,
    monitorCommands: stage.monitorCommands || [],
    envVars: stage.envVars,
  });

  if (loading || !job || !mockTab) {
    return (
      <div style={{ padding: 24, height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <Spin size="large" tip="加载任务详情..." />
      </div>
    );
  }

  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      {/* 顶部信息栏 */}
      <div style={{
        padding: '12px 16px',
        background: '#f5f5f5',
        borderBottom: '1px solid #d9d9d9',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
      }}>
        <Space>
          <Button
            icon={<ArrowLeftOutlined />}
            onClick={() => router.push(
              `/test/jobs?from=detail&category=${isSpecialOptimizeJob ? 'optimize' : 'test'}`,
            )}
          >
            返回任务中心
          </Button>
          <ExperimentOutlined />
          <Title level={5} style={{ margin: 0 }}>{job.name}</Title>
          {getStatusTag(job.status)}
          <Tag color="blue">{job.config.host}</Tag>
          {job.status === 'queued' && (
            <Tag color="orange">排队中，等待主机空闲</Tag>
          )}
          {job.status === 'pending' && job.scheduledStartAt && (
            <Tag color="orange">
              定时 {new Date(job.scheduledStartAt).toLocaleString()}
            </Tag>
          )}
        </Space>
        <Space>
          <Text type="secondary" style={{ fontSize: 12 }}>
            进度: {job.progress.currentIteration} / {job.progress.totalIterations}
          </Text>
          {!isSpecialOptimizeJob && job.results.length > 0 && job.status !== 'running' && job.status !== 'pending' && (
            <Button size="small" icon={<SaveOutlined />} onClick={handleSaveReport}>
              保存到报告
            </Button>
          )}
          {job.status === 'aborted' && (
            <Button type="primary" size="small" icon={<PlayCircleOutlined />} onClick={handleResume}>
              恢复
            </Button>
          )}
          {(job.status === 'running' || job.status === 'pending' || job.status === 'queued') && (
            <Button danger size="small" icon={<StopOutlined />} onClick={handleAbort}>
              {job.status === 'queued' ? '取消排队' : '中止'}
            </Button>
          )}
        </Space>
      </div>

      {/* 进度条 */}
      <div style={{ padding: '8px 16px', background: '#fff', borderBottom: '1px solid #f0f0f0' }}>
        <Progress
          percent={percent}
          size="small"
          status={job.status === 'error' ? 'exception' : job.status === 'running' ? 'active' : 'success'}
          format={() => `${job.progress.currentIteration} / ${job.progress.totalIterations}`}
        />
        {job.progress.currentLabel && (
          <Text type="secondary" style={{ fontSize: 12 }}>
            当前参数: {job.progress.currentLabel}
          </Text>
        )}
        {pipelineStages.length > 0 && (
          <Text type="secondary" style={{ fontSize: 12, marginLeft: 12 }}>
            流水线阶段: {pipelineStages[Math.min(job.config.currentStageIndex ?? 0, pipelineStages.length - 1)]?.name}
            {' '}({Math.min((job.config.currentStageIndex ?? 0) + 1, pipelineStages.length)}/{pipelineStages.length})
            ，共 {pipelineStages.length} 个阶段、{stageResultEntries.reduce((acc, s) => acc + s.results.length, 0)} 轮结果
          </Text>
        )}
      </div>

      {/* 主体内容 */}
      <div style={{ flex: 1, display: 'flex', overflow: 'hidden' }}>
        {/* 左侧：配置和结果 */}
        <div style={{ flex: 1, overflow: 'auto', padding: 16 }}>
          <Row gutter={[16, 16]}>
            <Col span={24}>
              <Card title={<Space><DesktopOutlined />SSH 连接信息</Space>} size="small">
                <Descriptions size="small" column={2} bordered>
                  <Descriptions.Item label="主机">{job.config.host}</Descriptions.Item>
                  <Descriptions.Item label="端口">{job.config.port || 22}</Descriptions.Item>
                  <Descriptions.Item label="用户名">{job.config.username}</Descriptions.Item>
                  <Descriptions.Item label="迭代次数">{job.progress.totalIterations}</Descriptions.Item>
                </Descriptions>
              </Card>
            </Col>

            {job.config.huoyan && (
              <Col span={24}>
                <Card title={<Space><ExperimentOutlined />火眼执行信息</Space>} size="small">
                  <Descriptions size="small" column={2} bordered>
                    <Descriptions.Item label="平台地址">
                      {job.config.huoyan.baseUrl || '默认地址'}
                    </Descriptions.Item>
                    <Descriptions.Item label="队列">{job.config.huoyan.queueId}</Descriptions.Item>
                    <Descriptions.Item label="用例">
                      {job.config.huoyan.definitionName || job.config.huoyan.definitionId}
                    </Descriptions.Item>
                    <Descriptions.Item label="item_id">
                      {job.huoyanState?.itemId || '-'}
                    </Descriptions.Item>
                    <Descriptions.Item label="run_id">{job.huoyanState?.runId || '-'}</Descriptions.Item>
                    <Descriptions.Item label="状态">
                      {job.huoyanState?.itemStatus || '-'}
                      {job.huoyanState?.runStatus && job.huoyanState.runStatus !== job.huoyanState.itemStatus
                        ? ` / run=${job.huoyanState.runStatus}`
                        : ''}
                    </Descriptions.Item>
                    <Descriptions.Item label="参数" span={2}>
                      {job.config.huoyan.arguments.map((a) => `${a.name}=${String(a.value)}`).join(', ') || '-'}
                    </Descriptions.Item>
                    <Descriptions.Item label="目标机" span={2}>
                      {job.config.huoyan.bindings.map((b) => `${b.role} → ${b.target_name}`).join(', ') || '-'}
                    </Descriptions.Item>
                  </Descriptions>
                  {job.huoyanState?.error && (
                    <Text type="danger" style={{ fontSize: 12 }}>{job.huoyanState.error}</Text>
                  )}
                </Card>
              </Col>
            )}

            {isOptimizationJob && job.config.optimization && (
              <Col span={24}>
                <Card title={<Space><ExperimentOutlined />寻优参数空间</Space>} size="small">
                  {job.config.optimization.algorithm === 'multi' ? (
                    <Descriptions size="small" column={3} bordered style={{ marginBottom: 12 }}>
                      <Descriptions.Item label="算法">多目标（ModelListGP + qLogNEHVI）</Descriptions.Item>
                      <Descriptions.Item label="最大迭代">{job.config.optimization.multi?.maxIterations}</Descriptions.Item>
                      <Descriptions.Item label="冷启动采样数">{job.config.optimization.multi?.initSamples}</Descriptions.Item>
                      <Descriptions.Item label="并行候选 q">{job.config.optimization.multi?.q ?? 1}</Descriptions.Item>
                      <Descriptions.Item label="观测噪声 σ">{(job.config.optimization.multi?.noise ?? 0).toFixed(2)}</Descriptions.Item>
                      <Descriptions.Item label="目标数">{job.config.optimization.multi?.terms?.length ?? 0}</Descriptions.Item>
                      <Descriptions.Item label="目标项" span={3}>
                        <Space wrap size={[4, 4]}>
                          {(job.config.optimization.multi?.terms ?? []).map((t) => (
                            <Tag key={t.key} color={t.direction === 'max' ? 'green' : 'blue'}>
                              {t.label}（{t.direction === 'max' ? '越大越好' : '越小越好'}）
                            </Tag>
                          ))}
                        </Space>
                      </Descriptions.Item>
                    </Descriptions>
                  ) : (
                    <Descriptions size="small" column={3} bordered style={{ marginBottom: 12 }}>
                      <Descriptions.Item label="算法">贝叶斯优化</Descriptions.Item>
                      <Descriptions.Item label="代理模型">{
                        job.config.optimization.bayes.surrogate === 'ai' ? 'AI 自主决策' : (job.config.optimization.bayes.surrogate || 'gp')
                      }</Descriptions.Item>
                      <Descriptions.Item label="初始化采样">{job.config.optimization.bayes.initSampler || 'halton'}</Descriptions.Item>
                      <Descriptions.Item label="采集函数">{
                        { lognei: 'qLogNEI 对数带噪期望提升', ei: 'EI 期望改进', pi: 'PI 改进概率', ucb: 'UCB 置信上界', ai: 'AI 自主决策' }[job.config.optimization.bayes.acquisition] || job.config.optimization.bayes.acquisition
                      }</Descriptions.Item>
                      <Descriptions.Item label="最大迭代">{job.config.optimization.bayes.maxIterations}</Descriptions.Item>
                      <Descriptions.Item label="冷启动采样数">{job.config.optimization.bayes.initSamples}</Descriptions.Item>
                    </Descriptions>
                  )}
                  <Table
                    dataSource={job.config.optimization.params}
                    rowKey="key"
                    size="small"
                    pagination={false}
                    columns={[
                      { title: '参数', dataIndex: 'label', key: 'label' },
                      {
                        title: '范围/候选',
                        key: 'range',
                        render: (_: unknown, record: NonNullable<Job['config']['optimization']>['params'][number]) => (
                          record.candidates && record.candidates.length > 0
                            ? <span>{record.candidates.join(', ')}</span>
                            : <span>{record.min} ~ {record.max}，步长 {record.step}</span>
                        ),
                      },
                      { title: '默认值', dataIndex: 'default', key: 'default', width: 100, align: 'right' as const },
                    ]}
                  />
                </Card>
              </Col>
            )}

            {isFactorMiningJob && job.config.factorMining && (
              <Col span={24}>
                <Card title={<Space><ExperimentOutlined />因子挖掘配置</Space>} size="small">
                  <Descriptions size="small" column={3} bordered style={{ marginBottom: 12 }}>
                    <Descriptions.Item label="采样设计">{job.config.factorMining.design}</Descriptions.Item>
                    <Descriptions.Item label="实验点数量">{job.config.factorMining.samples}</Descriptions.Item>
                    <Descriptions.Item label="代理模型">{job.config.factorMining.surrogate}</Descriptions.Item>
                    <Descriptions.Item label="主效应保留数">{job.config.factorMining.shortlistSize}</Descriptions.Item>
                    <Descriptions.Item label="交互保留对数">{job.config.factorMining.interactionPairs}</Descriptions.Item>
                    <Descriptions.Item label="随机种子">{job.config.factorMining.seed}</Descriptions.Item>
                  </Descriptions>
                  <Table
                    dataSource={job.config.factorMining.params}
                    rowKey="key"
                    size="small"
                    pagination={false}
                    columns={[
                      { title: '参数', dataIndex: 'label', key: 'label' },
                      {
                        title: '范围/候选',
                        key: 'range',
                        render: (_: unknown, record: NonNullable<Job['config']['factorMining']>['params'][number]) => (
                          record.candidates && record.candidates.length > 0
                            ? <span>{record.candidates.join(', ')}</span>
                            : <span>{record.min} ~ {record.max}，步长 {record.step}</span>
                        ),
                      },
                      { title: '默认值', dataIndex: 'default', key: 'default', width: 100, align: 'right' as const },
                    ]}
                  />
                </Card>
              </Col>
            )}

            {!job.config.huoyan && !isSpecialOptimizeJob && (
            <Col span={24}>
              <Card title={<Space><CodeOutlined />迭代参数</Space>} size="small">
                <Table
                  dataSource={job.config.iterationParams}
                  rowKey="id"
                  size="small"
                  pagination={false}
                  columns={[
                    { title: '名称', dataIndex: 'name', key: 'name' },
                    { title: '模式', dataIndex: 'mode', key: 'mode', render: (v) => <Tag>{v === 'custom' ? '自定义' : '范围'}</Tag> },
                    { title: '配置', key: 'config', render: (_: unknown, record: any) => {
                      if (record.mode === 'custom') {
                        return <span>{record.values?.filter((v: string) => v.trim() !== '').join(', ') || '-'}</span>;
                      }
                      return <span>起始 {record.start} ~ 终止 {record.end}，步长 {record.step}</span>;
                    }},
                  ]}
                />
              </Card>
            </Col>
            )}

            {job.config.adjustmentCommands && job.config.adjustmentCommands.length > 0 && (
              <Col span={24}>
                <Card title={<Space><CodeOutlined />调整命令</Space>} size="small">
                  <Table
                    dataSource={job.config.adjustmentCommands}
                    rowKey="id"
                    size="small"
                    pagination={false}
                    columns={[
                      { title: '名称', dataIndex: 'name', key: 'name' },
                      { title: '目标', dataIndex: 'target', key: 'target', render: (v) => <Tag>{v}</Tag> },
                      { title: '关联参数', dataIndex: 'parameterName', key: 'parameterName' },
                      {
                        title: '命令',
                        dataIndex: 'command',
                        key: 'command',
                        ellipsis: true,
                        render: (cmd) => <code style={{ fontSize: 11 }}>{cmd}</code>,
                      },
                    ]}
                  />
                </Card>
              </Col>
            )}

            {job.config.monitorCommands && job.config.monitorCommands.length > 0 && (
              <Col span={24}>
                <Card title={<Space><SyncOutlined />监控命令</Space>} size="small">
                  <Table
                    dataSource={job.config.monitorCommands.filter(c => c.enabled)}
                    rowKey="id"
                    size="small"
                    pagination={false}
                    columns={[
                      { title: '名称', dataIndex: 'name', key: 'name' },
                      { title: '模式', dataIndex: 'mode', key: 'mode', render: (v) => <Tag>{v === 'list' ? '列表' : '单值'}</Tag> },
                      {
                        title: '列名',
                        key: 'columns',
                        render: (_: unknown, record: any) => record.mode === 'list' && record.columns?.length > 0
                          ? <span style={{ fontSize: 11 }}>{record.columns.join(', ')}</span>
                          : '-',
                      },
                      { title: '目标', dataIndex: 'target', key: 'target', render: (v) => <Tag>{v}</Tag> },
                      { title: '间隔(秒)', dataIndex: 'interval', key: 'interval' },
                      {
                        title: '命令',
                        dataIndex: 'command',
                        key: 'command',
                        ellipsis: true,
                        render: (cmd) => <code style={{ fontSize: 11 }}>{cmd}</code>,
                      },
                    ]}
                  />
                </Card>
              </Col>
            )}

            {pipelineStages.length > 0 && (
              <Col span={24}>
                <PipelineStageEditor job={job} onChanged={refetchJob} />
              </Col>
            )}

            {isOptimizationJob ? (
              <Col span={24}>
                <Card title={<Space><LineChartOutlined />寻优结果</Space>} size="small">
                  {job.results.length > 0
                    ? (job.config.optimization?.algorithm === 'multi'
                      ? <MultiObjectiveResultView job={job} />
                      : <OptimizationResultView job={job} />)
                    : <Empty description="暂无寻优结果" image={Empty.PRESENTED_IMAGE_SIMPLE} />}
                </Card>
              </Col>
            ) : isFactorMiningJob ? (
              <Col span={24}>
                <Card title={<Space><LineChartOutlined />因子挖掘结果</Space>} size="small">
                  {job.results.length > 0
                    ? <FactorMiningResultView job={job} />
                    : <Empty description="暂无挖掘结果" image={Empty.PRESENTED_IMAGE_SIMPLE} />}
                </Card>
              </Col>
            ) : pipelineStages.length > 0 ? (
              <Col span={24}>
                <Card
                  title={<Space><LineChartOutlined />测试结果（按流水线阶段）</Space>}
                  size="small"
                >
                  <Tabs
                    size="small"
                    items={stageResultEntries.map(({ stage, status, errorMessage, results }, index) => ({
                      key: stage.id,
                      label: (
                        <Space size={4}>
                          <span>{`${index + 1}. ${stage.name}`}</span>
                          <Tag>{results.length} 轮</Tag>
                          {stageStatusTag(status)}
                        </Space>
                      ),
                      children: (
                        <Space direction="vertical" style={{ width: '100%' }}>
                          {errorMessage && (
                            <Text type="danger" style={{ fontSize: 12 }}>{errorMessage}</Text>
                          )}
                          {results.length === 0 ? (
                            <Empty description="该阶段暂无结果数据" image={Empty.PRESENTED_IMAGE_SIMPLE} />
                          ) : (
                            <JobResultDisplay
                              results={results}
                              config={buildStageConfig(stage) as any}
                              jobId={job.id}
                              stageId={stage.id}
                              onAverageRangeApplied={refetchJob}
                            />
                          )}
                        </Space>
                      ),
                    }))}
                  />
                </Card>
              </Col>
            ) : job.results.length > 0 && (
              <Col span={24}>
                <Card title={<Space><LineChartOutlined />测试结果</Space>} size="small">
                  <JobResultDisplay results={job.results} config={job.config} jobId={job.id} onAverageRangeApplied={refetchJob} />
                </Card>
              </Col>
            )}
          </Row>
        </div>

        {/* 右侧：Shell 终端 */}
        <ShellTerminal
          key={job.id}
          tab={mockTab as any}
          isVisible={isShellVisible}
          onToggle={() => setIsShellVisible(!isShellVisible)}
          externalShellOutput={shellOutput}
        />
      </div>

      {/* 保存报告弹窗 */}
      <Modal
        title={saveModal.renderTitle('保存测试报告')}
        open={isSaveModalOpen}
        onCancel={() => setIsSaveModalOpen(false)}
        onOk={() => saveReportForm.submit()}
        width={saveModal.width}
        style={saveModal.style}
        styles={{ body: saveModal.bodyStyle }}
      >
        <Form form={saveReportForm} layout="vertical" onFinish={doSaveReport}>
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
          <Form.Item name="description" label="描述">
            <Input.TextArea placeholder="可选：添加测试说明" rows={3} />
          </Form.Item>
          <Form.Item>
            <div style={{ color: '#666' }}>
              <div>测试主机: {job?.config.host}</div>
              <div>数据点: {job?.results.length} 个</div>
              <div>迭代参数: {job?.config.iterationParams.map((p) => p.name).join(', ')}</div>
            </div>
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
