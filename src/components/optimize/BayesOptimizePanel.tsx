'use client';

/** 贝叶斯优化（真实执行 + 本地演示双模式）
 *
 * 真实模式：创建 kind=optimization 的后台任务，服务端逐轮「建议→下发→跑 run.sh→回填」，
 * 前端轮询任务进度。复用用例测试的 SSH 会话、用例包库、任务生命周期与主机排队。
 * 演示模式：本地运行同一套算法核心，用模拟目标函数展示收敛过程。
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Card,
  Form,
  Select,
  InputNumber,
  Slider,
  Button,
  Tag,
  Space,
  Progress,
  Statistic,
  Row,
  Col,
  Table,
  Alert,
  Divider,
  Typography,
  Tooltip,
  Segmented,
  Input,
  Popconfirm,
  message,
  Empty,
} from 'antd';
import {
  PlayCircleOutlined,
  StopOutlined,
  ReloadOutlined,
  ExperimentOutlined,
  ThunderboltOutlined,
  RiseOutlined,
  AimOutlined,
  InfoCircleOutlined,
  PlusOutlined,
  DeleteOutlined,
} from '@ant-design/icons';
import ReactECharts from 'echarts-for-react';
import type { ColumnsType } from 'antd/es/table';
import { useTestPackageStore } from '../../stores/testPackageStore';
import { useTestJobStore, type Job, type OptimizationJobConfig } from '../../stores/testJobStore';
import { getClientId } from '../../utils/clientId';
import SSHConfigForm, { type SSHConfigValue } from './SSHConfigForm';
import {
  DEFAULT_BAYES_CONFIG,
  type BayesConfig,
  type ConstraintSpec,
  type ParamSpec,
} from '../../utils/bayesCore';
import {
  HeboEngine,
  DEFAULT_PARAMS as DEMO_PARAMS,
  DEFAULT_CONSTRAINTS as DEMO_CONSTRAINTS,
  type EngineSnapshot,
} from './hebo/heboEngine';

const { Text } = Typography;

const acquisitionOptions = [
  { value: 'ei', label: 'EI 期望改进' },
  { value: 'pi', label: 'PI 改进概率' },
  { value: 'ucb', label: 'UCB 置信上界' },
];

/** 真实模式的默认参数空间（用户可增删改） */
const INITIAL_PARAMS: ParamSpec[] = [
  { key: 'p0', label: '参数1', group: 'hardware', min: 0, max: 100, step: 1, default: 50 },
  { key: 'p1', label: '参数2', group: 'hardware', min: 0, max: 100, step: 1, default: 50 },
];

interface ParamRow extends ParamSpec {
  rowId: string;
}

const toRows = (params: ParamSpec[]): ParamRow[] =>
  params.map((p, i) => ({ ...p, rowId: `r${i}-${p.key}` }));

const toParams = (rows: ParamRow[]): ParamSpec[] =>
  rows.map(({ rowId: _rowId, ...p }) => p);

const BayesOptimizePanel: React.FC = () => {
  const [mode, setMode] = useState<'real' | 'demo'>('real');

  // ===== 公共：SSH =====
  const [ssh, setSsh] = useState<SSHConfigValue>({ host: '', port: 22, username: '', password: '' });
  const [sshError, setSshError] = useState<string | null>(null);

  // ===== 真实模式状态 =====
  const { packages, fetchPackages } = useTestPackageStore();
  const { startJob, abortJob } = useTestJobStore();
  const [packageId, setPackageId] = useState<string | null>(null);
  const [params, setParams] = useState<ParamRow[]>(toRows(INITIAL_PARAMS));
  const [constraints] = useState<ConstraintSpec[]>([]);
  const [adjustCommands, setAdjustCommands] = useState<Array<{ id: string; name: string; command: string; target: 'host' | 'bmc' }>>([
    { id: 'adj-1', name: '下发参数', command: 'echo "p0={{p0}} p1={{p1}}"', target: 'host' },
  ]);
  const [bayesConfig, setBayesConfig] = useState<BayesConfig>({ ...DEFAULT_BAYES_CONFIG, maxIterations: 20, initSamples: 5 });
  const [activeJob, setActiveJob] = useState<Job | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const pollTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  // ===== 演示模式状态 =====
  const [demoSnapshot, setDemoSnapshot] = useState<EngineSnapshot | null>(null);
  const [demoRunning, setDemoRunning] = useState(false);
  const demoEngineRef = useRef<HeboEngine | null>(null);
  const demoTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => { fetchPackages(); }, [fetchPackages]);

  // ===== 真实模式：轮询任务 =====
  const stopPoll = () => {
    if (pollTimer.current) { clearInterval(pollTimer.current); pollTimer.current = null; }
  };

  const pollJob = async (jobId: string) => {
    try {
      const res = await fetch(`/api/test/jobs/${jobId}?includeLogs=false&includeDataPoints=false`);
      const data = await res.json();
      if (data.success && data.job) {
        setActiveJob(data.job);
        if (['completed', 'aborted', 'error'].includes(data.job.status)) {
          stopPoll();
        }
      }
    } catch { /* 忽略单次轮询失败 */ }
  };

  const startPoll = (jobId: string) => {
    stopPoll();
    pollJob(jobId);
    pollTimer.current = setInterval(() => pollJob(jobId), 2000);
  };

  useEffect(() => () => { stopPoll(); if (demoTimer.current) clearInterval(demoTimer.current); }, []);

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

  const validateReal = (): string | null => {
    if (!ssh.host || !ssh.username || !ssh.password) return '请填写完整的目标主机连接信息';
    if (!packageId) return '请选择用例包';
    const ps = toParams(params);
    if (ps.length === 0) return '请至少配置一个寻优参数';
    for (const p of ps) {
      if (!p.key.trim()) return '参数标识不能为空';
      if (!(p.max > p.min)) return `参数 [${p.label || p.key}] 的上界必须大于下界`;
      if (!(p.step > 0)) return `参数 [${p.label || p.key}] 的步长必须大于 0`;
    }
    if (adjustCommands.length === 0) return '请至少配置一条调整命令';
    if (adjustCommands.some((c) => !c.command.trim())) return '调整命令内容不能为空';
    if (!(bayesConfig.maxIterations > 0)) return '最大迭代轮数必须大于 0';
    return null;
  };

  const handleStartReal = async () => {
    const err = validateReal();
    if (err) { message.error(err); return; }
    setSubmitting(true);
    try {
      const optimization: OptimizationJobConfig = {
        algorithm: 'bayes',
        params: toParams(params),
        constraints,
        bayes: bayesConfig,
        onInvalid: 'skip',
      };
      const job = await startJob({
        name: `贝叶斯寻优 - ${ssh.host} - ${new Date().toLocaleTimeString()}`,
        tabId: 'optimize',
        clientId: getClientId(),
        config: {
          host: ssh.host,
          port: ssh.port,
          username: ssh.username,
          password: ssh.password,
          iterationParams: [],
          adjustmentCommands: adjustCommands.map((c) => ({
            id: c.id,
            name: c.name,
            target: c.target,
            command: c.command,
            parameterName: '',
          })),
          packageLibraryId: packageId || undefined,
          kind: 'optimization',
          optimization,
        },
      });
      if (job) {
        setActiveJob(job);
        startPoll(job.id);
        message.success('寻优任务已创建');
      }
    } catch (e) {
      message.error(e instanceof Error ? e.message : '创建任务失败');
    } finally {
      setSubmitting(false);
    }
  };

  const handleAbortReal = async () => {
    if (!activeJob) return;
    await abortJob(activeJob.id);
    message.info('已请求中止');
    pollJob(activeJob.id);
  };

  // ===== 演示模式 =====
  const resetDemo = () => {
    if (demoTimer.current) { clearInterval(demoTimer.current); demoTimer.current = null; }
    setDemoRunning(false);
    demoEngineRef.current = new HeboEngine(bayesConfig, DEMO_PARAMS, DEMO_CONSTRAINTS);
    setDemoSnapshot(demoEngineRef.current.getSnapshot());
  };

  useEffect(() => {
    if (mode === 'demo' && !demoEngineRef.current) resetDemo();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode]);

  useEffect(() => {
    if (!demoRunning) {
      if (demoTimer.current) { clearInterval(demoTimer.current); demoTimer.current = null; }
      return;
    }
    demoTimer.current = setInterval(() => {
      const engine = demoEngineRef.current;
      if (!engine) return;
      const rec = engine.step();
      const snap = engine.getSnapshot();
      setDemoSnapshot(snap);
      if (!rec || snap.finished) {
        if (demoTimer.current) clearInterval(demoTimer.current);
        demoTimer.current = null;
        setDemoRunning(false);
      }
    }, 260);
    return () => { if (demoTimer.current) clearInterval(demoTimer.current); };
  }, [demoRunning]);

  // ===== 统一视图数据 =====
  const realResults = activeJob?.results ?? [];
  const realSamples = useMemo(
    () => realResults.filter((r) => r.status === 'success').map((r) => ({
      iteration: r.iteration,
      values: Object.fromEntries(Object.entries(r.iterationValues || {}).map(([k, v]) => [k, Number(v)])),
      score: r.score,
      power: r.power,
      source: 'model' as const,
      repaired: [] as string[],
    })),
    [realResults],
  );

  const view = useMemo(() => {
    if (mode === 'demo') {
      return {
        samples: demoSnapshot?.samples ?? [],
        convergence: demoSnapshot?.convergence ?? [],
        best: demoSnapshot?.best,
        importance: demoSnapshot?.importance ?? [],
        iteration: demoSnapshot?.iteration ?? 0,
        maxIterations: bayesConfig.maxIterations,
        running: demoRunning,
        finished: !!demoSnapshot?.finished,
        params: DEMO_PARAMS,
      };
    }
    const opt = activeJob?.config.optimization;
    const ps = opt?.params ?? toParams(params);
    const total = opt?.bayes.maxIterations ?? bayesConfig.maxIterations;
    const conv: Array<{ iteration: number; best: number; mean: number; uncertainty: number }> = [];
    let best = -Infinity; let sum = 0;
    realSamples.forEach((s, i) => {
      best = Math.max(best, s.score); sum += s.score;
      conv.push({ iteration: s.iteration, best, mean: sum / (i + 1), uncertainty: 0 });
    });
    const bestSample = realSamples.reduce<(typeof realSamples)[number] | undefined>(
      (acc, s) => (!acc || s.score > acc.score ? s : acc), undefined,
    );
    // 参数重要性（相关系数）
    let importance: Array<{ key: string; label: string; importance: number }> = [];
    if (realSamples.length >= 3) {
      const scores = realSamples.map((s) => s.score);
      const meanY = scores.reduce((a, b) => a + b, 0) / scores.length;
      const varY = scores.reduce((a, b) => a + (b - meanY) ** 2, 0);
      const items = ps.map((p) => {
        const xs = realSamples.map((s) => s.values[p.key] ?? 0);
        const meanX = xs.reduce((a, b) => a + b, 0) / xs.length;
        const varX = xs.reduce((a, b) => a + (b - meanX) ** 2, 0);
        let cov = 0;
        for (let i = 0; i < xs.length; i += 1) cov += (xs[i] - meanX) * (scores[i] - meanY);
        const corr = varX > 0 && varY > 0 ? Math.abs(cov / Math.sqrt(varX * varY)) : 0;
        return { key: p.key, label: p.label, importance: corr };
      });
      const totalImp = items.reduce((a, b) => a + b.importance, 0) || 1;
      importance = items.map((it) => ({ ...it, importance: it.importance / totalImp }))
        .sort((a, b) => b.importance - a.importance);
    }
    return {
      samples: realSamples,
      convergence: conv,
      best: bestSample,
      importance,
      iteration: activeJob?.progress.currentIteration ?? realSamples.length,
      maxIterations: total,
      running: activeJob?.status === 'running' || activeJob?.status === 'queued' || activeJob?.status === 'pending',
      finished: activeJob?.status === 'completed',
      params: ps,
    };
  }, [mode, demoSnapshot, demoRunning, activeJob, realSamples, params, bayesConfig.maxIterations]);

  const best = view.best;
  const progress = view.maxIterations > 0 ? Math.round((view.iteration / view.maxIterations) * 100) : 0;

  const convergenceOption = useMemo(() => ({
    grid: { top: 42, right: 56, bottom: 34, left: 58 },
    tooltip: { trigger: 'axis', axisPointer: { type: 'cross' } },
    legend: { data: ['历史最优分数', '本轮平均分数'], top: 8, textStyle: { fontSize: 11 } },
    xAxis: { type: 'value', name: '迭代', nameTextStyle: { fontSize: 11 }, splitLine: { show: false } },
    yAxis: { type: 'value', name: '分数', nameTextStyle: { fontSize: 11 }, scale: true, splitLine: { lineStyle: { type: 'dashed' } } },
    series: [
      { name: '历史最优分数', type: 'line', smooth: true, symbol: 'none', data: view.convergence.map((p) => [p.iteration, p.best]), lineStyle: { width: 2.4, color: '#1677ff' }, areaStyle: { color: 'rgba(22,119,255,0.12)' } },
      { name: '本轮平均分数', type: 'line', smooth: true, symbol: 'none', data: view.convergence.map((p) => [p.iteration, p.mean]), lineStyle: { width: 1.4, color: '#52c41a', type: 'dashed' } },
    ],
  }), [view.convergence]);

  const importanceOption = useMemo(() => {
    const items = view.importance.slice(0, 8).slice().reverse();
    return {
      grid: { top: 16, right: 30, bottom: 16, left: 150 },
      tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' }, valueFormatter: (v: number) => `${(v * 100).toFixed(1)}%` },
      xAxis: { type: 'value', axisLabel: { formatter: (v: number) => `${Math.round(v * 100)}%` }, splitLine: { lineStyle: { type: 'dashed' } } },
      yAxis: { type: 'category', data: items.map((i) => i.label), axisLabel: { fontSize: 10 } },
      series: [{ type: 'bar', data: items.map((i) => i.importance), itemStyle: { color: '#1677ff', borderRadius: [0, 4, 4, 0] }, barMaxWidth: 16 }],
    };
  }, [view.importance]);

  const sampleColumns: ColumnsType<{ iteration: number; score: number; power: number; source: string }> = [
    { title: '#', dataIndex: 'iteration', width: 52, align: 'right' },
    { title: '来源', dataIndex: 'source', width: 82, render: (v: string) => (v === 'random' ? <Tag>随机</Tag> : <Tag color="blue">模型</Tag>) },
    { title: '分数', dataIndex: 'score', width: 100, align: 'right', render: (v: number) => v.toFixed(1) },
    { title: '功耗(W)', dataIndex: 'power', width: 90, align: 'right', render: (v: number) => (Number.isFinite(v) ? v.toFixed(1) : '—') },
  ];

  const bestColumns: ColumnsType<{ key: string; label: string; def: number; best: number }> = [
    { title: '参数', dataIndex: 'label', ellipsis: true },
    { title: '默认', dataIndex: 'def', width: 90, align: 'right' },
    { title: '最优', dataIndex: 'best', width: 90, align: 'right', render: (v: number, r) => <Text strong style={{ color: v === r.def ? undefined : '#1677ff' }}>{v}</Text> },
  ];

  const bestRows = useMemo(() => (best ? view.params.map((p) => ({
    key: p.key, label: p.label, def: p.default, best: best.values[p.key] ?? p.default,
  })) : []), [best, view.params]);

  const updateParam = (rowId: string, patch: Partial<ParamRow>) => {
    setParams((prev) => prev.map((p) => (p.rowId === rowId ? { ...p, ...patch } : p)));
  };

  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column', background: '#f5f5f5' }}>
      <div style={{ flex: 1, padding: 12, overflow: 'auto' }}>
        <Alert
          type={mode === 'demo' ? 'warning' : 'info'}
          showIcon
          icon={<InfoCircleOutlined />}
          style={{ marginBottom: 12 }}
          message={
            mode === 'demo'
              ? '演示模式：目标函数为模拟基准测试，仅展示算法收敛过程，不连接真实硬件。'
              : '真实模式：每轮通过 SSH 下发参数并执行用例包 run.sh，按分数逐轮寻优。同主机任务自动排队。'
          }
          action={
            <Segmented
              size="small"
              value={mode}
              onChange={(v) => setMode(v as 'real' | 'demo')}
              options={[{ label: '真实执行', value: 'real' }, { label: '本地演示', value: 'demo' }]}
            />
          }
        />

        <Row gutter={12} style={{ margin: 0 }}>
          {/* 左：配置 */}
          <Col span={8} style={{ paddingLeft: 0 }}>
            <div style={{ marginBottom: 12 }}>
              <SSHConfigForm
                value={ssh}
                onChange={setSsh}
                onTestConnection={handleTestConnection}
                errorMessage={sshError}
                disabled={mode === 'demo' || !!view.running}
              />
            </div>

            <Card size="small" title={<><ExperimentOutlined /> 寻优配置</>} style={{ marginBottom: 12 }}>
              <Form layout="vertical" size="small">
                {mode === 'real' && (
                  <Form.Item label="用例包" required>
                    <Select
                      placeholder="选择用于评估的用例包"
                      value={packageId}
                      onChange={setPackageId}
                      disabled={!!view.running}
                      options={packages.map((p) => ({ value: p.id, label: `${p.name}（${p.filename}）` }))}
                    />
                  </Form.Item>
                )}
                <Row gutter={8}>
                  <Col span={12}>
                    <Form.Item label="最大迭代轮数">
                      <InputNumber min={1} max={500} value={bayesConfig.maxIterations} disabled={!!view.running}
                        onChange={(v) => setBayesConfig((c) => ({ ...c, maxIterations: Number(v ?? 1) }))} style={{ width: '100%' }} />
                    </Form.Item>
                  </Col>
                  <Col span={12}>
                    <Form.Item label="冷启动采样数">
                      <InputNumber min={2} max={100} value={bayesConfig.initSamples} disabled={!!view.running}
                        onChange={(v) => setBayesConfig((c) => ({ ...c, initSamples: Number(v ?? 2) }))} style={{ width: '100%' }} />
                    </Form.Item>
                  </Col>
                </Row>
                <Form.Item label="采集函数">
                  <Select value={bayesConfig.acquisition} disabled={!!view.running}
                    onChange={(v) => setBayesConfig((c) => ({ ...c, acquisition: v }))} options={acquisitionOptions} />
                </Form.Item>
                <Form.Item label={`探索系数 kappa：${bayesConfig.kappa}`} tooltip="仅 UCB 使用">
                  <Slider min={0.5} max={5} step={0.1} value={bayesConfig.kappa} disabled={!!view.running}
                    onChange={(v) => setBayesConfig((c) => ({ ...c, kappa: v }))} />
                </Form.Item>
                <Form.Item label="随机种子">
                  <InputNumber min={1} max={99999999} value={bayesConfig.seed} disabled={!!view.running}
                    onChange={(v) => setBayesConfig((c) => ({ ...c, seed: Number(v ?? 1) }))} style={{ width: '100%' }} />
                </Form.Item>
              </Form>

              <Space wrap>
                {mode === 'real' ? (
                  <>
                    <Button type="primary" icon={<PlayCircleOutlined />} loading={submitting} disabled={view.running} onClick={handleStartReal}>
                      开始寻优
                    </Button>
                    <Popconfirm title="确定中止当前寻优任务？" onConfirm={handleAbortReal} disabled={!view.running}>
                      <Button danger icon={<StopOutlined />} disabled={!view.running}>中止</Button>
                    </Popconfirm>
                  </>
                ) : (
                  <>
                    <Button type="primary" icon={<PlayCircleOutlined />} disabled={demoRunning}
                      onClick={() => { if (demoSnapshot?.finished) resetDemo(); setDemoRunning(true); }}>开始演示</Button>
                    <Button icon={<StopOutlined />} disabled={!demoRunning} onClick={() => setDemoRunning(false)}>暂停</Button>
                    <Button icon={<ReloadOutlined />} onClick={resetDemo}>重置</Button>
                  </>
                )}
              </Space>
            </Card>

            {mode === 'real' && (
              <Card
                size="small"
                title={<><AimOutlined /> 参数空间</>}
                extra={<Button size="small" type="link" icon={<PlusOutlined />} disabled={!!view.running}
                  onClick={() => setParams((prev) => [...prev, { rowId: `r${Date.now()}`, key: `p${prev.length}`, label: `参数${prev.length + 1}`, group: 'hardware', min: 0, max: 100, step: 1, default: 50 }])}>添加</Button>}
              >
                <Table
                  size="small"
                  pagination={false}
                  rowKey="rowId"
                  dataSource={params}
                  scroll={{ x: 520 }}
                  columns={[
                    { title: '标识', dataIndex: 'key', width: 90, render: (v: string, r) => <Input size="small" value={v} disabled={!!view.running} onChange={(e) => updateParam(r.rowId, { key: e.target.value })} /> },
                    { title: '名称', dataIndex: 'label', width: 100, render: (v: string, r) => <Input size="small" value={v} disabled={!!view.running} onChange={(e) => updateParam(r.rowId, { label: e.target.value })} /> },
                    { title: '下界', dataIndex: 'min', width: 80, render: (v: number, r) => <InputNumber size="small" value={v} disabled={!!view.running} onChange={(x) => updateParam(r.rowId, { min: Number(x ?? 0) })} /> },
                    { title: '上界', dataIndex: 'max', width: 80, render: (v: number, r) => <InputNumber size="small" value={v} disabled={!!view.running} onChange={(x) => updateParam(r.rowId, { max: Number(x ?? 0) })} /> },
                    { title: '步长', dataIndex: 'step', width: 80, render: (v: number, r) => <InputNumber size="small" min={0.0001} value={v} disabled={!!view.running} onChange={(x) => updateParam(r.rowId, { step: Number(x ?? 1) })} /> },
                    { title: '默认', dataIndex: 'default', width: 80, render: (v: number, r) => <InputNumber size="small" value={v} disabled={!!view.running} onChange={(x) => updateParam(r.rowId, { default: Number(x ?? 0) })} /> },
                    { title: '', key: 'op', width: 44, render: (_, r) => <Button size="small" type="text" danger icon={<DeleteOutlined />} disabled={!!view.running} onClick={() => setParams((prev) => prev.filter((p) => p.rowId !== r.rowId))} /> },
                  ]}
                />
              </Card>
            )}

            {mode === 'real' && (
              <Card
                size="small"
                style={{ marginTop: 12 }}
                title={<><ThunderboltOutlined /> 调整命令</>}
                extra={<Button size="small" type="link" icon={<PlusOutlined />} disabled={!!view.running}
                  onClick={() => setAdjustCommands((prev) => [...prev, { id: `adj-${Date.now()}`, name: `命令${prev.length + 1}`, command: '', target: 'host' }])}>添加</Button>}
              >
                <Text type="secondary" style={{ fontSize: 12 }}>
                  用 {'{{参数标识}}'} 引用寻优值，例如 echo &quot;p0={'{{p0}}'}&quot;
                </Text>
                <Divider style={{ margin: '8px 0' }} />
                <Space direction="vertical" style={{ width: '100%' }}>
                  {adjustCommands.map((c) => (
                    <div key={c.id}>
                      <Space style={{ width: '100%' }} styles={{ item: { flex: 1 } }}>
                        <Input size="small" value={c.name} disabled={!!view.running}
                          onChange={(e) => setAdjustCommands((prev) => prev.map((x) => x.id === c.id ? { ...x, name: e.target.value } : x))} style={{ width: 120 }} />
                        <Select size="small" value={c.target} disabled={!!view.running} style={{ width: 90 }}
                          onChange={(v) => setAdjustCommands((prev) => prev.map((x) => x.id === c.id ? { ...x, target: v } : x))}
                          options={[{ value: 'host', label: '目标机' }, { value: 'bmc', label: 'BMC' }]} />
                        <Button size="small" type="text" danger icon={<DeleteOutlined />} disabled={!!view.running}
                          onClick={() => setAdjustCommands((prev) => prev.filter((x) => x.id !== c.id))} />
                      </Space>
                      <Input.TextArea size="small" rows={2} value={c.command} disabled={!!view.running} style={{ marginTop: 4 }}
                        onChange={(e) => setAdjustCommands((prev) => prev.map((x) => x.id === c.id ? { ...x, command: e.target.value } : x))} />
                    </div>
                  ))}
                </Space>
              </Card>
            )}
          </Col>

          {/* 右：可视化 */}
          <Col span={16} style={{ paddingRight: 0 }}>
            <Card size="small" style={{ marginBottom: 12 }}>
              <Row gutter={16} align="middle">
                <Col span={6}>
                  <Statistic title="迭代进度" value={view.iteration} suffix={`/ ${view.maxIterations}`} />
                  <Progress percent={progress} size="small" showInfo={false} />
                </Col>
                <Col span={6}>
                  <Statistic title="当前最优分数" value={best ? Number(best.score.toFixed(1)) : 0} prefix={<RiseOutlined />} valueStyle={{ color: '#1677ff' }} />
                </Col>
                <Col span={5}>
                  <Statistic title="已评估轮次" value={view.samples.length} />
                </Col>
                <Col span={7} style={{ textAlign: 'right' }}>
                  <Tag color={view.running ? 'processing' : view.finished ? 'success' : 'default'}>
                    {mode === 'demo'
                      ? (demoRunning ? '演示中' : demoSnapshot?.finished ? '已完成' : '就绪')
                      : (activeJob ? ({ queued: '排队中', running: '寻优中', completed: '已完成', aborted: '已中止', error: '失败', pending: '待启动' } as Record<string, string>)[activeJob.status] ?? activeJob.status : '未启动')}
                  </Tag>
                  {activeJob?.progress.currentLabel && (
                    <div style={{ marginTop: 6 }}><Text type="secondary" style={{ fontSize: 12 }}>{activeJob.progress.currentLabel}</Text></div>
                  )}
                </Col>
              </Row>
            </Card>

            <Card size="small" title={<><RiseOutlined /> 收敛曲线</>} style={{ marginBottom: 12 }}
              extra={<Text type="secondary" style={{ fontSize: 12 }}>蓝=历史最优 · 绿=本轮均值</Text>}>
              {view.convergence.length > 0
                ? <ReactECharts option={convergenceOption} style={{ height: 300 }} notMerge />
                : <Empty description="启动后展示收敛过程" image={Empty.PRESENTED_IMAGE_SIMPLE} style={{ padding: 60 }} />}
            </Card>

            <Row gutter={12}>
              <Col span={14}>
                <Card size="small" title={<><ThunderboltOutlined /> 最优配置（对比默认值）</>} style={{ marginBottom: 12 }}>
                  <Table size="small" columns={bestColumns} dataSource={bestRows} pagination={false} scroll={{ y: 240 }}
                    locale={{ emptyText: '启动寻优后展示最优配置' }} />
                </Card>
              </Col>
              <Col span={10}>
                <Card size="small" title={<><AimOutlined /> 参数重要性</>} style={{ marginBottom: 12 }}>
                  {view.importance.length > 0
                    ? <ReactECharts option={importanceOption} style={{ height: 240 }} notMerge />
                    : <Empty description="至少 3 轮后展示" image={Empty.PRESENTED_IMAGE_SIMPLE} style={{ padding: 60 }} />}
                </Card>
              </Col>
            </Row>

            <Card size="small" title={<><ExperimentOutlined /> 采样记录</>}>
              <Table size="small" columns={sampleColumns} dataSource={view.samples.slice(-12).slice().reverse()}
                rowKey="iteration" pagination={false} scroll={{ y: 220 }} locale={{ emptyText: '暂无采样记录' }} />
            </Card>
          </Col>
        </Row>
      </div>
    </div>
  );
};

export default BayesOptimizePanel;
