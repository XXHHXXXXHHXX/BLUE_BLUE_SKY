/** 子 Agent 运行器：为侦探（主 Agent）跑一个专精子 Agent，返回压缩结论
 *
 * 设计要点：
 * - 独立上下文：子 Agent 从零开始，不背主 Agent 的历史 → 主 Agent 上下文只付「任务 + 结论」的成本。
 * - 共享工作目录：复用 AsyncLocalStorage 请求级工作区作用域（spawn 在请求作用域内执行），
 *   所以子 Agent 的文件/命令工具天然落在同一个分析分支目录。
 * - 完全受信：子 Agent 以 bypass 模式运行，写操作/命令不弹审批（由注册表限定工具子集兜底安全）。
 * - 只回传压缩结果：子 Agent 的全部消息不返回，只提炼「最终结论文本 + 用到的关键工具与产物路径」。
 */
import { Agent, type AgentEvent } from '@earendil-works/pi-agent-core';
import { getPiRuntime } from '../pi/model';
import { buildPiTools } from '../pi/tools';
import { toLlmMessages } from '../pi/context';
import { buildToolRegistry } from './pluginRegistry';
import { resolveRoleTools, AGENT_REGISTRY } from './subAgentRegistry';
import { createToolContext, type AiToolContext } from './pluginTypes';
import { sanitizeToolOutput } from './agentRuntime';

const MAX_SUB_TURNS = 12;

export interface SubAgentResult {
  ok: boolean;
  role: string;
  /** 子 Agent 的最终结论文本 */
  conclusion: string;
  /** 它实际调用的工具名（去重，便于主 Agent 判断可信度与回查） */
  usedTools: string[];
  /** 工具产出里出现的文件路径（证据线索，主 Agent 可 readFile 回查） */
  artifactPaths: string[];
  /** 子 Agent 跑了多少轮 */
  turns: number;
  error?: string;
}

/** 从工具执行结果里尽力抽出可能是文件路径的字符串（用于 evidence 线索） */
function collectPaths(output: unknown, into: Set<string>): void {
  const walk = (v: unknown) => {
    if (typeof v === 'string') {
      // 只看像相对路径的短串（带扩展名、不含换行）
      if (v.length < 200 && !v.includes('\n') && /[\w-]+\.[a-zA-Z0-9]{1,6}$/.test(v) && !v.startsWith('http')) {
        into.add(v.trim());
      }
      return;
    }
    if (Array.isArray(v)) { for (const x of v) walk(x); return; }
    if (v && typeof v === 'object') {
      for (const val of Object.values(v as Record<string, unknown>)) walk(val);
    }
  };
  walk(output);
}

/** 跑一个子 Agent。role 必须在注册表内；否则返回 ok=false。 */
export async function runSubAgent(opts: {
  role: string;
  task: string;
  parentCtx: AiToolContext;
}): Promise<SubAgentResult> {
  const role = String(opts.role || '').trim();
  const task = String(opts.task || '').trim();
  const def = AGENT_REGISTRY[role];
  if (!def) {
    return { ok: false, role, conclusion: '', usedTools: [], artifactPaths: [], turns: 0, error: `未知子 Agent 角色：${role}` };
  }
  if (!task) {
    return { ok: false, role, conclusion: '', usedTools: [], artifactPaths: [], turns: 0, error: '缺少任务描述' };
  }

  const { model, streamFn } = await getPiRuntime();
  // 取全量 analysis 工具再按角色过滤（注册表只保留服务端工具）
  const { tools: allSpecs } = buildToolRegistry('analysis');
  const roleSpecs = resolveRoleTools(role, allSpecs);
  if (roleSpecs.length === 0) {
    return { ok: false, role, conclusion: '', usedTools: [], artifactPaths: [], turns: 0, error: '该角色没有可用的服务端工具' };
  }

  // 子 Agent 用自己的一份上下文（共享 treeId/nodeId，但独立对象，避免污染主 Agent 的定位）
  const subCtx = createToolContext({ clientId: opts.parentCtx.clientId, treeId: opts.parentCtx.treeId, nodeId: opts.parentCtx.nodeId });
  const { tools, registeredNames } = buildPiTools(roleSpecs, subCtx);

  const system =
    def.systemFragment +
    '\n\n你是被主 Agent（侦探）派来的子 Agent，只负责这一个任务，完成后用简洁结论交差。' +
    '工作目录与主 Agent 共享。不要反问、不要等待审批（你已获完全授权直接执行）。';

  const usedTools = new Set<string>();
  const artifactPaths = new Set<string>();
  let turns = 0;
  let capped = false;

  const agent = new Agent({
    initialState: {
      systemPrompt: system,
      model,
      tools,
      messages: [],
    },
    streamFn,
    convertToLlm: toLlmMessages,
    finishTurn: async () => {
      turns += 1;
      if (turns >= MAX_SUB_TURNS) { capped = true; return { action: 'end' as const }; }
      return undefined;
    },
  });

  const unsubscribe = agent.subscribe((event: AgentEvent) => {
    if (event.type === 'tool_execution_end') {
      if (!registeredNames.has(event.toolName)) return;
      usedTools.add(event.toolName);
      const text = Array.isArray(event.result?.content)
        ? event.result.content.map((c: { type: string; text?: string }) => (c.type === 'text' ? c.text : '')).join('\n')
        : '';
      let parsed: unknown = text;
      const trimmed = text.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try { parsed = JSON.parse(trimmed); } catch { /* keep text */ }
      }
      collectPaths(sanitizeToolOutput(parsed), artifactPaths);
    }
  });

  // 父运行的中止信号 → 转接给子 Agent；再加一个硬超时兜底，避免子 Agent 卡死长期占用。
  const parentSignal = opts.parentCtx.getAbortSignal?.();
  const onParentAbort = () => { try { agent.abort(); } catch { /* 已结束 */ } };
  if (parentSignal) {
    if (parentSignal.aborted) onParentAbort();
    else parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timeoutMs = Number(process.env.SUBAGENT_TIMEOUT_MS || 180_000);
  let timedOut = false;
  const timeoutTimer = setTimeout(() => { timedOut = true; try { agent.abort(); } catch { /* 已结束 */ } }, timeoutMs);
  if (typeof timeoutTimer.unref === 'function') timeoutTimer.unref();

  try {
    await agent.prompt(task);
    await agent.waitForIdle();
    // 最终结论 = 最后一条 assistant 文本
    const msgs = agent.state.messages;
    let conclusion = '';
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i] as { role?: string; content?: unknown };
      if (m.role === 'assistant' && Array.isArray(m.content)) {
        const t = m.content
          .filter((c: { type?: string }) => c.type === 'text')
          .map((c: { text?: string }) => c.text || '')
          .join('')
          .trim();
        if (t) { conclusion = t; break; }
      }
    }
    if (!conclusion) conclusion = '（子 Agent 未产出文本结论，请查看其产物文件）';
    return {
      ok: true,
      role,
      conclusion,
      usedTools: [...usedTools],
      artifactPaths: [...artifactPaths].slice(0, 20),
      turns,
      ...(capped ? { error: `子 Agent 达到 ${MAX_SUB_TURNS} 轮上限，结果可能不完整` } : {}),
      ...(timedOut ? { error: `子 Agent 超过 ${Math.round(timeoutMs / 1000)}s 被中止，结果可能不完整` } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      role,
      conclusion: '',
      usedTools: [...usedTools],
      artifactPaths: [...artifactPaths].slice(0, 20),
      turns,
      error: timedOut
        ? `子 Agent 超过 ${Math.round(timeoutMs / 1000)}s 被中止`
        : err instanceof Error ? err.message : '子 Agent 执行失败',
    };
  } finally {
    clearTimeout(timeoutTimer);
    if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
    unsubscribe();
  }
}

export { AGENT_REGISTRY };
