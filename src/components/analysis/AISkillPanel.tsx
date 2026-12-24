'use client';

/** AI 技能（skill）管理面板：查看 `.data/skills` 下的技能，按技能启停
 *
 * 技能是「按需加载的专长说明」：启用后其 name+description 会注入 system prompt，
 * AI 判断任务匹配时自己决定是否 readSkill 读取全文。禁用则不暴露给模型。
 */
import React, { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Empty, List, Modal, Space, Switch, Tag, Tooltip, Typography, message } from 'antd';
import { ReloadOutlined, ReadOutlined } from '@ant-design/icons';

const { Text } = Typography;

interface SkillSummary {
  name: string;
  description: string;
  filePath: string;
  enabled: boolean;
  error?: string;
}

interface AISkillPanelProps {
  open: boolean;
  onClose: () => void;
}

const AISkillPanel: React.FC<AISkillPanelProps> = ({ open, onClose }) => {
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [skillsDir, setSkillsDir] = useState('');
  const [diagnostics, setDiagnostics] = useState<string[]>([]);
  const [enabledCount, setEnabledCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const [togglingName, setTogglingName] = useState<string | null>(null);

  const fetchSkills = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/ai/skills');
      const data = await res.json();
      if (data.success) {
        setSkills(data.skills || []);
        setSkillsDir(data.skillsDir || '');
        setDiagnostics(data.diagnostics || []);
        setEnabledCount(data.enabledCount || 0);
      } else {
        message.error(data.message || '读取技能失败');
      }
    } catch (err) {
      message.error(err instanceof Error ? err.message : '读取技能失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) fetchSkills();
  }, [open, fetchSkills]);

  const toggleSkill = async (name: string, enabled: boolean) => {
    setTogglingName(name);
    try {
      const res = await fetch('/api/ai/skills', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, enabled }),
      });
      const data = await res.json();
      if (data.success) {
        setSkills(data.skills || []);
        setDiagnostics(data.diagnostics || []);
        setEnabledCount(data.enabledCount || 0);
        message.success(enabled ? '技能已启用' : '技能已禁用（不再注入提示词）');
      } else {
        message.error(data.message || '更新失败');
      }
    } catch (err) {
      message.error(err instanceof Error ? err.message : '更新失败');
    } finally {
      setTogglingName(null);
    }
  };

  return (
    <Modal
      open={open}
      onCancel={onClose}
      footer={null}
      width={760}
      title={
        <Space>
          <ReadOutlined />
          <span>AI 技能管理</span>
          <Tag color="blue">{enabledCount} 个技能已启用</Tag>
        </Space>
      }
      destroyOnHidden
    >
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 12 }}
        message="技能如何生效"
        description={
          <div style={{ fontSize: 12 }}>
            新增技能：在 <Text code>{skillsDir || '.data/skills/'}</Text> 下新建 <Text code>&lt;名称&gt;/SKILL.md</Text>
            （frontmatter 写 name 与 description，正文写具体步骤；大块资料放同目录 <Text code>references/</Text> 下，AI 按需读取）。
            随仓库自带的默认技能在 <Text code>skills/</Text> 下。启用后技能的名称与描述会进入 system prompt，
            <b>AI 自行判断任务是否匹配、匹配时才读取全文并照做</b>；禁用则完全不暴露给模型。
          </div>
        }
      />

      {diagnostics.length > 0 && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message="部分技能加载告警"
          description={<div style={{ fontSize: 12 }}>{diagnostics.join('；')}</div>}
        />
      )}

      <div style={{ marginBottom: 8, display: 'flex', justifyContent: 'flex-end' }}>
        <Button size="small" icon={<ReloadOutlined />} loading={loading} onClick={fetchSkills}>
          重新加载
        </Button>
      </div>

      {skills.length === 0 ? (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description={loading ? '加载中…' : '暂无技能（在 .data/skills/<名称>/SKILL.md 新建）'}
        />
      ) : (
        <List
          dataSource={skills}
          renderItem={(s) => (
            <List.Item
              actions={[
                <Tooltip key="toggle" title={s.enabled ? '禁用后不再注入提示词' : '启用后 AI 可按需使用'}>
                  <Switch
                    size="small"
                    checked={s.enabled}
                    loading={togglingName === s.name}
                    onChange={(checked) => toggleSkill(s.name, checked)}
                  />
                </Tooltip>,
              ]}
            >
              <List.Item.Meta
                title={
                  <Space wrap size={6}>
                    <span>{s.name}</span>
                    <Tag color={s.enabled ? 'green' : 'default'}>{s.enabled ? '已启用' : '已禁用'}</Tag>
                  </Space>
                }
                description={
                  <div style={{ fontSize: 12 }}>
                    <div style={{ color: s.description ? undefined : '#ff4d4f' }}>
                      {s.description || '（缺少 description，模型无法判断何时使用）'}
                    </div>
                    <Text type="secondary" style={{ fontSize: 11 }}>
                      {s.filePath}
                    </Text>
                  </div>
                }
              />
            </List.Item>
          )}
        />
      )}
    </Modal>
  );
};

export default AISkillPanel;
