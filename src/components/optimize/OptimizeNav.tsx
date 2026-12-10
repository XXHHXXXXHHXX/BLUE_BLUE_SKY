'use client';

/** 自动寻优子页面导航
 *
 * 新增优化算法页面时，只需在这里追加一项，并在 app/optimize/<slug>/page.tsx 建页面。
 */
import React from 'react';
import { Tabs } from 'antd';
import { usePathname, useRouter } from 'next/navigation';
import { ExperimentOutlined, DeploymentUnitOutlined, ApartmentOutlined } from '@ant-design/icons';

export interface OptimizeSubPage {
  key: string;
  path: string;
  label: string;
  icon?: React.ReactNode;
}

export const OPTIMIZE_SUB_PAGES: OptimizeSubPage[] = [
  { key: 'factor-mining', path: '/optimize/factor-mining', label: '因子挖掘', icon: <DeploymentUnitOutlined /> },
  { key: 'bayesian', path: '/optimize/bayesian', label: '单目标寻优', icon: <ExperimentOutlined /> },
  { key: 'multi', path: '/optimize/multi', label: '多目标寻优', icon: <ApartmentOutlined /> },
];

const OptimizeNav: React.FC = () => {
  const router = useRouter();
  const pathname = usePathname();
  const active = OPTIMIZE_SUB_PAGES.find((p) => pathname.startsWith(p.path))?.key
    ?? OPTIMIZE_SUB_PAGES[0].key;

  return (
    <div style={{ background: '#fff', padding: '0 12px', borderBottom: '1px solid #f0f0f0' }}>
      <Tabs
        activeKey={active}
        onChange={(key) => {
          const target = OPTIMIZE_SUB_PAGES.find((p) => p.key === key);
          if (target) router.push(target.path);
        }}
        items={OPTIMIZE_SUB_PAGES.map((p) => ({
          key: p.key,
          label: (
            <span>
              {p.icon}
              <span style={{ marginLeft: 6 }}>{p.label}</span>
            </span>
          ),
        }))}
        tabBarStyle={{ marginBottom: 0 }}
      />
    </div>
  );
};

export default OptimizeNav;
