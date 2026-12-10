'use client';

/** HEBO 自动寻优演示面板
 *
 * 用 perfTuning 工程的 HEBO-EDA 思路替换原「自动寻优」占位页：
 *   配置搜索空间 → 启动 → 逐轮采样/建模/采集 → 收敛曲线与最优配置
 * 当前目标函数为模拟基准测试，仅用于演示算法流程，不连接真实硬件。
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
} from 'antd';
import {
  PlayCircleOutlined,
  PauseCircleOutlined,
  ReloadOutlined,
  ExperimentOutlined,
  ThunderboltOutlined,
  RiseOutlined,
  AimOutlined,
  InfoCircleOutlined,
} from '@ant-design/icons';
import ReactECharts from 'echarts-for-react';
import type { ColumnsType } from 'antd/es/table';
import {
  HeboEngine,
  DEFAULT_CONFIG,
  DEFAULT_PARAMS,
  DEFAULT_CONSTRAINTS,
  type AcquisitionKind,
  type HeboConfig,
  type SampleRecord,
  type EngineSnapshot,
} from './heboEngine';

const { Text } = Typography;

const acquisitionOptions: { value: AcquisitionKind; label: string; help: string }[] = [
  { value: 'lognei', label: 'qLogNEI 对数带噪期望提升', help: '带噪实测更稳，后期精调梯度平滑，推荐默认' },
  { value: 'ei', label: 'EI 期望改进', help: '兼顾利用与探索，最常用' },
  { value: 'pi', label: 'PI 改进概率', help: '偏保守，聚焦可能优于当前最优的区域' },
  { value: 'ucb', label: 'UCB 置信上界', help: '用 kappa 控制探索强度，越大越爱探索' },
];

const HeboDemoPanel: React.FC = () => {
  const [form] = Form.useForm<HeboConfig>();
  const [config, setConfig] = useState<HeboConfig>(DEFAULT_CONFIG);
  const [snapshot, setSnapshot] = useState<EngineSnapshot | null>(null);
  const [running, setRunning] = useState(false);
  const engineRef = useRef<HeboEngine | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const stopTimer = () => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  };

  const reset = (nextConfig: HeboConfig = config) => {
    stopTimer();
    setRunning(false);
    engineRef.current = new HeboEngine(nextConfig, DEFAULT_PARAMS, DEFAULT_CONSTRAINTS);
    setSnapshot(engineRef.current.getSnapshot());
  };

  useEffect(() => {
    reset(DEFAULT_CONFIG);
    return () => stopTimer();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const start = () => {
    if (!engineRef.current) return;
    if (engineRef.current.getSnapshot().finished) {
      reset(config);
    }
    setRunning(true);
  };

  const pause = () => {
    setRunning(false);
  };

  // 运行循环：每 260ms 推进一轮
  useEffect(() => {
    if (!running) {
      stopTimer();
      return;
    }
    timerRef.current = setInterval(() => {
      const engine = engineRef.current;
      if (!engine) return;
      const rec = engine.step();
      const snap = engine.getSnapshot();
      setSnapshot(snap);
      if (!rec || snap.finished) {
        stopTimer();
        setRunning(false);
      }
    }, 260);
    return () => stopTimer();
  }, [running]);

  const applyConfig = () => {
    const values = form.getFieldsValue();
    const next: HeboConfig = {
      ...config,
      maxIterations: Number(values.maxIterations ?? config.maxIterations),
      initSamples: Number(values.initSamples ?? config.initSamples),
      kappa: Number(values.kappa ?? config.kappa),
      acquisition: (values.acquisition ?? config.acquisition) as AcquisitionKind,
      noise: Number(values.noise ?? config.noise),
      seed: Number(values.seed ?? config.seed),
    };
    setConfig(next);
    reset(next);
  };

  const best = snapshot?.best;
  const defaultScore = snapshot?.defaultScore ?? 0;
  const improvement = best ? ((best.score - defaultScore) / defaultScore) * 100 : 0;
  const progress = snapshot ? Math.round((snapshot.iteration / config.maxIterations) * 100) : 0;

  const convergenceOption = useMemo(() => {
    const pts = snapshot?.convergence ?? [];
    return {
      grid: { top: 42, right: 56, bottom: 34, left: 58 },
      tooltip: { trigger: 'axis', axisPointer: { type: 'cross' } },
      legend: { data: ['历史最优分数', '本轮平均分数', '预测不确定度'], top: 8, textStyle: { fontSize: 11 } },
      xAxis: { type: 'value', name: '迭代', nameTextStyle: { fontSize: 11 }, splitLine: { show: false } },
      yAxis: [
        { type: 'value', name: '分数', nameTextStyle: { fontSize: 11 }, scale: true, splitLine: { lineStyle: { type: 'dashed' } } },
        { type: 'value', name: '不确定度', nameTextStyle: { fontSize: 11 }, splitLine: { show: false } },
      ],
      series: [
        {
          name: '历史最优分数',
          type: 'line',
          smooth: true,
          symbol: 'none',
          data: pts.map((p) => [p.iteration, p.best]),
          lineStyle: { width: 2.4, color: '#1677ff' },
          areaStyle: { color: 'rgba(22,119,255,0.12)' },
        },
        {
          name: '本轮平均分数',
          type: 'line',
          smooth: true,
          symbol: 'none',
          data: pts.map((p) => [p.iteration, p.mean]),
          lineStyle: { width: 1.4, color: '#52c41a', type: 'dashed' },
        },
        {
          name: '预测不确定度',
          type: 'line',
          yAxisIndex: 1,
          smooth: true,
          symbol: 'none',
          data: pts.map((p) => [p.iteration, p.uncertainty]),
          lineStyle: { width: 1.2, color: '#fa8c16' },
        },
      ],
    };
  }, [snapshot]);

  const importanceOption = useMemo(() => {
    const items = (snapshot?.importance ?? []).slice(0, 8).slice().reverse();
    return {
      grid: { top: 16, right: 30, bottom: 16, left: 190 },
      tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' }, valueFormatter: (v: number) => `${(v * 100).toFixed(1)}%` },
      xAxis: { type: 'value', axisLabel: { formatter: (v: number) => `${Math.round(v * 100)}%` }, splitLine: { lineStyle: { type: 'dashed' } } },
      yAxis: { type: 'category', data: items.map((i) => i.label), axisLabel: { fontSize: 10 } },
      series: [
        {
          type: 'bar',
          data: items.map((i) => i.importance),
          itemStyle: { color: '#1677ff', borderRadius: [0, 4, 4, 0] },
          barMaxWidth: 16,
        },
      ],
    };
  }, [snapshot]);

  const sampleColumns: ColumnsType<SampleRecord> = [
    { title: '#', dataIndex: 'iteration', width: 52, align: 'right' },
    {
      title: '来源',
      dataIndex: 'source',
      width: 78,
      render: (v: SampleRecord['source']) =>
        v === 'random' ? <Tag color="default">随机</Tag> : <Tag color="blue">模型建议</Tag>,
    },
    {
      title: '分数',
      dataIndex: 'score',
      width: 96,
      align: 'right',
      render: (v: number) => v.toFixed(1),
      sorter: (a, b) => a.score - b.score,
    },
    { title: '功耗(W)', dataIndex: 'power', width: 90, align: 'right', render: (v: number) => v.toFixed(1) },
    {
      title: '约束修复',
      dataIndex: 'repaired',
      render: (v: string[]) => (v.length ? <Tag color="orange">{v.length} 项</Tag> : <Text type="secondary">—</Text>),
    },
    {
      title: '预测 σ',
      dataIndex: 'predictedStd',
      width: 90,
      align: 'right',
      render: (v?: number) => (v === undefined ? <Text type="secondary">—</Text> : v.toFixed(1)),
    },
  ];

  const bestColumns: ColumnsType<{ key: string; label: string; group: string; def: number; best: number }> = [
    { title: '参数', dataIndex: 'label', ellipsis: true },
    {
      title: '类型',
      dataIndex: 'group',
      width: 76,
      render: (g: string) => (g === 'hardware' ? <Tag color="geekblue">寄存器</Tag> : <Tag color="cyan">软件</Tag>),
    },
    { title: '默认', dataIndex: 'def', width: 96, align: 'right' },
    {
      title: '最优',
      dataIndex: 'best',
      width: 96,
      align: 'right',
      render: (v: number, r) => (
        <Text strong style={{ color: v === r.def ? undefined : '#1677ff' }}>
          {v}
        </Text>
      ),
    },
    {
      title: '变化',
      key: 'delta',
      width: 90,
      align: 'right',
      render: (_, r) => {
        const d = r.best - r.def;
        if (d === 0) return <Text type="secondary">—</Text>;
        return <Text style={{ color: d > 0 ? '#52c41a' : '#ff4d4f' }}>{d > 0 ? `+${d}` : d}</Text>;
      },
    },
  ];

  const bestRows = useMemo(() => {
    if (!best) return [];
    return DEFAULT_PARAMS.map((p) => ({
      key: p.key,
      label: p.label,
      group: p.group,
      def: p.default,
      best: best.values[p.key],
    }));
  }, [best]);

  const recentSamples = useMemo(
    () => (snapshot?.samples ?? []).slice(-12).slice().reverse(),
    [snapshot],
  );

  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column', background: '#f5f5f5' }}>
      <div style={{ flex: 1, padding: 12, overflow: 'auto' }}>
        <Alert
          type="info"
          showIcon
          icon={<InfoCircleOutlined />}
          style={{ marginBottom: 12 }}
          message="演示模式：目标函数为模拟基准测试，用于展示 HEBO-EDA 寻优流程；后续可替换为真实寄存器下发 + SPEC 打分。"
        />
        <Row gutter={12} style={{ margin: 0 }}>
          {/* 左：配置 */}
          <Col span={7} style={{ paddingLeft: 0 }}>
            <Card
              size="small"
              title={<><ExperimentOutlined /> 寻优配置</>}
              style={{ marginBottom: 12 }}
            >
              <Form form={form} layout="vertical" initialValues={DEFAULT_CONFIG} size="small">
                <Form.Item label="最大迭代轮数" name="maxIterations" tooltip="每轮 = 一次配置评估">
                  <InputNumber min={10} max={300} step={10} style={{ width: '100%' }} />
                </Form.Item>
                <Form.Item label="冷启动采样数" name="initSamples" tooltip="前 N 轮用低差异序列随机采样，之后交给代理模型">
                  <InputNumber min={4} max={80} step={2} style={{ width: '100%' }} />
                </Form.Item>
                <Form.Item label="采集函数" name="acquisition">
                  <Select
                    options={acquisitionOptions.map((o) => ({
                      value: o.value,
                      label: (
                        <Space size={4}>
                          {o.label}
                          <Tooltip title={o.help}>
                            <InfoCircleOutlined style={{ color: '#999' }} />
                          </Tooltip>
                        </Space>
                      ),
                    }))}
                  />
                </Form.Item>
                <Form.Item label={`探索系数 kappa：${form.getFieldValue('kappa') ?? config.kappa}`} name="kappa" tooltip="仅 UCB 使用，越大越偏向探索">
                  <Slider min={0.5} max={5} step={0.1} />
                </Form.Item>
                <Form.Item label={`观测噪声：${((form.getFieldValue('noise') ?? config.noise) * 100).toFixed(1)}%`} name="noise">
                  <Slider min={0} max={0.1} step={0.005} />
                </Form.Item>
                <Form.Item label="随机种子" name="seed" tooltip="相同种子可复现同一寻优轨迹">
                  <InputNumber min={1} max={99999999} style={{ width: '100%' }} />
                </Form.Item>
              </Form>
              <Space wrap>
                <Button type="primary" icon={<PlayCircleOutlined />} onClick={() => { applyConfig(); start(); }} disabled={running}>
                  应用并开始
                </Button>
                <Button icon={<PauseCircleOutlined />} onClick={pause} disabled={!running}>
                  暂停
                </Button>
                <Button icon={<ReloadOutlined />} onClick={() => reset(config)}>
                  重置
                </Button>
              </Space>
            </Card>

            <Card size="small" title={<><AimOutlined /> 搜索空间</>}>
              <Space direction="vertical" size={4} style={{ width: '100%' }}>
                <div>
                  <Tag color="geekblue">寄存器</Tag>
                  <Text type="secondary">{DEFAULT_PARAMS.filter((p) => p.group === 'hardware').length} 个域段</Text>
                </div>
                <div>
                  <Tag color="cyan">软件</Tag>
                  <Text type="secondary">{DEFAULT_PARAMS.filter((p) => p.group === 'software').length} 个参数</Text>
                </div>
                <Divider style={{ margin: '8px 0' }} />
                <Text type="secondary" style={{ fontSize: 12 }}>约束（自动修复）：</Text>
                {DEFAULT_CONSTRAINTS.map((c) => (
                  <Text key={c.id} style={{ fontSize: 12 }}>
                    <Tag color="orange">约束</Tag>{c.label}
                  </Text>
                ))}
              </Space>
            </Card>
          </Col>

          {/* 右：可视化 */}
          <Col span={17} style={{ paddingRight: 0 }}>
            <Card size="small" style={{ marginBottom: 12 }}>
              <Row gutter={16} align="middle">
                <Col span={5}>
                  <Statistic title="迭代进度" value={snapshot?.iteration ?? 0} suffix={`/ ${config.maxIterations}`} />
                  <Progress percent={progress} size="small" showInfo={false} />
                </Col>
                <Col span={5}>
                  <Statistic
                    title="当前最优分数"
                    value={best ? Number(best.score.toFixed(1)) : 0}
                    prefix={<RiseOutlined />}
                    valueStyle={{ color: '#1677ff' }}
                  />
                </Col>
                <Col span={4}>
                  <Statistic
                    title="相对默认提升"
                    value={improvement}
                    precision={2}
                    suffix="%"
                    valueStyle={{ color: improvement > 0 ? '#52c41a' : '#999' }}
                  />
                </Col>
                <Col span={4}>
                  <Statistic title="默认配置分数" value={Number(defaultScore.toFixed(1))} valueStyle={{ color: '#999' }} />
                </Col>
                <Col span={6} style={{ textAlign: 'right' }}>
                  <Tag color={running ? 'processing' : snapshot?.finished ? 'success' : 'default'}>
                    {running ? '寻优中' : snapshot?.finished ? '已完成' : '就绪'}
                  </Tag>
                  {best && <div style={{ marginTop: 6 }}><Text type="secondary" style={{ fontSize: 12 }}>最优轮次 #{best.iteration}</Text></div>}
                </Col>
              </Row>
            </Card>

            <Card
              size="small"
              title={<><RiseOutlined /> 收敛曲线</>}
              style={{ marginBottom: 12 }}
              extra={<Text type="secondary" style={{ fontSize: 12 }}>蓝=历史最优 · 绿=本轮均值 · 橙=预测不确定度</Text>}
            >
              <ReactECharts option={convergenceOption} style={{ height: 300 }} notMerge />
            </Card>

            <Row gutter={12}>
              <Col span={14}>
                <Card
                  size="small"
                  title={<><ThunderboltOutlined /> 最优配置（对比默认值）</>}
                  style={{ marginBottom: 12 }}
                >
                  <Table
                    size="small"
                    columns={bestColumns}
                    dataSource={bestRows}
                    pagination={false}
                    scroll={{ y: 240 }}
                    locale={{ emptyText: '启动寻优后展示最优配置' }}
                  />
                </Card>
              </Col>
              <Col span={10}>
                <Card size="small" title={<><AimOutlined /> 参数重要性</>} style={{ marginBottom: 12 }}>
                  <ReactECharts option={importanceOption} style={{ height: 240 }} notMerge />
                </Card>
              </Col>
            </Row>

            <Card size="small" title={<><ExperimentOutlined /> 最近采样记录</>}>
              <Table
                size="small"
                columns={sampleColumns}
                dataSource={recentSamples}
                rowKey="iteration"
                pagination={false}
                scroll={{ y: 220 }}
                locale={{ emptyText: '暂无采样记录' }}
              />
            </Card>
          </Col>
        </Row>
      </div>
    </div>
  );
};

export default HeboDemoPanel;
