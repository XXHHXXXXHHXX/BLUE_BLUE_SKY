import type { ThemeConfig } from 'antd';

/**
 * 终末地风味主题 token
 *
 * 方向（见 SKILL.md，按“明亮易读”调整过）：
 * - 纸面 + 墨色，浅色为主，整体保持明亮
 * - 强调色（柔和黄）只在“当前位置 / 可操作”处做少量填充，文字用墨色
 * - 语义色（蓝/绿/黄/红）保留，用于状态区分；红色仍只用于删除与真实异常
 * - 圆角一律 0，用细线分区，不用重投影
 * - 宽体几何拉丁字（Saira）+ 中文黑体，数字等宽
 *
 * 具体部件形状（切角、标题竖条、细线表格等）由 src/styles/endfield.css 覆盖。
 */
const paper = '#F6F8FC';
const panel = '#FFFFFF';
const ink = '#1B2534';

/** 强调色作为主色时，antd 会在浅色底上用它做字色，这里统一压到墨色 */
const endfieldTheme: ThemeConfig = {
  token: {
    // 主色恢复为蓝（旧版 #1677ff）：控件选中/聚焦有颜色，整体清新
    colorPrimary: '#1677FF',
    colorPrimaryHover: '#4096FF',
    colorPrimaryActive: '#0958D9',
    colorPrimaryText: '#0958D9',
    colorPrimaryTextHover: '#4096FF',
    colorPrimaryTextActive: '#0958D9',
    colorLink: '#1677ff',
    colorLinkHover: '#4096ff',
    colorLinkActive: '#0958d9',
    // 语义色恢复可区分
    colorInfo: '#1677ff',
    colorSuccess: '#52c41a',
    colorWarning: '#faad14',
    colorError: '#ff4d4f',
    colorTextBase: ink,
    colorBgBase: paper,
    colorBgContainer: panel,
    colorBgLayout: paper,
    colorBgElevated: panel,
    colorBorder: '#E3E9F2',
    colorBorderSecondary: '#EEF2F8',
    colorSplit: '#EEF2F8',
    colorText: ink,
    colorTextSecondary: '#55617A',
    colorTextTertiary: '#8B96AB',
    colorTextQuaternary: '#B5BFD0',
    colorFill: '#EEF3FA',
    colorFillSecondary: '#F3F6FB',
    colorFillTertiary: '#F7F9FC',
    colorFillQuaternary: '#F6F8FC',
    fontFamily:
      "'Saira', 'Noto Sans SC', 'Microsoft YaHei', 'PingFang SC', sans-serif",
    fontFamilyCode:
      "ui-monospace, 'SFMono-Regular', 'Cascadia Code', Consolas, monospace",
    fontSize: 13,
    borderRadius: 0,
    borderRadiusLG: 0,
    borderRadiusSM: 0,
    borderRadiusXS: 0,
    lineWidth: 1,
    controlHeight: 32,
    controlHeightLG: 38,
    controlHeightSM: 26,
    boxShadow: 'none',
    boxShadowSecondary: 'none',
    boxShadowTertiary: 'none',
    motionEaseOut: 'cubic-bezier(0.16, 1, 0.3, 1)',
    motionEaseInOut: 'cubic-bezier(0.2, 0.7, 0.1, 1)',
    motionDurationFast: '0.1s',
    motionDurationMid: '0.18s',
    motionDurationSlow: '0.3s',
  },
  components: {
    Button: {
      fontWeight: 700,
      primaryShadow: 'none',
      defaultShadow: 'none',
      dangerShadow: 'none',
    },
    Card: {
      headerFontSize: 14,
      headerHeight: 44,
      paddingLG: 16,
    },
    Table: {
      headerBg: '#F6F8FC',
      headerColor: '#55617A',
      rowHoverBg: '#F6F9FE',
      headerSplitColor: 'transparent',
      borderColor: '#E3E9F2',
      cellPaddingBlock: 8,
      cellPaddingInline: 10,
    },
    Menu: {
      itemBg: 'transparent',
      itemSelectedBg: '#E6F4FF',
      itemSelectedColor: '#0958D9',
      itemColor: '#55617A',
      itemHoverBg: '#EEF3FA',
      itemHoverColor: ink,
      itemBorderRadius: 6,
      itemMarginInline: 0,
      itemHeight: 44,
    },
    Tabs: {
      inkBarColor: '#1677FF',
      itemSelectedColor: '#1677FF',
      itemColor: '#55617A',
      itemHoverColor: '#4096FF',
      horizontalItemGutter: 22,
      cardBg: panel,
    },
    Modal: {
      contentBg: panel,
      headerBg: panel,
      titleFontSize: 15,
      titleColor: ink,
    },
    Segmented: {
      itemSelectedBg: '#1677FF',
      itemSelectedColor: '#FFFFFF',
      trackBg: '#EEF3FA',
      trackPadding: 2,
    },
    Tag: {
      defaultBg: '#EEF3FA',
      defaultColor: '#55617A',
    },
    Radio: {
      // 选中态用蓝色实底：不再整块铺黄，也不会像墨黑那样压抑
      buttonSolidCheckedBg: '#1677FF',
      buttonSolidCheckedHoverBg: '#4096FF',
      buttonSolidCheckedActiveBg: '#0958D9',
      buttonSolidCheckedColor: '#FFFFFF',
      buttonCheckedBg: '#E6F4FF',
      buttonCheckedBgDisabled: '#EEF3FA',
      buttonCheckedColorDisabled: '#8B96AB',
      buttonColor: '#55617A',
    },
    Select: {
      optionSelectedBg: '#E6F4FF',
      optionSelectedColor: '#0958D9',
      optionActiveBg: '#F6F9FE',
    },
    Input: {
      activeShadow: 'none',
      hoverBorderColor: '#4096FF',
      activeBorderColor: '#1677FF',
    },
    Tooltip: {
      colorBgSpotlight: '#1F2A3A',
      colorTextLightSolid: '#F2F6FC',
    },
    Collapse: {
      headerBg: panel,
      contentBg: panel,
    },
    Alert: {
      defaultPadding: '10px 14px',
    },
    Switch: {
      trackHeight: 22,
      trackMinWidth: 40,
      handleSize: 16,
    },
  },
};

export default endfieldTheme;
