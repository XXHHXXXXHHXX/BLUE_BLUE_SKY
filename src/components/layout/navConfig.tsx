'use client';

import React from 'react';
import {
  DashboardOutlined,
  ExperimentOutlined,
  AimOutlined,
  EditOutlined,
  BarChartOutlined,
} from '@ant-design/icons';

/** 侧栏 / 轮盘共用的导航项：key 即路由，en 是轮盘上那行宽体小字 */
export interface NavItem {
  key: string;
  label: string;
  en: string;
  icon: React.ReactNode;
  /** 该页面对应的顶部色条颜色（切页时平滑过渡） */
  accent: string;
}

export const NAV_ITEMS: NavItem[] = [
  { key: '/', label: '拓扑监控', en: 'MONITOR', icon: <DashboardOutlined />, accent: '#3D7BFF' },
  { key: '/design', label: '拓扑设计', en: 'DESIGN', icon: <EditOutlined />, accent: '#8B5CF6' },
  { key: '/test', label: '用例测试', en: 'TEST', icon: <ExperimentOutlined />, accent: '#12B5A5' },
  { key: '/optimize', label: '自动寻优', en: 'OPTIMIZE', icon: <AimOutlined />, accent: '#E8A317' },
  { key: '/analysis', label: '数据分析', en: 'ANALYSIS', icon: <BarChartOutlined />, accent: '#E0559C' },
];

/** 把当前路径归一到 NAV_ITEMS 的 key（子页面归到父项） */
export function activeNavKey(pathname: string): string {
  if (pathname === '/test' || pathname.startsWith('/test/')) return '/test';
  if (pathname === '/optimize' || pathname.startsWith('/optimize/')) return '/optimize';
  return NAV_ITEMS.some((i) => i.key === pathname) ? pathname : '/';
}

/** 当前路径对应的色条颜色（非导航页归到父项） */
export function accentForPath(pathname: string): string {
  return (
    NAV_ITEMS.find((i) => i.key === activeNavKey(pathname))?.accent ??
    NAV_ITEMS[0].accent
  );
}
