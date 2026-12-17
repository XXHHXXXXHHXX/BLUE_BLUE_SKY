'use client';

/** 因子挖掘（真实执行）
 *
 * 复用用例测试 / 贝叶斯寻优的同一套能力：SSH 会话、用例包库、迭代参数 + 调整命令、BMC 会话。
 * 参数配置与用例测试页的迭代参数完全一致：每个参数一条调整命令，范围模式或自定义列表。
 * 流程：DoE 采样 → 主效应筛选 → 交互效应发现，三阶段结果由服务端任务完成后回写。
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Card,
  Form,
  Select,
  InputNumber,
  Button,
  Tag,
  Space,
  Progress,
  Statistic,
  Row,
  Col,
  Table,
  Alert,
  Typography,
  Input,
  Radio,
  Popconfirm,
  message,
  Empty,
} from 'antd';
import {
  PlayCircleOutlined,
  StopOutlined,
  ReloadOutlined,
  ExperimentOutlined,
  AimOutlined,
  RiseOutlined,
  InfoCircleOutlined,
  PlusOutlined,
  MinusCircleOutlined,
  ArrowUpOutlined,
  ArrowDownOutlined,
  SafetyOutlined,
  DeploymentUnitOutlined,
} from '@ant-design/icons';
import ReactECharts from 'echarts-for-react';
import type { ColumnsType } from 'antd/es/table';
import { useTestPackageStore } from '../../stores/testPackageStore';
import RequiredEnvVarsField, { firstMissingRequiredEnv, requiredEnvEntries } from '../test/RequiredEnvVarsField';
import { useTestJobStore, type Job, type FactorMiningJobConfig } from '../../stores/testJobStore';
import { useBMCSessionStore } from '../../stores/bmcSessionStore';
import type { IterationParameter, AdjustmentCommand } from '../../stores/testStore';
import type { SavedTestConfig } from '../../stores/testIterationConfigStore';
import { mergeIterationConfigs, describeMerge } from '../../utils/configTemplateMerge';
import { getClientId } from '../../utils/clientId';
import SSHConfigForm, { type SSHConfigValue } from './SSHConfigForm';
import ConfigTemplateSelect from '../test/ConfigTemplateSelect';
import BMCConfigPanel from '../monitor/BMCConfigPanel';
import { DOE_OPTIONS, DEFAULT_FACTOR_MINING_CONFIG, type DoeKind } from '../../utils/factorMining';

const { Text } = Typography;

let idSeq = 0;
function makeId(prefix: string): string {
  idSeq += 1;
  return `${prefix}-${Date.now().toString(36)}-${idSeq}`;
}

/** 生成一对「迭代参数 + 调整命令」 */
function makeParamPair(index: number): { param: IterationParameter; cmd: AdjustmentCommand } {
  const name = `参数${index + 1}`;
  const param: IterationParameter = {
    id: makeId('param'),
    name,
    mode: 'range',
    start: 0,
    end: 100,
    step: 1,
    values: [],
  };
  const cmd: AdjustmentCommand = {
    id: makeId('adj'),
    name: `调整命令${index + 1}`,
    target: 'host',
    sessionId: null,
    parameterName: name,
    paramId: param.id,
    command: `echo "${name}={{${name}}}"`,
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

/** 单个参数可取值的个数（范围模式按步长算，自定义列表按候选数算） */
function valueCountOf(param: IterationParameter): number {
  if (param.mode === 'custom') return candidatesOf(param).length;
  if (!(param.step > 0) || !(param.end >= param.start)) return 0;
  return Math.floor((param.end - param.start) / param.step + 1e-9) + 1;
}

const FactorMiningPanel: React.FC = () => {
  const [ssh, setSsh] = useState<SSHConfigValue>({ host: '', port: 22, username: '', password: '' });
  const [sshError, setSshError] = useState<string | null>(null);

  const { packages, fetchPackages } = useTestPackageStore();
  const { startJob, abortJob } = useTestJobStore();
  const { sessions: bmcSessions, loadSessions: loadBmcSessions } = useBMCSessionStore();
  const [packageId, setPackageId] = useState<string | null>(null);
  // 用例包声明的必填环境变量值
  const [requiredEnvValues, setRequiredEnvValues] = useState<Record<string, string>>({});

  const initialPair = useMemo(() => makeParamPair(0), []);
  const [params, setParams] = useState<IterationParameter[]>([initialPair.param]);
  const [adjustmentCommands, setAdjustmentCommands] = useState<AdjustmentCommand[]>([initialPair.cmd]);
  const [defaults, setDefaults] = useState<Record<string, number>>({ [initialPair.param.id]: defaultOf(initialPair.param) });
  const [selectedConfigId, setSelectedConfigId] = useState<string | null>(null);
  const [globalBmcSessionId, setGlobalBmcSessionId] = useState<string | null>(null);
  const [isBmcPanelOpen, setIsBmcPanelOpen] = useState(false);

  const [cfg, setCfg] = useState({ ...DEFAULT_FACTOR_MINING_CONFIG });
  const [activeJob, setActiveJob] = useState<Job | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const pollTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => { fetchPackages(); }, [fetchPackages]);
  useEffect(() => { void loadBmcSessions(); }, [loadBmcSessions]);

  const cmdOf = (paramId: string): AdjustmentCommand | undefined =>
    adjustmentCommands.find((c) => c.paramId === paramId);

  const updateParam = (paramId: string, patch: Partial<IterationParameter>) => {
    setParams((prev) => prev.map((p) => (p.id === paramId ? { ...p, ...patch } : p)));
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
    const pair = makeParamPair(params.length);
    setParams((prev) => [...prev, pair.param]);
    setAdjustmentCommands((prev) => [...prev, pair.cmd]);
    setDefaults((prev) => ({ ...prev, [pair.param.id]: defaultOf(pair.param) }));
  };

  const removeParam = (paramId: string) => {
    setParams((prev) => prev.filter((p) => p.id !== paramId));
    setAdjustmentCommands((prev) => prev.filter((c) => c.paramId !== paramId));
    setDefaults((prev) => { const next = { ...prev }; delete next[paramId]; return next; });
  };

  const moveParam = (paramId: string, dir: 'up' | 'down') => {
    setParams((prev) => {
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
    const nextParams = (config.iterationParams || []).map((p) => ({
      ...p,
      id: makeId('param'),
      mode: p.mode || 'range',
      values: p.values || [],
    }));
    const idMap = new Map<string, string>();
    (config.iterationParams || []).forEach((p, i) => { if (p.id) idMap.set(p.id, nextParams[i].id); });
    const cmds = (config.adjustmentCommands || []).map((c, i) => ({
      ...c,
      id: makeId('adj'),
      paramId: (c.paramId && idMap.get(c.paramId)) || nextParams[i]?.id || '',
      parameterName: c.parameterName || nextParams[i]?.name || '',
    }));
    setParams(nextParams);
    setAdjustmentCommands(cmds);
    setDefaults(Object.fromEntries(nextParams.map((p) => [p.id, defaultOf(p)])));
    if (config.globalBmcSessionId !== undefined) setGlobalBmcSessionId(config.globalBmcSessionId ?? null);
    message.success(`已加载模板「${config.name}」`);
  };

  const handleMergeConfigs = (configs: SavedTestConfig[]) => {
    const merged = mergeIterationConfigs(configs);
    const nextParams = merged.value.iterationParams;
    setParams(nextParams);
    setAdjustmentCommands(merged.value.adjustmentCommands);
    setDefaults(Object.fromEntries(nextParams.map((p) => [p.id, defaultOf(p)])));
    if (merged.value.globalBmcSessionId !== undefined) setGlobalBmcSessionId(merged.value.globalBmcSessionId ?? null);
    setSelectedConfigId(null);
    message.success(describeMerge(merged, 'iteration'));
  };

  /** 参数空间 → 算法规格（范围模式取 min/max/step，自定义列表取候选值） */
  const buildParams = (): FactorMiningJobConfig['params'] => params.map((p) => {
    const def = defaults[p.id] ?? defaultOf(p);
    if (p.mode === 'custom') {
      const candidates = candidatesOf(p);
      const lo = candidates.length > 0 ? Math.min(...candidates) : 0;
      const hi = candidates.length > 0 ? Math.max(...candidates) : 0;
      return {
        key: p.id,
        label: p.name,
        group: 'hardware' as const,
        min: lo,
        max: hi,
        step: 1,
        default: def,
        candidates,
      };
    }
    return {
      key: p.id,
      label: p.name,
      group: 'hardware' as const,
      min: p.start,
      max: p.end,
      step: p.step,
      default: def,
    };
  });

  const builtParams = useMemo(buildParams, [params, defaults]);

  /** 由已配置的迭代参数推导上限：
   * - 最大迭代次数 = 各参数可取值的组合总数（实验点不能超过它，否则必然重复）
   * - 最大参数量 = 已配置参数个数（主效应保留数 / 交互候选池不能超过它）
   */
  const limits = useMemo(() => {
    let maxIterations = params.length > 0 ? 1 : 0;
    for (const p of params) {
      const count = valueCountOf(p);
      if (count <= 0) { maxIterations = 0; break; }
      maxIterations = Math.min(1e9, maxIterations * count);
    }
    return { paramCount: params.length, maxIterations };
  }, [params]);

  // 交互对数上限 = 候选池内两两组合数 C(pool, 2)，候选池本身又受参数总量限制
  const effectivePool = Math.min(cfg.interactionPoolSize, Math.max(2, limits.paramCount));
  const pairsMax = Math.max(1, Math.floor((effectivePool * (effectivePool - 1)) / 2));

  // 参数变化导致上限缩小时，自动把超限配置收敛到上限内
  useEffect(() => {
    setCfg((c) => {
      const patch: Partial<typeof c> = {};
      if (limits.maxIterations > 0 && c.samples > limits.maxIterations) patch.samples = limits.maxIterations;
      if (limits.paramCount > 0 && c.shortlistSize > limits.paramCount) patch.shortlistSize = limits.paramCount;
      const poolCap = Math.max(2, limits.paramCount);
      if (limits.paramCount > 0 && c.interactionPoolSize > poolCap) patch.interactionPoolSize = poolCap;
      return Object.keys(patch).length > 0 ? { ...c, ...patch } : c;
    });
  }, [limits.maxIterations, limits.paramCount]);

  useEffect(() => {
    setCfg((c) => (c.interactionPairs > pairsMax ? { ...c, interactionPairs: pairsMax } : c));
  }, [pairsMax]);

  const stopPoll = () => {
    if (pollTimer.current) { clearInterval(pollTimer.current); pollTimer.current = null; }
  };

  const pollJob = async (jobId: string) => {
    try {
      const res = await fetch(`/api/test/jobs/${jobId}?includeLogs=false&includeDataPoints=false`);
      const data = await res.json();
      if (data.success && data.job) {
        setActiveJob(data.job);
        if (['completed', 'aborted', 'error'].includes(data.job.status)) stopPoll();
      }
    } catch { /* 忽略单次轮询失败 */ }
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

  useEffect(() => () => { stopPoll(); }, []);

  const handleTestConnection = async (v: SSHConfigValue): Promise<boolean> => {
    try {
      const res = await fetch('/api/test/ssh-connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(v),
      });
      const data = await res.json();
      if (!data.success) setSshError(data.message || '连接失败');
      else setSshError(null);
      return !!data.success;
    } catch (e) {
      setSshError(e instanceof Error ? e.message : '连接失败');
      return false;
    }
  };

  const running = activeJob?.status === 'running' || activeJob?.status === 'queued' || activeJob?.status === 'pending';

  const validate = (): string | null => {
    if (!ssh.host || !ssh.username || !ssh.password) return '请填写完整的目标主机连接信息';
    if (!packageId) return '请选择用例包';
    const missingEnv = firstMissingRequiredEnv(packageId, packages, requiredEnvValues);
    if (missingEnv) return `用例包要求填写环境变量 "${missingEnv}"`;
    if (params.length === 0) return '请至少配置一个参数';
    for (const p of params) {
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
    if (!(cfg.samples > 0)) return '实验点数量必须大于 0';
    if (limits.maxIterations > 0 && cfg.samples > limits.maxIterations) {
      return `实验点数量不能超过参数组合总数 ${limits.maxIterations}`;
    }
    if (limits.paramCount > 0 && cfg.shortlistSize > limits.paramCount) {
      return `主效应保留数不能超过参数数量 ${limits.paramCount}`;
    }
    if (limits.paramCount > 0 && cfg.interactionPoolSize > Math.max(2, limits.paramCount)) {
      return `交互候选池上限不能超过参数数量 ${limits.paramCount}`;
    }
    if (cfg.interactionPairs > pairsMax) {
      return `交互保留对数不能超过候选池两两组合数 ${pairsMax}`;
    }
    return null;
  };

  const handleStart = async () => {
    const err = validate();
    if (err) { message.error(err); return; }
    setSubmitting(true);
    try {
      const globalBmcSession = globalBmcSessionId
        ? bmcSessions.find((s) => s.id === globalBmcSessionId)
        : null;

      const factorMining: FactorMiningJobConfig = {
        design: cfg.design,
        samples: cfg.samples,
        shortlistSize: cfg.shortlistSize,
        interactionPairs: cfg.interactionPairs,
        interactionPoolSize: cfg.interactionPoolSize,
        seed: cfg.seed,
        surrogate: cfg.surrogate,
        params: builtParams,
        onInvalid: 'skip',
      };

      const job = await startJob({
        name: `因子挖掘 - ${ssh.host} - ${new Date().toLocaleTimeString()}`,
        tabId: 'optimize',
        clientId: getClientId(),
        config: {
          host: ssh.host,
          port: ssh.port,
          username: ssh.username,
          password: ssh.password,
          iterationParams: [],
          adjustmentCommands: adjustmentCommands.map((c) => ({
            id: c.id,
            name: c.name,
            target: c.target,
            sessionId: c.sessionId ?? undefined,
            command: c.command,
            parameterName: c.parameterName,
            ...(c.target === 'bmc' && globalBmcSession
              ? {
                  bmcConfig: {
                    host: globalBmcSession.ip,
                    port: globalBmcSession.port || 22,
                    username: globalBmcSession.username,
                    password: globalBmcSession.password,
                  },
                }
              : {}),
          })),
          packageLibraryId: packageId || undefined,
          globalBmcSessionId,
          envVars: requiredEnvEntries(packageId, packages, requiredEnvValues),
          kind: 'factor-mining',
          factorMining,
        },
      });
      if (job) {
        setActiveJob(job);
        startPoll(job.id);
        message.success('因子挖掘任务已创建');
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

  const result = activeJob?.factorMiningResult;
  const progress = activeJob && activeJob.progress.totalIterations > 0
    ? Math.round((activeJob.progress.currentIteration / activeJob.progress.totalIterations) * 100)
    : 0;

  const mainEffectOption = useMemo(() => {
    const items = (result?.mainEffects ?? []).slice(0, 12).slice().reverse();
    return {
      grid: { top: 16, right: 30, bottom: 16, left: 150 },
      tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' }, valueFormatter: (v: number) => `${(v * 100).toFixed(1)}%` },
      xAxis: { type: 'value', axisLabel: { formatter: (v: number) => `${Math.round(v * 100)}%` }, splitLine: { lineStyle: { type: 'dashed' } } },
      yAxis: { type: 'category', data: items.map((i) => i.label), axisLabel: { fontSize: 10 } },
      series: [{ type: 'bar', data: items.map((i) => i.importance), itemStyle: { color: '#1677ff', borderRadius: [0, 4, 4, 0] }, barMaxWidth: 16 }],
    };
  }, [result]);

  const interactionColumns: ColumnsType<{ a: string; b: string; labelA: string; labelB: string; strength: number; conditionalDelta: number }> = [
    { title: '交互参数对', key: 'pair', render: (_, r) => <Text strong>{r.labelA} × {r.labelB}</Text> },
    { title: '交互解释力', dataIndex: 'strength', width: 120, align: 'right', render: (v: number) => `${(v * 100).toFixed(1)}%` },
    { title: '条件重要性', dataIndex: 'conditionalDelta', width: 110, align: 'right', render: (v: number) => v.toFixed(3) },
  ];

  const sampleColumns: ColumnsType<{ iteration: number; score: number; label: string }> = [
    { title: '#', dataIndex: 'iteration', width: 52, align: 'right' },
    { title: '参数组合', dataIndex: 'label', ellipsis: true },
    { title: '分数', dataIndex: 'score', width: 100, align: 'right', render: (v: number) => v.toFixed(1) },
  ];

  const samples = useMemo(
    () => (activeJob?.results ?? []).filter((r) => r.status === 'success').map((r) => ({
      iteration: r.iteration,
      score: r.score,
      label: r.iterationLabel || '',
    })),
    [activeJob?.results],
  );

  const selectedBmcSession = bmcSessions.find((s) => s.id === globalBmcSessionId);

  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column', background: '#f5f5f5' }}>
      <div style={{ flex: 1, padding: 12, overflow: 'auto' }}>
        <Alert
          type="info"
          showIcon
          icon={<InfoCircleOutlined />}
          style={{ marginBottom: 12 }}
          message="因子挖掘分三个阶段：① 实验设计采样（铺开参数组合并逐个评分）→ ② 主效应筛选（找出单独就能影响分数的参数）→ ③ 交互效应发现（找出组合起来才起作用的参数对）。每轮通过 SSH 下发参数并执行用例包 run.sh 评分，同主机任务自动排队。"
        />

        <Row gutter={12} style={{ margin: 0 }}>
          <Col span={9} style={{ paddingLeft: 0 }}>
            <div style={{ marginBottom: 12 }}>
              <SSHConfigForm
                value={ssh}
                onChange={setSsh}
                onTestConnection={handleTestConnection}
                errorMessage={sshError}
                disabled={!!running}
              />
            </div>

            <Card
              size="small"
              style={{ marginBottom: 12 }}
              title={<><SafetyOutlined /> BMC 连接配置</>}
              extra={
                <Space>
                  {selectedBmcSession ? <Tag color="success">已选择：{selectedBmcSession.name}</Tag> : <Tag>未选择会话</Tag>}
                  <Button size="small" type="primary" ghost icon={<SafetyOutlined />} onClick={() => setIsBmcPanelOpen(true)}>BMC会话管理</Button>
                </Space>
              }
            >
              <Select
                size="small"
                style={{ width: '100%' }}
                placeholder={bmcSessions.length > 0 ? '选择 BMC 会话' : '暂无 BMC 会话'}
                value={globalBmcSessionId || undefined}
                onChange={(v) => setGlobalBmcSessionId(v || null)}
                disabled={!!running || bmcSessions.length === 0}
                allowClear
                options={bmcSessions.map((s) => ({ value: s.id, label: `${s.name}（${s.ip}:${s.port || 22}）` }))}
              />
            </Card>

            {/* ========== 阶段一：实验设计（DoE）采样 ========== */}
            <Card
              size="small"
              style={{ marginBottom: 12 }}
              title={<><Tag color="blue">阶段一</Tag> 实验设计（DoE）采样</>}
            >
              <div style={{ color: '#666', fontSize: 12, marginBottom: 10 }}>
                按实验设计铺开一批「参数组合」，每个组合下发参数并跑一次 run.sh 得到分数。
                这一步只负责把参数空间采样得尽量均匀，为后面两个阶段提供数据。
              </div>
              <Form layout="vertical" size="small">
                <Form.Item
                  label="用例包"
                  required
                  tooltip="每次实验都会执行这个用例包的 run.sh，由它返回分数（score）。分数就是后续筛选因子时判断「有没有用」的唯一依据。"
                >
                  <Select
                    placeholder="选择用于评估的用例包"
                    value={packageId}
                    onChange={(v) => { setPackageId(v); setRequiredEnvValues({}); }}
                    disabled={!!running}
                    options={packages.map((p) => ({ value: p.id, label: `${p.name}（${p.filename}）` }))}
                  />
                  <RequiredEnvVarsField packageId={packageId} packages={packages}
                    values={requiredEnvValues} onChange={setRequiredEnvValues} disabled={!!running} />
                </Form.Item>
                <Form.Item
                  label="采样设计"
                  tooltip={
                    <div style={{ fontSize: 12, lineHeight: 1.7 }}>
                      <div>决定实验点如何在参数空间里铺开：</div>
                      <div><b>Sobol 序列</b>：低差异序列，高维也能均匀覆盖。适合参数较多、想一次采样就看清全局。</div>
                      <div><b>拉丁超立方 LHS</b>：每个参数都分层各取一点，样本少时覆盖最好。适合实验点预算有限。</div>
                      <div><b>Plackett-Burman</b>：两水平（最小/最大）正交设计，用极少的实验次数粗筛哪些参数有影响。只适合初筛，不适合精细建模。</div>
                      <div style={{ marginTop: 4 }}>举例：10 个参数想先粗筛，用 Plackett-Burman 约 12 次实验即可；要做精细化交互分析，用 Sobol 60~120 次。</div>
                    </div>
                  }
                >
                  <Select
                    value={cfg.design}
                    disabled={!!running}
                    onChange={(v: DoeKind) => setCfg((c) => ({ ...c, design: v }))}
                    options={DOE_OPTIONS.map((o) => ({
                      value: o.value,
                      label: (
                        <Space direction="vertical" size={0}>
                          <span>{o.label}</span>
                          <span style={{ color: '#999', fontSize: 11 }}>{o.description}</span>
                        </Space>
                      ),
                    }))}
                  />
                </Form.Item>
                <Row gutter={8}>
                  <Col span={12}>
                    <Form.Item
                      label="实验点数量"
                      tooltip={
                        <div style={{ fontSize: 12, lineHeight: 1.7 }}>
                          <div>本阶段实际要跑多少次实验（= 下发多少次参数 + 跑多少次 run.sh）。</div>
                          <div style={{ marginTop: 4 }}>上限是「参数组合总数」：把所有参数的可取值个数相乘。超过它实验点必然重复，没有意义。</div>
                          <div style={{ marginTop: 4 }}>举例：3 个参数各可取 11 / 5 / 2 个值 → 组合总数 110，实验点最多填 110。一般填 60~120 就够估计主效应。</div>
                          <div style={{ marginTop: 4 }}>数值越大估计越准，但耗时线性增加（每点都要走一遍 SSH 下发 + 用例执行）。</div>
                        </div>
                      }
                    >
                      <InputNumber
                        min={limits.maxIterations > 0 ? Math.min(4, limits.maxIterations) : 4}
                        max={limits.maxIterations > 0 ? limits.maxIterations : 2000}
                        value={cfg.samples}
                        disabled={!!running}
                        onChange={(v) => setCfg((c) => ({ ...c, samples: Number(v ?? 60) }))}
                        style={{ width: '100%' }}
                        status={limits.maxIterations > 0 && cfg.samples > limits.maxIterations ? 'error' : undefined}
                      />
                      <div style={{ color: '#999', fontSize: 11, marginTop: 2 }}>
                        上限 {limits.maxIterations > 0 ? limits.maxIterations : '—'}（参数组合总数）
                      </div>
                    </Form.Item>
                  </Col>
                  <Col span={12}>
                    <Form.Item
                      label="随机种子"
                      tooltip="控制 LHS / 分层随机等带随机性的采样方式如何打乱。同一个种子每次得到相同的实验点，便于复现；Sobol 是确定性的，不受种子影响。"
                    >
                      <InputNumber min={1} max={99999999} value={cfg.seed} disabled={!!running}
                        onChange={(v) => setCfg((c) => ({ ...c, seed: Number(v ?? 1) }))} style={{ width: '100%' }} />
                    </Form.Item>
                  </Col>
                </Row>
              </Form>
            </Card>

            {/* ========== 阶段二：主效应筛选 ========== */}
            <Card
              size="small"
              style={{ marginBottom: 12 }}
              title={<><Tag color="geekblue">阶段二</Tag> 主效应筛选</>}
            >
              <div style={{ color: '#666', fontSize: 12, marginBottom: 10 }}>
                用阶段一的数据，算出每个参数「单独变化」对分数的影响有多大，按影响从大到小排序。
                这一步回答的是：<b>哪个参数自己就能决定分数</b>。
              </div>
              <Form layout="vertical" size="small">
                <Row gutter={8}>
                  <Col span={12}>
                    <Form.Item
                      label="主效应保留数"
                      tooltip={
                        <div style={{ fontSize: 12, lineHeight: 1.7 }}>
                          <div>按主效应强度排序后，保留前 N 个参数进入后续分析（这个列表叫 shortlist）。</div>
                          <div style={{ marginTop: 4 }}>上限是已配置的参数数量。举例：配了 20 个参数，这里填 10，就只保留主效应最强的 10 个。</div>
                          <div style={{ marginTop: 4 }}>它同时是阶段三交互分析的优先候选池；填大一些能保证弱主效应参数不被过早淘汰。</div>
                        </div>
                      }
                    >
                      <InputNumber
                        min={1}
                        max={limits.paramCount > 0 ? limits.paramCount : 500}
                        value={cfg.shortlistSize}
                        disabled={!!running}
                        onChange={(v) => setCfg((c) => ({ ...c, shortlistSize: Number(v ?? 20) }))}
                        style={{ width: '100%' }}
                        status={limits.paramCount > 0 && cfg.shortlistSize > limits.paramCount ? 'error' : undefined}
                      />
                      <div style={{ color: '#999', fontSize: 11, marginTop: 2 }}>
                        上限 {limits.paramCount > 0 ? limits.paramCount : '—'}（参数数量）
                      </div>
                    </Form.Item>
                  </Col>
                  <Col span={12}>
                    <Form.Item
                      label="代理模型"
                      tooltip={
                        <div style={{ fontSize: 12, lineHeight: 1.7 }}>
                          <div>主效应排序本身不依赖模型（用相关比 η² / ω² 校正）。这个模型只用来给出每个参数的影响<b>方向</b>（SHAP：正=调大该参数分数上升，负=下降）。</div>
                          <div style={{ marginTop: 4 }}><b>随机森林</b>：默认，稳、抗噪，适合大多数场景。</div>
                          <div><b>极端随机树</b>：分裂更随机，参数多时更稳、更快。</div>
                          <div><b>梯度提升树</b>：拟合能力强，但实验点少时容易过拟合。</div>
                          <div><b>单棵决策树</b>：最快最可解释，但方差大，只适合粗看。</div>
                          <div style={{ marginTop: 4 }}>举例：实验点只有 30 个时选随机森林或极端随机树；实验点上百、追求精度可选梯度提升树。</div>
                        </div>
                      }
                    >
                      <Select
                        value={cfg.surrogate}
                        disabled={!!running}
                        onChange={(v: FactorMiningJobConfig['surrogate']) => setCfg((c) => ({ ...c, surrogate: v }))}
                        options={[
                          { value: 'rf', label: '随机森林' },
                          { value: 'et', label: '极端随机树' },
                          { value: 'gbdt', label: '梯度提升树' },
                          { value: 'tree', label: '单棵决策树' },
                        ]}
                      />
                    </Form.Item>
                  </Col>
                </Row>
              </Form>
            </Card>

            {/* ========== 阶段三：交互效应发现 ========== */}
            <Card
              size="small"
              style={{ marginBottom: 12 }}
              title={<><Tag color="purple">阶段三</Tag> 交互效应发现</>}
            >
              <div style={{ color: '#666', fontSize: 12, marginBottom: 10 }}>
                找出「单独看没用、组合起来才有用」的参数对（联动）。比如 A 单独调没影响、B 单独调也没影响，
                但 A 和 B 同时调分数才变——这就是交互。
              </div>
              <Form layout="vertical" size="small">
                <Form.Item
                  label="交互候选池上限"
                  tooltip={
                    <div style={{ fontSize: 12, lineHeight: 1.7 }}>
                      <div>参与两两组合的参数池大小。交互分析是 O(d²)：池子越大，要算的参数对越多，越慢。</div>
                      <div style={{ marginTop: 4 }}>池子构成：先放阶段二保留的 shortlist，不够则用「取值变化最大」的其余参数补齐，避免漏掉只有交互的参数。</div>
                      <div style={{ marginTop: 4 }}>上限是已配置的参数数量。举例：配了 200 个参数，池子设 40 → 只算 780 对；设 200 → 要算近 2 万对。</div>
                      <div style={{ marginTop: 4 }}>参数很多时建议 40~80；参数不多时可直接等于参数总数。</div>
                    </div>
                  }
                >
                  <InputNumber
                    min={2}
                    max={limits.paramCount > 0 ? Math.max(2, limits.paramCount) : 500}
                    value={cfg.interactionPoolSize}
                    disabled={!!running}
                    onChange={(v) => setCfg((c) => ({ ...c, interactionPoolSize: Number(v ?? 40) }))}
                    style={{ width: '100%' }}
                    status={limits.paramCount > 0 && cfg.interactionPoolSize > Math.max(2, limits.paramCount) ? 'error' : undefined}
                  />
                  <div style={{ color: '#999', fontSize: 11, marginTop: 2 }}>
                    上限 {limits.paramCount > 0 ? Math.max(2, limits.paramCount) : '—'}（参数数量）
                  </div>
                </Form.Item>
                <Form.Item
                  label="交互保留对数"
                  tooltip={
                    <div style={{ fontSize: 12, lineHeight: 1.7 }}>
                      <div>最终在结果里输出多少对交互参数（按交互强度排序取前 N 对）。</div>
                      <div style={{ marginTop: 4 }}>上限是候选池内两两组合的总对数 C(池大小, 2)。举例：池子 40 个参数 → 最多 780 对；池子 10 个 → 最多 45 对。</div>
                      <div style={{ marginTop: 4 }}>这个值只影响「展示多少」，不影响计算量（计算量由上面的候选池决定）。想看更多联动就调大。</div>
                    </div>
                  }
                >
                  <InputNumber
                    min={1}
                    max={pairsMax}
                    value={cfg.interactionPairs}
                    disabled={!!running}
                    onChange={(v) => setCfg((c) => ({ ...c, interactionPairs: Number(v ?? 10) }))}
                    style={{ width: '100%' }}
                    status={cfg.interactionPairs > pairsMax ? 'error' : undefined}
                  />
                  <div style={{ color: '#999', fontSize: 11, marginTop: 2 }}>
                    上限 {pairsMax}（C({effectivePool},2)）
                  </div>
                </Form.Item>
              </Form>
            </Card>

            <Card size="small" style={{ marginBottom: 12 }}>
              <Space wrap>
                <Button type="primary" icon={<PlayCircleOutlined />} loading={submitting} disabled={running} onClick={handleStart}>
                  开始挖掘
                </Button>
                <Popconfirm title="确定中止当前因子挖掘任务？" onConfirm={handleAbort} disabled={!running}>
                  <Button danger icon={<StopOutlined />} disabled={!running}>中止</Button>
                </Popconfirm>
              </Space>
            </Card>

            <Card
              size="small"
              title={<><AimOutlined /> 迭代参数与调整命令</>}
              extra={
                <Button size="small" type="link" icon={<ReloadOutlined />} disabled={!!running}
                  onClick={() => {
                    const pair = makeParamPair(0);
                    setParams([pair.param]);
                    setAdjustmentCommands([pair.cmd]);
                    setDefaults({ [pair.param.id]: defaultOf(pair.param) });
                    setSelectedConfigId(null);
                  }}>恢复默认</Button>
              }
            >
              <div style={{ marginBottom: 8 }}>
                <ConfigTemplateSelect
                  configType="iteration"
                  value={selectedConfigId}
                  onChange={applyTemplate}
                  enableMerge
                  onMerge={handleMergeConfigs}
                  disabled={!!running}
                  placeholder="选择迭代参数模板"
                />
                <div style={{ color: '#666', fontSize: 12, marginTop: 6 }}>
                  每个参数对应一条调整命令；实验时整组参数一起下发后执行 run.sh 评分。
                </div>
              </div>

              {params.map((param, index) => {
                const cmd = cmdOf(param.id);
                return (
                  <div key={param.id} style={{ border: '1px solid #d9d9d9', borderRadius: 6, padding: 12, marginBottom: 12, background: '#fff' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                      <span style={{ fontWeight: 'bold', fontSize: 13, color: '#1890ff' }}>
                        参数 {index + 1}{param.name ? `: ${param.name}` : ''}
                      </span>
                      <Space>
                        <Button type="link" size="small" icon={<ArrowUpOutlined />}
                          onClick={() => moveParam(param.id, 'up')} disabled={!!running || index === 0}>上移</Button>
                        <Button type="link" size="small" icon={<ArrowDownOutlined />}
                          onClick={() => moveParam(param.id, 'down')} disabled={!!running || index === params.length - 1}>下移</Button>
                        <Button type="link" danger size="small" icon={<MinusCircleOutlined />}
                          onClick={() => removeParam(param.id)} disabled={!!running}>删除</Button>
                      </Space>
                    </div>

                    <Form layout="vertical" size="small">
                      <Row gutter={8}>
                        <Col span={24}>
                          <Form.Item style={{ marginBottom: 6 }} label={<span style={{ fontSize: 12 }}>参数名称</span>}>
                            <Input size="small" placeholder="如：功耗、频率、电压" value={param.name}
                              onChange={(e) => updateParam(param.id, { name: e.target.value })} disabled={!!running} />
                          </Form.Item>
                        </Col>
                      </Row>
                      <Row gutter={8}>
                        <Col span={24}>
                          <Form.Item style={{ marginBottom: 6 }}>
                            <Radio.Group size="small" value={param.mode}
                              onChange={(e) => updateParam(param.id, { mode: e.target.value })} disabled={!!running}>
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
                              <InputNumber size="small" style={{ width: '100%' }} value={param.start}
                                onChange={(v) => updateParam(param.id, { start: v || 0 })} disabled={!!running} />
                            </Form.Item>
                          </Col>
                          <Col span={8}>
                            <Form.Item style={{ marginBottom: 6 }} label={<span style={{ fontSize: 12 }}>终止</span>}>
                              <InputNumber size="small" style={{ width: '100%' }} value={param.end}
                                onChange={(v) => updateParam(param.id, { end: v || 0 })} disabled={!!running} />
                            </Form.Item>
                          </Col>
                          <Col span={8}>
                            <Form.Item style={{ marginBottom: 6 }} label={<span style={{ fontSize: 12 }}>步长</span>}>
                              <InputNumber size="small" style={{ width: '100%' }} min={0.0001} value={param.step}
                                onChange={(v) => updateParam(param.id, { step: v || 1 })} disabled={!!running} />
                            </Form.Item>
                          </Col>
                        </Row>
                      ) : (
                        <div>
                          {(param.values || []).map((val, valIdx) => (
                            <Row gutter={8} key={valIdx} style={{ marginBottom: 6 }}>
                              <Col span={20}>
                                <Input size="small" placeholder={`值 ${valIdx + 1}`} value={val}
                                  onChange={(e) => {
                                    const newValues = [...(param.values || [])];
                                    newValues[valIdx] = e.target.value;
                                    updateParam(param.id, { values: newValues });
                                  }} disabled={!!running} />
                              </Col>
                              <Col span={4}>
                                <Button type="link" danger size="small" icon={<MinusCircleOutlined />}
                                  onClick={() => updateParam(param.id, { values: (param.values || []).filter((_, i) => i !== valIdx) })}
                                  disabled={!!running} />
                              </Col>
                            </Row>
                          ))}
                          <Button type="dashed" size="small" block icon={<PlusOutlined />}
                            onClick={() => updateParam(param.id, { values: [...(param.values || []), ''] })}
                            disabled={!!running} style={{ marginTop: 4 }}>添加值</Button>
                        </div>
                      )}
                      <Row gutter={8} style={{ marginTop: 6 }}>
                        <Col span={12}>
                          <Form.Item style={{ marginBottom: 0 }} label={<span style={{ fontSize: 12 }}>默认值</span>}>
                            <InputNumber size="small" style={{ width: '100%' }}
                              value={defaults[param.id] ?? defaultOf(param)}
                              onChange={(v) => setDefaults((prev) => ({ ...prev, [param.id]: Number(v ?? 0) }))}
                              disabled={!!running} />
                          </Form.Item>
                        </Col>
                      </Row>
                    </Form>

                    {cmd && (
                      <div style={{ marginTop: 8, padding: 10, borderRadius: 4, background: '#f6ffed', border: '1px solid #b7eb8f' }}>
                        <div style={{ fontWeight: 'bold', fontSize: 12, color: '#52c41a', marginBottom: 8 }}>调整命令</div>
                        <Form layout="vertical" size="small">
                          <Row gutter={8}>
                            <Col span={12}>
                              <Form.Item style={{ marginBottom: 4 }}>
                                <Input size="small" placeholder="命令名称" value={cmd.name}
                                  onChange={(e) => updateCmd(param.id, { name: e.target.value })} disabled={!!running} />
                              </Form.Item>
                            </Col>
                            <Col span={12}>
                              <Form.Item style={{ marginBottom: 4 }}>
                                <Select size="small" placeholder="执行目标" value={cmd.target}
                                  onChange={(value) => updateCmd(param.id, { target: value })} disabled={!!running}
                                  style={{ width: '100%' }}
                                  options={[{ value: 'host', label: '远程主机' }, { value: 'bmc', label: 'BMC' }]} />
                              </Form.Item>
                            </Col>
                          </Row>
                          <Form.Item style={{ marginBottom: 0 }}>
                            <Input.TextArea size="small" rows={2}
                              placeholder={`命令模板，使用 {{${param.name || '参数名'}}} 作为占位符`}
                              value={cmd.command}
                              onChange={(e) => updateCmd(param.id, { command: e.target.value })}
                              disabled={!!running} />
                          </Form.Item>
                        </Form>
                      </div>
                    )}
                  </div>
                );
              })}

              <Button type="dashed" size="small" block icon={<PlusOutlined />} onClick={addParam} disabled={!!running}>
                添加迭代参数（含调整命令）
              </Button>
              <div style={{ color: '#666', fontSize: 12, marginTop: 8, textAlign: 'center' }}>
                参数数量: <strong>{params.length}</strong>
                {limits.maxIterations > 0 && <> · 参数组合总数: <strong>{limits.maxIterations}</strong></>}
                {' '}· 实验点 <strong>{cfg.samples}</strong> 个
              </div>
            </Card>
          </Col>

          <Col span={15} style={{ paddingRight: 0 }}>
            <Card size="small" style={{ marginBottom: 12 }}>
              <Row gutter={16} align="middle">
                <Col span={7}>
                  <Statistic title="实验进度" value={activeJob?.progress.currentIteration ?? 0} suffix={`/ ${activeJob?.progress.totalIterations || cfg.samples}`} />
                  <Progress percent={progress} size="small" showInfo={false} />
                </Col>
                <Col span={6}>
                  <Statistic title="有效实验点" value={samples.length} />
                </Col>
                <Col span={11} style={{ textAlign: 'right' }}>
                  <Tag color={running ? 'processing' : activeJob?.status === 'completed' ? 'success' : 'default'}>
                    {activeJob ? ({ queued: '排队中', running: '挖掘中', completed: '已完成', aborted: '已中止', error: '失败', pending: '待启动' } as Record<string, string>)[activeJob.status] ?? activeJob.status : '未启动'}
                  </Tag>
                  {activeJob?.progress.currentLabel && (
                    <div style={{ marginTop: 6 }}><Text type="secondary" style={{ fontSize: 12 }}>{activeJob.progress.currentLabel}</Text></div>
                  )}
                </Col>
              </Row>
            </Card>

            <Card size="small" title={<><RiseOutlined /> 主效应排序</>} style={{ marginBottom: 12 }}
              extra={<Text type="secondary" style={{ fontSize: 12 }}>按相关比 η²（ω² 校正）归一化</Text>}>
              {result && result.mainEffects.length > 0
                ? <ReactECharts option={mainEffectOption} style={{ height: 300 }} notMerge />
                : <Empty description="任务完成后展示主效应排序" image={Empty.PRESENTED_IMAGE_SIMPLE} style={{ padding: 60 }} />}
            </Card>

            <Card size="small" title={<><DeploymentUnitOutlined /> 交互效应（联动参数对）</>} style={{ marginBottom: 12 }}
              extra={result ? <Tag color="blue">候选集：Top 主效应 + 显著交互</Tag> : undefined}>
              <Table
                size="small"
                columns={interactionColumns}
                dataSource={result?.interactions ?? []}
                rowKey={(r) => `${r.a}-${r.b}`}
                pagination={false}
                scroll={{ y: 260 }}
                locale={{ emptyText: '任务完成后展示显著交互参数对' }}
              />
            </Card>

            <Card size="small" title={<><ExperimentOutlined /> 实验采样记录</>}>
              <Table size="small" columns={sampleColumns} dataSource={samples.slice(-15).slice().reverse()}
                rowKey="iteration" pagination={false} scroll={{ y: 220 }} locale={{ emptyText: '暂无采样记录' }} />
            </Card>
          </Col>
        </Row>
      </div>

      <BMCConfigPanel open={isBmcPanelOpen} onClose={() => setIsBmcPanelOpen(false)} />
    </div>
  );
};

export default FactorMiningPanel;
