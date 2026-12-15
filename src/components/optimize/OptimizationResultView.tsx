'use client';

/** 寻优任务结果视图（任务中心详情页复用）
 *
 * 与自动寻优页右栏一致：进度指标、收敛曲线、最优配置对比默认值、
 * 参数重要性、采样记录。数据全部来自任务本身（job.config.optimization + job.results），
 * 因此从任务中心点进来也能看到完整寻优过程。
 */
import React, { useMemo } from 'react';
import { Card, Row, Col, Statistic, Progress, Tag, Table, Empty, Typography, Space } from 'antd';
import {
  RiseOutlined,
  AimOutlined,
  ThunderboltOutlined,
  ExperimentOutlined,
  LineChartOutlined,
} from '@ant-design/icons';
import ReactECharts from 'echarts-for-react';
import type { ColumnsType } from 'antd/es/table';
import type { Job } from '../../stores/testJobStore';
import OptimizeProcessCharts from './OptimizeProcessCharts';

const { Text } = Typography;

interface OptimizationResultViewProps {
  job: Job;
}

const OptimizationResultView: React.FC<OptimizationResultViewProps> = ({ job }) => {
  const opt = job.config.optimization;
  const params = useMemo(() => opt?.params ?? [], [opt]);
  const maxIterations = opt?.bayes.maxIterations ?? job.progress.totalIterations;

  const samples = useMemo(
    () => job.results.filter((r) => r.status === 'success').map((r) => ({
      iteration: r.iteration,
      values: Object.fromEntries(
        Object.entries(r.iterationValues || {}).map(([k, v]) => [k, Number(v)]),
      ),
      label: r.iterationLabel || params.map((p) => `${p.label}=${r.iterationValues?.[p.key] ?? '?'}`).join(', '),
      score: r.score,
      source: r.source ?? 'model',
      objectiveValues: r.objectiveValues,
      diagnostics: r.diagnostics,
      predictedMean: r.predictedMean,
      predictedStd: r.predictedStd,
    })),
    [job.results, params],
  );

  const convergence = useMemo(() => {
    const out: Array<{ iteration: number; best: number; mean: number }> = [];
    let best = -Infinity;
    let sum = 0;
    samples.forEach((s, i) => {
      best = Math.max(best, s.score);
      sum += s.score;
      out.push({ iteration: s.iteration, best, mean: sum / (i + 1) });
    });
    return out;
  }, [samples]);

  const bestSample = useMemo(
    () => samples.reduce<(typeof samples)[number] | undefined>(
      (acc, s) => (!acc || s.score > acc.score ? s : acc), undefined,
    ),
    [samples],
  );

  // 分数趋势曲线（与普通任务的性能分数趋势一致）：横坐标=参数组合，纵坐标=分数，逐点连线
  const scoreTrendOption = useMemo(() => {
    const labels = samples.map((s) => s.label);
    return {
      // 轮询刷新时不做入场动画，避免最优参考线和曲线反复重绘导致闪烁
      animation: false,
      title: { text: '分数趋势', left: 'center', textStyle: { fontSize: 14 } },
      tooltip: {
        trigger: 'axis',
        formatter: (list: Array<{ dataIndex: number; value: number }>) => {
          const idx = list[0]?.dataIndex ?? 0;
          const s = samples[idx];
          return `迭代：${s?.iteration ?? idx + 1}<br/>参数: ${labels[idx]}<br/>分数: ${s?.score ?? '--'}`;
        },
      },
      grid: { left: '3%', right: '4%', bottom: '3%', containLabel: true },
      xAxis: { type: 'category', name: '参数组合', data: labels, boundaryGap: false, axisLabel: { fontSize: 10 } },
      yAxis: { type: 'value', name: '分数', scale: true, splitLine: { lineStyle: { type: 'dashed' } } },
      series: [{
        name: '分数',
        type: 'line',
        data: samples.map((s) => s.score),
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
        markLine: bestSample ? {
          silent: true,
          symbol: 'none',
          lineStyle: { color: '#52c41a', type: 'dashed' },
          label: { formatter: '最优', fontSize: 10, color: '#52c41a' },
          data: [{ yAxis: bestSample.score }],
        } : undefined,
      }],
    };
  }, [samples, bestSample]);

  const importance = useMemo(() => {
    if (samples.length < 3) return [] as Array<{ key: string; label: string; importance: number }>;
    const scores = samples.map((s) => s.score);
    const meanY = scores.reduce((a, b) => a + b, 0) / scores.length;
    const varY = scores.reduce((a, b) => a + (b - meanY) ** 2, 0);
    const items = params.map((p) => {
      const xs = samples.map((s) => s.values[p.key] ?? 0);
      const meanX = xs.reduce((a, b) => a + b, 0) / xs.length;
      const varX = xs.reduce((a, b) => a + (b - meanX) ** 2, 0);
      let cov = 0;
      for (let i = 0; i < xs.length; i += 1) cov += (xs[i] - meanX) * (scores[i] - meanY);
      const corr = varX > 0 && varY > 0 ? Math.abs(cov / Math.sqrt(varX * varY)) : 0;
      return { key: p.key, label: p.label, importance: corr };
    });
    const total = items.reduce((a, b) => a + b.importance, 0) || 1;
    return items.map((it) => ({ ...it, importance: it.importance / total }))
      .sort((a, b) => b.importance - a.importance);
  }, [samples, params]);

  const iteration = job.progress.currentIteration || samples.length;
  const progress = maxIterations > 0 ? Math.round((iteration / maxIterations) * 100) : 0;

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
      { name: '历史最优分数', type: 'line', smooth: true, symbol: 'none', data: convergence.map((p) => [p.iteration, p.best]), lineStyle: { width: 2.4, color: '#1677ff' }, areaStyle: { color: 'rgba(22,119,255,0.12)' } },
      { name: '本轮平均分数', type: 'line', smooth: true, symbol: 'none', data: convergence.map((p) => [p.iteration, p.mean]), lineStyle: { width: 1.4, color: '#52c41a', type: 'dashed' } },
    ],
  }), [convergence]);

  const importanceOption = useMemo(() => {
    const items = importance.slice(0, 8).slice().reverse();
    return {
      grid: { top: 16, right: 30, bottom: 16, left: 150 },
      tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' }, valueFormatter: (v: number) => `${(v * 100).toFixed(1)}%` },
      xAxis: { type: 'value', axisLabel: { formatter: (v: number) => `${Math.round(v * 100)}%` }, splitLine: { lineStyle: { type: 'dashed' } } },
      yAxis: { type: 'category', data: items.map((i) => i.label), axisLabel: { fontSize: 10 } },
      series: [{ type: 'bar', data: items.map((i) => i.importance), itemStyle: { color: '#1677ff', borderRadius: [0, 4, 4, 0] }, barMaxWidth: 16 }],
    };
  }, [importance]);


  // 默认配置基准：优先取首轮默认值评估结果，缺失时回退到第一条样本
  const defaultSample = useMemo(
    () => samples.find((s) => s.source === 'default') ?? samples[0],
    [samples],
  );

  // 当前最优相对默认配置的提升百分比
  const improvement = useMemo(() => {
    if (!bestSample || !defaultSample) return null;
    if (!(defaultSample.score > 0)) return null;
    return ((bestSample.score - defaultSample.score) / defaultSample.score) * 100;
  }, [bestSample, defaultSample]);

  const bestColumns: ColumnsType<{ key: string; label: string; def: number; best: number }> = [
    { title: '参数', dataIndex: 'label', ellipsis: true },
    { title: '默认', dataIndex: 'def', width: 90, align: 'right' },
    { title: '最优', dataIndex: 'best', width: 90, align: 'right', render: (v: number, r) => <Text strong style={{ color: v === r.def ? undefined : '#1677ff' }}>{v}</Text> },
  ];

  const bestRows = useMemo(() => (bestSample ? params.map((p) => ({
    key: p.key, label: p.label, def: p.default, best: bestSample.values[p.key] ?? p.default,
  })) : []), [bestSample, params]);

  const sampleColumns: ColumnsType<{ iteration: number; score: number; source: string; objectiveValues?: Record<string, number> }> = [
    { title: '#', dataIndex: 'iteration', width: 52, align: 'right' },
    {
      title: '来源', dataIndex: 'source', width: 92,
      render: (v: string) => (v === 'default' ? <Tag color="gold">默认值</Tag> : v === 'random' ? <Tag>随机</Tag> : <Tag color="blue">模型</Tag>),
    },
    { title: '目标值', dataIndex: 'score', width: 100, align: 'right', render: (v: number) => v.toFixed(2) },
    {
      title: '目标明细', key: 'objective', ellipsis: true,
      render: (_: unknown, r) => {
        const entries = Object.entries(r.objectiveValues || {});
        if (entries.length === 0) return <Text type="secondary">-</Text>;
        return (
          <Space size={[4, 4]} wrap>
            {entries.map(([k, v]) => <Tag key={k}>{k}: {Number(v).toFixed(2)}</Tag>)}
          </Space>
        );
      },
    },
  ];

  return (
    <div>
      <Card size="small" style={{ marginBottom: 12 }}>
        <Row gutter={16} align="middle">
          <Col span={6}>
            <Statistic title="迭代进度" value={iteration} suffix={`/ ${maxIterations}`} />
            <Progress percent={progress} size="small" showInfo={false} />
          </Col>
          <Col span={6}>
            <Statistic title="当前最优分数" value={bestSample ? Number(bestSample.score.toFixed(1)) : 0} prefix={<RiseOutlined />} valueStyle={{ color: '#1677ff' }} />
          </Col>
          <Col span={5}>
            <Statistic title="已评估轮次" value={samples.length} />
          </Col>
          <Col span={7} style={{ textAlign: 'right' }}>
            <Tag color={job.status === 'running' ? 'processing' : job.status === 'completed' ? 'success' : 'default'}>
              {({ queued: '排队中', running: '寻优中', completed: '已完成', aborted: '已中止', error: '失败', pending: '待启动' } as Record<string, string>)[job.status] ?? job.status}
            </Tag>
            {job.progress.currentLabel && (
              <div style={{ marginTop: 6 }}><Text type="secondary" style={{ fontSize: 12 }}>{job.progress.currentLabel}</Text></div>
            )}
          </Col>
        </Row>
      </Card>

      <Card size="small" title={<><RiseOutlined /> 收敛曲线</>} style={{ marginBottom: 12 }}
        extra={<Text type="secondary" style={{ fontSize: 12 }}>蓝=历史最优 · 绿=本轮均值</Text>}>
        {convergence.length > 0
          ? <ReactECharts option={convergenceOption} style={{ height: 300 }} notMerge />
          : <Empty description="暂无收敛数据" image={Empty.PRESENTED_IMAGE_SIMPLE} style={{ padding: 60 }} />}
      </Card>

      <Card
        size="small"
        title={<><LineChartOutlined /> 分数趋势（按参数组合）</>}
        style={{ marginBottom: 12 }}
        extra={<Text type="secondary" style={{ fontSize: 12 }}>横轴=每轮参数组合 · 纵轴=分数</Text>}
      >
        {samples.length > 0
          ? <ReactECharts option={scoreTrendOption} style={{ height: 300 }} notMerge />
          : <Empty description="暂无采样数据" image={Empty.PRESENTED_IMAGE_SIMPLE} style={{ padding: 60 }} />}
      </Card>

      {/* —— 搜索过程可视化（共享组件）：它每轮在做什么、是否真在朝更优收敛 —— */}
      <OptimizeProcessCharts results={job.results} params={params} />

      <Row gutter={12}>
        <Col span={14}>
          <Card size="small" title={<><ThunderboltOutlined /> 最优配置（对比默认值）</>} style={{ marginBottom: 12 }}>
            <Row gutter={12} style={{ marginBottom: 12 }}>
              <Col span={8}>
                <Statistic title="默认配置分数" value={defaultSample ? Number(defaultSample.score.toFixed(2)) : 0} />
              </Col>
              <Col span={8}>
                <Statistic title="当前最优分数" value={bestSample ? Number(bestSample.score.toFixed(2)) : 0} valueStyle={{ color: '#1677ff' }} />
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
              locale={{ emptyText: '暂无结果' }} />
          </Card>
        </Col>
        <Col span={10}>
          <Card size="small" title={<><AimOutlined /> 参数重要性</>} style={{ marginBottom: 12 }}>
            {importance.length > 0
              ? <ReactECharts option={importanceOption} style={{ height: 240 }} notMerge />
              : <Empty description="至少 3 轮后展示" image={Empty.PRESENTED_IMAGE_SIMPLE} style={{ padding: 60 }} />}
          </Card>
        </Col>
      </Row>

      <Card size="small" title={<><ExperimentOutlined /> 采样记录</>}>
        <Table<{ iteration: number; score: number; source: string; objectiveValues?: Record<string, number> }>
          size="small" columns={sampleColumns} dataSource={samples.slice(-12).slice().reverse()}
          rowKey="iteration" pagination={false} scroll={{ y: 220 }} locale={{ emptyText: '暂无采样记录' }} />
      </Card>
    </div>
  );
};

export default OptimizationResultView;
