'use client';

/** 寻优过程可视化（共享组件）
 *
 * 由 JobResult[] 驱动，展示「算法每轮在做什么、是否朝更优收敛」：
 *   1. 探索来源构成（default/random/model 饼图）
 *   2. 噪声趋势（每轮拟合的相对噪声 + 复测阈值参考线）
 *   3. 超参数趋势（逐维 lengthscale + 信号方差占比）
 *   4. 模型预测 vs 实测（散点 + y=x + 拟合斜率）
 *
 * 同时用于任务详情页（OptimizationResultView）与自动寻优页实时右栏
 * （BayesOptimizePanel）。旧任务无 diagnostics 字段时优雅降级为空态。
 */
import React, { useMemo } from 'react';
import { Card, Row, Col, Empty, Typography, Space } from 'antd';
import { DashboardOutlined, DotChartOutlined, AimOutlined } from '@ant-design/icons';
import ReactECharts from 'echarts-for-react';
import type { JobResult } from '../../stores/testJobStore';

const { Text } = Typography;

/** 仅需 label/key 的最小参数形态（与 ParamSpec 兼容） */
interface ProcessParam {
  key: string;
  label: string;
}

interface OptimizeProcessChartsProps {
  /** 任务的原始结果数组（组件内部自行筛选 success / 有诊断的轮次） */
  results: JobResult[];
  /** 原始参数列表，用于把展开维 key 映射回显示名 */
  params: ProcessParam[];
  /** 卡片尺寸：compact 用于窄容器（右栏），默认宽松 */
  compact?: boolean;
}

const OptimizeProcessCharts: React.FC<OptimizeProcessChartsProps> = ({ results, params, compact }) => {
  const samples = useMemo(
    () => results.filter((r) => r.status === 'success'),
    [results],
  );

  const diagSamples = useMemo(() => samples.filter((s) => !!s.diagnostics), [samples]);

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

  // 1) 来源构成
  const sourceCounts = useMemo(() => {
    const c: Record<string, number> = { default: 0, random: 0, model: 0 };
    samples.forEach((s) => { const k = s.source ?? 'model'; c[k] = (c[k] ?? 0) + 1; });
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

  // 2) 噪声趋势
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

  // 3) 超参数趋势
  const hyperOption = useMemo(() => {
    const first = diagSamples[0]?.diagnostics;
    const keys = first?.paramKeys ?? [];
    const colors = ['#1677ff', '#52c41a', '#faad14', '#eb2f96', '#722ed1', '#13c2c2', '#fa541c', '#2f54eb'];
    const lsSeries = keys.map((k, i) => ({
      name: paramLabelOf(k),
      type: 'line' as const,
      smooth: true,
      symbol: 'none',
      yAxisIndex: 0,
      data: diagSamples.map((s) => [s.iteration, s.diagnostics?.lengthscales?.[i] ?? null]),
      lineStyle: { width: 1.6, color: colors[i % colors.length] },
      itemStyle: { color: colors[i % colors.length] },
    }));
    const svSeries = {
      name: '信号方差占比', type: 'line' as const, smooth: true, symbol: 'none', yAxisIndex: 1,
      data: diagSamples.map((s) => [s.iteration, s.diagnostics?.signalVar ?? null]),
      lineStyle: { width: 2, color: '#00000033', type: 'dashed' as const }, itemStyle: { color: '#999' },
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

  // 4) 预测 vs 实测
  const predSamples = useMemo(
    () => samples.filter((s) => s.source === 'model' && typeof s.predictedMean === 'number'),
    [samples],
  );
  const predOption = useMemo(() => {
    const pts = predSamples.map((s) => [s.predictedMean as number, s.score]);
    const all = pts.flat();
    const lo = all.length ? Math.min(...all) : 0;
    const hi = all.length ? Math.max(...all) : 1;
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
        { name: '预测vs实测', type: 'scatter' as const, data: pts, symbolSize: 7, itemStyle: { color: '#1677ff', opacity: 0.75 } },
        {
          name: 'y=x（理想）', type: 'line' as const, data: [[lo, lo], [hi, hi]], symbol: 'none',
          lineStyle: { color: '#52c41a', type: 'dashed' as const, width: 1 }, tooltip: { show: false },
        },
        ...(Number.isFinite(slope) ? [{
          name: `拟合斜率 ${slope.toFixed(2)}`, type: 'line' as const, symbol: 'none',
          data: [[lo, slope * lo + intercept], [hi, slope * hi + intercept]],
          lineStyle: { color: '#fa8c16', width: 1 }, tooltip: { show: false },
        }] : []),
      ],
    };
  }, [predSamples]);

  const chartH = compact ? 200 : 240;

  return (
    <>
      <Card size="small" title={<><DashboardOutlined /> 搜索过程（模型状态）</>} style={{ marginBottom: 12 }}
        extra={<Text type="secondary" style={{ fontSize: 12 }}>仅模型阶段有超参/噪声记录</Text>}>
        {diagSamples.length === 0
          ? <Empty description="暂无模型诊断数据（旧任务或冷启动阶段）" image={Empty.PRESENTED_IMAGE_SIMPLE} style={{ padding: compact ? 24 : 40 }} />
          : (
            <Row gutter={12}>
              <Col span={compact ? 24 : 7}>
                <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>探索来源构成</div>
                <ReactECharts option={sourceOption} style={{ height: chartH }} notMerge />
              </Col>
              <Col span={compact ? 24 : 17}>
                <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>噪声趋势（相对噪声 = 测量抖动 / 分数标准差）</div>
                <ReactECharts option={noiseOption} style={{ height: chartH }} notMerge />
              </Col>
            </Row>
          )}
      </Card>

      {diagSamples.length > 0 && (
        <Card size="small" title={<><DotChartOutlined /> 超参数趋势（每维 lengthscale）</>} style={{ marginBottom: 12 }}
          extra={<Text type="secondary" style={{ fontSize: 12 }}>越低越敏感；虚线=信号占比</Text>}>
          <ReactECharts option={hyperOption} style={{ height: compact ? 260 : 320 }} notMerge />
        </Card>
      )}

      {predSamples.length > 0 && (
        <Card size="small" title={<><AimOutlined /> 模型预测 vs 实测</>} style={{ marginBottom: 12 }}
          extra={<Text type="secondary" style={{ fontSize: 12 }}>贴近 y=x、斜率≈1 说明模型准</Text>}>
          <ReactECharts option={predOption} style={{ height: compact ? 260 : 320 }} notMerge />
        </Card>
      )}
    </>
  );
};

export default OptimizeProcessCharts;
