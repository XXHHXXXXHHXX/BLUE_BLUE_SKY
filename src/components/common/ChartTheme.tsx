'use client';

import { registerEndfieldChartTheme } from '../../utils/chartTheme';

// 模块加载时立即注册：保证布局先于页面里的图表初始化执行
registerEndfieldChartTheme();

/**
 * 客户端注册 ECharts 全局主题。
 * 放在布局里即可让所有未显式指定 theme 的图表使用墨色 + 强调黄皮肤。
 * 显式传了 color/itemStyle 的图表保持各自配置（功能语义色不变）。
 */
const ChartTheme: React.FC = () => null;

export default ChartTheme;
