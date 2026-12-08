'use client';

/** 因子挖掘任务结果视图（任务中心详情页复用）
 *
 * 展示三阶段结果：主效应排序、显著交互参数对、实验采样记录。
 * 数据全部来自任务本身（job.config.factorMining + job.factorMiningResult + job.results）。
 */
import React, { useMemo } from 'react';
import { Card, Row, Col, Table, Empty, Typography, Tag, Statistic } from 'antd';
import { RiseOutlined, DeploymentUnitOutlined, ExperimentOutlined } from '@ant-design/icons';
import ReactECharts from 'echarts-for-react';
import type { ColumnsType } from 'antd/es/table';
import type { Job } from '../../stores/testJobStore';

const { Text } = Typography;

interface FactorMiningResultViewProps {
  job: Job;
}

const FactorMiningResultView: React.FC<FactorMiningResultViewProps> = ({ job }) => {
  const result = job.factorMiningResult;
  const params = job.config.factorMining?.params ?? [];

  const samples = useMemo(
    () => job.results.filter((r) => r.status === 'success').map((r) => ({
      iteration: r.iteration,
      score: r.score,
      label: r.iterationLabel || '',
    })),
    [job.results],
  );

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

  return (
    <Row gutter={12}>
      <Col span={24}>
        <Row gutter={16} style={{ marginBottom: 12 }}>
          <Col span={8}>
            <Statistic title="参数数量" value={params.length} />
          </Col>
          <Col span={8}>
            <Statistic title="有效实验点" value={samples.length} />
          </Col>
          <Col span={8}>
            <Statistic
              title="显著交互对"
              value={result?.interactions.length ?? 0}
              prefix={<DeploymentUnitOutlined />}
              valueStyle={{ color: '#1677ff' }}
            />
          </Col>
        </Row>
      </Col>

      <Col span={24}>
        <Card size="small" title={<><RiseOutlined /> 主效应排序</>} style={{ marginBottom: 12 }}
          extra={<Text type="secondary" style={{ fontSize: 12 }}>按相关比 η²（ω² 校正）归一化</Text>}>
          {result && result.mainEffects.length > 0
            ? <ReactECharts option={mainEffectOption} style={{ height: 320 }} notMerge />
            : <Empty description="任务完成后展示主效应排序" image={Empty.PRESENTED_IMAGE_SIMPLE} />}
        </Card>
      </Col>

      <Col span={24}>
        <Card size="small" title={<><DeploymentUnitOutlined /> 交互效应（联动参数对）</>} style={{ marginBottom: 12 }}
          extra={result ? <Tag color="blue">候选集：Top 主效应 + 显著交互</Tag> : undefined}>
          <Table
            size="small"
            columns={interactionColumns}
            dataSource={result?.interactions ?? []}
            rowKey={(r) => `${r.a}-${r.b}`}
            pagination={false}
            scroll={{ y: 300 }}
            locale={{ emptyText: '任务完成后展示显著交互参数对' }}
          />
        </Card>
      </Col>

      <Col span={24}>
        <Card size="small" title={<><ExperimentOutlined /> 实验采样记录</>}>
          <Table size="small" columns={sampleColumns} dataSource={samples.slice().reverse()}
            rowKey="iteration" pagination={{ pageSize: 20, size: 'small' }} locale={{ emptyText: '暂无采样记录' }} />
        </Card>
      </Col>
    </Row>
  );
};

export default FactorMiningResultView;
