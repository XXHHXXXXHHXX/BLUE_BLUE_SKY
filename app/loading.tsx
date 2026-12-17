import React from 'react';

/**
 * 应用首屏加载动效（Next.js app/loading.tsx）
 *
 * 为什么需要它：
 * 1. antd v6 使用 CSS-in-JS，组件样式在客户端 hydrate 后才有（虽然已由
 *    AntdRegistry 做 SSR 内联，但 JS bundle 解析/hydrate 仍需一点时间）。
 * 2. 拓扑画布等重型组件（React Flow + echarts）首次加载时体积大、渲染慢，
 *    这段时间如果白屏或半成品布局暴露出来，视觉上就是“组件挤在一起”。
 *
 * 用一个与终末地主题（纸面 #f6f8fc / 强调蓝 #1677ff）一致的居中脉冲 + 文案
 * 覆盖这段空白期，给用户“正在加载”的明确反馈，而不是看到未成形布局。
 *
 * 说明：app/loading.tsx 只覆盖服务端路由切换 / 首屏等待；数据轮询导致的局部
 * 重渲染不会触发它，那种场景用组件内的骨架屏更合适。
 */
export default function Loading() {
  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 9999,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 22,
        background: '#f6f8fc',
        color: '#1b2534',
        fontFamily:
          '"Saira", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif',
      }}
    >
      <style>{`
        @keyframes ef-boot-spin {
          to { transform: rotate(360deg); }
        }
        @keyframes ef-boot-pulse {
          0%, 100% { opacity: .35; transform: scale(.92); }
          50%      { opacity: 1;   transform: scale(1); }
        }
        @keyframes ef-boot-bar {
          0%   { transform: translateX(-100%); }
          100% { transform: translateX(320%); }
        }
        .ef-boot-ring {
          width: 46px;
          height: 46px;
          border-radius: 50%;
          border: 3px solid #e3e9f2;
          border-top-color: #1677ff;
          animation: ef-boot-spin .9s linear infinite;
        }
        .ef-boot-dot {
          width: 6px;
          height: 6px;
          border-radius: 50%;
          background: #1677ff;
          animation: ef-boot-pulse 1.1s ease-in-out infinite;
        }
        .ef-boot-track {
          position: relative;
          width: 160px;
          height: 2px;
          overflow: hidden;
          background: #e3e9f2;
          border-radius: 2px;
        }
        .ef-boot-track::after {
          content: "";
          position: absolute;
          inset: 0;
          width: 40%;
          background: linear-gradient(90deg, transparent, #1677ff, transparent);
          animation: ef-boot-bar 1.2s ease-in-out infinite;
        }
      `}</style>

      <div className="ef-boot-ring" />
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <span className="ef-boot-dot" style={{ animationDelay: '0ms' }} />
        <span className="ef-boot-dot" style={{ animationDelay: '180ms' }} />
        <span className="ef-boot-dot" style={{ animationDelay: '360ms' }} />
      </div>
      <div className="ef-boot-track" />
      <div
        style={{
          fontSize: 13,
          letterSpacing: 2,
          color: '#55617a',
        }}
      >
        蓝天系统 · 正在加载
      </div>
    </div>
  );
}
