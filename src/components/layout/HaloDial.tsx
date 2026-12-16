'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Tooltip } from 'antd';
import { EnterOutlined } from '@ant-design/icons';
import { NAV_ITEMS, activeNavKey } from './navConfig';

/**
 * HaloDial —— 侧栏收起后的左上角轮盘导航
 *
 * 参考 haloflux 的环形数据带：一圈分格，每格是一项导航。
 *  - 默认是一个小圆盘，缓慢转动
 *  - 悬停展开成完整的环形菜单（格子上写中英名）
 *  - 滚轮拨动，逐格切换，当前格高亮
 *  - 点击格子进入对应页面
 *  - 圆心是"还原侧栏"按钮
 *
 * 纯 Canvas 绘制，不引第三方依赖；不参与布局，绝对定位在左上角。
 */

const SIZE_CLOSED = 56;
const SIZE_OPEN = 236;
const DPR_LIMIT = 2;

interface HaloDialProps {
  pathname: string;
  /** 侧栏收起后显示；用透明度+缩放淡入淡出，组件常驻不卸载 */
  visible: boolean;
  onNavigate: (key: string) => void;
  onRestoreSidebar: () => void;
}

const HaloDial: React.FC<HaloDialProps> = ({
  pathname,
  visible,
  onNavigate,
  onRestoreSidebar,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  const [open, setOpen] = useState(false);
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  /** 无操作 3 秒后吸附到左边缘，只留一条窄边；鼠标移上去再滑出 */
  const [docked, setDocked] = useState(false);

  // 动画状态放在 ref 里，避免每帧 setState
  const stateRef = useRef({
    rot: 0,          // 当前旋转角（弧度）
    targetRot: 0,    // 目标旋转角
    openT: 0,        // 0..1 展开进度
    hoverIndex: -1,
    raf: 0,
    last: 0,
  });

  const activeIndex = Math.max(0, NAV_ITEMS.findIndex((i) => i.key === activeNavKey(pathname)));

  // 打开时把轮盘转到当前页那一格
  useEffect(() => {
    const step = (Math.PI * 2) / NAV_ITEMS.length;
    // 每格中心对准顶部（-π/2），所以当前格 i 的目标角是 -i*step
    stateRef.current.targetRot = -activeIndex * step;
  }, [activeIndex, pathname]);

  useEffect(() => {
    stateRef.current.openT = open ? 1 : 0;
  }, [open]);

  // 圆盘隐藏（侧栏已还原）时收掉展开态，避免下次出现直接是展开的
  useEffect(() => {
    if (!visible) {
      setOpen(false);
      setHoverIndex(null);
      setDocked(false);
    }
  }, [visible]);

  // 空闲吸附：可见且未展开时，3 秒无操作就缩到左边，避免挡住页面
  useEffect(() => {
    if (!visible || open) {
      if (open) setDocked(false);
      return;
    }
    const timer = window.setTimeout(() => setDocked(true), 3000);
    return () => window.clearTimeout(timer);
  }, [visible, open, hoverIndex]);

  useEffect(() => {
    stateRef.current.hoverIndex = hoverIndex ?? -1;
  }, [hoverIndex]);

  // ================= 绘制 =================
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    // 侧栏展开时圆盘不可见，停掉绘制循环省 CPU
    if (!visible) return;

    const n = NAV_ITEMS.length;
    const step = (Math.PI * 2) / n;
    let alive = true;

    const draw = (ts: number) => {
      if (!alive) return;
      const s = stateRef.current;
      const dt = Math.min(0.05, (ts - (s.last || ts)) / 1000);
      s.last = ts;

      // 展开进度缓动
      const targetOpen = open ? 1 : 0;
      s.openT += (targetOpen - s.openT) * Math.min(1, dt * 9);
      // 旋转缓动；只有收起态才自转，展开后停住，否则格子会在光标下慢慢漂移
      s.rot += (s.targetRot - s.rot) * Math.min(1, dt * 7);
      if (s.openT < 0.05) s.rot += dt * 0.18;

      const size = SIZE_CLOSED + (SIZE_OPEN - SIZE_CLOSED) * s.openT;
      const dpr = Math.min(window.devicePixelRatio || 1, DPR_LIMIT);
      if (canvas.width !== Math.round(size * dpr)) {
        canvas.width = Math.round(size * dpr);
        canvas.height = Math.round(size * dpr);
        canvas.style.width = `${size}px`;
        canvas.style.height = `${size}px`;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, size, size);

      const c = size / 2;
      const outer = c - 2;
      const inner = outer * (0.58 + 0.02 * s.openT);

      // 背板
      ctx.beginPath();
      ctx.arc(c, c, outer, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();

      // 环形底
      ctx.beginPath();
      ctx.arc(c, c, outer, 0, Math.PI * 2);
      ctx.arc(c, c, inner, 0, Math.PI * 2, true);
      ctx.fillStyle = '#f0f5fd';
      ctx.fill('evenodd');

      // 分格
      for (let i = 0; i < n; i++) {
        const a0 = s.rot + i * step - Math.PI / 2 - step / 2;
        const a1 = a0 + step;
        const isActive = i === activeIndex;
        const isHover = i === s.hoverIndex;
        ctx.beginPath();
        ctx.arc(c, c, outer - 1, a0, a1);
        ctx.arc(c, c, inner + 1, a1, a0, true);
        ctx.closePath();
        if (isActive) ctx.fillStyle = '#1677ff';
        else if (isHover) ctx.fillStyle = '#cfe4ff';
        else ctx.fillStyle = i % 2 === 0 ? '#f7faff' : '#eef3fb';
        ctx.fill();

        // 分格细线
        ctx.beginPath();
        ctx.moveTo(c + Math.cos(a0) * inner, c + Math.sin(a0) * inner);
        ctx.lineTo(c + Math.cos(a0) * outer, c + Math.sin(a0) * outer);
        ctx.strokeStyle = 'rgba(22,119,255,0.14)';
        ctx.lineWidth = 1;
        ctx.stroke();
      }

      // 外圈刻度
      ctx.save();
      ctx.strokeStyle = 'rgba(22,119,255,0.32)';
      ctx.lineWidth = 0.7;
      for (let k = 0; k < 120; k++) {
        const a = s.rot * 0.4 + (k / 120) * Math.PI * 2;
        const long = k % 10 === 0;
        const r0 = outer;
        const r1 = outer - (long ? 5 : 2.5);
        ctx.beginPath();
        ctx.moveTo(c + Math.cos(a) * r0, c + Math.sin(a) * r0);
        ctx.lineTo(c + Math.cos(a) * r1, c + Math.sin(a) * r1);
        ctx.stroke();
      }
      ctx.restore();

      // 环形文字（展开时才显示）
      // 关键：文字按"格中心坐标"直接水平摆放，不做旋转。
      // 之前把坐标系旋到格中心再翻转，文字会跑到对面格子，六段叠在一起。
      if (s.openT > 0.35) {
        const alpha = Math.min(1, (s.openT - 0.35) / 0.4);
        const rMid = (inner + outer) / 2;
        for (let i = 0; i < n; i++) {
          const mid = s.rot + i * step - Math.PI / 2;
          const px = c + Math.cos(mid) * rMid;
          const py = c + Math.sin(mid) * rMid;
          const isActive = i === activeIndex;
          const isHover = i === s.hoverIndex;
          const cnSize = Math.max(10, 12 * s.openT);
          const enSize = Math.max(6, 6.5 * s.openT);
          ctx.save();
          ctx.translate(px, py);
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillStyle = isActive
            ? '#ffffff'
            : isHover
              ? '#0958d9'
              : `rgba(60,80,110,${0.92 * alpha})`;
          ctx.font = `800 ${cnSize}px "Saira", "Noto Sans SC", sans-serif`;
          ctx.fillText(NAV_ITEMS[i].label, 0, -cnSize * 0.42);
          ctx.font = `600 ${enSize}px "Saira", "Noto Sans SC", sans-serif`;
          ctx.fillStyle = isActive
            ? 'rgba(255,255,255,0.85)'
            : isHover
              ? 'rgba(9,88,217,0.8)'
              : `rgba(110,130,160,${0.7 * alpha})`;
          ctx.fillText(NAV_ITEMS[i].en, 0, cnSize * 0.62);
          ctx.restore();
        }
      }

      // 中心圆：当前页 + 还原侧栏提示
      const coreR = inner * 0.94;
      ctx.beginPath();
      ctx.arc(c, c, coreR, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.strokeStyle = 'rgba(22,119,255,0.45)';
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      if (s.openT > 0.35) {
        const alpha = Math.min(1, (s.openT - 0.35) / 0.4);
        ctx.fillStyle = `rgba(22,119,255,${0.9 * alpha})`;
        ctx.font = `700 ${9 * Math.min(1, s.openT + 0.15)}px "Saira", sans-serif`;
        ctx.fillText('// NAV', c, c - 20);
        ctx.fillStyle = `rgba(27,37,52,${alpha})`;
        ctx.font = `800 ${Math.max(11, 13 * s.openT)}px "Saira", "Noto Sans SC", sans-serif`;
        ctx.fillText(NAV_ITEMS[activeIndex]?.label ?? '', c, c - 5);
        ctx.fillStyle = `rgba(120,140,170,${alpha})`;
        ctx.font = `600 ${Math.max(6, 6.5 * s.openT)}px "Saira", sans-serif`;
        ctx.fillText(NAV_ITEMS[activeIndex]?.en ?? '', c, c + 7);
      } else {
        // 收起态：只有一个小三角指示
        ctx.fillStyle = 'rgba(22,119,255,0.95)';
        ctx.font = '700 12px "Saira", sans-serif';
        ctx.fillText('//', c, c);
      }

      s.raf = requestAnimationFrame(draw);
    };

    const state = stateRef.current;
    state.raf = requestAnimationFrame(draw);
    state.last = 0;

    return () => {
      alive = false;
      cancelAnimationFrame(state.raf);
    };
  }, [activeIndex, open, visible]);

  // ================= 交互 =================
  const angleToIndex = useCallback((clientX: number, clientY: number) => {
    const el = wrapRef.current;
    if (!el) return -1;
    const rect = el.getBoundingClientRect();
    const c = rect.width / 2;
    const dx = clientX - rect.left - c;
    const dy = clientY - rect.top - c;
    const dist = Math.hypot(dx, dy);
    const outer = c - 2;
    const inner = outer * 0.58;
    if (dist < inner * 0.98) return -1; // 圆心区域
    if (dist > outer + 6) return -1;
    const ang = Math.atan2(dy, dx) + Math.PI / 2; // 0 = 顶部
    const step = (Math.PI * 2) / NAV_ITEMS.length;
    let rel = (ang - stateRef.current.rot) % (Math.PI * 2);
    if (rel < 0) rel += Math.PI * 2;
    return Math.floor((rel + step / 2) / step) % NAV_ITEMS.length;
  }, []);

  const handleMove = useCallback((e: React.MouseEvent) => {
    if (!open) return;
    const idx = angleToIndex(e.clientX, e.clientY);
    setHoverIndex(idx < 0 ? null : idx);
  }, [open, angleToIndex]);

  const handleClick = useCallback((e: React.MouseEvent) => {
    if (!open) return;
    const idx = angleToIndex(e.clientX, e.clientY);
    if (idx < 0) return;
    onNavigate(NAV_ITEMS[idx].key);
    setOpen(false);
  }, [open, angleToIndex, onNavigate]);

  // 滚轮：拨动轮盘，逐格吸附
  useEffect(() => {
    const el = wrapRef.current;
    if (!el || !open) return;
    const step = (Math.PI * 2) / NAV_ITEMS.length;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const s = stateRef.current;
      const dir = e.deltaY > 0 ? -1 : 1;
      s.targetRot += dir * step;
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [open]);

  return (
    <div
      ref={wrapRef}
      className={'ef-halo-dial' + (visible ? ' is-visible' : '') + (docked && !open ? ' is-docked' : '')}
      aria-hidden={!visible || undefined}
      onMouseEnter={() => { if (visible) { setDocked(false); setOpen(true); } }}
      onMouseLeave={() => { setOpen(false); setHoverIndex(null); }}
      onMouseMove={handleMove}
      onClick={handleClick}
      style={{
        position: 'fixed',
        top: 12,
        zIndex: 1200,
        // 收起时热区只有小圆盘大小，避免挡住顶栏内容
        width: open && visible ? SIZE_OPEN : SIZE_CLOSED,
        height: open && visible ? SIZE_OPEN : SIZE_CLOSED,
        display: 'flex',
        alignItems: 'flex-start',
        justifyContent: 'flex-start',
        // 吸附后大部分滑出视口，只留 ~14px 窄边；hover 时由 CSS 过渡滑回
        left: docked && !open ? -(SIZE_CLOSED - 14) : 12,
        cursor: !visible ? 'default' : open ? (hoverIndex === null ? 'default' : 'pointer') : 'pointer',
      }}
    >
      <canvas ref={canvasRef} style={{ display: 'block' }} />
      {/* 圆心下方的"还原侧栏"按钮：黄色高亮 + 回车箭头，位置在圆盘中心的下面 */}
      {open && visible && (
        <Tooltip title="还原左侧边栏" placement="bottom">
          <button
            type="button"
            aria-label="还原左侧边栏"
            className="ef-halo-restore"
            onClick={(e) => {
              e.stopPropagation();
              setOpen(false);
              onRestoreSidebar();
            }}
            style={{
              position: 'absolute',
              left: '50%',
              top: 'calc(50% + 22px)',
              transform: 'translate(-50%, -50%)',
            }}
          >
            <EnterOutlined />
            <span>还原侧栏</span>
          </button>
        </Tooltip>
      )}
    </div>
  );
};

export default HaloDial;
