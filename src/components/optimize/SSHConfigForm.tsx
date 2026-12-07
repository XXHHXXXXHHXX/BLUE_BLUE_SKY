'use client';

/** 目标主机连接配置（受控组件，与用例测试页共用）
 *
 * 不依赖 testStore 的标签页，只通过 value/onChange 读写连接信息。
 */
import React, { useState } from 'react';
import { Card, Form, Input, Button, Space, Tag, message, Row, Col, Select } from 'antd';
import {
  CheckCircleOutlined,
  DisconnectOutlined,
  LoadingOutlined,
  FolderOpenOutlined,
  DesktopOutlined,
} from '@ant-design/icons';
import { useSSHSessionStore } from '../../stores/sshSessionStore';
import SSHSessionManager from '../test/SSHSessionManager';

export interface SSHConfigValue {
  host: string;
  port: number;
  username: string;
  password: string;
}

interface SSHConfigFormProps {
  value: SSHConfigValue;
  onChange: (next: SSHConfigValue) => void;
  /** 测试连接；返回成功与否 */
  onTestConnection?: (value: SSHConfigValue) => Promise<boolean>;
  disabled?: boolean;
  /** 已连接状态（用于展示标签与禁用输入） */
  connected?: boolean;
  errorMessage?: string | null;
}

const SSHConfigForm: React.FC<SSHConfigFormProps> = ({
  value,
  onChange,
  onTestConnection,
  disabled,
  connected,
  errorMessage,
}) => {
  const { sessions, getDecryptedPassword, recordUsage } = useSSHSessionStore();
  const [isSessionManagerOpen, setIsSessionManagerOpen] = useState(false);
  const [selectedSessionId, setSelectedSessionId] = useState<string | undefined>(undefined);
  const [testing, setTesting] = useState(false);

  const patch = (p: Partial<SSHConfigValue>) => onChange({ ...value, ...p });

  const handleSelectSession = (sessionId: string) => {
    if (!sessionId) {
      setSelectedSessionId(undefined);
      return;
    }
    const session = sessions.find((s) => s.id === sessionId);
    if (!session) {
      setSelectedSessionId(undefined);
      return;
    }
    const password = getDecryptedPassword(sessionId);
    if (!password) {
      message.error('无法获取会话密码');
      setSelectedSessionId(undefined);
      return;
    }
    setSelectedSessionId(sessionId);
    onChange({ host: session.host, port: session.port, username: session.username, password });
    message.success(`已加载会话: ${session.name}`);
  };

  const handleTest = async () => {
    if (!value.host || !value.username || !value.password) {
      message.error('请填写完整的主机地址、用户名和密码');
      return;
    }
    if (!onTestConnection) return;
    setTesting(true);
    try {
      const ok = await onTestConnection(value);
      if (ok) {
        message.success('SSH 连接成功');
        const matched = sessions.find((s) => s.host === value.host && s.username === value.username);
        if (matched) recordUsage(matched.id);
      } else {
        message.error('SSH 连接失败');
      }
    } finally {
      setTesting(false);
    }
  };

  const inputsDisabled = disabled || connected;

  return (
    <Card
      title={
        <Space>
          <DesktopOutlined />
          <span>目标测试主机连接配置</span>
        </Space>
      }
      size="small"
      extra={
        <Space>
          {connected ? (
            <Tag icon={<CheckCircleOutlined />} color="success">已连接</Tag>
          ) : (
            <Tag icon={<DisconnectOutlined />} color="default">未连接</Tag>
          )}
          <Button
            type="primary"
            ghost
            size="small"
            icon={<FolderOpenOutlined />}
            onClick={() => setIsSessionManagerOpen(true)}
          >
            SSH会话管理
          </Button>
        </Space>
      }
    >
      {sessions.length > 0 && (
        <Form layout="vertical" size="small" style={{ marginBottom: 16 }}>
          <Form.Item label="快速选择已保存的会话">
            <Select
              placeholder="选择已保存的SSH会话"
              allowClear
              value={selectedSessionId}
              onChange={handleSelectSession}
              style={{ width: '100%' }}
            >
              {sessions.map((session) => (
                <Select.Option key={session.id} value={session.id}>
                  <Space>
                    <span>{session.name}</span>
                    <Tag color="blue">{session.host}</Tag>
                    <span style={{ color: '#999' }}>{session.username}</span>
                  </Space>
                </Select.Option>
              ))}
            </Select>
          </Form.Item>
        </Form>
      )}

      <Form layout="vertical" size="small">
        <Row gutter={16}>
          <Col span={8}>
            <Form.Item
              label="主机地址"
              required
              validateStatus={errorMessage ? 'error' : undefined}
              help={errorMessage || undefined}
            >
              <Input
                placeholder="例如: 192.168.1.100"
                value={value.host}
                onChange={(e) => patch({ host: e.target.value })}
                disabled={inputsDisabled}
              />
            </Form.Item>
          </Col>
          <Col span={4}>
            <Form.Item label="端口">
              <Input
                type="number"
                placeholder="22"
                value={value.port}
                onChange={(e) => patch({ port: parseInt(e.target.value, 10) || 22 })}
                disabled={inputsDisabled}
              />
            </Form.Item>
          </Col>
          <Col span={6}>
            <Form.Item label="用户名" required>
              <Input
                placeholder="例如: root"
                value={value.username}
                onChange={(e) => patch({ username: e.target.value })}
                disabled={inputsDisabled}
              />
            </Form.Item>
          </Col>
          <Col span={6}>
            <Form.Item label="密码" required>
              <Input.Password
                placeholder="输入密码"
                value={value.password}
                onChange={(e) => patch({ password: e.target.value })}
                disabled={inputsDisabled}
              />
            </Form.Item>
          </Col>
        </Row>

        {onTestConnection && !connected && (
          <Form.Item>
            <Button
              type="primary"
              icon={testing ? <LoadingOutlined /> : <CheckCircleOutlined />}
              onClick={handleTest}
              loading={testing}
              disabled={disabled}
            >
              {testing ? '连接中...' : '测试连接'}
            </Button>
          </Form.Item>
        )}
      </Form>

      <SSHSessionManager
        visible={isSessionManagerOpen}
        onClose={() => setIsSessionManagerOpen(false)}
        onSelectSession={handleSelectSession}
      />
    </Card>
  );
};

export default SSHConfigForm;
