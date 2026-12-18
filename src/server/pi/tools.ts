/** 插件工具 → pi AgentTool 适配
 *
 * 蓝天现有的插件协议（`AiToolSpec`，参数用 zod 描述）保持不变，
 * 这里把它翻译成 pi 的 `AgentTool`：zod → JSON Schema、执行返回值 → pi 的
 * `AgentToolResult`（content / details）。
 *
 * 两类特殊工具仍然由「服务端暂停」实现，与旧的 ai SDK 语义一致：
 * - `clientSide`：浏览器执行（导航/画布/选中），服务端不执行；
 * - `requiresApproval`：写操作，需用户确认（bypass 模式除外）。
 * 二者都在 `beforeToolCall` 里被拦下，由运行时推送对应 SSE 事件并结束本轮。
 */
import { z } from 'zod';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { AiToolSpec } from '../ai/pluginTypes';
import { sanitizeToolOutput } from '../ai/agentRuntime';

/** 把 zod schema 转成 pi 需要的 JSON Schema 对象 */
function toParameters(spec: AiToolSpec): Record<string, unknown> {
  try {
    const json = z.toJSONSchema(spec.inputSchema as z.ZodType) as Record<string, unknown>;
    delete json.$schema;
    return json;
  } catch (err) {
    console.warn(`[AI Agent] 工具 ${spec.name} 的 schema 转换失败，退化为宽松 object:`, err);
    return { type: 'object', additionalProperties: true };
  }
}

/** 把工具输出序列化成模型可读文本 */
function toText(output: unknown): string {
  if (typeof output === 'string') return output;
  try {
    return JSON.stringify(output);
  } catch {
    return String(output);
  }
}

export interface PiToolSet {
  tools: AgentTool<any>[];
  /** 本次真正注册的工具名（用于拦截模型幻觉出的不存在工具） */
  registeredNames: Set<string>;
  clientSideToolNames: Set<string>;
  approvalToolNames: Set<string>;
}

/**
 * 构建 pi 工具表。
 *
 * `clientSide` / 需审批的工具也给了 execute 实现（返回一条「未执行」结果），
 * 正常路径走不到：`beforeToolCall` 会先拦截并终止本轮。
 */
export function buildPiTools(
  specs: AiToolSpec[],
  ctx: { clientId?: string; treeId?: string; nodeId?: string } = {},
): PiToolSet {
  const tools: AgentTool<any>[] = specs.map((spec) => {
    const needsServerExecute = !spec.clientSide && !!spec.execute;
    return {
      name: spec.name,
      label: spec.name,
      description: spec.description,
      parameters: toParameters(spec),
      // 顺序执行：客户端工具与审批需要按模型给出的顺序暂停，不能被并行打乱
      executionMode: 'sequential',
      execute: async (_toolCallId, params: unknown) => {
        if (!needsServerExecute) {
          return {
            content: [{ type: 'text', text: '该工具由前端执行，服务端未执行。' }],
            details: { skipped: true },
          };
        }
        try {
          const args = (params || {}) as Record<string, unknown>;
          console.log(`[AI Agent] 工具调用: ${spec.name}`, args);
          const output = await spec.execute!(args, ctx);
          const safe = sanitizeToolOutput(output);
          return {
            content: [{ type: 'text', text: toText(safe) }],
            details: safe as never,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : `${spec.name} 失败`;
          console.error(`[AI Agent] ${spec.name} 错误:`, msg);
          return {
            content: [{ type: 'text', text: `执行失败：${msg}` }],
            details: { error: msg } as never,
            isError: true,
          };
        }
      },
    };
  });

  return {
    tools,
    registeredNames: new Set(specs.map((s) => s.name)),
    clientSideToolNames: new Set(specs.filter((s) => s.clientSide).map((s) => s.name)),
    approvalToolNames: new Set(specs.filter((s) => s.requiresApproval).map((s) => s.name)),
  };
}
