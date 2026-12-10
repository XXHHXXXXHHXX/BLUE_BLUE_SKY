'use client';

/** 贝叶斯优化（真实执行 + 本地演示双模式）
 *
 * 真实模式：创建 kind=optimization 的后台任务，服务端逐轮「建议→下发→跑 run.sh→回填」，
 * 前端轮询任务进度。复用用例测试的 SSH 会话、用例包库、任务生命周期与主机排队。
 *
 * 参数空间沿用用例测试页的「迭代参数 + 调整命令」形态：
 * - 每个参数卡片内嵌自己的调整命令（名称 / 远程主机或 BMC / 命令模板）
 * - 支持配置模板选择与多模板拼接
 * - 参数支持范围模式与自定义列表两种模式
 * - 所有 BMC 目标命令统一使用「BMC 连接配置」中选择的会话
 *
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
  Typography,
  Segmented,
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
  ThunderboltOutlined,
  RiseOutlined,
  AimOutlined,
  LineChartOutlined,
  InfoCircleOutlined,
  PlusOutlined,
  DeleteOutlined,
  ArrowUpOutlined,
  ArrowDownOutlined,
  MinusCircleOutlined,
  SafetyOutlined,
} from '@ant-design/icons';
import ReactECharts from 'echarts-for-react';
import type { ColumnsType } from 'antd/es/table';
import { useTestPackageStore } from '../../stores/testPackageStore';
import {
  useTestJobStore,
  type Job,
  type OptimizationJobConfig,
  type OptimizationObjective,
  type OptimizationObjectiveTerm,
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
import {
  DEFAULT_BAYES_CONFIG,
  INIT_SAMPLER_OPTIONS,
  SURROGATE_OPTIONS,
  type BayesConfig,
  type ConstraintSpec,
  type InitSamplerKind,
  type ParamSpec,
  type SurrogateKind,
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

/** 参数的默认值（范围模式取起始值，自定义列表取第一个合法值） */
function defaultOf(param: IterationParameter): number {
  if (param.mode === 'custom') {
    const first = (param.values || []).map((v) => Number(v)).find((v) => Number.isFinite(v));
    return first ?? 0;
  }
  return Number.isFinite(param.start) ? param.start : 0;
}

/** 自定义列表 → 数值候选（去重、升序） */
function candidatesOf(param: IterationParameter): number[] {
  const nums = (param.values || [])
    .map((v) => Number(v))
    .filter((v) => Number.isFinite(v));
  return Array.from(new Set(nums)).sort((a, b) => a - b);
}

const BayesOptimizePanel: React.FC = () => {
  const [mode, setMode] = useState<'real' | 'demo'>('real');

  // ===== 公共：SSH =====
  const [ssh, setSsh] = useState<SSHConfigValue>({ host: '', port: 22, username: '', password: '' });
  const [sshError, setSshError] = useState<string | null>(null);

  // ===== 真实模式状态 =====
  const { packages, fetchPackages } = useTestPackageStore();
  const { startJob, abortJob } = useTestJobStore();
  const { sessions: bmcSessions, loadSessions: loadBmcSessions } = useBMCSessionStore();
  const [packageId, setPackageId] = useState<string | null>(null);

  const initialPair = useMemo(() => makeParamPair(0), []);
  const [iterationParams, setIterationParams] = useState<IterationParameter[]>([initialPair.param]);
  const [adjustmentCommands, setAdjustmentCommands] = useState<AdjustmentCommand[]>([initialPair.cmd]);
  const [defaults, setDefaults] = useState<Record<string, number>>({ [initialPair.param.id]: defaultOf(initialPair.param) });
  const [selectedConfigId, setSelectedConfigId] = useState<string | null>(null);
  const [globalBmcSessionId, setGlobalBmcSessionId] = useState<string | null>(null);
  const [isBmcPanelOpen, setIsBmcPanelOpen] = useState(false);

  // 监控命令（复用用例测试页的配置形态），作为多目标优化中的额外目标项
  const [monitorCommands, setMonitorCommands] = useState<MonitorCommand[]>([]);
  // 目标组合：mode='score' 只用用例分数；'weighted' 把监控均值与分数加权合成
  const [objectiveMode, setObjectiveMode] = useState<'score' | 'weighted'>('score');
  const [objectiveTerms, setObjectiveTerms] = useState<OptimizationObjectiveTerm[]>([]);

  const [constraints] = useState<ConstraintSpec[]>([]);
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
  useEffect(() => { void loadBmcSessions(); }, [loadBmcSessions]);

  // ===== 参数与调整命令编辑 =====
  const cmdOf = (paramId: string): AdjustmentCommand | undefined =>
    adjustmentCommands.find((c) => c.paramId === paramId);

  const updateParam = (paramId: string, patch: Partial<IterationParameter>) => {
    setIterationParams((prev) => prev.map((p) => {
      if (p.id !== paramId) return p;
      const next = { ...p, ...patch };
      return next;
    }));
    // 参数改名时同步调整命令的关联参数名（占位符用参数名）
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
    setDefaults((prev) => {
      const next = { ...prev };
      delete next[paramId];
      return next;
    });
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

  /** 应用单个模板 */
  const applyTemplate = (config: SavedTestConfig | null) => {
    setSelectedConfigId(config?.id ?? null);
    if (!config) return;
    const params = (config.iterationParams || []).map((p) => ({
      ...p,
      id: makeId('param'),
      mode: p.mode || 'range',
      values: p.values || [],
    }));
    const idMap = new Map<string, string>();
    (config.iterationParams || []).forEach((p, i) => {
      if (p.id) idMap.set(p.id, params[i].id);
    });
    const cmds = (config.adjustmentCommands || []).map((c, i) => ({
      ...c,
      id: makeId('adj'),
      paramId: (c.paramId && idMap.get(c.paramId)) || params[i]?.id || '',
      parameterName: c.parameterName || params[i]?.name || '',
    }));
    setIterationParams(params);
    setAdjustmentCommands(cmds);
    setDefaults(Object.fromEntries(params.map((p) => [p.id, defaultOf(p)])));
    if (config.globalBmcSessionId !== undefined) setGlobalBmcSessionId(config.globalBmcSessionId ?? null);
    message.success(`已加载模板「${config.name}」`);
  };

  /** 拼接多个模板 */
  const handleMergeConfigs = (configs: SavedTestConfig[]) => {
    const merged = mergeIterationConfigs(configs);
    const params = merged.value.iterationParams;
    setIterationParams(params);
    setAdjustmentCommands(merged.value.adjustmentCommands);
    setDefaults(Object.fromEntries(params.map((p) => [p.id, defaultOf(p)])));
    if (merged.value.globalBmcSessionId !== undefined) {
      setGlobalBmcSessionId(merged.value.globalBmcSessionId ?? null);
    }
    setSelectedConfigId(null);
    message.success(describeMerge(merged, 'iteration'));
  };

  /** 参数空间 → 算法参数规格 */
  const buildParams = (): ParamSpec[] => iterationParams.map((p) => {
    const def = defaults[p.id] ?? defaultOf(p);
    if (p.mode === 'custom') {
      const candidates = candidatesOf(p);
      const lo = candidates.length > 0 ? candidates[0] : 0;
      const hi = candidates.length > 0 ? candidates[candidates.length - 1] : 0;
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

  const builtParams = useMemo(buildParams, [iterationParams, defaults]);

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
    if (objectiveMode === 'weighted') {
      if (objectiveTerms.length === 0) return '加权目标模式至少需要一个目标项';
      for (const term of objectiveTerms) {
        if (term.source === 'monitor' && !term.monitorKey) return '存在未选择监控项的目标项';
        if (!(term.weight > 0)) return '目标项权重必须大于 0';
      }
    }
    if (!(bayesConfig.maxIterations > 0)) return '最大迭代轮数必须大于 0';
    return null;
  };

  const handleStartReal = async () => {
    const err = validateReal();
    if (err) { message.error(err); return; }
    setSubmitting(true);
    try {
      const globalBmcSession = globalBmcSessionId
        ? bmcSessions.find((s) => s.id === globalBmcSessionId)
        : null;

      // 监控命令：BMC 目标统一用选中的会话解析凭据（与用例测试页一致）
      const resolvedMonitorCommands = monitorCommands.map((cmd) => (
        cmd.target === 'bmc' && globalBmcSession
          ? {
              ...cmd,
              bmcConfig: {
                host: globalBmcSession.ip,
                port: globalBmcSession.port || 22,
                username: globalBmcSession.username,
                password: globalBmcSession.password,
              },
            }
          : { ...cmd }
      ));

      const objective: OptimizationObjective = objectiveMode === 'weighted'
        ? { mode: 'weighted', terms: objectiveTerms }
        : { mode: 'score', terms: [] };

      const optimization: OptimizationJobConfig = {
        algorithm: 'bayes',
        params: builtParams,
        constraints,
        bayes: bayesConfig,
        onInvalid: 'skip',
        objective,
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
          monitorCommands: resolvedMonitorCommands,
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
      source: r.source ?? ('model' as const),
      objectiveValues: r.objectiveValues,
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
    const ps = opt?.params ?? builtParams;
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
  }, [mode, demoSnapshot, demoRunning, activeJob, realSamples, builtParams, bayesConfig.maxIterations]);

  const best = view.best;
  const progress = view.maxIterations > 0 ? Math.round((view.iteration / view.maxIterations) * 100) : 0;

  // 默认配置基准与提升百分比
  const defaultSample = useMemo(
    () => view.samples.find((s) => s.source === 'default') ?? view.samples[0],
    [view.samples],
  );
  const improvement = useMemo(() => {
    if (!best || !defaultSample || !(defaultSample.score > 0)) return null;
    return ((best.score - defaultSample.score) / defaultSample.score) * 100;
  }, [best, defaultSample]);

  // 分数趋势曲线：横坐标=每轮参数组合，纵坐标=分数，逐点连线（与普通任务性能趋势一致）
  const scoreTrendOption = useMemo(() => {
    const labels = view.samples.map((s) =>
      view.params.map((p) => `${p.label}=${s.values[p.key] ?? '?'}`).join(', '),
    );
    return {
      // 轮询刷新时不做入场动画，避免最优参考线和曲线反复重绘导致闪烁
      animation: false,
      title: { text: '分数趋势', left: 'center', textStyle: { fontSize: 14 } },
      tooltip: {
        trigger: 'axis',
        formatter: (list: Array<{ dataIndex: number }>) => {
          const idx = list[0]?.dataIndex ?? 0;
          const s = view.samples[idx];
          return `迭代：${s?.iteration ?? idx + 1}<br/>参数: ${labels[idx]}<br/>分数: ${s?.score ?? '--'}`;
        },
      },
      grid: { left: '3%', right: '4%', bottom: '3%', containLabel: true },
      xAxis: { type: 'category', name: '参数组合', data: labels, boundaryGap: false, axisLabel: { fontSize: 10 } },
      yAxis: { type: 'value', name: '分数', scale: true, splitLine: { lineStyle: { type: 'dashed' } } },
      series: [{
        name: '分数',
        type: 'line',
        data: view.samples.map((s) => s.score),
        smooth: true,
        symbol: 'circle',
        symbolSize: 8,
        lineStyle: { width: 2, color: '#1890ff' },
        itemStyle: { color: '#1890ff' },
        areaStyle: {
          color: {
            type: 'linear',
            x: 0, y: 0, x2: 0, y2: 1,
            colorStops: [
              { offset: 0, color: 'rgba(24,144,255,0.3)' },
              { offset: 1, color: 'rgba(24,144,255,0.05)' },
            ],
          },
        },
        markLine: best ? {
          silent: true,
          symbol: 'none',
          lineStyle: { color: '#52c41a', type: 'dashed' },
          label: { formatter: '最优', fontSize: 10, color: '#52c41a' },
          data: [{ yAxis: best.score }],
        } : undefined,
      }],
    };
  }, [view.params, view.samples, best]);

  const convergenceOption = useMemo(() => ({
    // 轮询刷新时不做动画，避免曲线反复重绘闪烁
    animation: false,
    grid: { top: 42, right: 56, bottom: 34, left: 58 },
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'cross' },
      // 横坐标是迭代次数，强制显示整数
      formatter: (list: Array<{ axisValue: number; seriesName: string; value: [number, number] }>) => {
        const iter = Math.round(list[0]?.axisValue ?? 0);
        const lines = list.map((l) => `${l.seriesName}: ${Number(l.value?.[1] ?? 0).toFixed(2)}`);
        return [`迭代：${iter}`, ...lines].join('<br/>');
      },
    },
    legend: { data: ['历史最优分数', '本轮平均分数'], top: 8, textStyle: { fontSize: 11 } },
    xAxis: {
      type: 'value',
      name: '迭代',
      nameTextStyle: { fontSize: 11 },
      minInterval: 1,
      axisLabel: { formatter: (v: number) => String(Math.round(v)) },
      splitLine: { show: false },
    },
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

  const sampleColumns: ColumnsType<{ iteration: number; score: number; source: string; objectiveValues?: Record<string, number> }> = [
    { title: '#', dataIndex: 'iteration', width: 52, align: 'right' },
    { title: '来源', dataIndex: 'source', width: 92, render: (v: string) => (v === 'default' ? <Tag color="gold">默认值</Tag> : v === 'random' ? <Tag>随机</Tag> : <Tag color="blue">模型</Tag>) },
    { title: '目标值', dataIndex: 'score', width: 100, align: 'right', render: (v: number) => v.toFixed(2) },
    {
      title: '目标明细', key: 'objective', ellipsis: true,
      render: (_: unknown, r) => {
        const entries = Object.entries(r.objectiveValues || {});
        if (entries.length === 0) return <Text type="secondary">-</Text>;
        return (
          <Space size={[4, 4]} wrap>
            {entries.map(([k, v]) => (
              <Tag key={k}>{k}: {Number(v).toFixed(2)}</Tag>
            ))}
          </Space>
        );
      },
    },
  ];

  const bestColumns: ColumnsType<{ key: string; label: string; def: number; best: number }> = [
    { title: '参数', dataIndex: 'label', ellipsis: true },
    { title: '默认', dataIndex: 'def', width: 90, align: 'right' },
    { title: '最优', dataIndex: 'best', width: 90, align: 'right', render: (v: number, r) => <Text strong style={{ color: v === r.def ? undefined : '#1677ff' }}>{v}</Text> },
  ];

  const bestRows = useMemo(() => (best ? view.params.map((p) => ({
    key: p.key, label: p.label, def: p.default, best: best.values[p.key] ?? p.default,
  })) : []), [best, view.params]);

  const selectedBmcSession = bmcSessions.find((s) => s.id === globalBmcSessionId);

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
          <Col span={9} style={{ paddingLeft: 0 }}>
            <div style={{ marginBottom: 12 }}>
              <SSHConfigForm
                value={ssh}
                onChange={setSsh}
                onTestConnection={handleTestConnection}
                errorMessage={sshError}
                disabled={mode === 'demo' || !!view.running}
              />
            </div>

            {mode === 'real' && (
              <Card
                size="small"
                style={{ marginBottom: 12 }}
                title={<><SafetyOutlined /> BMC 连接配置</>}
                extra={
                  <Space>
                    {selectedBmcSession ? (
                      <Tag color="success">已选择：{selectedBmcSession.name}</Tag>
                    ) : (
                      <Tag color="default">未选择会话</Tag>
                    )}
                    <Button size="small" type="primary" ghost icon={<SafetyOutlined />}
                      onClick={() => setIsBmcPanelOpen(true)}>BMC会话管理</Button>
                  </Space>
                }
              >
                <div style={{ color: '#666', fontSize: 12, marginBottom: 8 }}>
                  所有目标为 BMC 的调整命令统一使用此会话；与上方目标测试主机连接相互独立。
                </div>
                <Select
                  size="small"
                  style={{ width: '100%' }}
                  placeholder={bmcSessions.length > 0 ? '选择 BMC 会话' : '暂无 BMC 会话，请先点击右上角「BMC会话管理」添加'}
                  value={globalBmcSessionId || undefined}
                  onChange={(v) => setGlobalBmcSessionId(v || null)}
                  disabled={!!view.running || bmcSessions.length === 0}
                  allowClear
                  options={bmcSessions.map((s) => ({
                    value: s.id,
                    label: `${s.name}（${s.ip}:${s.port || 22}）`,
                  }))}
                />
              </Card>
            )}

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
                <Form.Item label="初始化采样方案" tooltip="冷启动阶段如何铺开首批样本；Halton/Sobol 确定性均匀，LHS/分层随机受随机种子控制">
                  <Select
                    value={bayesConfig.initSampler || 'halton'}
                    disabled={!!view.running}
                    onChange={(v: InitSamplerKind) => setBayesConfig((c) => ({ ...c, initSampler: v }))}
                    options={INIT_SAMPLER_OPTIONS.map((o) => ({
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
                <Form.Item label="代理模型" tooltip="决定如何从历史样本拟合分数曲面；不同模型适合不同响应形态">
                  <Select
                    value={bayesConfig.surrogate || 'gp'}
                    disabled={!!view.running}
                    onChange={(v: SurrogateKind) => setBayesConfig((c) => ({ ...c, surrogate: v }))}
                    options={SURROGATE_OPTIONS.map((o) => ({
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
                {(bayesConfig.surrogate || 'gp') === 'turbo' && (
                  <Form.Item
                    label={`信赖域初始半径：${bayesConfig.trustRegion?.initRadius ?? 0.3}`}
                    tooltip="归一化空间中的搜索半径，寻优过程中自适应扩张/收缩"
                  >
                    <Slider min={0.05} max={0.8} step={0.05}
                      value={bayesConfig.trustRegion?.initRadius ?? 0.3}
                      disabled={!!view.running}
                      onChange={(v) => setBayesConfig((c) => ({
                        ...c,
                        trustRegion: { ...(c.trustRegion || {}), initRadius: v },
                      }))} />
                  </Form.Item>
                )}
                <Form.Item label="采集函数">
                  <Select value={bayesConfig.acquisition} disabled={!!view.running}
                    onChange={(v) => setBayesConfig((c) => ({ ...c, acquisition: v }))} options={acquisitionOptions} />
                </Form.Item>
                <Form.Item label={`探索系数 kappa：${bayesConfig.kappa}`} tooltip="仅 UCB 使用">
                  <Slider min={0.5} max={5} step={0.1} value={bayesConfig.kappa} disabled={!!view.running}
                    onChange={(v) => setBayesConfig((c) => ({ ...c, kappa: v }))} />
                </Form.Item>
                <Form.Item
                  label={`观测噪声 σ：${(bayesConfig.noise ?? 0).toFixed(2)}`}
                  tooltip="测试分数抖动的相对幅度（占分数标准差的比例）。越大越不信任单轮结果；测试稳定时取 0.01，抖动明显时取 0.05~0.2"
                >
                  <Slider min={0} max={0.3} step={0.01} value={bayesConfig.noise ?? 0} disabled={!!view.running}
                    onChange={(v) => setBayesConfig((c) => ({ ...c, noise: v }))} />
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
                title={<><AimOutlined /> 迭代参数与调整命令</>}
                extra={
                  <Button size="small" type="link" icon={<ReloadOutlined />} disabled={!!view.running}
                    onClick={() => {
                      const pair = makeParamPair(0);
                      setIterationParams([pair.param]);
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
                    disabled={!!view.running}
                    placeholder="选择迭代参数模板"
                  />
                  <div style={{ color: '#666', fontSize: 12, marginTop: 6 }}>
                    每个参数对应一条调整命令；寻优时整组参数一起下发后执行 run.sh 评分。
                  </div>
                </div>

                {iterationParams.map((param, index) => {
                  const cmd = cmdOf(param.id);
                  return (
                    <div
                      key={param.id}
                      style={{ border: '1px solid #d9d9d9', borderRadius: 6, padding: 12, marginBottom: 12, background: '#fff' }}
                    >
                      {/* 参数头部 */}
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                        <span style={{ fontWeight: 'bold', fontSize: 13, color: '#1890ff' }}>
                          参数 {index + 1}{param.name ? `: ${param.name}` : ''}
                        </span>
                        <Space>
                          <Button type="link" size="small" icon={<ArrowUpOutlined />}
                            onClick={() => moveParam(param.id, 'up')} disabled={!!view.running || index === 0}>上移</Button>
                          <Button type="link" size="small" icon={<ArrowDownOutlined />}
                            onClick={() => moveParam(param.id, 'down')} disabled={!!view.running || index === iterationParams.length - 1}>下移</Button>
                          <Button type="link" danger size="small" icon={<MinusCircleOutlined />}
                            onClick={() => removeParam(param.id)} disabled={!!view.running}>删除</Button>
                        </Space>
                      </div>

                      {/* 参数配置 */}
                      <Form layout="vertical" size="small">
                        <Row gutter={8}>
                          <Col span={24}>
                            <Form.Item style={{ marginBottom: 6 }} label={<span style={{ fontSize: 12 }}>参数名称</span>}>
                              <Input size="small" placeholder="如：功耗、电压" value={param.name}
                                onChange={(e) => updateParam(param.id, { name: e.target.value })} disabled={!!view.running} />
                            </Form.Item>
                          </Col>
                        </Row>
                        <Row gutter={8}>
                          <Col span={24}>
                            <Form.Item style={{ marginBottom: 6 }}>
                              <Radio.Group size="small" value={param.mode}
                                onChange={(e) => updateParam(param.id, { mode: e.target.value })} disabled={!!view.running}>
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
                                <InputNumber size="small" style={{ width: '100%' }} placeholder="起始" value={param.start}
                                  onChange={(v) => updateParam(param.id, { start: v || 0 })} disabled={!!view.running} />
                              </Form.Item>
                            </Col>
                            <Col span={8}>
                              <Form.Item style={{ marginBottom: 6 }} label={<span style={{ fontSize: 12 }}>终止</span>}>
                                <InputNumber size="small" style={{ width: '100%' }} placeholder="终止" value={param.end}
                                  onChange={(v) => updateParam(param.id, { end: v || 0 })} disabled={!!view.running} />
                              </Form.Item>
                            </Col>
                            <Col span={8}>
                              <Form.Item style={{ marginBottom: 6 }} label={<span style={{ fontSize: 12 }}>步长</span>}>
                                <InputNumber size="small" style={{ width: '100%' }} placeholder="步长" min={0.0001} value={param.step}
                                  onChange={(v) => updateParam(param.id, { step: v || 1 })} disabled={!!view.running} />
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
                                    }} disabled={!!view.running} />
                                </Col>
                                <Col span={4}>
                                  <Button type="link" danger size="small" icon={<MinusCircleOutlined />}
                                    onClick={() => updateParam(param.id, { values: (param.values || []).filter((_, i) => i !== valIdx) })}
                                    disabled={!!view.running} />
                                </Col>
                              </Row>
                            ))}
                            <Button type="dashed" size="small" block icon={<PlusOutlined />}
                              onClick={() => updateParam(param.id, { values: [...(param.values || []), ''] })}
                              disabled={!!view.running} style={{ marginTop: 4 }}>添加值</Button>
                          </div>
                        )}
                        <Row gutter={8} style={{ marginTop: 6 }}>
                          <Col span={12}>
                            <Form.Item style={{ marginBottom: 0 }} label={<span style={{ fontSize: 12 }}>默认值（最优配置对比用）</span>}>
                              <InputNumber size="small" style={{ width: '100%' }}
                                value={defaults[param.id] ?? defaultOf(param)}
                                onChange={(v) => setDefaults((prev) => ({ ...prev, [param.id]: Number(v ?? 0) }))}
                                disabled={!!view.running} />
                            </Form.Item>
                          </Col>
                        </Row>
                      </Form>

                      {/* 对应的调整命令 */}
                      {cmd && (
                        <div style={{ marginTop: 8, padding: 10, borderRadius: 4, background: '#f6ffed', border: '1px solid #b7eb8f' }}>
                          <div style={{ fontWeight: 'bold', fontSize: 12, color: '#52c41a', marginBottom: 8 }}>调整命令</div>
                          <Form layout="vertical" size="small">
                            <Row gutter={8}>
                              <Col span={12}>
                                <Form.Item style={{ marginBottom: 4 }}>
                                  <Input size="small" placeholder="命令名称" value={cmd.name}
                                    onChange={(e) => updateCmd(param.id, { name: e.target.value })} disabled={!!view.running} />
                                </Form.Item>
                              </Col>
                              <Col span={12}>
                                <Form.Item style={{ marginBottom: 4 }}>
                                  <Select size="small" placeholder="执行目标" value={cmd.target}
                                    onChange={(value) => updateCmd(param.id, { target: value })} disabled={!!view.running}
                                    style={{ width: '100%' }}
                                    options={[{ value: 'host', label: '远程主机' }, { value: 'bmc', label: 'BMC' }]} />
                                </Form.Item>
                              </Col>
                            </Row>
                            {cmd.target === 'bmc' && (
                              <div style={{ marginBottom: 4, fontSize: 12, color: '#666' }}>
                                {globalBmcSessionId ? (
                                  <Tag color="green"><SafetyOutlined /> 使用统一 BMC 会话</Tag>
                                ) : (
                                  <Tag color="warning"><SafetyOutlined /> 未选择统一 BMC 会话</Tag>
                                )}
                              </div>
                            )}
                            <Form.Item style={{ marginBottom: 0 }}>
                              <Input.TextArea size="small" rows={2}
                                placeholder={`命令模板，使用 {{${param.name || '参数名'}}} 作为占位符`}
                                value={cmd.command}
                                onChange={(e) => updateCmd(param.id, { command: e.target.value })}
                                disabled={!!view.running} />
                            </Form.Item>
                          </Form>
                        </div>
                      )}
                    </div>
                  );
                })}

                <Button type="dashed" size="small" block icon={<PlusOutlined />} onClick={addParam} disabled={!!view.running}>
                  添加迭代参数（含调整命令）
                </Button>
                <div style={{ color: '#666', fontSize: 12, marginTop: 8, textAlign: 'center' }}>
                  参数数量: <strong>{iterationParams.length}</strong> · 最大迭代 <strong>{bayesConfig.maxIterations}</strong> 轮
                </div>
              </Card>
            )}

            {mode === 'real' && (
              <>
                <MonitorConfigPanel
                  tabId="optimize"
                  disabled={!!view.running}
                  globalBmcSessionId={globalBmcSessionId}
                  commands={monitorCommands}
                  onChange={setMonitorCommands}
                />

                <Card size="small" title={<><AimOutlined /> 优化目标组合</>} style={{ marginTop: 16 }}>
                  <div style={{ color: '#666', fontSize: 12, marginBottom: 10 }}>
                    贝叶斯优化只最大化一个标量。默认直接用用例包返回的分数；也可以把监控命令的均值（如功耗）作为额外目标项，
                    与分数加权合成一个目标值参与寻优。
                  </div>
                  <Form layout="vertical" size="small">
                    <Form.Item label="目标模式" style={{ marginBottom: 8 }}>
                      <Radio.Group value={objectiveMode} disabled={!!view.running}
                        onChange={(e) => setObjectiveMode(e.target.value)}>
                        <Radio value="score">仅用例分数</Radio>
                        <Radio value="weighted">分数 + 监控均值（加权）</Radio>
                      </Radio.Group>
                    </Form.Item>
                  </Form>

                  {objectiveMode === 'weighted' && (
                    <>
                      <Space style={{ marginBottom: 8 }}>
                        <Button size="small" icon={<PlusOutlined />} disabled={!!view.running}
                          onClick={() => setObjectiveTerms((prev) => ([
                            ...prev,
                            { source: 'score', label: '用例分数', weight: 1, direction: 'max', scale: 1 },
                          ]))}>
                          添加目标项
                        </Button>
                        <Text type="secondary" style={{ fontSize: 12 }}>
                          合成目标 = Σ 权重 ×（min 方向取负）×（值 / 缩放）
                        </Text>
                      </Space>

                      {objectiveTerms.length === 0 && (
                        <Empty description="尚未配置目标项，请添加" image={Empty.PRESENTED_IMAGE_SIMPLE} style={{ padding: 20 }} />
                      )}

                      {objectiveTerms.map((term, idx) => (
                        <div key={idx} style={{ border: '1px solid #d9d9d9', borderRadius: 6, padding: 10, marginBottom: 8, background: '#fff' }}>
                          <Row gutter={8} align="middle">
                            <Col span={7}>
                              <Select size="small" style={{ width: '100%' }} value={term.source} disabled={!!view.running}
                                onChange={(v) => setObjectiveTerms((prev) => prev.map((t, i) => (
                                  i === idx ? { ...t, source: v, monitorKey: v === 'monitor' ? t.monitorKey : undefined } : t
                                )))}
                                options={[
                                  { value: 'score', label: '用例分数' },
                                  { value: 'monitor', label: '监控均值' },
                                ]} />
                            </Col>
                            {term.source === 'monitor' && (
                              <Col span={7}>
                                <Select size="small" style={{ width: '100%' }} value={term.monitorKey} disabled={!!view.running}
                                  placeholder="选择监控项"
                                  onChange={(v) => {
                                    const cmd = monitorCommands.find((c) => c.id === v);
                                    setObjectiveTerms((prev) => prev.map((t, i) => (
                                      i === idx ? { ...t, monitorKey: v, label: cmd?.name || v } : t
                                    )));
                                  }}
                                  options={monitorCommands.filter((c) => c.enabled).map((c) => ({ value: c.id, label: c.name || c.id }))}
                                />
                              </Col>
                            )}
                            <Col span={term.source === 'monitor' ? 4 : 6}>
                              <InputNumber size="small" style={{ width: '100%' }} min={0} step={0.1}
                                value={term.weight} disabled={!!view.running}
                                addonBefore="权重"
                                onChange={(v) => setObjectiveTerms((prev) => prev.map((t, i) => (
                                  i === idx ? { ...t, weight: Number(v ?? 1) } : t
                                )))} />
                            </Col>
                            <Col span={3}>
                              <Select size="small" style={{ width: '100%' }} value={term.direction} disabled={!!view.running}
                                onChange={(v) => setObjectiveTerms((prev) => prev.map((t, i) => (
                                  i === idx ? { ...t, direction: v } : t
                                )))}
                                options={[{ value: 'max', label: '越大越好' }, { value: 'min', label: '越小越好' }]} />
                            </Col>
                            <Col span={3}>
                              <InputNumber size="small" style={{ width: '100%' }} min={0.0001} step={1}
                                value={term.scale ?? 1} disabled={!!view.running}
                                addonBefore="缩放"
                                onChange={(v) => setObjectiveTerms((prev) => prev.map((t, i) => (
                                  i === idx ? { ...t, scale: Number(v ?? 1) } : t
                                )))} />
                            </Col>
                          </Row>
                          <div style={{ marginTop: 6, textAlign: 'right' }}>
                            <Button type="link" danger size="small" icon={<MinusCircleOutlined />} disabled={!!view.running}
                              onClick={() => setObjectiveTerms((prev) => prev.filter((_, i) => i !== idx))}>
                              删除
                            </Button>
                          </div>
                        </div>
                      ))}
                    </>
                  )}
                </Card>
              </>
            )}
          </Col>

          {/* 右：可视化 */}
          <Col span={15} style={{ paddingRight: 0 }}>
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

            <Card
              size="small"
              title={<><LineChartOutlined /> 分数趋势（按参数组合）</>}
              style={{ marginBottom: 12 }}
              extra={<Text type="secondary" style={{ fontSize: 12 }}>横轴=每轮参数组合 · 纵轴=分数</Text>}
            >
              {view.samples.length > 0
                ? <ReactECharts option={scoreTrendOption} style={{ height: 300 }} notMerge />
                : <Empty description="启动后展示分数趋势" image={Empty.PRESENTED_IMAGE_SIMPLE} style={{ padding: 60 }} />}
            </Card>

            <Row gutter={12}>
              <Col span={14}>
                <Card size="small" title={<><ThunderboltOutlined /> 最优配置（对比默认值）</>} style={{ marginBottom: 12 }}>
                  <Row gutter={12} style={{ marginBottom: 12 }}>
                    <Col span={8}>
                      <Statistic title="默认配置分数" value={defaultSample ? Number(defaultSample.score.toFixed(2)) : 0} />
                    </Col>
                    <Col span={8}>
                      <Statistic title="当前最优分数" value={best ? Number(best.score.toFixed(2)) : 0} valueStyle={{ color: '#1677ff' }} />
                    </Col>
                    <Col span={8}>
                      <Statistic
                        title="提升"
                        value={improvement === null ? '—' : Number(improvement.toFixed(2))}
                        suffix={improvement === null ? undefined : '%'}
                        prefix={improvement !== null && improvement > 0 ? <RiseOutlined /> : undefined}
                        valueStyle={{ color: improvement !== null && improvement > 0 ? '#3f8600' : improvement !== null && improvement < 0 ? '#cf1322' : undefined }}
                      />
                    </Col>
                  </Row>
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
              <Table<{ iteration: number; score: number; source: string; objectiveValues?: Record<string, number> }>
                size="small" columns={sampleColumns} dataSource={view.samples.slice(-12).slice().reverse()}
                rowKey="iteration" pagination={false} scroll={{ y: 220 }} locale={{ emptyText: '暂无采样记录' }} />
            </Card>
          </Col>
        </Row>
      </div>

      <BMCConfigPanel open={isBmcPanelOpen} onClose={() => setIsBmcPanelOpen(false)} />
    </div>
  );
};

export default BayesOptimizePanel;
