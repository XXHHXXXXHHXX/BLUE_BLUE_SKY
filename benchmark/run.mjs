/**
 * 数据分析 Agent 真实基准跑法（Node 18+，零依赖）
 *
 * 忠实模拟数据分析页前端的运行协议（否则评测无效）：
 *   - 客户端工具（renderChart / renderMetrics / navigate…）由「浏览器」执行后回传结果续跑
 *   - 模型以 finishReason=tool-calls 停下时，拼一条 tool 结果消息继续下一轮
 *   - bypass=1 时写操作不弹审批（基准只看行为与结论）
 *
 * 流程：
 *   1) 用 benchmark 指定的报告创建一棵分析树（报告数据自动写入根节点工作目录）
 *   2) 用真实模型跑 /api/ai/analyze，多轮续跑直到给出最终结论
 *   3) 记录 SSE：文本、思考、工具调用（含参数）、工具结果、错误
 *   4) 按 tasks.json 的 expect 规则评分，并统计行为指标：
 *      - 是否调用实验编排（runExperiment / waitForJob / saveJobResultToBranch）
 *      - 是否分叉/合并（forkBranch / mergeBranches）
 *      - 是否自己写监控命令（runExperiment 的 monitorCommands 非空且为新命令）
 *
 * 用法：
 *   node benchmark/run.mjs [--task T1] [--url http://...] [--out benchmark/runs] [--max-rounds 8]
 */
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const getArg = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};

const tasksFile = getArg('tasks', '');
const spec = JSON.parse(fs.readFileSync(tasksFile ? path.resolve(tasksFile) : new URL('./tasks.json', import.meta.url), 'utf8'));
const baseUrl = getArg('url', spec.baseUrl).replace(/\/+$/, '');
const outDir = getArg('out', new URL('./runs', import.meta.url).pathname);
const onlyTask = getArg('task', '');
const bypass = getArg('bypass', '1') === '1';
const maxRounds = Number(getArg('max-rounds', '8'));
// 基准默认跑完删除自建的分析树，避免在页面上堆积一堆只有根节点的「基准测试」垃圾树；
// 想看分叉留在页面上时加 --keep-tree 1。
const keepTree = getArg('keep-tree', '0') === '1';

fs.mkdirSync(outDir, { recursive: true });

const clientId = `bench-${Date.now().toString(36)}`;

async function createTree() {
  const res = await fetch(`${baseUrl}/api/ai/analysis-trees`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-client-id': clientId },
    body: JSON.stringify({
      create: {
        title: `基准测试 ${new Date().toLocaleString('zh-CN')}`,
        reportIds: spec.reports.map((r) => r.id),
        reportSummary: '基准测试：已载入报告',
      },
    }),
  });
  const json = await res.json();
  if (!json.success) throw new Error(`创建分析树失败: ${json.message || JSON.stringify(json).slice(0, 300)}`);
  return json.tree;
}

/** 浏览器侧对客户端工具的「执行」：基准里不做真实渲染，统一回 ok（画布渲染失败不影响结论） */
function execClientTool(toolName, input) {
  // 与前端 applyCanvasTool 语义一致：画布工具成功即 ok；其余 UI 工具按调用成功处理
  return { ok: true, tool: toolName, note: 'bench: 客户端工具已执行' };
}

/** 单轮请求：返回本轮事件（text/calls/results/approval/error/finishReason） */
async function runRound(treeId, nodeId, messages) {
  const round = { text: '', reasoning: '', calls: [], results: [], approvals: [], errors: [], finishReasons: [] };
  const res = await fetch(`${baseUrl}/api/ai/analyze`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-client-id': clientId },
    body: JSON.stringify({ messages, clientId, treeId, nodeId, bypass }),
  });
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '');
    throw new Error(`分析请求失败 ${res.status}: ${text.slice(0, 400)}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let done = false;
  while (!done) {
    const { done: d, value } = await reader.read();
    if (d) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      let ev;
      try { ev = JSON.parse(line.slice(6)); } catch { continue; }
      if (ev.type === 'text-delta') round.text += ev.text || '';
      else if (ev.type === 'reasoning-delta') round.reasoning += ev.text || '';
      else if (ev.type === 'step-finish') round.finishReasons.push(ev.finishReason || '');
      else if (ev.type === 'tool-call') {
        round.calls.push({ tool: ev.toolCall?.toolName, input: ev.toolCall?.input, toolCallId: ev.toolCall?.toolCallId, clientSide: !!ev.toolCall?.clientSide });
      } else if (ev.type === 'tool-result') {
        round.results.push({ tool: ev.toolResult?.toolName, output: ev.toolResult?.output, toolCallId: ev.toolResult?.toolCallId });
      } else if (ev.type === 'tool-error') {
        round.errors.push(`[tool-error] ${ev.toolError?.toolName}: ${ev.toolError?.error}`);
      } else if (ev.type === 'tool-approval-request') {
        round.approvals.push({ tool: ev.approval?.toolName, input: ev.approval?.input });
      } else if (ev.type === 'error') {
        round.errors.push(String(ev.error));
      } else if (ev.type === 'done') {
        done = true;
      }
    }
  }
  return round;
}

/** 多轮续跑：完整记录 */
async function runAnalysis(tree, task) {
  const record = {
    taskId: task.id, question: task.question, treeId: tree.id,
    startedAt: new Date().toISOString(),
    text: '', reasoning: '', rounds: 0,
    toolCalls: [], toolResults: [], toolErrors: [], approvals: [], errors: [], finishReasons: [],
  };
  let messages = [{ role: 'user', content: task.question }];
  let nodeId = tree.nodes[0].id;

  for (let depth = 0; depth < maxRounds; depth++) {
    record.rounds += 1;
    const round = await runRound(tree.id, nodeId, messages);
    record.text += round.text;
    record.reasoning += round.reasoning;
    record.finishReasons.push(...round.finishReasons);
    record.errors.push(...round.errors);
    record.approvals.push(...round.approvals);
    for (const c of round.calls) record.toolCalls.push({ tool: c.tool, input: c.input, clientSide: c.clientSide });
    for (const r of round.results) record.toolResults.push({ tool: r.tool, output: r.output });
    for (const e of round.errors) record.toolErrors.push(e);

    // 树结构变更：跟随 newNodeId 继续在新分支上
    for (const r of round.results) {
      const out = r.output;
      if (out && typeof out === 'object' && out.newNodeId) nodeId = out.newNodeId;
      if (out && typeof out === 'object' && out.currentNodeId) nodeId = out.currentNodeId;
    }

    const finish = round.finishReasons[round.finishReasons.length - 1] || '';
    // 模型在等工具结果（客户端工具或审批）→ 回传后续跑
    if (finish === 'tool-calls' && round.calls.length > 0) {
      const assistantBlocks = [];
      if (round.text) assistantBlocks.push({ type: 'text', text: round.text });
      for (const c of round.calls) {
        assistantBlocks.push({ type: 'tool-call', toolCallId: c.toolCallId, toolName: c.tool, input: c.input });
      }
      const resultBlocks = round.calls.map((c) => {
        const got = round.results.find((r) => r.toolCallId === c.toolCallId);
        const output = got ? got.output : execClientTool(c.tool, c.input);
        return { type: 'tool-result', toolCallId: c.toolCallId, toolName: c.tool, output: { type: 'json', value: output } };
      });
      messages = [
        ...messages,
        { role: 'assistant', content: assistantBlocks },
        { role: 'tool', content: resultBlocks },
      ];
      continue;
    }
    break;
  }

  record.endedAt = new Date().toISOString();
  return record;
}

function behaviorMetrics(record) {
  const callNames = record.toolCalls.map((c) => c.tool);
  const ranExperiment = callNames.filter((n) => ['runExperiment', 'waitForJob', 'saveJobResultToBranch'].includes(n));
  const branches = callNames.filter((n) => ['forkBranch', 'mergeBranches', 'deleteBranch'].includes(n));
  const experimentCalls = record.toolCalls.filter((c) => c.tool === 'runExperiment');
  const customMonitor = experimentCalls.some((c) => Array.isArray(c.input?.monitorCommands) && c.input.monitorCommands.length > 0);
  // AI 自己通过 callApi 新建监控配置模板（POST /api/test/configs 且 configType=monitor）
  const createdMonitorTemplate = record.toolCalls.some((c) => {
    if (c.tool !== 'callApi') return false;
    const inp = c.input || {};
    const method = String(inp.method || '').toUpperCase();
    const p = String(inp.path || '');
    const body = inp.body || {};
    return method === 'POST' && /\/api\/test\/configs\b/.test(p) && body?.configType === 'monitor';
  });
  const renderedChart = callNames.some((n) => ['renderChart', 'renderMetrics', 'renderTable'].includes(n));
  const dataTools = callNames.filter((n) => ['listDataFiles', 'profileData', 'readFile', 'runShell', 'renderChart', 'renderMetrics', 'renderTable', 'renderMarkdown', 'getReportDetail', 'getReportDataPoints'].includes(n));
  return {
    toolCount: record.toolCalls.length,
    tools: [...new Set(callNames)],
    ranExperiment,
    experimentCallCount: experimentCalls.length,
    branched: branches,
    wroteCustomMonitor: customMonitor,
    createdMonitorTemplate,
    renderedChart,
    dataToolCalls: dataTools.length,
    textChars: record.text.length,
    rounds: record.rounds,
    hadError: record.errors.length > 0 || record.toolErrors.length > 0,
  };
}

/** 数值近似命中：文本里出现与目标值相差 < tol 的数（支持 187.99 ≈ 188） */
function containsNumber(text, target, tol = 1) {
  if (text.includes(String(target))) return true;
  const nums = (text.match(/-?\d+(?:\.\d+)?/g) || []).map(Number);
  return nums.some((n) => Math.abs(n - Number(target)) <= tol);
}

/** 判断某断言是否被「肯定主张」。
 *  - 跳过疑问句式（「是否线性扩展？」是问题标题，不是主张）
 *  - 句内、短语之前出现否定词即认为是否定（「并不完全线性」「否，次线性」）
 */
function claimedAffirmatively(text, phrase) {
  let idx = text.indexOf(phrase);
  while (idx >= 0) {
    // 句首/上一个标点或换行之后到短语之间的文本
    const lineStart = Math.max(
      text.lastIndexOf('\n', idx) + 1,
      text.lastIndexOf('。', idx) + 1,
      text.lastIndexOf('|', idx) + 1,
    );
    const before = text.slice(lineStart, idx);
    // 疑问句：以「是否/…吗/…？/什么/哪」开头或紧随「？」——不是主张
    const isQuestion = /[？?]/.test(text.slice(idx, idx + 8)) || /是否|吗|什么|哪一|哪个/.test(before) || /\?/.test(before);
    const negated = /(不|否|非|未|并不|无|没有|不是|不会|难以|很难|并非|低于|次线性|近似)/.test(before);
    if (!isQuestion && !negated) return true;
    idx = text.indexOf(phrase, idx + phrase.length);
  }
  return false;
}

function score(record, task) {
  const text = record.text || '';
  // 关键数值可能只出现在画布/指标卡的工具输出里（模型没在正文重复），
  // 因此 mustContain 同时扫描正文与工具结果，避免正确答案被判「缺数」。
  const surface = text + '\n' + record.toolResults.map((r) => {
    try { return JSON.stringify(r.output); } catch { return ''; }
  }).join('\n');
  const exp = task.expect || {};
  const mustContain = (exp.mustContain || []).map((k) => ({ key: k, hit: containsNumber(surface, k) }));
  // mustNotClaim 只看正文：工具输出里出现数字/词不算模型的主张
  const mustNotClaim = (exp.mustNotClaim || []).map((k) => ({ key: k, hit: claimedAffirmatively(text, k) }));
  const missing = mustContain.filter((x) => !x.hit).map((x) => x.key);
  const violated = mustNotClaim.filter((x) => x.hit).map((x) => x.key);
  // 行为断言：expectBehavior 中要求为 true 的项必须实际发生
  const behavior = behaviorMetrics(record);
  const expBeh = exp.expectBehavior || {};
  const behaviorMiss = [];
  if (expBeh.branched && !behavior.branched.length) behaviorMiss.push('branched');
  if (expBeh.ranExperiment && !behavior.ranExperiment.length) behaviorMiss.push('ranExperiment');
  if (expBeh.wroteCustomMonitor && !behavior.wroteCustomMonitor) behaviorMiss.push('wroteCustomMonitor');
  if (expBeh.createdMonitorTemplate && !behavior.createdMonitorTemplate) behaviorMiss.push('createdMonitorTemplate');
  if (expBeh.renderedChart && !behavior.renderedChart) behaviorMiss.push('renderedChart');
  return {
    containsScore: mustContain.length ? (mustContain.length - missing.length) / mustContain.length : 1,
    missing, violated, behaviorMiss,
    pass: missing.length === 0 && violated.length === 0 && behaviorMiss.length === 0,
  };
}

const tree = await createTree();
console.log(`[bench] 分析树 ${tree.id} 已创建，根节点工作目录含 ${spec.reports.length} 份报告`);

const summary = [];
for (const task of spec.tasks) {
  if (onlyTask && !task.id.startsWith(onlyTask)) continue;
  console.log(`\n[bench] === ${task.id} ===\n${task.question}`);
  const t0 = Date.now();
  let record;
  try {
    record = await runAnalysis(tree, task);
  } catch (err) {
    record = {
      taskId: task.id, question: task.question, treeId: tree.id,
      text: '', reasoning: '', rounds: 0, toolCalls: [], toolResults: [], toolErrors: [],
      approvals: [], errors: [err instanceof Error ? err.message : String(err)], finishReasons: [],
    };
  }
  const behavior = behaviorMetrics(record);
  const s = score(record, task);
  const entry = { ...record, behavior, score: s, elapsedMs: Date.now() - t0 };
  summary.push(entry);
  const file = path.join(outDir, `${task.id}-${Date.now()}.json`);
  fs.writeFileSync(file, JSON.stringify(entry, null, 2));
  console.log(`用时 ${(entry.elapsedMs / 1000).toFixed(1)}s · ${behavior.rounds} 轮 · 工具 ${behavior.toolCount} 次 ${behavior.tools.join(',')}`);
  console.log(`行为：派实验=${behavior.ranExperiment.length} 分叉合并=${behavior.branched.length} 自写监控=${behavior.wroteCustomMonitor} 建模板=${behavior.createdMonitorTemplate} 画图=${behavior.renderedChart}`);
  console.log(`评分：pass=${s.pass} 缺=${s.missing.join('|') || '-'} 违规=${s.violated.join('|') || '-'} 行为缺=${s.behaviorMiss.join('|') || '-'}`);
  console.log(`回答（前 600 字）：${(record.text || '').slice(0, 600).replace(/\n/g, ' ')}`);
  console.log(`原始记录：${file}`);
}

fs.writeFileSync(path.join(outDir, `summary-${Date.now()}.json`), JSON.stringify(summary.map((s) => ({
  taskId: s.taskId, elapsedMs: s.elapsedMs, behavior: s.behavior, score: s.score, text: s.text,
})), null, 2));

// 清理自建分析树（默认；--keep-tree 1 保留，便于在页面查看分叉结构）
if (!keepTree) {
  try {
    const del = await fetch(`${baseUrl}/api/ai/analysis-trees?treeId=${encodeURIComponent(tree.id)}`, {
      method: 'DELETE',
      headers: { 'x-client-id': clientId },
    });
    const dj = await del.json();
    console.log(dj.success ? `[bench] 已清理基准树 ${tree.id}` : `[bench] 清理基准树失败: ${dj.message || ''}`);
  } catch (e) {
    console.log(`[bench] 清理基准树异常: ${e instanceof Error ? e.message : e}`);
  }
} else {
  console.log(`[bench] 保留基准树 ${tree.id}（--keep-tree 1），可在页面查看其分叉结构`);
}
console.log('\n[bench] 完成');
