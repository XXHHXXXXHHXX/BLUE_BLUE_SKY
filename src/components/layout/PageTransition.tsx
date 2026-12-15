'use client';

import React from 'react';

/**
 * 页面切换过渡：新页弹进；旧页淡出由 View Transitions API 负责（浏览器快照，无重复渲染）。
 *
 * 不做「同时渲染新旧两页」——那会让页面组件的 effect 跑两遍
 * （轮询、画布挂载等会被重复触发）。
 */

interface PageTransitionProps {
  routeKey: string;
  children: React.ReactNode;
}

const PageTransition: React.FC<PageTransitionProps> = ({ routeKey, children }) => (
  <div className="ef-page-wrap">
    <div key={routeKey} className="ef-pg-in">
      {children}
    </div>
  </div>
);

export default PageTransition;
