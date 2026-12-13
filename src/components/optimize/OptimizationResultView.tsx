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
  DashboardOutlined,
  DotChartOutlined,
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

  // 有诊断数据的轮次（模型阶段）。冷启动轮次没有 diagnostics。
  const diagSamples = useMemo(
    () => samples.filter((s) => !!s.diagnostics),
    [samples],
  );

  // 参数 key → 显示名（拆 bit 的展开维 key 形如 `key#0`，映射回原参数名并标注 bit）
  const paramLabelOf = useMemo(() => {
    const m = new Map<string, string>();
    params.forEach((p) => m.set(p.key, p.label));
    return (k: string) => {
      if (m.has(k)) return m.get(k)!;
      const sep = k.indexOf('#');
      if (sep > 0) {
        const base = k.slice(0, sep);
        const bit = k.slice(sep + 1);
        return `${m.get(base) ?? base}·bit${bit}`;
      }
      return k;
    };
  }, [params]);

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

  // —— 过程可视化：来源构成 / 噪声趋势 / 超参数趋势 / 预测 vs 实测 ——

  // 1) 来源构成：default/random/model 各多少轮
  const sourceCounts = useMemo(() => {
    const c = { default: 0, random: 0, model: 0 } as Record<string, number>;
    samples.forEach((s) => { c[s.source] = (c[s.source] ?? 0) + 1; });
    return c;
  }, [samples]);

  const sourceOption = useMemo(() => ({
    animation: false,
    tooltip: { trigger: 'item', formatter: '{b}: {c} 轮 ({d}%)' },
    legend: { bottom: 0, textStyle: { fontSize: 11 } },
    series: [{
      type: 'pie', radius: ['45%', '70%'], center: ['50%', '45%'], avoidLabelOverlap: true,
      label: { show: true, fontSize: 11, formatter: '{b}\n{c}' },
      data: [
        { name: '默认值基准', value: sourceCounts.default ?? 0, itemStyle: { color: '#faad14' } },
        { name: '随机探索', value: sourceCounts.random ?? 0, itemStyle: { color: '#8c8c8c' } },
        { name: '模型建议', value: sourceCounts.model ?? 0, itemStyle: { color: '#1677ff' } },
      ].filter((d) => d.value > 0),
    }],
  }), [sourceCounts]);

  // 2) 噪声趋势：每轮拟合的相对噪声（噪声 sd / y 标准差），带噪声触发复测的阈值参考线
  const noiseOption = useMemo(() => ({
    animation: false,
    grid: { top: 30, right: 30, bottom: 30, left: 56 },
    tooltip: { trigger: 'axis', formatter: (l: Array<{ axisValue: number; value: [number, number] }>) => `迭代 ${Math.round(l[0]?.axisValue ?? 0)}<br/>相对噪声: ${(Number(l[0]?.value?.[1] ?? 0) * 100).toFixed(2)}%` },
    xAxis: { type: 'value', name: '迭代', minInterval: 1, axisLabel: { formatter: (v: number) => String(Math.round(v)) } },
    yAxis: { type: 'value', name: '相对噪声', axisLabel: { formatter: (v: number) => `${(v * 100).toFixed(1)}%` }, splitLine: { lineStyle: { type: 'dashed' } } },
    series: [{
      name: '相对噪声', type: 'line', smooth: true, symbol: 'circle', symbolSize: 4,
      data: diagSamples.map((s) => [s.iteration, s.diagnostics?.relNoise ?? 0]),
      lineStyle: { color: '#fa8c16', width: 2 }, itemStyle: { color: '#fa8c16' },
      markLine: {
        silent: true, symbol: 'none', lineStyle: { type: 'dashed', color: '#bfbfbf' },
        data: [
          { yAxis: 0.08, label: { formatter: '触发复测 8%', fontSize: 10, color: '#8c8c8c' } },
          { yAxis: 0.25, label: { formatter: '高频复测 25%', fontSize: 10, color: '#8c8c8c' } },
        ],
      },
    }],
  }), [diagSamples]);

  // 3) 超参数趋势：每维 lengthscale（归一化尺度）随迭代变化。ARD 时会明显分叉——
  //    越小说明该参数越敏感。同时用双轴叠加 signalVar（信号占比）。
  const hyperOption = useMemo(() => {
    const first = diagSamples[0]?.diagnostics;
    const keys = first?.paramKeys ?? [];
    const colors = ['#1677ff', '#52c41a', '#faad14', '#eb2f96', '#722ed1', '#13c2c2', '#fa541c', '#2f54eb'];
    const lsSeries = keys.map((k, i) => ({
      name: paramLabelOf(k),
      type: 'line',
      smooth: true,
      symbol: 'none',
      yAxisIndex: 0,
      data: diagSamples.map((s) => [s.iteration, s.diagnostics?.lengthscales?.[i] ?? null]),
      lineStyle: { width: 1.6, color: colors[i % colors.length] },
      itemStyle: { color: colors[i % colors.length] },
    }));
    const svSeries = {
      name: '信号方差占比', type: 'line', smooth: true, symbol: 'none', yAxisIndex: 1,
      data: diagSamples.map((s) => [s.iteration, s.diagnostics?.signalVar ?? null]),
      lineStyle: { width: 2, color: '#00000033', type: 'dashed' }, itemStyle: { color: '#999' },
    };
    return {
      animation: false,
      grid: { top: 34, right: 56, bottom: 30, left: 56 },
      tooltip: { trigger: 'axis' },
      legend: { type: 'scroll', top: 4, textStyle: { fontSize: 10 } },
      xAxis: { type: 'value', name: '迭代', minInterval: 1, axisLabel: { formatter: (v: number) => String(Math.round(v)) } },
      yAxis: [
        { type: 'value', name: 'lengthscale', scale: true, axisLabel: { fontSize: 10 }, splitLine: { lineStyle: { type: 'dashed' } } },
        { type: 'value', name: '信号占比', min: 0, max: 1.5, axisLabel: { fontSize: 10, formatter: (v: number) => v.toFixed(2) }, splitLine: { show: false } },
      ],
      series: [...lsSeries, svSeries],
    };
  }, [diagSamples, paramLabelOf]);

  // 4) 预测 vs 实测：模型阶段每轮的 预测均值 vs 实际分数。点越贴近 y=x 说明模型越准。
  const predSamples = useMemo(
    () => samples.filter((s) => s.source === 'model' && typeof s.predictedMean === 'number'),
    [samples],
  );
  const predOption = useMemo(() => {
    const pts = predSamples.map((s) => [s.predictedMean as number, s.score]);
    const all = pts.flat();
    const lo = all.length ? Math.min(...all) : 0;
    const hi = all.length ? Math.max(...all) : 1;
    // 拟合一条最小二乘线，给出斜率（接近 1 = 模型校准良好）
    let slope = NaN; let intercept = NaN;
    if (pts.length >= 2) {
      const xs = pts.map((p) => p[0]); const ys = pts.map((p) => p[1]);
      const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
      const my = ys.reduce((a, b) => a + b, 0) / ys.length;
      let sxx = 0, sxy = 0;
      for (let i = 0; i < xs.length; i += 1) { sxx += (xs[i] - mx) ** 2; sxy += (xs[i] - mx) * (ys[i] - my); }
      if (sxx > 1e-9) { slope = sxy / sxx; intercept = my - slope * mx; }
    }
    return {
      animation: false,
      grid: { top: 30, right: 30, bottom: 40, left: 56 },
      tooltip: { formatter: (p: { value: [number, number] }) => `预测 ${p.value[0].toFixed(2)}<br/>实测 ${p.value[1].toFixed(2)}` },
      xAxis: { type: 'value', name: '模型预测', min: lo, max: hi, splitLine: { lineStyle: { type: 'dashed' } } },
      yAxis: { type: 'value', name: '实测', min: lo, max: hi, splitLine: { lineStyle: { type: 'dashed' } } },
      series: [
        { name: '预测vs实测', type: 'scatter', data: pts, symbolSize: 7, itemStyle: { color: '#1677ff', opacity: 0.75 } },
        {
          name: 'y=x（理想）', type: 'line', data: [[lo, lo], [hi, hi]], symbol: 'none',
          lineStyle: { color: '#52c41a', type: 'dashed', width: 1 }, tooltip: { show: false },
        },
        ...(Number.isFinite(slope) ? [{
          name: `拟合斜率 ${slope.toFixed(2)}`, type: 'line' as const, symbol: 'none',
          data: [[lo, slope * lo + intercept], [hi, slope * hi + intercept]],
          lineStyle: { color: '#fa8c16', width: 1 }, tooltip: { show: false },
        }] : []),
      ],
    };
  }, [predSamples]);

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

      {/* —— 搜索过程可视化：它每轮在做什么、是否真在朝更优收敛 —— */}
      <Card size="small" title={<><DashboardOutlined /> 搜索过程（模型状态）</>} style={{ marginBottom: 12 }}
        extra={<Text type="secondary" style={{ fontSize: 12 }}>仅模型阶段有超参/噪声记录；旧任务（加此功能前）为空</Text>}>
        {diagSamples.length === 0
          ? <Empty description="暂无模型诊断数据（旧任务或冷启动阶段）" image={Empty.PRESENTED_IMAGE_SIMPLE} style={{ padding: 40 }} />
          : (
            <Row gutter={12}>
              <Col span={7}>
                <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>探索来源构成</div>
                <ReactECharts option={sourceOption} style={{ height: 240 }} notMerge />
              </Col>
              <Col span={17}>
                <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>噪声趋势（相对噪声 = 测量抖动 / 分数标准差）</div>
                <ReactECharts option={noiseOption} style={{ height: 240 }} notMerge />
              </Col>
            </Row>
          )}
      </Card>

      {diagSamples.length > 0 && (
        <Card size="small" title={<><DotChartOutlined /> 超参数趋势（每维 lengthscale，归一化尺度）</>} style={{ marginBottom: 12 }}
          extra={<Text type="secondary" style={{ fontSize: 12 }}>曲线越低=该参数越敏感；虚线=信号方差占比（越接近1越可信）</Text>}>
          <ReactECharts option={hyperOption} style={{ height: 320 }} notMerge />
        </Card>
      )}

      {predSamples.length > 0 && (
        <Card size="small" title={<><AimOutlined /> 模型预测 vs 实测（检验模型是否在正确指路）</>} style={{ marginBottom: 12 }}
          extra={<Text type="secondary" style={{ fontSize: 12 }}>点越贴近绿虚线 y=x、橙线斜率越接近 1，说明模型越准</Text>}>
          <ReactECharts option={predOption} style={{ height: 320 }} notMerge />
        </Card>
      )}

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
