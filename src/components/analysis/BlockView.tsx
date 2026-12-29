'use client';

/** 分析节点画布块的内联渲染器
 *
 * 与全局 AiCanvas 的块结构一致，但用于在分析会话中「就地」展示该节点的图表/指标/表格/文本。
 * 图表可导出 PNG，表格可导出 CSV，方便把分析结论带走。
 */
import React, { useRef } from 'react';
import { Button, Card, Table, Tag, Timeline, Tooltip, Typography, message } from 'antd';
import { DownloadOutlined } from '@ant-design/icons';
import ReactECharts from 'echarts-for-react';
import Markdown from '../common/Markdown';
import type { AnalysisCanvasBlock } from '../../types/analysisTree';

const { Text } = Typography;

function buildOption(b: AnalysisCanvasBlock): Record<string, unknown> {
  if (b.echartsOption) return b.echartsOption;
  return {};
}

function safeFileName(name: string): string {
  return (name || '分析图表').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60);
}

function downloadBlob(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  URL.revokeObjectURL(url);
}

function tableToCsv(block: AnalysisCanvasBlock): string {
  const cols = block.columns || [];
  const cell = (v: unknown) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [cols.map((c) => cell(c.title)).join(',')];
  for (const row of block.rows || []) {
    lines.push(cols.map((c) => cell(row[c.key])).join(','));
  }
  return lines.join('\n');
}

const BlockView: React.FC<{ block: AnalysisCanvasBlock }> = ({ block }) => {
  const chartRef = useRef<ReactECharts | null>(null);

  const exportChartPng = () => {
    try {
      const inst = chartRef.current?.getEchartsInstance();
      if (!inst) {
        message.warning('图表还没有渲染完成，请稍后再试');
        return;
      }
      const url = inst.getDataURL({ type: 'png', pixelRatio: 2, backgroundColor: '#ffffff' });
      const a = document.createElement('a');
      a.href = url;
      a.download = `${safeFileName(block.title || '图表')}.png`;
      a.click();
    } catch (e) {
      message.error(e instanceof Error ? e.message : '导出图片失败');
    }
  };

  const exportTableCsv = () => {
    const csv = tableToCsv(block);
    downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), `${safeFileName(block.title || '明细')}.csv`);
  };

  switch (block.type) {
    case 'chart':
      return (
        <Card
          size="small"
          title={block.title || '图表'}
          className="ef-block-card"
          extra={
            <Tooltip title="导出为 PNG 图片">
              <Button size="small" type="text" icon={<DownloadOutlined />} onClick={exportChartPng}>
                导出
              </Button>
            </Tooltip>
          }
        >
          <ReactECharts
            ref={chartRef}
            option={buildOption(block)}
            style={{ height: block.chartHeight || 300 }}
            notMerge
          />
          {block.description && <Text type="secondary" style={{ fontSize: 12 }}>{block.description}</Text>}
        </Card>
      );
    case 'metrics':
      return (
        <Card size="small" title={block.title || '关键指标'} className="ef-block-card">
          <div className="ef-metrics-grid">
            {(block.metrics || []).map((m, i) => (
              <div key={i} className="ef-metric">
                <div className="ef-metric-value" style={{ color: m.color }}>
                  {m.value}
                  {m.unit && <span className="ef-metric-unit">{m.unit}</span>}
                </div>
                <div className="ef-metric-label">{m.label}</div>
              </div>
            ))}
          </div>
        </Card>
      );
    case 'table':
      return (
        <Card
          size="small"
          title={block.title || '明细'}
          className="ef-block-card"
          extra={
            <Tooltip title="导出为 CSV">
              <Button size="small" type="text" icon={<DownloadOutlined />} onClick={exportTableCsv}>
                导出
              </Button>
            </Tooltip>
          }
        >
          <Table
            size="small"
            // 行数多时开分页，避免一次性把成百上千行塞进 DOM 卡死页面；
            // 小表不分页保持紧凑。导出 CSV 仍走完整 rows，不受分页影响。
            pagination={(block.rows || []).length > 50 ? { pageSize: 50, size: 'small', showSizeChanger: false } : false}
            scroll={{ x: 'max-content', y: 260 }}
            rowKey={(_, i) => String(i)}
            columns={(block.columns || []).map((c) => ({
              title: c.title,
              dataIndex: c.key,
              align: c.align,
              render: (v: unknown) => (v === null || v === undefined ? '-' : String(v)),
            }))}
            dataSource={block.rows || []}
          />
        </Card>
      );
    case 'formula':
      return (
        <Card size="small" title={block.title || '公式'} className="ef-block-card">
          <pre className="ef-formula-pre">{block.formula}</pre>
          {block.description && <Text type="secondary" style={{ fontSize: 12 }}>{block.description}</Text>}
        </Card>
      );
    case 'timeline':
      return (
        <Card size="small" title={block.title || '过程'} className="ef-block-card">
          <Timeline
            items={(block.items || []).map((it) => ({
              children: (
                <div>
                  <Text strong>{it.title}</Text>
                  {it.description && <div><Text type="secondary" style={{ fontSize: 12 }}>{it.description}</Text></div>}
                </div>
              ),
            }))}
          />
        </Card>
      );
    default:
      return (
        <Card size="small" title={block.title || '分析'} className="ef-block-card">
          <Markdown content={block.content || ''} />
          {block.description && <Tag>{block.description}</Tag>}
        </Card>
      );
  }
};

export default BlockView;
