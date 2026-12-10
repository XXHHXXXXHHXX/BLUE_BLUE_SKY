import OptimizeNav from '../../src/components/optimize/OptimizeNav';

/** 自动寻优共用布局：顶部子页面导航 + 内容区
 *
 * 把导航放在 layout 里，子页面只渲染各自面板，避免每个页面重复包裹
 * （也避免切换子页面时导航被重复挂载）。
 */
export default function OptimizeLayout({ children }: { children: React.ReactNode }) {
  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
      <OptimizeNav />
      <div style={{ flex: 1, overflow: 'auto', minHeight: 0 }}>
        {children}
      </div>
    </div>
  );
}
