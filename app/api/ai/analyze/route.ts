/** AI 分析接口 - 解析请求并交给 Agent 运行时编排
 *
 * 具体工具组装、system prompt、模型调用与流式协议映射都在
 * `src/server/ai/agentRuntime.ts`，这里只负责 HTTP 层。
 */
import { NextRequest, NextResponse } from 'next/server';
import { runAgentStream, SSE_HEADERS } from '@/src/server/ai/agentRuntime';

export async function POST(request: NextRequest) {
  try {
    const { messages, clientId, bypass } = (await request.json()) as {
      /** 完整对话历史；assistant 消息的 content 可能是字符串或内容块数组（含工具调用/审批请求） */
      messages: Array<{ role: string; content: unknown }>;
      clientId?: string;
      /** bypass 模式：跳过所有写操作确认，权限完全交给 AI */
      bypass?: boolean;
    };
    const modelName = process.env.AI_MODEL_NAME || 'gpt-4o-mini';

    const stream = runAgentStream({ messages, clientId, bypass, modelName });

    return new Response(stream, { headers: SSE_HEADERS });
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'AI 分析服务异常';
    console.error('[AI Analyze] Error:', msg);
    return NextResponse.json({ success: false, error: msg }, { status: 500 });
  }
}
