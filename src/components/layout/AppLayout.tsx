'use client';

import React, { useEffect, useState } from 'react';
import { Layout, Menu, Typography, Switch, Space, Tag, Button } from 'antd';
import {
  DashboardOutlined,
  ThunderboltOutlined,
  ExperimentOutlined,
  AimOutlined,
  EditOutlined,
  AppstoreOutlined,
  FileTextOutlined,
  ClusterOutlined,
  BarChartOutlined,
} from '@ant-design/icons';
import { useRouter, usePathname } from 'next/navigation';
import { useMonitorStore } from '../../stores/monitorStore';
import { useBMCSessionStore } from '../../stores/bmcSessionStore';
import TestPackageLibrary from '../test/TestPackageLibrary';
import TestReportManager from '../test/TestReportManager';
import AIAnalysisAssistant from '../analysis/AIAnalysisAssistant';
import AiCanvas from '../analysis/AiCanvas';
import { useAiContextStore } from '../../stores/aiContextStore';

const { Header, Sider, Content } = Layout;

const menuItems = [
  { key: '/', icon: <DashboardOutlined />, label: '拓扑监控' },
  { key: '/design', icon: <EditOutlined />, label: '拓扑设计' },
  { key: '/efficiency', icon: <ThunderboltOutlined />, label: '效率分析' },
  { key: '/test', icon: <ExperimentOutlined />, label: '用例测试' },
  { key: '/optimize', icon: <AimOutlined />, label: '自动寻优' },
  { key: '/analysis', icon: <BarChartOutlined />, label: '数据分析' },
];

interface AppLayoutProps {
  children: React.ReactNode;
}

const AppLayout: React.FC<AppLayoutProps> = ({ children }) => {
  const router = useRouter();
  const pathname = usePathname();
  const { isPolling, startPolling, stopPolling, lastUpdate } = useMonitorStore();
  const { sessions, connectedSessionId } = useBMCSessionStore();
  const [isPackageLibraryOpen, setIsPackageLibraryOpen] = useState(false);
  const [isReportManagerOpen, setIsReportManagerOpen] = useState(false);

  // AI 请求打开面板（界面操控工具）
  const panelRequest = useAiContextStore((s) => s.panelRequest);
  useEffect(() => {
    if (!panelRequest) return;
    if (panelRequest === 'packageLibrary') setIsPackageLibraryOpen(true);
    if (panelRequest === 'reportManager') setIsReportManagerOpen(true);
    useAiContextStore.getState().consumePanelRequest();
  }, [panelRequest]);

  // 分身页面（/view）隐藏导航栏和顶部 Header，全屏显示拓扑
  const isClonePage = pathname === '/view';
  // 用例测试页面（包括子页面）
  const isTestPage = pathname === '/test' || pathname.startsWith('/test/');
  // 自动寻优页面（包括子页面）：顶部按钮与用例测试页一致
  const isOptimizePage = pathname === '/optimize' || pathname.startsWith('/optimize/');

  return (
    <Layout style={{ height: '100vh' }}>
      {!isClonePage && (
        <Sider width={180} theme="dark">
          <div style={{ padding: '16px', textAlign: 'center' }}>
            <Typography.Title level={4} style={{ color: '#fff', margin: 0 }}>
              蓝天系统
            </Typography.Title>
            <Typography.Text style={{ color: '#8c8c8c', fontSize: 11 }}>
              电源域监控
            </Typography.Text>
          </div>
          <Menu
            theme="dark"
            mode="inline"
            selectedKeys={[
              pathname.startsWith('/test/')
                ? '/test'
                : pathname.startsWith('/optimize')
                  ? '/optimize'
                  : pathname,
            ]}
            items={menuItems}
            onClick={({ key }) => router.push(key)}
          />
        </Sider>
      )}
      <Layout>
        {!isClonePage && (
          <Header style={{
            background: '#fff',
            padding: '0 16px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            borderBottom: '1px solid #f0f0f0',
            height: 48,
          }}>
            {isTestPage || isOptimizePage ? (
              // 用例测试 / 自动寻优页面：显示用例包库、报告管理、任务中心按钮
              <>
                <Space>
                  <Typography.Text strong>{isOptimizePage ? '自动寻优' : '用例测试'}</Typography.Text>
                  <Button
                    type="primary"
                    ghost
                    size="small"
                    icon={<AppstoreOutlined />}
                    onClick={() => setIsPackageLibraryOpen(true)}
                  >
                    用例包库
                  </Button>
                  <Button
                    type="primary"
                    ghost
                    size="small"
                    icon={<FileTextOutlined />}
                    onClick={() => setIsReportManagerOpen(true)}
                  >
                    报告管理
                  </Button>
                  <Button
                    type="primary"
                    ghost
                    size="small"
                    icon={<ClusterOutlined />}
                    onClick={() => router.push(isOptimizePage ? '/test/jobs?category=optimize' : '/test/jobs?category=test')}
                  >
                    任务中心
                  </Button>
                </Space>
                <TestPackageLibrary
                  visible={isPackageLibraryOpen}
                  onClose={() => setIsPackageLibraryOpen(false)}
                />
                <TestReportManager
                  visible={isReportManagerOpen}
                  onClose={() => setIsReportManagerOpen(false)}
                />
              </>
            ) : (
              // 其他页面：显示实时监控开关
              <>
                <Space>
                  <Typography.Text strong>实时监控</Typography.Text>
                  <Switch
                    checked={isPolling}
                    onChange={async (v) => {
                      if (v) {
                        await startPolling();
                      } else {
                        await stopPolling();
                      }
                    }}
                    checkedChildren="ON"
                    unCheckedChildren="OFF"
                    size="small"
                  />
                  {isPolling && <Tag color="green">运行中</Tag>}
                  {connectedSessionId ? (
                    (() => {
                      const session = sessions.find((s) => s.id === connectedSessionId);
                      return session ? (
                        <Tag color="blue">BMC: {session.name}</Tag>
                      ) : null;
                    })()
                  ) : (
                    <Tag color="warning">未连接 BMC</Tag>
                  )}
                </Space>
                {lastUpdate && (
                  <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                    最后更新: {new Date(lastUpdate).toLocaleTimeString()}
                  </Typography.Text>
                )}
              </>
            )}
          </Header>
        )}
        <Content style={{ position: 'relative', overflow: 'auto' }}>
          {children}
        </Content>
      </Layout>
      {/* AI 助手全局挂载：所有页面（含分身页）都能唤起，能力由插件注册中心提供 */}
      <AIAnalysisAssistant pageContext={pathname} />
      {/* AI 可视化画布：AI 通过 render* 工具把内容画在这里 */}
      <AiCanvas />
    </Layout>
  );
};

export default AppLayout;
