/** BMC Sensor 数据获取 - 通过 SSH 执行 ipmcget -t sensor -d list 并解析输出 */
import { NextRequest, NextResponse } from 'next/server';
import { topologyStore } from '../../lib/store';
import type { BMCConfig } from '../../../../src/types/topology';
import { fetchBMCSensors, type SensorData } from '../../../../src/server/bmc/sensorSource';

export type { SensorData };

/** GET /api/bmc/sensors - 获取所有 sensor 数据 */
export async function GET(request: NextRequest) {
  try {
    // 从查询参数获取拓扑 ID
    const { searchParams } = new URL(request.url);
    const topologyId = searchParams.get('topologyId');
    
    if (!topologyId) {
      return NextResponse.json(
        { success: false, error: 'Missing topologyId parameter' },
        { status: 400 }
      );
    }
    
    // 获取拓扑的 BMC 配置
    const bmcConfig = topologyStore.getBMCConfig(topologyId);
    
    if (!bmcConfig?.enabled) {
      return NextResponse.json(
        { success: false, error: 'BMC_NOT_CONFIGURED', message: 'BMC 未配置或未启用' },
        { status: 400 }
      );
    }
    
    // 验证 BMC 配置完整性
    if (!bmcConfig.ip || !bmcConfig.username || !bmcConfig.password) {
      return NextResponse.json(
        { success: false, error: 'BMC_CONFIG_INCOMPLETE', message: 'BMC 配置不完整，请检查 IP、用户名和密码' },
        { status: 400 }
      );
    }
    
    // 获取 sensor 数据
    const sensors = await fetchBMCSensors(bmcConfig);
    
    return NextResponse.json({
      success: true,
      data: sensors,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error('Failed to fetch BMC sensors:', error);
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    
    // 根据错误类型返回不同的错误码
    if (errorMessage.includes('ECONNREFUSED')) {
      return NextResponse.json(
        { success: false, error: 'BMC_CONNECTION_REFUSED', message: '无法连接到 BMC，请检查 IP 和端口' },
        { status: 503 }
      );
    }
    
    if (errorMessage.includes('authentication') || errorMessage.includes('Authentication')) {
      return NextResponse.json(
        { success: false, error: 'BMC_AUTH_FAILED', message: 'BMC 认证失败，请检查用户名和密码' },
        { status: 401 }
      );
    }
    
    if (errorMessage.includes('timeout') || errorMessage.includes('Timeout')) {
      return NextResponse.json(
        { success: false, error: 'BMC_TIMEOUT', message: '连接 BMC 超时，请检查网络' },
        { status: 504 }
      );
    }
    
    return NextResponse.json(
      { 
        success: false, 
        error: 'BMC_ERROR',
        message: errorMessage 
      },
      { status: 500 }
    );
  }
}

/** POST /api/bmc/sensors - 根据 sensor name 获取特定数据，或直接使用传入的 bmcConfig 获取全部 */
export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { topologyId, sensorName, bmcConfig: bodyBmcConfig } = body;
    
    // 优先使用 body 中传入的 bmcConfig（用于新解耦流程）
    let bmcConfig: BMCConfig | undefined = bodyBmcConfig;
    
    // 兼容旧流程：如果没有传 bmcConfig，尝试从 topologyStore 读取
    if (!bmcConfig && topologyId) {
      bmcConfig = topologyStore.getBMCConfig(topologyId) || undefined;
    }
    
    if (!bmcConfig?.enabled) {
      return NextResponse.json(
        { success: false, error: 'BMC_NOT_CONFIGURED', message: 'BMC 未配置或未启用' },
        { status: 400 }
      );
    }
    
    // 验证 BMC 配置完整性
    if (!bmcConfig.ip || !bmcConfig.username || !bmcConfig.password) {
      return NextResponse.json(
        { success: false, error: 'BMC_CONFIG_INCOMPLETE', message: 'BMC 配置不完整' },
        { status: 400 }
      );
    }
    
    // 获取所有 sensor 数据
    const sensors = await fetchBMCSensors(bmcConfig);
    
    // 如果传了 sensorName，返回匹配的单个 sensor；否则返回全部
    if (sensorName) {
      const matchedSensor = sensors.find(
        s => s.sensorName.toLowerCase() === sensorName.toLowerCase()
      );
      
      if (!matchedSensor) {
        return NextResponse.json({
          success: false,
          error: 'SENSOR_NOT_FOUND',
          message: `未找到 Sensor '${sensorName}'`,
          availableSensors: sensors.map(s => s.sensorName),
        }, { status: 404 });
      }
      
      return NextResponse.json({
        success: true,
        data: matchedSensor,
        timestamp: new Date().toISOString(),
      });
    }
    
    return NextResponse.json({
      success: true,
      data: sensors,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error('Failed to fetch BMC sensor:', error);
    return NextResponse.json(
      { 
        success: false, 
        error: 'BMC_ERROR',
        message: error instanceof Error ? error.message : 'Unknown error' 
      },
      { status: 500 }
    );
  }
}
