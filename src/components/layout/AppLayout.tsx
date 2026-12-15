'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Layout, Menu, Switch, Space, Tag, Button, Tooltip } from 'antd';
import {
  AppstoreOutlined,
  FileTextOutlined,
  ClusterOutlined,
  MenuFoldOutlined,
} from '@ant-design/icons';
import { useRouter, usePathname } from 'next/navigation';
import { useMonitorStore } from '../../stores/monitorStore';
import { useBMCSessionStore } from '../../stores/bmcSessionStore';
import TestPackageLibrary from '../test/TestPackageLibrary';
import TestReportManager from '../test/TestReportManager';
import AIAnalysisAssistant from '../analysis/AIAnalysisAssistant';
import AiCanvas from '../analysis/AiCanvas';
import ChartTheme from '../common/ChartTheme';
import HaloDial from './HaloDial';
import PageTransition from './PageTransition';
import { NAV_ITEMS, activeNavKey, accentForPath } from './navConfig';
import { useAiContextStore } from '../../stores/aiContextStore';

const { Header, Sider, Content } = Layout;

const menuItems = NAV_ITEMS.map(({ key, icon, label }) => ({ key, icon, label }));

const SIDEBAR_STORAGE_KEY = 'blue-sky-sidebar-collapsed';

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
  // 侧栏收起后由左上角轮盘接管导航；状态记住在浏览器里
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);

  useEffect(() => {
    try {
      setSidebarCollapsed(localStorage.getItem(SIDEBAR_STORAGE_KEY) === '1');
    } catch {
      /* localStorage 不可用时保持默认展开 */
    }
  }, []);

  const updateSidebarCollapsed = (v: boolean) => {
    setSidebarCollapsed(v);
    try {
      localStorage.setItem(SIDEBAR_STORAGE_KEY, v ? '1' : '0');
    } catch {
      /* 忽略写入失败 */
    }
  };

  // 收起/还原过场：侧栏旋入左上角圆盘、圆盘旋出还原侧栏
  const [sidebarPhase, setSidebarPhase] = useState<'idle' | 'collapsing' | 'expanding'>('idle');
  const sidebarTimers = useRef<number[]>([]);
  useEffect(() => () => sidebarTimers.current.forEach((t) => window.clearTimeout(t)), []);

  const collapseSidebar = useCallback(() => {
    if (sidebarCollapsed || sidebarPhase === 'collapsing') return;
    setSidebarPhase('collapsing');
    // 等侧栏旋入圆盘的动画走完再真正卸载，否则看不到过程
    sidebarTimers.current.push(window.setTimeout(() => {
      updateSidebarCollapsed(true);
      setSidebarPhase('idle');
    }, 420));
  }, [sidebarCollapsed, sidebarPhase]);

  const restoreSidebar = useCallback(() => {
    if (!sidebarCollapsed || sidebarPhase === 'expanding') return;
    setSidebarPhase('expanding');
    updateSidebarCollapsed(false);
    sidebarTimers.current.push(window.setTimeout(() => setSidebarPhase('idle'), 460));
  }, [sidebarCollapsed, sidebarPhase]);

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

  // 顶部色条颜色跟随主页面（子路由归到父项）
  const pageAccent = accentForPath(pathname);
  useEffect(() => {
    document.body.style.setProperty('--ef-page-accent', pageAccent);
  }, [pageAccent]);

  // 页面切换：纸色遮罩淡入盖住旧页 → 换路由 → 淡出露出新页（新页同时弹进）
  const [curtain, setCurtain] = useState<'idle' | 'cover' | 'reveal'>('idle');
  const timers = useRef<number[]>([]);
  const clearTimers = () => {
    timers.current.forEach((t) => window.clearTimeout(t));
    timers.current = [];
  };
  const schedule = (fn: () => void, ms: number) => {
    timers.current.push(window.setTimeout(fn, ms));
  };
  const reveal = useCallback(() => {
    setCurtain('reveal');
    schedule(() => setCurtain('idle'), 340);
  }, []);

  const navigateTo = useCallback((key: string) => {
    if (key === pathname) return;
    clearTimers();
    setCurtain('cover');
    // 160ms 后遮罩已盖满，切路由
    schedule(() => router.push(key), 160);
    // 兜底：仅 query 变化时 pathname 不变，靠这里揭幕，避免遮罩卡住
    schedule(reveal, 480);
  }, [pathname, router, reveal]);

  useEffect(() => {
    if (curtain !== 'cover') return;
    // 路由已换：立即揭幕；上面那个兜底定时器随后会被 clearTimers 之外地重复执行，这里去重
    clearTimers();
    reveal();
    // 只在路由变化时触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);

  useEffect(() => () => clearTimers(), []);

  return (
    <Layout style={{ height: '100vh' } as React.CSSProperties}>
      {!isClonePage && (!sidebarCollapsed || sidebarPhase === 'expanding') && (
        <Sider
          width={196}
          theme="dark"
          className={
            sidebarPhase === 'collapsing'
              ? 'ef-sider-collapsing'
              : sidebarPhase === 'expanding'
                ? 'ef-sider-expanding'
                : undefined
          }
        >
          <div className="ef-brand">
            <div className="ef-brand-mark">
              <span className="ef-seal" aria-hidden="true">蓝</span>
              <div>
                <div className="ef-brand-cn">蓝天系统</div>
                <div className="ef-brand-en">POWER DOMAIN</div>
              </div>
            </div>
            <Tooltip title="收起侧栏，改用左上角轮盘" placement="right">
              <button
                type="button"
                className="ef-brand-collapse"
                aria-label="收起左侧边栏"
                onClick={collapseSidebar}
              >
                <MenuFoldOutlined />
              </button>
            </Tooltip>
          </div>
          <Menu
            theme="dark"
            mode="inline"
            selectedKeys={[activeNavKey(pathname)]}
            items={menuItems}
            onClick={({ key }) => navigateTo(key)}
          />
        </Sider>
      )}
      {!isClonePage && (sidebarCollapsed || sidebarPhase !== 'idle') && (
        <HaloDial
          pathname={pathname}
          phase={
            sidebarPhase === 'collapsing'
              ? 'entering'
              : sidebarPhase === 'expanding'
                ? 'leaving'
                : 'idle'
          }
          onNavigate={(key) => navigateTo(key)}
          onRestoreSidebar={restoreSidebar}
        />
      )}
      <Layout>
        {!isClonePage && (
          <Header style={{
            background: '#fff',
            padding: '0 18px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            borderBottom: '1px solid #D9D9D6',
            height: 50,
            lineHeight: '50px',
          }}>
            {isTestPage || isOptimizePage ? (
              // 用例测试 / 自动寻优页面：显示用例包库、报告管理、任务中心按钮
              <>
                <Space size={12}>
                  <span className="ef-topbar-title">
                    <span className="cn">{isOptimizePage ? '自动寻优' : '用例测试'}</span>
                    <span className="en">{isOptimizePage ? 'OPTIMIZE' : 'TEST'}</span>
                  </span>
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
                    onClick={() => navigateTo(isOptimizePage ? '/test/jobs?category=optimize' : '/test/jobs?category=test')}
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
                <Space size={10}>
                  <span className="ef-topbar-title">
                    <span className="cn">实时监控</span>
                    <span className="en">MONITOR</span>
                  </span>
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
                  <span className="ef-field" style={{ fontSize: 11 }}>
                    最后更新 │ {new Date(lastUpdate).toLocaleTimeString()}
                  </span>
                )}
              </>
            )}
          </Header>
        )}
        <Content style={{ position: 'relative', overflow: 'auto' }}>
          <PageTransition routeKey={activeNavKey(pathname)}>{children}</PageTransition>
          <div
            className={`ef-curtain${curtain === 'cover' ? ' is-cover' : curtain === 'reveal' ? ' is-reveal' : ''}`}
            aria-hidden
          />
        </Content>
      </Layout>
      {/* 图表全局皮肤 */}
      <ChartTheme />
      {/* AI 助手全局挂载：所有页面（含分身页）都能唤起，能力由插件注册中心提供 */}
      <AIAnalysisAssistant pageContext={pathname} />
      {/* AI 可视化画布：AI 通过 render* 工具把内容画在这里 */}
      <AiCanvas />
    </Layout>
  );
};

export default AppLayout;
