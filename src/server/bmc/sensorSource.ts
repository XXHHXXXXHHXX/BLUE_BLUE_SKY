/** BMC Sensor 采集核心：SSH 执行 ipmcget 并解析输出
 *
 * 监控页每 2 秒轮询 `/api/data/poll`，原实现由该接口回环 HTTP 调用
 * `/api/bmc/sensors`，每轮多一次网络往返、把上百条 sensor 序列化/解析两遍。
 * 采集逻辑抽到本模块后，poll 直接调用，BMC 只采一次、只解析一次。
 */
import type { BMCConfig } from '../../types/topology';

/** Sensor 数据项 */
export interface SensorData {
  sensorId: string;
  sensorName: string;
  value: number | null;
  unit: string;
  status: string;
  lnr: string | null;
  lc: string | null;
  lnc: string | null;
  unc: string | null;
  uc: string | null;
  unr: string | null;
  phys: string | null;
  nhys: string | null;
}

/** 解析 ipmcget -t sensor -d list 输出 */
export function parseSensorOutput(output: string): SensorData[] {
  const sensors: SensorData[] = [];
  const lines = output.split('\n');

  // 跳过表头，找到数据行
  let headerPassed = false;

  for (const line of lines) {
    const trimmed = line.trim();

    // 跳过空行
    if (!trimmed) continue;

    // 检测表头行（以 sensor id 开头）
    if (trimmed.startsWith('sensor id') || trimmed.startsWith('sensorid')) {
      headerPassed = true;
      continue;
    }

    // 跳过分隔线（如果有的话）
    if (trimmed.includes('|--')) {
      continue;
    }

    // 如果还没过表头，继续跳过
    if (!headerPassed) continue;

    // 解析数据行
    // 格式: 0x5 | 1712 Core Temp | 37.000 | degrees C | ok | na | na | na | 105.000 | na | na | 2.000 | 2.000
    const parts = trimmed.split('|').map((p) => p.trim());

    // 数据行至少有5列（sensor id, name, value, unit, status）
    if (parts.length >= 5 && parts[0].startsWith('0x')) {
      const parseValue = (v: string): number | null => {
        if (!v || v === 'na' || v === 'na ') return null;
        const num = parseFloat(v);
        return isNaN(num) ? null : num;
      };

      const sensorName = parts[1] || '';
      const rawValue = parts[2];
      const parsedValue = parseValue(rawValue);

      // 这里不逐条打印：监控页每 2 秒采集一次，CPU/DIMM 有几十条，
      // 调试日志会把控制台刷屏并拖慢请求。

      sensors.push({
        sensorId: parts[0] || '',
        sensorName,
        value: parsedValue,
        unit: parts[3] || '',
        status: parts[4] || '',
        lnr: parts[5] || null,
        lc: parts[6] || null,
        lnc: parts[7] || null,
        unc: parts[8] || null,
        uc: parts[9] || null,
        unr: parts[10] || null,
        phys: parts[11] || null,
        nhys: parts[12] || null,
      });
    }
  }

  return sensors;
}

/** 使用 Node.js 内置模块通过 SSH 连接到 BMC 执行命令 */
export async function executeSSHCommand(config: BMCConfig, command: string): Promise<string> {
  // 使用动态导入避免在构建时加载模块
  const { NodeSSH } = await import('node-ssh');

  const ssh = new NodeSSH();

  try {
    // 连接到 BMC
    await ssh.connect({
      host: config.ip,
      port: config.port || 22,
      username: config.username,
      password: config.password,
      readyTimeout: 20000, // 20秒超时
    });

    // 执行命令
    const result = await ssh.execCommand(command);

    if (result.stderr) {
      console.warn('[BMC] SSH stderr:', result.stderr);
    }

    return result.stdout;
  } finally {
    ssh.dispose();
  }
}

/** 通过 SSH 获取 BMC Sensor 数据 */
export async function fetchBMCSensors(config: BMCConfig): Promise<SensorData[]> {
  try {
    // 执行 ipmcget 命令获取 sensor 数据（使用 bash -l -c 加载环境变量）
    const output = await executeSSHCommand(config, "bash -l -c 'ipmcget -t sensor -d list'");

    if (!output || output.trim().length === 0) {
      throw new Error('BMC returned empty response');
    }

    return parseSensorOutput(output);
  } catch (error) {
    console.error('[BMC] Failed to fetch sensors via SSH:', error);
    throw error;
  }
}
