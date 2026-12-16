/** 模型上下文能力查询
 *
 * 前端（分析页/全局助手）需要知道当前模型的输入预算，才能在请求前做合理预裁剪，
 * 避免把巨型历史发给服务端再被裁掉。这里复用服务端的探测与缓存。
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

import { NextResponse } from 'next/server';
import { getModelCapabilities } from '@/src/server/ai/modelInfo';

export async function GET() {
  try {
    const modelName = process.env.AI_MODEL_NAME || 'gpt-4o-mini';
    const capabilities = await getModelCapabilities(modelName);
    return NextResponse.json({ success: true, capabilities });
  } catch (error) {
    return NextResponse.json(
      { success: false, message: error instanceof Error ? error.message : '获取模型信息失败' },
      { status: 500 },
    );
  }
}
