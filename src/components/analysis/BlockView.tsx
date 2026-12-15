'use client';

/** 分析节点画布块的内联渲染器
 *
 * 与全局 AiCanvas 的块结构一致，但用于在分析会话中「就地」展示该节点的图表/指标/表格/文本。
 */
import React from 'react';
import { Card, Table, Tag, Timeline, Typography } from 'antd';
import ReactECharts from 'echarts-for-react';
import ReactMarkdown from 'react-markdown';
import type { AnalysisCanvasBlock } from '../../types/analysisTree';

const { Text } = Typography;

function buildOption(b: AnalysisCanvasBlock): Record<string, unknown> {
  if (b.echartsOption) return b.echartsOption;
  return {};
}

const BlockView: React.FC<{ block: AnalysisCanvasBlock }> = ({ block }) => {
  switch (block.type) {
    case 'chart':
      return (
        <Card size="small" title={block.title || '图表'} className="ef-block-card">
          <ReactECharts option={buildOption(block)} style={{ height: block.chartHeight || 300 }} notMerge />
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
        <Card size="small" title={block.title || '明细'} className="ef-block-card">
          <Table
            size="small"
            pagination={false}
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
          <div className="ai-markdown">
            <ReactMarkdown>{block.content || ''}</ReactMarkdown>
          </div>
          {block.description && <Tag>{block.description}</Tag>}
        </Card>
      );
  }
};

export default BlockView;
