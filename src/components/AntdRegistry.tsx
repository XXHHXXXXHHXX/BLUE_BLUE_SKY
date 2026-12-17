'use client';

/**
 * AntdRegistry —— antd v6 (CSS-in-JS) 的 SSR 样式提取器
 *
 * 作用：在服务端渲染阶段把 antd 组件动态生成的样式（cssinjs）提取出来，
 * 内联进首屏 HTML 的 <style> 中。否则浏览器会先绘制一份“没有任何 antd 样式”
 * 的 HTML（组件塌缩、挤在一起、错位），等客户端 JS hydrate 后才注入样式并跳回
 * 正常布局 —— 也就是首屏 FOUC/样式闪烁。
 *
 * 实现等价于官方 `@ant-design/nextjs-registry`，但直接复用项目已安装的
 * `@ant-design/cssinjs`，无需额外依赖。
 */
import React from 'react';
import { useServerInsertedHTML } from 'next/navigation';
import { StyleProvider, createCache, extractStyle } from '@ant-design/cssinjs';

export default function AntdRegistry({ children }: { children: React.ReactNode }) {
  // useState 的惰性初始化，确保 cache 在服务端渲染期间只创建一次、客户端保持稳定
  const [cache] = React.useState(() => createCache());
  // useServerInsertedHTML 在本应用会被多次触发（每个 Suspense 边界各一次）。
  // 用 ref 标记保证整份 antd 样式只内联一次，避免产出几十个重复 <style> 块。
  const inserted = React.useRef(false);

  useServerInsertedHTML(() => {
    if (inserted.current) return null;
    inserted.current = true;
    return (
      <style
        id="antd-cssinjs"
        // extractStyle(cache) 输出全部 antd 动态样式；不传第二个参数 true，
        // 避免“每输出一次就清空 cache”导致后续段样式缺失。
        dangerouslySetInnerHTML={{ __html: extractStyle(cache) }}
      />
    );
  });

  return <StyleProvider cache={cache}>{children}</StyleProvider>;
}
