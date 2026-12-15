'use client';

/** 多目标寻优结果视图（任务中心详情页复用）
 *
 * 与多目标寻优页右栏一致：帕累托前沿散点、超体积收敛、非支配解表。
 * 数据来自任务本身（job.config.optimization.multi + job.results[].objectiveValues）。
 */
import React, { useMemo } from 'react';
import { Card, Row, Col, Statistic, Tag, Table, Empty, Typography } from 'antd';
import { ApartmentOutlined, ThunderboltOutlined, AimOutlined } from '@ant-design/icons';
import ReactECharts from 'echarts-for-react';
import type { ColumnsType } from 'antd/es/table';
import type { Job } from '../../stores/testJobStore';
import { computeParetoFront, hypervolume, type ParetoPoint } from '../../utils/multiObjective';

const { Text } = Typography;

interface MultiObjectiveResultViewProps {
  job: Job;
}

const MultiObjectiveResultView: React.FC<MultiObjectiveResultViewProps> = ({ job }) => {
  const opt = job.config.optimization;
  const multi = opt?.multi;
  const terms = useMemo(() => multi?.terms ?? [], [multi]);
  const maxIterations = multi?.maxIterations ?? job.progress.totalIterations;

  const samples = useMemo(
    () => job.results
      .filter((r) => r.status === 'success' && r.objectiveValues)
      .map((r) => ({
        iteration: r.iteration,
        values: Object.fromEntries(
          Object.entries(r.iterationValues || {}).map(([k, v]) => [k, Number(v)]),
        ),
        objectives: r.objectiveValues || {},
      })),
    [job.results],
  );

  const front: ParetoPoint[] = useMemo(
    () => computeParetoFront(samples, terms.map((t) => ({
      key: t.key, label: t.label, source: t.source, direction: t.direction,
    }))),
    [samples, terms],
  );

  const iteration = job.progress.currentIteration || samples.length;
  const progress = maxIterations > 0 ? Math.round((iteration / maxIterations) * 100) : 0;

  const hvOption = useMemo(() => {
    if (terms.length < 2 || samples.length === 0) return null;
    const mins: number[] = [];
    const maxs: number[] = [];
    for (const t of terms) {
      const vals = samples.map((s) => s.objectives[t.key]).filter((v) => Number.isFinite(v));
      mins.push(Math.min(...vals));
      maxs.push(Math.max(...vals));
    }
    const toMin = (obj: Record<string, number>) => terms.map((t, d) => {
      const span = maxs[d] - mins[d] || 1;
      const n = (obj[t.key] - mins[d]) / span;
      return t.direction === 'min' ? n : 1 - n;
    });
    const ref = new Array(terms.length).fill(1.1);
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
  }, [samples, terms]);

  const paretoOption = useMemo(() => {
    if (terms.length < 2 || samples.length === 0) return null;
    const t0 = terms[0];
    const t1 = terms[1];
    const frontIters = new Set(front.map((f) => f.iteration));
    const allPoints = samples.map((s) => ({
      value: [s.objectives[t0.key], s.objectives[t1.key]],
      iteration: s.iteration,
      isFront: frontIters.has(s.iteration),
    }));
    const sortedFront = allPoints.filter((p) => p.isFront).map((p) => p.value).sort((a, b) => a[0] - b[0]);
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
        { name: '全部样本', type: 'scatter', symbolSize: 8, data: allPoints.filter((p) => !p.isFront).map((p) => ({ value: p.value, iteration: p.iteration })), itemStyle: { color: 'rgba(140,140,140,0.55)' } },
        { name: '帕累托前沿', type: 'scatter', symbolSize: 14, data: sortedFront.map((v) => ({ value: v })), itemStyle: { color: '#722ed1', borderColor: '#fff', borderWidth: 1 } },
        { name: '前沿连线', type: 'line', data: sortedFront, smooth: true, symbol: 'none', lineStyle: { width: 2, color: '#722ed1', type: 'dashed' }, tooltip: { show: false } },
      ],
    };
  }, [samples, front, terms]);

  const frontColumns: ColumnsType<ParetoPoint> = [
    { title: '轮次', dataIndex: 'iteration', width: 60, align: 'right' },
    ...terms.map((t) => ({
      title: `${t.label}(${t.direction === 'max' ? '↑' : '↓'})`,
      key: t.key,
      align: 'right' as const,
      render: (_: unknown, r: ParetoPoint) => Number(r.objectives[t.key] ?? 0).toFixed(2),
    })),
  ];

  return (
    <div>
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
            <Tag color={job.status === 'running' ? 'processing' : job.status === 'completed' ? 'success' : 'default'}>
              {({ queued: '排队中', running: '寻优中', completed: '已完成', aborted: '已中止', error: '失败', pending: '待启动' } as Record<string, string>)[job.status] ?? job.status}
            </Tag>
            {job.progress.currentLabel && (
              <div style={{ marginTop: 6 }}><Text type="secondary" style={{ fontSize: 12 }}>{job.progress.currentLabel}</Text></div>
            )}
          </Col>
        </Row>
      </Card>

      <Card size="small" title={<><ApartmentOutlined /> 帕累托前沿</>} style={{ marginBottom: 12 }}
        extra={<Text type="secondary" style={{ fontSize: 12 }}>紫=非支配解 · 灰=普通样本</Text>}>
        {paretoOption
          ? <ReactECharts option={paretoOption} style={{ height: 340 }} notMerge />
          : <Empty description="暂无帕累托数据（需 ≥2 个目标）" image={Empty.PRESENTED_IMAGE_SIMPLE} style={{ padding: 60 }} />}
      </Card>

      <Card size="small" title={<><ThunderboltOutlined /> 超体积收敛</>} style={{ marginBottom: 12 }}>
        {hvOption
          ? <ReactECharts option={hvOption} style={{ height: 260 }} notMerge />
          : <Empty description="暂无超体积数据" image={Empty.PRESENTED_IMAGE_SIMPLE} style={{ padding: 60 }} />}
      </Card>

      <Card size="small" title={<><AimOutlined /> 非支配解（帕累托前沿）</>}>
        <Table<ParetoPoint> size="small" columns={frontColumns} dataSource={front}
          rowKey="iteration" pagination={false} scroll={{ y: 260 }} locale={{ emptyText: '暂无帕累托解' }} />
      </Card>
    </div>
  );
};

export default MultiObjectiveResultView;
