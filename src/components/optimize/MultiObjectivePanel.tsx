'use client';

/** 多目标寻优（ModelListGP + qLogNEHVI）
 *
 * 与单目标页的差异：
 * - 不使用权重：每个目标作为独立维度，算法推进整条帕累托前沿；
 * - 目标项 = 用例分数（可多选分数名）+ 监控命令均值，各带 max/min 方向；
 * - 可视化：帕累托前沿散点 + 超体积收敛曲线 + 非支配解表格。
 *
 * 参数空间、SSH、用例包、监控配置与单目标页一致，复用同一套组件与任务模型。
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Card, Form, Select, InputNumber, Slider, Button, Tag, Space, Statistic, Row, Col,
  Table, Alert, Typography, Input, Radio, Checkbox, Popconfirm, message, Empty,
} from 'antd';
import {
  PlayCircleOutlined, StopOutlined, PlusOutlined, MinusCircleOutlined,
  ArrowUpOutlined, ArrowDownOutlined, AimOutlined, ApartmentOutlined, SafetyOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import ReactECharts from 'echarts-for-react';
import type { ColumnsType } from 'antd/es/table';
import { useTestPackageStore } from '../../stores/testPackageStore';
import RequiredEnvVarsField, { firstMissingRequiredEnv, requiredEnvEntries } from '../test/RequiredEnvVarsField';
import {
  useTestJobStore,
  type Job,
  type OptimizationJobConfig,
  type MultiObjectiveJobConfig,
} from '../../stores/testJobStore';
import { useBMCSessionStore } from '../../stores/bmcSessionStore';
import type { IterationParameter, AdjustmentCommand, MonitorCommand } from '../../stores/testStore';
import MonitorConfigPanel from '../test/MonitorConfigPanel';
import type { SavedTestConfig } from '../../stores/testIterationConfigStore';
import { mergeIterationConfigs, describeMerge } from '../../utils/configTemplateMerge';
import { getClientId } from '../../utils/clientId';
import SSHConfigForm, { type SSHConfigValue } from './SSHConfigForm';
import ConfigTemplateSelect from '../test/ConfigTemplateSelect';
import BMCConfigPanel from '../monitor/BMCConfigPanel';
import { computeParetoFront, hypervolume, type ParetoPoint } from '../../utils/multiObjective';
import type { ParamSpec } from '../../utils/bayesCore';

const { Text } = Typography;

/** 多目标配置里的一个目标项 */
interface MultiTermDraft {
  key: string;
  label: string;
  source: 'score' | 'monitor';
  monitorKey?: string;
  direction: 'max' | 'min';
}

let idSeq = 0;
function makeId(prefix: string): string {
  idSeq += 1;
  return `${prefix}-${Date.now().toString(36)}-${idSeq}`;
}

function makeParamPair(index: number): { param: IterationParameter; cmd: AdjustmentCommand } {
  const name = `参数${index + 1}`;
  const param: IterationParameter = {
    id: makeId('param'), name, mode: 'range', start: 0, end: 100, step: 1, values: [],
  };
  const cmd: AdjustmentCommand = {
    id: makeId('adj'), name: `调整命令${index + 1}`, target: 'host', sessionId: null,
    parameterName: name, paramId: param.id, command: `echo "${name}={{${name}}}"`,
  };
  return { param, cmd };
}

function defaultOf(param: IterationParameter): number {
  if (param.mode === 'custom') {
    const first = (param.values || []).map((v) => Number(v)).find((v) => Number.isFinite(v));
    return first ?? 0;
  }
  return Number.isFinite(param.start) ? param.start : 0;
}

function candidatesOf(param: IterationParameter): number[] {
  const nums = (param.values || []).map((v) => Number(v)).filter((v) => Number.isFinite(v));
  return Array.from(new Set(nums)).sort((a, b) => a - b);
}

const MultiObjectivePanel: React.FC = () => {
  // ===== SSH / 包 =====
  const [ssh, setSsh] = useState<SSHConfigValue>({ host: '', port: 22, username: '', password: '' });
  const [sshError, setSshError] = useState<string | null>(null);
  const { packages, fetchPackages } = useTestPackageStore();
  const { startJob, abortJob } = useTestJobStore();
  const { sessions: bmcSessions, loadSessions: loadBmcSessions } = useBMCSessionStore();
  const [packageId, setPackageId] = useState<string | null>(null);
  // 用例包声明的必填环境变量值
  const [requiredEnvValues, setRequiredEnvValues] = useState<Record<string, string>>({});
  const [globalBmcSessionId, setGlobalBmcSessionId] = useState<string | null>(null);
  const [isBmcPanelOpen, setIsBmcPanelOpen] = useState(false);

  // ===== 参数空间 =====
  const initialPair = useMemo(() => makeParamPair(0), []);
  const [iterationParams, setIterationParams] = useState<IterationParameter[]>([initialPair.param]);
  const [adjustmentCommands, setAdjustmentCommands] = useState<AdjustmentCommand[]>([initialPair.cmd]);
  const [defaults, setDefaults] = useState<Record<string, number>>({ [initialPair.param.id]: defaultOf(initialPair.param) });
  const [selectedConfigId, setSelectedConfigId] = useState<string | null>(null);

  // ===== 监控 + 目标项 =====
  const [monitorCommands, setMonitorCommands] = useState<MonitorCommand[]>([]);
  const [terms, setTerms] = useState<MultiTermDraft[]>([
    { key: 'score', label: '用例分数', source: 'score', direction: 'max' },
  ]);

  // ===== 多目标算法超参 =====
  const [multiConfig, setMultiConfig] = useState<MultiObjectiveJobConfig>({
    terms: [],
    maxIterations: 30,
    initSamples: 6,
    noise: 0.02,
    seed: 42,
    q: 1,
    categoricalKernel: true,
    mcSamples: 64,
  });

  // ===== 任务 =====
  const [activeJob, setActiveJob] = useState<Job | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const pollTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => { fetchPackages(); }, [fetchPackages]);
  useEffect(() => { void loadBmcSessions(); }, [loadBmcSessions]);

  const cmdOf = (paramId: string): AdjustmentCommand | undefined =>
    adjustmentCommands.find((c) => c.paramId === paramId);

  const updateParam = (paramId: string, patch: Partial<IterationParameter>) => {
    setIterationParams((prev) => prev.map((p) => (p.id === paramId ? { ...p, ...patch } : p)));
    if (patch.name !== undefined) {
      setAdjustmentCommands((prev) => prev.map((c) => (
        c.paramId === paramId ? { ...c, parameterName: patch.name as string } : c
      )));
    }
  };
  const updateCmd = (paramId: string, patch: Partial<AdjustmentCommand>) => {
    setAdjustmentCommands((prev) => prev.map((c) => (c.paramId === paramId ? { ...c, ...patch } : c)));
  };
  const addParam = () => {
    const pair = makeParamPair(iterationParams.length);
    setIterationParams((prev) => [...prev, pair.param]);
    setAdjustmentCommands((prev) => [...prev, pair.cmd]);
    setDefaults((prev) => ({ ...prev, [pair.param.id]: defaultOf(pair.param) }));
  };
  const removeParam = (paramId: string) => {
    setIterationParams((prev) => prev.filter((p) => p.id !== paramId));
    setAdjustmentCommands((prev) => prev.filter((c) => c.paramId !== paramId));
    setDefaults((prev) => { const n = { ...prev }; delete n[paramId]; return n; });
  };
  const moveParam = (paramId: string, dir: 'up' | 'down') => {
    setIterationParams((prev) => {
      const idx = prev.findIndex((p) => p.id === paramId);
      if (idx < 0) return prev;
      const target = dir === 'up' ? idx - 1 : idx + 1;
      if (target < 0 || target >= prev.length) return prev;
      const next = prev.slice();
      [next[idx], next[target]] = [next[target], next[idx]];
      return next;
    });
  };

  const applyTemplate = (config: SavedTestConfig | null) => {
    setSelectedConfigId(config?.id ?? null);
    if (!config) return;
    const params = (config.iterationParams || []).map((p) => ({
      ...p, id: makeId('param'), mode: p.mode || 'range', values: p.values || [],
    }));
    const idMap = new Map<string, string>();
    (config.iterationParams || []).forEach((p, i) => { if (p.id) idMap.set(p.id, params[i].id); });
    const cmds = (config.adjustmentCommands || []).map((c, i) => ({
      ...c, id: makeId('adj'),
      paramId: (c.paramId && idMap.get(c.paramId)) || params[i]?.id || '',
      parameterName: c.parameterName || params[i]?.name || '',
    }));
    setIterationParams(params);
    setAdjustmentCommands(cmds);
    setDefaults(Object.fromEntries(params.map((p) => [p.id, defaultOf(p)])));
    if (config.globalBmcSessionId !== undefined) setGlobalBmcSessionId(config.globalBmcSessionId ?? null);
    message.success(`已加载模板「${config.name}」`);
  };
  const handleMergeConfigs = (configs: SavedTestConfig[]) => {
    const merged = mergeIterationConfigs(configs);
    const params = merged.value.iterationParams;
    setIterationParams(params);
    setAdjustmentCommands(merged.value.adjustmentCommands);
    setDefaults(Object.fromEntries(params.map((p) => [p.id, defaultOf(p)])));
    if (merged.value.globalBmcSessionId !== undefined) setGlobalBmcSessionId(merged.value.globalBmcSessionId ?? null);
    setSelectedConfigId(null);
    message.success(describeMerge(merged, 'iteration'));
  };

  const buildParams = (): ParamSpec[] => iterationParams.map((p) => {
    const def = defaults[p.id] ?? defaultOf(p);
    if (p.mode === 'custom') {
      const candidates = candidatesOf(p);
      const lo = candidates.length > 0 ? candidates[0] : 0;
      const hi = candidates.length > 0 ? candidates[candidates.length - 1] : 0;
      return { key: p.id, label: p.name, group: 'hardware' as const, min: lo, max: hi, step: 1, default: def, candidates, kind: p.kind, splitBits: p.splitBits };
    }
    return { key: p.id, label: p.name, group: 'hardware' as const, min: p.start, max: p.end, step: p.step, default: def, kind: p.kind, splitBits: p.splitBits };
  });
  const builtParams = useMemo(buildParams, [iterationParams, defaults]);

  // ===== 轮询 =====
  const stopPoll = () => { if (pollTimer.current) { clearInterval(pollTimer.current); pollTimer.current = null; } };
  const pollJob = async (jobId: string) => {
    try {
      const res = await fetch(`/api/test/jobs/${jobId}?includeLogs=false&includeDataPoints=false`);
      const data = await res.json();
      if (data.success && data.job) {
        setActiveJob(data.job);
        if (['completed', 'aborted', 'error'].includes(data.job.status)) stopPoll();
      }
    } catch { /* 忽略单次失败 */ }
  };
  const startPoll = (jobId: string) => {
    stopPoll();
    pollJob(jobId);
    pollTimer.current = setInterval(() => {
      // 后台标签页不轮询，切回前台后下一拍恢复
      if (typeof document !== 'undefined' && document.hidden) return;
      void pollJob(jobId);
    }, 2000);
  };
  useEffect(() => () => stopPoll(), []);

  const handleTestConnection = async (v: SSHConfigValue): Promise<boolean> => {
    try {
      const res = await fetch('/api/test/ssh-connect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(v) });
      const data = await res.json();
      if (!data.success) setSshError(data.message || '连接失败'); else setSshError(null);
      return !!data.success;
    } catch (e) {
      setSshError(e instanceof Error ? e.message : '连接失败');
      return false;
    }
  };

  // ===== 校验 =====
  const validate = (): string | null => {
    if (!ssh.host || !ssh.username || !ssh.password) return '请填写完整的目标主机连接信息';
    if (!packageId) return '请选择用例包';
    const missingEnv = firstMissingRequiredEnv(packageId, packages, requiredEnvValues);
    if (missingEnv) return `用例包要求填写环境变量 "${missingEnv}"`;
    if (iterationParams.length === 0) return '请至少配置一个寻优参数';
    for (const p of iterationParams) {
      if (!p.name.trim()) return '参数名称不能为空';
      if (p.mode === 'custom') {
        if (candidatesOf(p).length === 0) return `参数 [${p.name}] 自定义列表至少需要一个数值`;
      } else {
        if (!(p.end > p.start)) return `参数 [${p.name}] 的终止值必须大于起始值`;
        if (!(p.step > 0)) return `参数 [${p.name}] 的步长必须大于 0`;
      }
      const cmd = cmdOf(p.id);
      if (!cmd) return `参数 [${p.name}] 缺少调整命令`;
      if (!cmd.command.trim()) return `参数 [${p.name}] 的调整命令内容不能为空`;
    }
    if (adjustmentCommands.some((c) => c.target === 'bmc') && !globalBmcSessionId) {
      return '有调整命令选择了 BMC 目标，请先选择统一的 BMC 会话';
    }
    if (monitorCommands.some((c) => c.enabled && c.target === 'bmc') && !globalBmcSessionId) {
      return '有监控命令选择了 BMC 目标，请先选择统一的 BMC 会话';
    }
    if (terms.length < 2) return '多目标至少需要 2 个目标项';
    for (const t of terms) {
      if (t.source === 'monitor' && !t.monitorKey) return `目标项 [${t.label}] 未选择监控项`;
    }
    if (!(multiConfig.maxIterations > 0)) return '最大迭代轮数必须大于 0';
    return null;
  };

  const handleStart = async () => {
    const err = validate();
    if (err) { message.error(err); return; }
    setSubmitting(true);
    try {
      const globalBmcSession = globalBmcSessionId ? bmcSessions.find((s) => s.id === globalBmcSessionId) : null;
      const resolvedMonitorCommands = monitorCommands.map((cmd) => (
        cmd.target === 'bmc' && globalBmcSession
          ? { ...cmd, bmcConfig: { host: globalBmcSession.ip, port: globalBmcSession.port || 22, username: globalBmcSession.username, password: globalBmcSession.password } }
          : { ...cmd }
      ));

      // 目标项唯一键：score 用 'score'；monitor 用 monitorKey
      const jobTerms = terms.map((t) => ({
        key: t.source === 'score' ? 'score' : (t.monitorKey as string),
        label: t.label,
        source: t.source,
        monitorKey: t.monitorKey,
        direction: t.direction,
      }));

      const multi: MultiObjectiveJobConfig = { ...multiConfig, terms: jobTerms };

      const optimization: OptimizationJobConfig = {
        algorithm: 'multi',
        multi,
        params: builtParams,
        constraints: [],
        // 多目标不使用单目标的 bayes 字段，但类型要求必填，填默认占位
        bayes: {
          maxIterations: multiConfig.maxIterations,
          initSamples: multiConfig.initSamples,
          kappa: 2,
          acquisition: 'ei',
          noise: multiConfig.noise,
          seed: multiConfig.seed,
        },
        onInvalid: 'skip',
      };

      const job = await startJob({
        name: `多目标寻优 - ${ssh.host} - ${new Date().toLocaleTimeString()}`,
        tabId: 'optimize',
        clientId: getClientId(),
        config: {
          host: ssh.host,
          port: ssh.port,
          username: ssh.username,
          password: ssh.password,
          iterationParams: [],
          adjustmentCommands: adjustmentCommands.map((c) => ({
            id: c.id, name: c.name, target: c.target, sessionId: c.sessionId ?? undefined,
            command: c.command, parameterName: c.parameterName,
            ...(c.target === 'bmc' && globalBmcSession
              ? { bmcConfig: { host: globalBmcSession.ip, port: globalBmcSession.port || 22, username: globalBmcSession.username, password: globalBmcSession.password } }
              : {}),
          })),
          packageLibraryId: packageId || undefined,
          globalBmcSessionId,
          envVars: requiredEnvEntries(packageId, packages, requiredEnvValues),
          monitorCommands: resolvedMonitorCommands,
          kind: 'optimization',
          optimization,
        },
      });
      if (job) {
        setActiveJob(job);
        startPoll(job.id);
        message.success('多目标寻优任务已创建');
      }
    } catch (e) {
      message.error(e instanceof Error ? e.message : '创建任务失败');
    } finally {
      setSubmitting(false);
    }
  };

  const handleAbort = async () => {
    if (!activeJob) return;
    await abortJob(activeJob.id);
    message.info('已请求中止');
    pollJob(activeJob.id);
  };

  // ===== 视图数据：从 job.results 的 objectiveValues 计算帕累托前沿 =====
  const jobTerms = useMemo(
    () => activeJob?.config.optimization?.multi?.terms ?? [],
    [activeJob],
  );
  const successResults = useMemo(
    () => (activeJob?.results ?? []).filter((r) => r.status === 'success' && r.objectiveValues),
    [activeJob],
  );
  const samples = useMemo(
    () => successResults.map((r) => ({
      iteration: r.iteration,
      values: Object.fromEntries(Object.entries(r.iterationValues || {}).map(([k, v]) => [k, Number(v)])),
      objectives: r.objectiveValues || {},
    })),
    [successResults],
  );
  const front: ParetoPoint[] = useMemo(
    () => computeParetoFront(samples, jobTerms.map((t) => ({
      key: t.key, label: t.label, source: t.source, direction: t.direction,
    }))),
    [samples, jobTerms],
  );

  const iteration = activeJob?.progress.currentIteration || samples.length;
  const maxIterations = multiConfig.maxIterations;
  const progress = maxIterations > 0 ? Math.round((iteration / maxIterations) * 100) : 0;

  // 超体积收敛：按轮次累积前沿的相对超体积
  const hvOption = useMemo(() => {
    const termCount = jobTerms.length;
    if (termCount < 2 || samples.length === 0) return null;
    // 归一化后计算每轮累计前沿的超体积
    const mins: number[] = [];
    const maxs: number[] = [];
    for (const t of jobTerms) {
      const vals = samples.map((s) => s.objectives[t.key]).filter((v) => Number.isFinite(v));
      mins.push(Math.min(...vals));
      maxs.push(Math.max(...vals));
    }
    const toMin = (obj: Record<string, number>) => jobTerms.map((t, d) => {
      const span = maxs[d] - mins[d] || 1;
      const n = (obj[t.key] - mins[d]) / span;
      return t.direction === 'min' ? n : 1 - n;
    });
    const ref = new Array(termCount).fill(1.1);
    const xs: number[] = [];
    const ys: number[] = [];
    for (let i = 0; i < samples.length; i += 1) {
      const pts = samples.slice(0, i + 1).map((s) => toMin(s.objectives));
      xs.push(samples[i].iteration);
      ys.push(Number(hypervolume(pts, ref).toFixed(4)));
    }
    return {
      animation: false,
      grid: { top: 40, right: 30, bottom: 40, left: 60 },
      tooltip: { trigger: 'axis' },
      title: { text: '超体积收敛（越大越好）', left: 'center', textStyle: { fontSize: 13 } },
      xAxis: { type: 'category', name: '轮次', data: xs },
      yAxis: { type: 'value', name: 'HV', scale: true, splitLine: { lineStyle: { type: 'dashed' } } },
      series: [{
        type: 'line', data: ys, smooth: true, symbol: 'circle', symbolSize: 6,
        lineStyle: { width: 2, color: '#722ed1' }, itemStyle: { color: '#722ed1' },
        areaStyle: { color: 'rgba(114,46,209,0.12)' },
      }],
    };
  }, [samples, jobTerms]);

  // 帕累托散点（2 目标时画散点；>2 目标时取前两个目标）
  const paretoOption = useMemo(() => {
    if (jobTerms.length < 2 || samples.length === 0) return null;
    const t0 = jobTerms[0];
    const t1 = jobTerms[1];
    const frontIters = new Set(front.map((f) => f.iteration));
    const allPoints = samples.map((s) => ({
      value: [s.objectives[t0.key], s.objectives[t1.key]],
      iteration: s.iteration,
      isFront: frontIters.has(s.iteration),
    }));
    const frontPoints = allPoints.filter((p) => p.isFront).map((p) => p.value);
    // 前沿按 x 排序连线
    const sortedFront = frontPoints.slice().sort((a, b) => a[0] - b[0]);
    return {
      animation: false,
      grid: { top: 40, right: 30, bottom: 50, left: 60 },
      tooltip: {
        trigger: 'item',
        formatter: (p: { value: [number, number]; data: { iteration?: number } }) =>
          `${t0.label}: ${p.value[0]?.toFixed(2)}<br/>${t1.label}: ${p.value[1]?.toFixed(2)}${p.data.iteration ? `<br/>轮次: ${p.data.iteration}` : ''}`,
      },
      legend: { top: 8, data: ['全部样本', '帕累托前沿'] },
      title: { text: `${t0.label} vs ${t1.label}`, left: 'center', textStyle: { fontSize: 13 } },
      xAxis: { type: 'value', name: `${t0.label}(${t0.direction === 'max' ? '↑' : '↓'})`, scale: true, splitLine: { lineStyle: { type: 'dashed' } } },
      yAxis: { type: 'value', name: `${t1.label}(${t1.direction === 'max' ? '↑' : '↓'})`, scale: true, splitLine: { lineStyle: { type: 'dashed' } } },
      series: [
        {
          name: '全部样本', type: 'scatter', symbolSize: 8,
          data: allPoints.filter((p) => !p.isFront).map((p) => ({ value: p.value, iteration: p.iteration })),
          itemStyle: { color: 'rgba(140,140,140,0.55)' },
        },
        {
          name: '帕累托前沿', type: 'scatter', symbolSize: 14,
          data: sortedFront.map((v) => ({ value: v })),
          itemStyle: { color: '#722ed1', borderColor: '#fff', borderWidth: 1 },
        },
        {
          name: '前沿连线', type: 'line', data: sortedFront, smooth: true, symbol: 'none',
          lineStyle: { width: 2, color: '#722ed1', type: 'dashed' }, tooltip: { show: false },
        },
      ],
    };
  }, [samples, front, jobTerms]);

  const frontColumns: ColumnsType<ParetoPoint> = [
    { title: '轮次', dataIndex: 'iteration', width: 60, align: 'right' },
    ...jobTerms.map((t) => ({
      title: `${t.label}(${t.direction === 'max' ? '↑' : '↓'})`,
      key: t.key,
      align: 'right' as const,
      render: (_: unknown, r: ParetoPoint) => Number(r.objectives[t.key] ?? 0).toFixed(2),
    })),
  ];

  const selectedBmcSession = bmcSessions.find((s) => s.id === globalBmcSessionId);

  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column', background: '#f5f5f5' }}>
      <div style={{ flex: 1, padding: 12, overflow: 'auto' }}>
        <Alert
          type="info"
          showIcon
          icon={<ApartmentOutlined />}
          style={{ marginBottom: 12 }}
          message="多目标寻优：ModelListGP + qLogNEHVI"
          description="不使用权重，直接推进整条帕累托前沿。每个目标独立建模，采集函数在超体积空间中选择既能扩大前沿、又互不扎堆的点（q 批量）。"
        />

        <Row gutter={12} style={{ margin: 0 }}>
          {/* 左：配置 */}
          <Col span={9} style={{ paddingLeft: 0 }}>
            <div style={{ marginBottom: 12 }}>
              <SSHConfigForm value={ssh} onChange={setSsh} onTestConnection={handleTestConnection}
                errorMessage={sshError} disabled={!!activeJob && ['running', 'queued', 'pending'].includes(activeJob.status)} />
            </div>

            <Card size="small" style={{ marginBottom: 12 }} title={<><SafetyOutlined /> BMC 连接配置</>}
              extra={
                <Space>
                  {selectedBmcSession ? <Tag color="success">已选择：{selectedBmcSession.name}</Tag> : <Tag color="default">未选择会话</Tag>}
                  <Button size="small" type="primary" ghost icon={<SafetyOutlined />} onClick={() => setIsBmcPanelOpen(true)}>BMC会话管理</Button>
                </Space>
              }>
              <div style={{ color: '#666', fontSize: 12, marginBottom: 8 }}>
                所有目标为 BMC 的调整/监控命令统一使用此会话。
              </div>
              <Select size="small" style={{ width: '100%' }}
                placeholder={bmcSessions.length > 0 ? '选择 BMC 会话' : '暂无 BMC 会话，请先添加'}
                value={globalBmcSessionId ?? undefined}
                onChange={(v) => setGlobalBmcSessionId(v ?? null)}
                options={bmcSessions.map((s) => ({ value: s.id, label: `${s.name}（${s.ip}）` }))} />
            </Card>

            <Card size="small" title={<><ApartmentOutlined /> 多目标配置</>} style={{ marginBottom: 12 }}>
              <Form layout="vertical" size="small">
                <Form.Item label="用例包" required>
                  <Select placeholder="选择用于评估的用例包" value={packageId}
                    onChange={(v) => { setPackageId(v); setRequiredEnvValues({}); }}
                    options={packages.map((p) => ({ value: p.id, label: `${p.name}（${p.filename}）` }))} />
                  <RequiredEnvVarsField packageId={packageId} packages={packages}
                    values={requiredEnvValues} onChange={setRequiredEnvValues} />
                </Form.Item>
                <Row gutter={8}>
                  <Col span={12}>
                    <Form.Item label="最大迭代轮数">
                      <InputNumber min={2} max={500} value={multiConfig.maxIterations} style={{ width: '100%' }}
                        onChange={(v) => setMultiConfig((c) => ({ ...c, maxIterations: Number(v ?? 2) }))} />
                    </Form.Item>
                  </Col>
                  <Col span={12}>
                    <Form.Item label="冷启动采样数">
                      <InputNumber min={2} max={100} value={multiConfig.initSamples} style={{ width: '100%' }}
                        onChange={(v) => setMultiConfig((c) => ({ ...c, initSamples: Number(v ?? 2) }))} />
                    </Form.Item>
                  </Col>
                </Row>
                <Row gutter={8}>
                  <Col span={12}>
                    <Form.Item label="并行候选数 q" tooltip="一次建议的点数；q>1 时贪心选取互不扎堆的批量点。串行寻优设为 1。">
                      <InputNumber min={1} max={16} value={multiConfig.q ?? 1} style={{ width: '100%' }}
                        onChange={(v) => setMultiConfig((c) => ({ ...c, q: Number(v ?? 1) }))} />
                    </Form.Item>
                  </Col>
                  <Col span={12}>
                    <Form.Item label="随机种子">
                      <InputNumber min={1} max={99999999} value={multiConfig.seed} style={{ width: '100%' }}
                        onChange={(v) => setMultiConfig((c) => ({ ...c, seed: Number(v ?? 1) }))} />
                    </Form.Item>
                  </Col>
                </Row>
                <Form.Item label={`观测噪声 σ：${(multiConfig.noise ?? 0).toFixed(2)}`} tooltip="测试抖动幅度（占目标标准差比例），越大越不信任单轮结果">
                  <Slider min={0} max={0.3} step={0.01} value={multiConfig.noise}
                    onChange={(v) => setMultiConfig((c) => ({ ...c, noise: v }))} />
                </Form.Item>
                <Form.Item label="选点策略" tooltip="NEHVI：qLogNEHVI 超体积提升（默认）；HEBO：每目标(均值,不确定度)组成 Pareto，NSGA-II 选择，强噪声/目标冲突大时探索更均衡">
                  <Select value={multiConfig.strategy ?? 'nehvi'} style={{ width: '100%' }}
                    onChange={(v) => setMultiConfig((c) => ({ ...c, strategy: v as 'nehvi' | 'hebo' }))}
                    options={[
                      { value: 'nehvi', label: 'qLogNEHVI（超体积，默认）' },
                      { value: 'hebo', label: 'HEBO（MACE Pareto 探索）' },
                    ]} />
                </Form.Item>
                <Form.Item style={{ marginBottom: 4 }}
                  tooltip="开启后每个目标 GP 用对数边际似然自动学习 lengthscale 与类别维衰减系数，免手动调参（推荐）。样本过少或拟合失败会自动回退默认值。">
                  <Checkbox checked={multiConfig.fitHyper !== false}
                    onChange={(e) => setMultiConfig((c) => ({ ...c, fitHyper: e.target.checked }))}>
                    自动拟合 GP 核超参数（边际似然）
                  </Checkbox>
                </Form.Item>
              </Form>
            </Card>

            {/* 目标项 */}
            <Card size="small" title={<><AimOutlined /> 目标项（无权重）</>} style={{ marginBottom: 12 }}>
              <div style={{ color: '#666', fontSize: 12, marginBottom: 8 }}>
                每个目标作为独立维度；算法直接优化整条帕累托前沿，不需要设权重。至少 2 个。
              </div>
              <Space style={{ marginBottom: 8 }}>
                <Button size="small" icon={<PlusOutlined />}
                  onClick={() => setTerms((prev) => [...prev, { key: makeId('term'), label: '监控目标', source: 'monitor', direction: 'min' }])}>
                  添加目标项
                </Button>
              </Space>
              {terms.map((term, idx) => (
                <div key={term.key} style={{ border: '1px solid #d9d9d9', borderRadius: 6, padding: 10, marginBottom: 8, background: '#fff' }}>
                  <Row gutter={8} align="middle">
                    <Col span={7}>
                      <Select size="small" style={{ width: '100%' }} value={term.source}
                        onChange={(v) => setTerms((prev) => prev.map((t, i) => (
                          i === idx ? { ...t, source: v, monitorKey: v === 'monitor' ? t.monitorKey : undefined, key: v === 'score' ? 'score' : (t.monitorKey || t.key) } : t
                        )))}
                        options={[{ value: 'score', label: '用例分数' }, { value: 'monitor', label: '监控均值' }]} />
                    </Col>
                    {term.source === 'monitor' && (
                      <Col span={8}>
                        <Select size="small" style={{ width: '100%' }} value={term.monitorKey}
                          placeholder="选择监控项"
                          onChange={(v) => {
                            const cmd = monitorCommands.find((c) => c.id === v);
                            setTerms((prev) => prev.map((t, i) => (
                              i === idx ? { ...t, monitorKey: v, key: v, label: cmd?.name || v } : t
                            )));
                          }}
                          options={monitorCommands.filter((c) => c.enabled).map((c) => ({ value: c.id, label: c.name || c.id }))} />
                      </Col>
                    )}
                    <Col span={term.source === 'monitor' ? 5 : 13}>
                      <Select size="small" style={{ width: '100%' }} value={term.direction}
                        onChange={(v) => setTerms((prev) => prev.map((t, i) => (i === idx ? { ...t, direction: v } : t)))}
                        options={[{ value: 'max', label: '越大越好' }, { value: 'min', label: '越小越好' }]} />
                    </Col>
                    <Col span={4} style={{ textAlign: 'right' }}>
                      <Button type="link" danger size="small" icon={<MinusCircleOutlined />}
                        onClick={() => setTerms((prev) => prev.filter((_, i) => i !== idx))} />
                    </Col>
                  </Row>
                  {term.source === 'score' && (
                    <Input size="small" style={{ marginTop: 6 }} value={term.label} placeholder="目标显示名"
                      onChange={(e) => setTerms((prev) => prev.map((t, i) => (i === idx ? { ...t, label: e.target.value } : t)))} />
                  )}
                </div>
              ))}
            </Card>

            <Card size="small" title={<><AimOutlined /> 迭代参数与调整命令</>} style={{ marginBottom: 12 }}
                extra={<Button size="small" type="link" disabled={!!activeJob && activeJob.status === 'running'}
                  onClick={() => {
                    const pair = makeParamPair(0);
                    setIterationParams([pair.param]); setAdjustmentCommands([pair.cmd]);
                    setDefaults({ [pair.param.id]: defaultOf(pair.param) }); setSelectedConfigId(null);
                  }}>恢复默认</Button>}>
                <div style={{ marginBottom: 8 }}>
                  <ConfigTemplateSelect configType="iteration" value={selectedConfigId} onChange={applyTemplate}
                    enableMerge onMerge={handleMergeConfigs} placeholder="选择迭代参数模板" />
                </div>
                {iterationParams.map((param, index) => {
                  const cmd = cmdOf(param.id);
                  return (
                    <div key={param.id} style={{ border: '1px solid #d9d9d9', borderRadius: 6, padding: 12, marginBottom: 12, background: '#fff' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                        <span style={{ fontWeight: 'bold', fontSize: 13, color: '#1890ff' }}>参数 {index + 1}{param.name ? `: ${param.name}` : ''}</span>
                        <Space>
                          <Button type="link" size="small" icon={<ArrowUpOutlined />} onClick={() => moveParam(param.id, 'up')} disabled={index === 0}>上移</Button>
                          <Button type="link" size="small" icon={<ArrowDownOutlined />} onClick={() => moveParam(param.id, 'down')} disabled={index === iterationParams.length - 1}>下移</Button>
                          <Button type="link" danger size="small" icon={<MinusCircleOutlined />} onClick={() => removeParam(param.id)}>删除</Button>
                        </Space>
                      </div>
                      <Form layout="vertical" size="small">
                        <Form.Item style={{ marginBottom: 6 }} label={<span style={{ fontSize: 12 }}>参数名称</span>}>
                          <Input size="small" placeholder="如：频率、核数" value={param.name}
                            onChange={(e) => updateParam(param.id, { name: e.target.value })} />
                        </Form.Item>
                        <Form.Item style={{ marginBottom: 6 }}>
                          <Radio.Group size="small" value={param.mode} onChange={(e) => updateParam(param.id, { mode: e.target.value })}>
                            <Radio value="range">范围模式</Radio>
                            <Radio value="custom">自定义列表</Radio>
                          </Radio.Group>
                        </Form.Item>
                        <Form.Item style={{ marginBottom: 6 }}
                          tooltip="默认按有序处理（档位有大小关系，内部归一化到 [0,1] 后用 Matérn 5/2 建模）。勾选后视为无序离散（开关/模式选择，档位无大小关系）。">
                          <Checkbox checked={param.kind === 'categorical'}
                            onChange={(e) => updateParam(param.id, { kind: e.target.checked ? 'categorical' : 'ordinal' })}>
                            无序离散（多档无大小关系，如开关/模式选择）
                          </Checkbox>
                          {param.kind === 'categorical' && (
                            <div style={{ marginTop: 6 }}>
                              <Radio.Group size="small"
                                value={param.splitBits ? 'split' : 'single'}
                                onChange={(e) => updateParam(param.id, { splitBits: e.target.value === 'split' })}>
                                <Radio value="single">不拆（整列作为一个类别维度）</Radio>
                                <Radio value="split" disabled>拆成单 bit 搜索（暂不可用）</Radio>
                              </Radio.Group>
                              <div style={{ fontSize: 11, color: '#888', marginTop: 2 }}>
                                {param.splitBits
                                  ? '按位拆分暂不可用：当前实现是按「档位索引」拆二进制位，并非按寄存器真实位域拆分，'
                                    + '档位数非 2 的幂时与物理位不对应，请改用「不拆」。'
                                  : '不拆：用相等核建模，适合 00/01/10/11 这类整体枚举，避免虚假的按位共性。'}
                              </div>
                            </div>
                          )}
                        </Form.Item>
                        {param.mode === 'range' ? (
                          <Row gutter={8}>
                            <Col span={8}><Form.Item style={{ marginBottom: 6 }} label={<span style={{ fontSize: 12 }}>起始</span>}>
                              <InputNumber size="small" style={{ width: '100%' }} value={param.start} onChange={(v) => updateParam(param.id, { start: v || 0 })} />
                            </Form.Item></Col>
                            <Col span={8}><Form.Item style={{ marginBottom: 6 }} label={<span style={{ fontSize: 12 }}>终止</span>}>
                              <InputNumber size="small" style={{ width: '100%' }} value={param.end} onChange={(v) => updateParam(param.id, { end: v || 0 })} />
                            </Form.Item></Col>
                            <Col span={8}><Form.Item style={{ marginBottom: 6 }} label={<span style={{ fontSize: 12 }}>步长</span>}>
                              <InputNumber size="small" style={{ width: '100%' }} min={0.0001} value={param.step} onChange={(v) => updateParam(param.id, { step: v || 1 })} />
                            </Form.Item></Col>
                          </Row>
                        ) : (
                          <div>
                            {(param.values || []).map((val, valIdx) => (
                              <Row gutter={8} key={valIdx} style={{ marginBottom: 6 }}>
                                <Col span={20}><Input size="small" placeholder={`值 ${valIdx + 1}`} value={val}
                                  onChange={(e) => { const nv = [...(param.values || [])]; nv[valIdx] = e.target.value; updateParam(param.id, { values: nv }); }} /></Col>
                                <Col span={4}><Button type="link" danger size="small" icon={<MinusCircleOutlined />}
                                  onClick={() => updateParam(param.id, { values: (param.values || []).filter((_, i) => i !== valIdx) })} /></Col>
                              </Row>
                            ))}
                            <Button type="dashed" size="small" block icon={<PlusOutlined />} style={{ marginTop: 4 }}
                              onClick={() => updateParam(param.id, { values: [...(param.values || []), ''] })}>添加值</Button>
                          </div>
                        )}
                        <Row gutter={8} style={{ marginTop: 6 }}>
                          <Col span={12}>
                            <Form.Item style={{ marginBottom: 0 }} label={<span style={{ fontSize: 12 }}>默认值</span>}>
                              <InputNumber size="small" style={{ width: '100%' }} value={defaults[param.id] ?? defaultOf(param)}
                                onChange={(v) => setDefaults((prev) => ({ ...prev, [param.id]: Number(v ?? 0) }))} />
                            </Form.Item>
                          </Col>
                        </Row>
                      </Form>
                      {cmd && (
                        <div style={{ marginTop: 8, padding: 10, borderRadius: 4, background: '#f6ffed', border: '1px solid #b7eb8f' }}>
                          <div style={{ fontWeight: 'bold', fontSize: 12, color: '#52c41a', marginBottom: 8 }}>调整命令</div>
                          <Row gutter={8}>
                            <Col span={10}><Input size="small" placeholder="命令名称" value={cmd.name} onChange={(e) => updateCmd(param.id, { name: e.target.value })} /></Col>
                            <Col span={6}><Select size="small" style={{ width: '100%' }} value={cmd.target} onChange={(v) => updateCmd(param.id, { target: v })}
                              options={[{ value: 'host', label: '目标主机' }, { value: 'bmc', label: 'BMC' }]} /></Col>
                            <Col span={8}><Input size="small" placeholder="参数占位符名" value={cmd.parameterName} onChange={(e) => updateCmd(param.id, { parameterName: e.target.value })} /></Col>
                          </Row>
                          <Input.TextArea size="small" style={{ marginTop: 6, fontFamily: 'monospace' }} autoSize={{ minRows: 2, maxRows: 4 }}
                            placeholder={`命令中用 {{${param.name}}} 引用当前参数值`} value={cmd.command} onChange={(e) => updateCmd(param.id, { command: e.target.value })} />
                        </div>
                      )}
                    </div>
                  );
                })}
                <Button type="dashed" size="small" block icon={<PlusOutlined />} onClick={addParam}>添加参数</Button>
              </Card>

            <MonitorConfigPanel tabId="optimize" globalBmcSessionId={globalBmcSessionId}
              commands={monitorCommands} onChange={setMonitorCommands} />

            <Card size="small" style={{ marginTop: 12 }}>
              <Space wrap>
                <Button type="primary" icon={<PlayCircleOutlined />} loading={submitting}
                  disabled={!!activeJob && ['running', 'queued', 'pending'].includes(activeJob.status)} onClick={handleStart}>
                  开始多目标寻优
                </Button>
                <Popconfirm title="确定中止当前寻优任务？" onConfirm={handleAbort}
                  disabled={!activeJob || !['running', 'queued', 'pending'].includes(activeJob.status)}>
                  <Button danger icon={<StopOutlined />} disabled={!activeJob || !['running', 'queued', 'pending'].includes(activeJob.status)}>中止</Button>
                </Popconfirm>
              </Space>
            </Card>
          </Col>

          {/* 右：可视化 */}
          <Col span={15} style={{ paddingRight: 0 }}>
            <Card size="small" style={{ marginBottom: 12 }}>
              <Row gutter={16} align="middle">
                <Col span={6}>
                  <Statistic title="迭代进度" value={iteration} suffix={`/ ${maxIterations}`} />
                  <div style={{ height: 6, background: '#f0f0f0', borderRadius: 3, marginTop: 6 }}>
                    <div style={{ width: `${progress}%`, height: '100%', background: '#1677ff', borderRadius: 3 }} />
                  </div>
                </Col>
                <Col span={6}><Statistic title="已评估轮次" value={samples.length} /></Col>
                <Col span={6}><Statistic title="帕累托前沿" value={front.length} prefix={<ApartmentOutlined />} valueStyle={{ color: '#722ed1' }} /></Col>
                <Col span={6} style={{ textAlign: 'right' }}>
                  <Tag color={activeJob ? ({ queued: 'processing', running: 'processing', completed: 'success', aborted: 'default', error: 'error', pending: 'default' } as Record<string, string>)[activeJob.status] ?? 'default' : 'default'}>
                    {activeJob ? ({ queued: '排队中', running: '寻优中', completed: '已完成', aborted: '已中止', error: '失败', pending: '待启动' } as Record<string, string>)[activeJob.status] ?? activeJob.status : '未启动'}
                  </Tag>
                  {activeJob?.progress.currentLabel && (
                    <div style={{ marginTop: 6 }}><Text type="secondary" style={{ fontSize: 12 }}>{activeJob.progress.currentLabel}</Text></div>
                  )}
                </Col>
              </Row>
            </Card>

            <Card size="small" title={<><ApartmentOutlined /> 帕累托前沿</>} style={{ marginBottom: 12 }}
              extra={<Text type="secondary" style={{ fontSize: 12 }}>紫=非支配解 · 灰=普通样本</Text>}>
              {paretoOption
                ? <ReactECharts option={paretoOption} style={{ height: 340 }} notMerge />
                : <Empty description="启动后展示帕累托前沿（≥2 个目标）" image={Empty.PRESENTED_IMAGE_SIMPLE} style={{ padding: 60 }} />}
            </Card>

            <Card size="small" title={<><ThunderboltOutlined /> 超体积收敛</>} style={{ marginBottom: 12 }}>
              {hvOption
                ? <ReactECharts option={hvOption} style={{ height: 260 }} notMerge />
                : <Empty description="启动后展示超体积增长" image={Empty.PRESENTED_IMAGE_SIMPLE} style={{ padding: 60 }} />}
            </Card>

            <Card size="small" title={<><AimOutlined /> 非支配解（帕累托前沿）</>}>
              <Table<ParetoPoint> size="small" columns={frontColumns} dataSource={front}
                rowKey="iteration" pagination={false} scroll={{ y: 260 }} locale={{ emptyText: '暂无帕累托解，启动寻优后展示' }} />
            </Card>
          </Col>
        </Row>
      </div>

      <BMCConfigPanel open={isBmcPanelOpen} onClose={() => setIsBmcPanelOpen(false)} />
    </div>
  );
};

export default MultiObjectivePanel;
