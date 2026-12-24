/** 蓝天系统 API 调用插件（OpenAPI 操作蓝天后端）
 *
 * 给 AI 一个通用的 `callApi` 工具：直接对蓝天系统**自己的后端 REST API** 发请求，
 * 从而以「OpenAPI 方式」任意操控系统（报告、任务、配置模板、用例包、拓扑、会话、火眼…），
 * 取代过去为每个后端操作硬编码一个工具（updateReport / createConfigGroup / renameTopology…）的做法。
 *
 * - 相对路径（如 `/api/test/configs`）自动拼到本服务 base url 上（由请求 host 推导，见 analyze 路由）；
 * - 自动带上 `x-client-id`（归属隔离）；
 * - 支持 GET/POST/PATCH/PUT/DELETE、query、JSON body；
 * - 各接口的语义与字段详见 skill「bluesky-api」与仓库 skills/bluesky-api/openapi.json。
 *
 * 这是**服务端工具**（非客户端），执行结果作为工具结果回给模型。
 */
import { z } from 'zod';
import type { AiPlugin } from './pluginTypes';

const METHOD = z.enum(['GET', 'POST', 'PATCH', 'PUT', 'DELETE']);

/** 拼接 base + path，并合并 query */
function buildUrl(baseUrl: string, path: string, query?: Record<string, unknown>): string {
  const p = String(path || '').trim();
  // 绝对 URL 原样使用（极少数场景，如外部服务）；否则拼 base
  const isAbsolute = /^https?:\/\//i.test(p);
  const url = isAbsolute ? new URL(p) : new URL(p.startsWith('/') ? p : `/${p}`, baseUrl);
  if (query && typeof query === 'object') {
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null) continue;
      url.searchParams.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
    }
  }
  return url.toString();
}

export const apiPlugin: AiPlugin = {
  id: 'core.api',
  name: '蓝天 API 调用',
  description: '直接调用蓝天系统自身的 REST API 操作后端（报告/任务/配置/用例包/拓扑/会话/火眼等）',
  source: 'builtin',
  promptHint:
    '你可以通过 callApi 直接调用蓝天系统自己的 REST 后端来操作系统，这是操控后端的统一方式。' +
    '各接口的路径、方法、参数与字段见 skill「bluesky-api」（任务匹配时先 readSkill name=bluesky-api 读接口清单与示例，必要时 readSkill(file=openapi.json) 读完整 OpenAPI）。' +
    '用法：path 传相对路径如 "/api/test/configs"（会自动拼到本服务地址上，无需写 host），method 传 GET/POST/PATCH/DELETE，' +
    'query 传 URL 查询参数，body 传 JSON 请求体；会自带 x-client-id。' +
    '典型：「创建监控命令配置模板」= POST /api/test/configs（configType 可为 monitor）。' +
    '执行后把关键返回字段告诉用户；写操作会按 bypass 规则是否需要确认。',
  tools: [
    {
      name: 'callApi',
      description:
        '调用蓝天系统自身的 REST API。用于操作系统后端：报告增删改、任务创建/中止/续跑、配置模板、用例包、流水线模板、拓扑与版本、会话、火眼查询等。' +
        'path 用相对路径（如 /api/test/configs），会自动拼到本服务地址；返回后端 JSON。',
      inputSchema: z.object({
        method: METHOD.describe('HTTP 方法'),
        path: z.string().describe('相对路径，如 /api/test/configs 或 /api/test/jobs/abc123/abort'),
        query: z.record(z.string(), z.any()).optional().describe('URL 查询参数（对象，值可为字符串/数字/布尔）'),
        body: z.any().optional().describe('JSON 请求体（POST/PATCH/PUT 用对象；DELETE 一般不用）'),
      }),
      execute: async (args, ctx) => {
        const method = String(args.method || 'GET').toUpperCase();
        const path = String(args.path || '').trim();
        if (!path) return { error: '缺少 path' };
        const baseUrl = ctx.baseUrl;
        if (!baseUrl && !/^https?:\/\//i.test(path)) {
          return { error: '缺少本服务 base url，无法调用相对路径；请改用绝对 URL 或检查请求来源' };
        }
        let url: string;
        try {
          url = buildUrl(baseUrl || 'http://localhost', path, args.query as Record<string, unknown> | undefined);
        } catch (e) {
          return { error: `URL 构造失败: ${e instanceof Error ? e.message : ''}` };
        }
        const headers: Record<string, string> = {};
        if (ctx.clientId) headers['x-client-id'] = ctx.clientId;
        const init: RequestInit = { method, headers, signal: AbortSignal.timeout(120_000) };
        if (method !== 'GET' && args.body !== undefined) {
          headers['Content-Type'] = 'application/json';
          init.body = typeof args.body === 'string' ? args.body : JSON.stringify(args.body);
        }
        try {
          const res = await fetch(url, init);
          const text = await res.text();
          let data: unknown = text;
          try {
            data = JSON.parse(text);
          } catch {
            /* 非 JSON 原样返回 */
          }
          if (!res.ok) {
            return { error: `HTTP ${res.status}`, status: res.status, detail: data };
          }
          return { status: res.status, data };
        } catch (err) {
          return { error: err instanceof Error ? err.message : '请求失败' };
        }
      },
    },
  ],
};
