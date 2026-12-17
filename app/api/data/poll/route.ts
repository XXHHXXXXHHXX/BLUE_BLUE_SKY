/** 数据轮询 API - 支持按拓扑ID查询和字段映射 */
import { NextRequest, NextResponse } from 'next/server';
import { topologyStore } from '../../lib/store';
import type { SensorData } from '../../bmc/sensors/route';
import type { TopologyNode, BMCConfig } from '../../../../src/types/topology';
import { FIXED_FIELD_DEFS } from '../../../../src/types/topology';
import type { CPUData, MemoryData, DiskData, FanData, IOData, CardData, SensorData as SensorNodeData, MgmtBoardData, SourceData } from '../../../../src/types/power';
import { CPU_POWER_DOMAIN_FIELD_DEFS, buildCPUPowerDomains } from '../../../../src/types/power';
import { calculateEdgeLosses } from '../../../../src/services/lossCalculation';
import { sanitizeTopologyData } from '../../../../src/utils/topologySanitize';

/** 获取 BMC Sensor 数据（直接使用传入的配置）
 *
 * selfOrigin：调用方（当前请求）的 origin。多个实例同机不同端口运行时（如测试用 5173、
 * 正式用 3000），不能写死端口去回环请求，否则会打到另一个实例上。
 */
async function fetchBMCSensorsWithConfig(
  bmcConfig: BMCConfig | null | undefined,
  selfOrigin: string,
): Promise<{ sensors?: SensorData[]; error?: string; errorCode?: string }> {
  if (!bmcConfig?.enabled) {
    return { error: 'BMC 未配置或未启用', errorCode: 'BMC_NOT_CONFIGURED' };
  }
  if (!bmcConfig.ip || !bmcConfig.username || !bmcConfig.password) {
    return { error: 'BMC 配置不完整，请检查 IP、用户名和密码', errorCode: 'BMC_CONFIG_INCOMPLETE' };
  }
  try {
    const response = await fetch(`${selfOrigin}/api/bmc/sensors?topologyId=direct`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bmcConfig }),
    });
    const result = await response.json();
    if (!result.success) {
      return {
        error: result.message || '获取 BMC 数据失败',
        errorCode: result.error || 'BMC_ERROR'
      };
    }
    if (Array.isArray(result.data)) {
      return { sensors: result.data };
    }
    return { error: '无效的 BMC 响应数据', errorCode: 'INVALID_DATA' };
  } catch (error) {
    console.error('[Poll] Failed to fetch BMC sensors:', error);
    return {
      error: error instanceof Error ? error.message : '获取 BMC 数据失败',
      errorCode: 'BMC_ERROR'
    };
  }
}

/** 解析并计算 BMC Sensor 表达式
 * 支持简单二元运算，如 "CPU0 PWR/POWER2"、"CPU0 PWR + CPU1 PWR"
 * 如果任一 sensor 不存在或值为 null，或除数为 0，返回 null
 */
function evaluateBmcExpression(expression: string, sensors: SensorData[]): number | null {
  const trimmed = expression.trim();
  if (!trimmed) return null;

  // 尝试匹配二元运算表达式：左侧 运算符 右侧
  const match = trimmed.match(/^(.+?)\s*([+\-*/])\s*(.+)$/);
  if (match) {
    const [, leftExpr, op, rightExpr] = match;
    const leftSensor = sensors.find(
      s => s.sensorName.toLowerCase().trim() === leftExpr.toLowerCase().trim()
    );
    const rightSensor = sensors.find(
      s => s.sensorName.toLowerCase().trim() === rightExpr.toLowerCase().trim()
    );

    if (leftSensor?.value == null || rightSensor?.value == null) {
      return null;
    }

    const leftVal = Number(leftSensor.value);
    const rightVal = Number(rightSensor.value);

    switch (op) {
      case '+': return leftVal + rightVal;
      case '-': return leftVal - rightVal;
      case '*': return leftVal * rightVal;
      case '/': return rightVal !== 0 ? leftVal / rightVal : null;
    }
  }

  // 无运算符，按普通 sensor 名称匹配
  const sensor = sensors.find(
    s => s.sensorName.toLowerCase().trim() === trimmed.toLowerCase()
  );
  const num = sensor?.value != null ? Number(sensor.value) : null;
  return num !== null && Number.isNaN(num) ? null : num;
}

/** 根据字段映射更新节点数据 - 映射到对应的数据结构 */
function updateNodesWithFieldMappings(nodes: TopologyNode[], sensors: SensorData[]): TopologyNode[] {
  return nodes.map(node => {
    const fieldMappings = node.data.apiConfig?.fieldMappings;
    const powerDomainFieldMappings = node.data.apiConfig?.powerDomainFieldMappings;
    const nodeType = node.data.nodeType;
    
    // 如果没有配置字段映射，返回原节点（保持原有数据结构）
    if ((!fieldMappings || fieldMappings.length === 0) &&
        (!powerDomainFieldMappings || powerDomainFieldMappings.length === 0)) {
      return node;
    }
    
    // 深拷贝节点
    const newNode = JSON.parse(JSON.stringify(node));
    
    // 根据字段映射从 BMC 数据获取值
    const mappedData: Record<string, number | string | boolean | null> = {};
    console.log(`[Poll] Processing node ${node.id} (${nodeType}), fieldMappings:`, fieldMappings);
    console.log(`[Poll] Available sensors:`, sensors.map(s => s.sensorName));
    
    for (const mapping of fieldMappings || []) {
      const { fieldKey, bmcField } = mapping;
      
      const value = evaluateBmcExpression(bmcField, sensors);
      
      console.log(`[Poll] Matching fieldKey=${fieldKey}, bmcField=${bmcField} -> value=${value}`);
      
      mappedData[fieldKey] = value;
      console.log(`[Poll]   -> assigned value=${value}`);
    }
    
    // CPU 电源域字段映射同样求值（用于"电源域详情"弹窗）
    for (const mapping of powerDomainFieldMappings || []) {
      const { fieldKey, bmcField } = mapping;
      const value = evaluateBmcExpression(bmcField, sensors);
      mappedData[fieldKey] = value;
    }
    
    // 过滤所有 NaN 值，统一转为 null
    for (const key of Object.keys(mappedData)) {
      if (Number.isNaN(mappedData[key])) {
        mappedData[key] = null;
      }
    }
    
    // 根据节点类型，将映射的数据应用到对应的数据结构
    switch (nodeType) {
      case 'cpu':
        newNode.data.cpuData = buildCPUData(newNode.data.cpuData, mappedData);
        break;
      case 'memory':
        newNode.data.memoryData = buildMemoryData(newNode.data.memoryData, mappedData);
        break;
      case 'disk':
        newNode.data.diskData = buildDiskData(newNode.data.diskData, mappedData);
        break;
      case 'fan':
        newNode.data.fanData = buildFanData(newNode.data.fanData, mappedData);
        break;
      case 'io':
        newNode.data.ioData = buildIOData(newNode.data.ioData, mappedData);
        break;
      case 'card':
        newNode.data.cardData = buildCardData(newNode.data.cardData, mappedData);
        break;
      case 'sensor':
        newNode.data.sensorData = buildSensorData(newNode.data.sensorData, mappedData);
        break;
      case 'mgmtBoard':
        newNode.data.mgmtData = buildMgmtBoardData(newNode.data.mgmtData, mappedData);
        break;
      case 'ac':
      case 'psu':
      case 'vr':
      case 'psip':
      case 'busbar':
        newNode.data.sourceData = buildSourceData(newNode.data.sourceData, mappedData);
        break;
      case 'custom':
        // 自定义模块的所有字段直接写入 displayMetrics
        break;
    }

    // 将自定义字段（不在 FIXED_FIELD_DEFS 中、且非电源域字段）的值写入 displayMetrics
    const fixedKeys = new Set((FIXED_FIELD_DEFS[nodeType || ''] || []).map((d) => d.fieldKey));
    const domainKeys = new Set(CPU_POWER_DOMAIN_FIELD_DEFS.map((d) => d.fieldKey));
    const customMappings = (fieldMappings || []).filter((m) => !fixedKeys.has(m.fieldKey) && !domainKeys.has(m.fieldKey));
    if (customMappings.length > 0) {
      newNode.data.displayMetrics = newNode.data.displayMetrics || {};
      for (const m of customMappings) {
        newNode.data.displayMetrics[m.fieldKey] = mappedData[m.fieldKey] ?? null;
      }
    }

    return newNode;
  });
}

/** 构建 CPUData */
function buildCPUData(existing: CPUData | undefined, mapped: Record<string, number | string | boolean | null>): CPUData {
  // 如果字段在 mapped 中存在（用户配置了），使用 mapped 值（包括 null）；否则回退到 existing
  const power = mapped.hasOwnProperty('power') 
    ? (mapped.power !== null ? Number(mapped.power) : null)
    : (existing?.power ?? null);
  const temperature = mapped.hasOwnProperty('temperature')
    ? (mapped.temperature !== null ? Number(mapped.temperature) : null)
    : (existing?.temperature ?? null);
  return {
    power,
    temperature,
    powerDomains: buildCPUPowerDomains(mapped, existing?.powerDomains),
    amuEvents: existing?.amuEvents ?? [],
  };
}

/** 构建 MemoryData */
function buildMemoryData(existing: MemoryData | undefined, mapped: Record<string, number | string | boolean | null>): MemoryData {
  // 如果字段在 mapped 中存在（用户配置了），使用 mapped 值（包括 null）；否则回退到 existing
  const power = mapped.hasOwnProperty('power')
    ? (mapped.power !== null ? Number(mapped.power) : null)
    : (existing?.power ?? null);
  const temperature = mapped.hasOwnProperty('temperature')
    ? (mapped.temperature !== null ? Number(mapped.temperature) : null)
    : (existing?.temperature ?? null);
  const thermalThrottle = mapped.hasOwnProperty('thermalThrottle')
    ? (mapped.thermalThrottle !== null ? Boolean(mapped.thermalThrottle) : null)
    : (existing?.thermalThrottle ?? null);
  return { power, temperature, thermalThrottle };
}

/** 构建 DiskData */
function buildDiskData(existing: DiskData | undefined, mapped: Record<string, number | string | boolean | null>): DiskData {
  const power = mapped.hasOwnProperty('power')
    ? (mapped.power !== null ? Number(mapped.power) : null)
    : (existing?.power ?? null);
  const temperature = mapped.hasOwnProperty('temperature')
    ? (mapped.temperature !== null ? Number(mapped.temperature) : null)
    : (existing?.temperature ?? null);
  const status = mapped.hasOwnProperty('status')
    ? (mapped.status !== null ? (mapped.status === 1 || mapped.status === 'normal' ? 'normal' : 'warning') : null)
    : (existing?.status ?? null);
  const diskInputVoltage = mapped.hasOwnProperty('diskInputVoltage')
    ? (mapped.diskInputVoltage !== null ? Number(mapped.diskInputVoltage) : null)
    : (existing?.diskInputVoltage ?? null);
  const diskInputCurrent = mapped.hasOwnProperty('diskInputCurrent')
    ? (mapped.diskInputCurrent !== null ? Number(mapped.diskInputCurrent) : null)
    : (existing?.diskInputCurrent ?? null);
  const nvmeInternalTemp = mapped.hasOwnProperty('nvmeInternalTemp')
    ? (mapped.nvmeInternalTemp !== null ? Number(mapped.nvmeInternalTemp) : null)
    : (existing?.nvmeInternalTemp ?? null);
  const nvmeMaxTemp = mapped.hasOwnProperty('nvmeMaxTemp')
    ? (mapped.nvmeMaxTemp !== null ? Number(mapped.nvmeMaxTemp) : null)
    : (existing?.nvmeMaxTemp ?? null);
  return { power, temperature, status: status as 'normal' | 'warning' | 'error' | null, diskInputVoltage, diskInputCurrent, nvmeInternalTemp, nvmeMaxTemp };
}

/** 构建 FanData */
function buildFanData(existing: FanData | undefined, mapped: Record<string, number | string | boolean | null>): FanData {
  const power = mapped.hasOwnProperty('power')
    ? (mapped.power !== null ? Number(mapped.power) : null)
    : (existing?.power ?? null);
  const temperature = mapped.hasOwnProperty('temperature')
    ? (mapped.temperature !== null ? Number(mapped.temperature) : null)
    : (existing?.temperature ?? null);
  const rpm = mapped.hasOwnProperty('rpm')
    ? (mapped.rpm !== null ? Number(mapped.rpm) : null)
    : (existing?.rpm ?? null);
  const speedPercent = mapped.hasOwnProperty('speedPercent')
    ? (mapped.speedPercent !== null ? Number(mapped.speedPercent) : null)
    : (existing?.speedPercent ?? null);
  const fanInputVoltage = mapped.hasOwnProperty('fanInputVoltage')
    ? (mapped.fanInputVoltage !== null ? Number(mapped.fanInputVoltage) : null)
    : (existing?.fanInputVoltage ?? null);
  const fanInputCurrent = mapped.hasOwnProperty('fanInputCurrent')
    ? (mapped.fanInputCurrent !== null ? Number(mapped.fanInputCurrent) : null)
    : (existing?.fanInputCurrent ?? null);
  return { power, temperature, rpm, speedPercent, fanInputVoltage, fanInputCurrent };
}

/** 构建 IOData */
function buildIOData(existing: IOData | undefined, mapped: Record<string, number | string | boolean | null>): IOData {
  const power = mapped.hasOwnProperty('power')
    ? (mapped.power !== null ? Number(mapped.power) : null)
    : (existing?.power ?? null);
  const temperature = mapped.hasOwnProperty('temperature')
    ? (mapped.temperature !== null ? Number(mapped.temperature) : null)
    : (existing?.temperature ?? null);
  const linkSpeed = mapped.hasOwnProperty('linkSpeed')
    ? (mapped.linkSpeed !== null ? String(mapped.linkSpeed) : null)
    : (existing?.linkSpeed ?? null);
  return { power, temperature, linkSpeed };
}

/** 构建 CardData */
function buildCardData(existing: CardData | undefined, mapped: Record<string, number | string | boolean | null>): CardData {
  const power = mapped.hasOwnProperty('power')
    ? (mapped.power !== null ? Number(mapped.power) : null)
    : (existing?.power ?? null);
  const temperature = mapped.hasOwnProperty('temperature')
    ? (mapped.temperature !== null ? Number(mapped.temperature) : null)
    : (existing?.temperature ?? null);
  const slotId = mapped.hasOwnProperty('slotId')
    ? (mapped.slotId !== null ? String(mapped.slotId) : null)
    : (existing?.slotId ?? null);
  const cardInputVoltage = mapped.hasOwnProperty('cardInputVoltage')
    ? (mapped.cardInputVoltage !== null ? Number(mapped.cardInputVoltage) : null)
    : (existing?.cardInputVoltage ?? null);
  const cardInputCurrent = mapped.hasOwnProperty('cardInputCurrent')
    ? (mapped.cardInputCurrent !== null ? Number(mapped.cardInputCurrent) : null)
    : (existing?.cardInputCurrent ?? null);
  const ocpMainChipTemp = mapped.hasOwnProperty('ocpMainChipTemp')
    ? (mapped.ocpMainChipTemp !== null ? Number(mapped.ocpMainChipTemp) : null)
    : (existing?.ocpMainChipTemp ?? null);
  const ocpOpticalMaxTemp = mapped.hasOwnProperty('ocpOpticalMaxTemp')
    ? (mapped.ocpOpticalMaxTemp !== null ? Number(mapped.ocpOpticalMaxTemp) : null)
    : (existing?.ocpOpticalMaxTemp ?? null);
  return { power, temperature, slotId, cardInputVoltage, cardInputCurrent, ocpMainChipTemp, ocpOpticalMaxTemp };
}

/** 构建 SensorData */
function buildSensorData(existing: SensorNodeData | undefined, mapped: Record<string, number | string | boolean | null>): SensorNodeData {
  const temperature = mapped.hasOwnProperty('temperature')
    ? (mapped.temperature !== null ? Number(mapped.temperature) : null)
    : (existing?.temperature ?? null);
  const location = mapped.hasOwnProperty('location')
    ? (mapped.location !== null ? String(mapped.location) : null)
    : (existing?.location ?? null);
  return { temperature, location };
}

/** 构建 MgmtBoardData */
function buildMgmtBoardData(existing: MgmtBoardData | undefined, mapped: Record<string, number | string | boolean | null>): MgmtBoardData {
  const temperature = mapped.hasOwnProperty('temperature')
    ? (mapped.temperature !== null ? Number(mapped.temperature) : null)
    : (existing?.temperature ?? null);
  const status = mapped.hasOwnProperty('status')
    ? (mapped.status !== null ? (mapped.status === 1 || mapped.status === 'online' ? 'online' : 'offline') : null)
    : (existing?.status ?? null);
  return { temperature, status: status as 'online' | 'offline' | null };
}

/** 构建 SourceData */
function buildSourceData(existing: SourceData | undefined, mapped: Record<string, number | string | boolean | null>): SourceData {
  return {
    inputVoltage: mapped.hasOwnProperty('inputVoltage')
      ? (mapped.inputVoltage !== null ? Number(mapped.inputVoltage) : null)
      : (existing?.inputVoltage ?? null),
    outputVoltage: mapped.hasOwnProperty('outputVoltage')
      ? (mapped.outputVoltage !== null ? Number(mapped.outputVoltage) : null)
      : (existing?.outputVoltage ?? null),
    current: mapped.hasOwnProperty('current')
      ? (mapped.current !== null ? Number(mapped.current) : null)
      : (existing?.current ?? null),
    inputCurrent: mapped.hasOwnProperty('inputCurrent')
      ? (mapped.inputCurrent !== null ? Number(mapped.inputCurrent) : null)
      : (existing?.inputCurrent ?? null),
    outputCurrent: mapped.hasOwnProperty('outputCurrent')
      ? (mapped.outputCurrent !== null ? Number(mapped.outputCurrent) : null)
      : (existing?.outputCurrent ?? null),
    inputPower: mapped.hasOwnProperty('inputPower')
      ? (mapped.inputPower !== null ? Number(mapped.inputPower) : null)
      : (existing?.inputPower ?? null),
    outputPower: mapped.hasOwnProperty('outputPower')
      ? (mapped.outputPower !== null ? Number(mapped.outputPower) : null)
      : (existing?.outputPower ?? null),
    efficiency: mapped.hasOwnProperty('efficiency')
      ? (mapped.efficiency !== null ? Number(mapped.efficiency) : null)
      : (existing?.efficiency ?? null),
    temperature: mapped.hasOwnProperty('temperature')
      ? (mapped.temperature !== null ? Number(mapped.temperature) : null)
      : existing?.temperature,
    psuIntakeTemp: mapped.hasOwnProperty('psuIntakeTemp')
      ? (mapped.psuIntakeTemp !== null ? Number(mapped.psuIntakeTemp) : null)
      : existing?.psuIntakeTemp,
    psuMosTemp: mapped.hasOwnProperty('psuMosTemp')
      ? (mapped.psuMosTemp !== null ? Number(mapped.psuMosTemp) : null)
      : existing?.psuMosTemp,
    psuRearIntakeTemp: mapped.hasOwnProperty('psuRearIntakeTemp')
      ? (mapped.psuRearIntakeTemp !== null ? Number(mapped.psuRearIntakeTemp) : null)
      : existing?.psuRearIntakeTemp,
    busbarVoltage: mapped.hasOwnProperty('busbarVoltage')
      ? (mapped.busbarVoltage !== null ? Number(mapped.busbarVoltage) : null)
      : existing?.busbarVoltage,
    busbarCurrent: mapped.hasOwnProperty('busbarCurrent')
      ? (mapped.busbarCurrent !== null ? Number(mapped.busbarCurrent) : null)
      : existing?.busbarCurrent,
    busbarPower: mapped.hasOwnProperty('busbarPower')
      ? (mapped.busbarPower !== null ? Number(mapped.busbarPower) : null)
      : existing?.busbarPower,
  };
}

// POST /api/data/poll - 从 body 接收 topologyId 和 bmcConfig
export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => ({}));
    const topologyId = body.topologyId as string | undefined | null;
    const bmcConfig = body.bmcConfig as BMCConfig | undefined | null;
    
    console.log('[Poll] Data request received for topology:', topologyId || 'default');
    
    // 获取 BMC Sensor 数据；用当前请求的 origin 回环调用同实例（不依赖 PORT 环境变量）
    const { sensors, error, errorCode } = await fetchBMCSensorsWithConfig(bmcConfig, request.nextUrl.origin);
    
    // 如果有错误（BMC 未配置等），返回错误信息
    if (error) {
      return NextResponse.json({
        success: false,
        error: errorCode,
        message: error,
        data: {
          nodes: [],
          edges: [],
          timestamp: new Date().toISOString()
        }
      }, { status: errorCode === 'BMC_NOT_CONFIGURED' || errorCode === 'BMC_CONFIG_INCOMPLETE' ? 400 : 503 });
    }
    
    // 获取指定拓扑或当前拓扑
    const topology = topologyId 
      ? topologyStore.getTopology(topologyId)
      : topologyStore.data;
    
    let updatedNodes = topology.nodes;
    
    // 使用字段映射更新节点
    if (sensors && sensors.length > 0) {
      updatedNodes = updateNodesWithFieldMappings(updatedNodes, sensors);
    } else {
      // BMC 已配置但没有获取到数据，返回错误
      return NextResponse.json({
        success: false,
        error: 'BMC_NO_DATA',
        message: '无法从 BMC 获取数据，请检查 BMC 连接和配置',
        data: {
          nodes: updatedNodes,
          edges: topology.edges,
          timestamp: new Date().toISOString()
        }
      }, { status: 503 });
    }
    
    // 基于真实功率计算边的损耗
    const updatedEdges = calculateEdgeLosses(updatedNodes, topology.edges);
    topology.nodes = updatedNodes;
    topology.edges = updatedEdges;

    // 剔除画布运行时字段（_mode/_highlighted 等），避免监控页误判设计模式导致交互区不渲染
    const clean = sanitizeTopologyData({
      ...topology,
      nodes: updatedNodes,
      edges: updatedEdges,
    });
    topology.nodes = clean.nodes;
    topology.edges = clean.edges;

    // 保存回存储
    if (topologyId) {
      topologyStore.saveTopology(topologyId, topology);
    } else {
      topologyStore.data = topology;
    }

    return NextResponse.json({
      success: true,
      data: {
        nodes: clean.nodes,
        edges: clean.edges,
        timestamp: new Date().toISOString()
      }
    });
  } catch (error) {
    console.error('[Poll] Error:', error);
    return NextResponse.json(
      { 
        success: false, 
        error: 'INTERNAL_ERROR',
        message: '服务器内部错误' 
      },
      { status: 500 }
    );
  }
}
