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
const paper = '#FBFBF9';
const panel = '#FFFFFF';
const ink = '#161616';

/** 强调色作为主色时，antd 会在浅色底上用它做字色，这里统一压到墨色 */
const endfieldTheme: ThemeConfig = {
  token: {
    // 主色用墨色：antd 默认把主色当字色/描边，用纯黄会整片刺眼。
    // 强调黄只在皮肤层的“当前位置/可操作”处作为填充出现。
    colorPrimary: ink,
    colorPrimaryHover: '#3A3A36',
    colorPrimaryActive: '#000000',
    colorPrimaryText: ink,
    colorPrimaryTextHover: ink,
    colorPrimaryTextActive: ink,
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
    colorBorder: '#E3E3DF',
    colorBorderSecondary: '#EFEFEB',
    colorSplit: '#EFEFEB',
    colorText: ink,
    colorTextSecondary: '#5C5C5C',
    colorTextTertiary: '#8A8A85',
    colorTextQuaternary: '#B5B5B0',
    colorFill: '#EDEDEB',
    colorFillSecondary: '#F2F2EF',
    colorFillTertiary: '#F6F6F3',
    colorFillQuaternary: '#FBFBF9',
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
      headerBg: 'transparent',
      headerColor: '#5C5C5C',
      rowHoverBg: paper,
      headerSplitColor: 'transparent',
      borderColor: '#E3E3DF',
      cellPaddingBlock: 8,
      cellPaddingInline: 10,
    },
    Menu: {
      darkItemBg: '#1f1f1c',
      darkSubMenuItemBg: '#1f1f1c',
      darkItemSelectedBg: '#FDF6A3',
      darkItemSelectedColor: ink,
      darkItemColor: '#B8B8B8',
      darkItemHoverBg: '#2c2c28',
      itemBorderRadius: 0,
      itemMarginInline: 0,
      itemHeight: 44,
    },
    Tabs: {
      inkBarColor: ink,
      itemSelectedColor: ink,
      itemColor: '#5C5C5C',
      itemHoverColor: ink,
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
      itemSelectedBg: ink,
      itemSelectedColor: panel,
      trackBg: '#EDEDEB',
      trackPadding: 2,
    },
    Tag: {
      defaultBg: '#EDEDEB',
      defaultColor: ink,
    },
    Radio: {
      buttonSolidCheckedBg: ink,
      buttonSolidCheckedHoverBg: '#3A3A36',
      buttonSolidCheckedActiveBg: '#000000',
      buttonSolidCheckedColor: '#FFFFFF',
      buttonCheckedBg: ink,
      buttonCheckedBgDisabled: '#EDEDEB',
      buttonCheckedColorDisabled: '#8F8F8A',
      buttonColor: '#5C5C5C',
    },
    Select: {
      optionSelectedBg: '#EDEDEB',
      optionSelectedColor: ink,
      optionActiveBg: '#FBFBF9',
    },
    Input: {
      activeShadow: 'none',
      hoverBorderColor: '#5C5C5C',
      activeBorderColor: ink,
    },
    Tooltip: {
      colorBgSpotlight: ink,
      colorTextLightSolid: '#EDEDED',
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
