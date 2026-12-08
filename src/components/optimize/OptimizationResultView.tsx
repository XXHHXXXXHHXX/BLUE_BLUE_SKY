'use client';

/** 寻优任务结果视图（任务中心详情页复用）
 *
 * 与自动寻优页右栏一致：进度指标、收敛曲线、最优配置对比默认值、
 * 参数重要性、采样记录。数据全部来自任务本身（job.config.optimization + job.results），
 * 因此从任务中心点进来也能看到完整寻优过程。
 */
import React, { useMemo } from 'react';
import { Card, Row, Col, Statistic, Progress, Tag, Table, Empty, Typography } from 'antd';
import {
  RiseOutlined,
  AimOutlined,
  ThunderboltOutlined,
  ExperimentOutlined,
} from '@ant-design/icons';
import ReactECharts from 'echarts-for-react';
import type { ColumnsType } from 'antd/es/table';
import type { Job } from '../../stores/testJobStore';

const { Text } = Typography;

interface OptimizationResultViewProps {
  job: Job;
}

const OptimizationResultView: React.FC<OptimizationResultViewProps> = ({ job }) => {
  const opt = job.config.optimization;
  const params = opt?.params ?? [];
  const maxIterations = opt?.bayes.maxIterations ?? job.progress.totalIterations;

  const samples = useMemo(
    () => job.results.filter((r) => r.status === 'success').map((r) => ({
      iteration: r.iteration,
      values: Object.fromEntries(
        Object.entries(r.iterationValues || {}).map(([k, v]) => [k, Number(v)]),
      ),
      score: r.score,
      power: r.power,
      source: r.source ?? 'model',
    })),
    [job.results],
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
    grid: { top: 42, right: 56, bottom: 34, left: 58 },
    tooltip: { trigger: 'axis', axisPointer: { type: 'cross' } },
    legend: { data: ['历史最优分数', '本轮平均分数'], top: 8, textStyle: { fontSize: 11 } },
    xAxis: { type: 'value', name: '迭代', nameTextStyle: { fontSize: 11 }, splitLine: { show: false } },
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

  const bestColumns: ColumnsType<{ key: string; label: string; def: number; best: number }> = [
    { title: '参数', dataIndex: 'label', ellipsis: true },
    { title: '默认', dataIndex: 'def', width: 90, align: 'right' },
    { title: '最优', dataIndex: 'best', width: 90, align: 'right', render: (v: number, r) => <Text strong style={{ color: v === r.def ? undefined : '#1677ff' }}>{v}</Text> },
  ];

  const bestRows = useMemo(() => (bestSample ? params.map((p) => ({
    key: p.key, label: p.label, def: p.default, best: bestSample.values[p.key] ?? p.default,
  })) : []), [bestSample, params]);

  const sampleColumns: ColumnsType<{ iteration: number; score: number; power: number; source: string }> = [
    { title: '#', dataIndex: 'iteration', width: 52, align: 'right' },
    {
      title: '来源', dataIndex: 'source', width: 92,
      render: (v: string) => (v === 'default' ? <Tag color="gold">默认值</Tag> : v === 'random' ? <Tag>随机</Tag> : <Tag color="blue">模型</Tag>),
    },
    { title: '分数', dataIndex: 'score', width: 100, align: 'right', render: (v: number) => v.toFixed(1) },
    { title: '功耗(W)', dataIndex: 'power', width: 90, align: 'right', render: (v: number) => (Number.isFinite(v) ? v.toFixed(1) : '—') },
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

      <Row gutter={12}>
        <Col span={14}>
          <Card size="small" title={<><ThunderboltOutlined /> 最优配置（对比默认值）</>} style={{ marginBottom: 12 }}>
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
        <Table size="small" columns={sampleColumns} dataSource={samples.slice(-12).slice().reverse()}
          rowKey="iteration" pagination={false} scroll={{ y: 220 }} locale={{ emptyText: '暂无采样记录' }} />
      </Card>
    </div>
  );
};

export default OptimizationResultView;
