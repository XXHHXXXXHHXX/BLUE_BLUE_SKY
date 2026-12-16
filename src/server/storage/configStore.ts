/** 测试配置模板服务端存储
 *
 * 原先读写逻辑内联在 `app/api/test/configs/route.ts`；AI 操作插件也要读写同一份数据，
 * 抽到这里供路由与 AI 工具共用，避免两处 JSON 格式漂移。
 */
import fs from 'fs';
import path from 'path';
import type { SerialMonitorConfig } from '../../types/serial';
import { normalizeSerialMonitorCommands } from './serialTemplateStore';

const DATA_DIR = path.join(process.cwd(), '.data');
const CONFIGS_FILE = path.join(DATA_DIR, 'test-configs.json');
const GROUPS_FILE = path.join(DATA_DIR, 'test-config-groups.json');

export interface IterationParameterData {
  id: string;
  name: string;
  mode: 'range' | 'custom';
  start: number;
  end: number;
  step: number;
  values: string[];
  /** 维度类型（仅寻优用） */
  kind?: 'continuous' | 'ordinal' | 'categorical';
  /** 仅 categorical：true=拆成单 bit 维度搜索，false=整列作为一个类别维度 */
  splitBits?: boolean;
}

export interface AdjustmentCommandData {
  id: string;
  name: string;
  target: 'host' | 'bmc';
  sessionId: string | null;
  command: string;
  parameterName: string;
  paramId: string;
}

export interface MonitorCommandData {
  id: string;
  name: string;
  command: string;
  target: 'host' | 'bmc';
  sessionId: string | null;
  interval: number;
  enabled: boolean;
  mode?: 'single' | 'list';
  columns?: string[];
  jumpThreshold?: number;
  jumpThresholdType?: 'percent' | 'absolute';
  skipJumps?: number;
  skipFirst?: number;
  takeLast?: number;
  skipLast?: number;
  continuous?: boolean;
  startCommand?: string;
  fetchCommand?: string;
  /** 串口（BMC SOL）监控配置 */
  serial?: SerialMonitorConfig;
}

export interface SavedTestConfigData {
  id: string;
  name: string;
  description?: string;
  configType: 'iteration' | 'monitor';
  /** 所属分组 ID；为空表示未分组 */
  groupId?: string | null;
  createdAt: string;
  iterationParams: IterationParameterData[];
  adjustmentCommands: AdjustmentCommandData[];
  monitorCommands: MonitorCommandData[];
  envVars: Array<{ key: string; value: string }>;
  // 旧数据兼容字段
  testSuite?: string;
}

/** 配置模板分组 */
export interface ConfigGroupData {
  id: string;
  name: string;
  configType: 'iteration' | 'monitor';
  createdAt: string;
}

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

export function loadConfigs(): SavedTestConfigData[] {
  try {
    if (fs.existsSync(CONFIGS_FILE)) {
      return JSON.parse(fs.readFileSync(CONFIGS_FILE, 'utf-8'));
    }
  } catch {
    console.error('Failed to load test-configs');
  }
  return [];
}

export function saveConfigs(configs: SavedTestConfigData[]) {
  ensureDir();
  fs.writeFileSync(CONFIGS_FILE, JSON.stringify(configs, null, 2));
}

export function loadGroups(): ConfigGroupData[] {
  try {
    if (fs.existsSync(GROUPS_FILE)) {
      return JSON.parse(fs.readFileSync(GROUPS_FILE, 'utf-8'));
    }
  } catch {
    console.error('Failed to load test-config-groups');
  }
  return [];
}

export function saveGroups(groups: ConfigGroupData[]) {
  ensureDir();
  fs.writeFileSync(GROUPS_FILE, JSON.stringify(groups, null, 2));
}

/** 迁移旧数据：testSuite='monitor' 转为 configType='monitor'，其余为 'iteration' */
export function migrateConfigs() {
  const configs = loadConfigs();
  let changed = false;
  for (const config of configs) {
    if (!config.configType) {
      config.configType = config.testSuite === 'monitor' ? 'monitor' : 'iteration';
      changed = true;
    }
    if ('testSuite' in config) {
      delete (config as { testSuite?: string }).testSuite;
      changed = true;
    }
    // 串口监控：旧 kind → templateId，并把模板内联到配置快照
    if (normalizeSerialMonitorCommands(config.monitorCommands)) changed = true;
  }
  if (changed) {
    saveConfigs(configs);
  }
}
