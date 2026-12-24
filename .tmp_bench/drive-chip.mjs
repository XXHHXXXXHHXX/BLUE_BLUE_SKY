/**
 * 芯片一致性研究：蓝天驱动脚本（模拟前端 SSE 协议，bypass=1）
 *
 * 用法：node .tmp_bench/drive-chip.mjs [--url ...] [--tree <id>] [--node <id>]
 *   --tree/--node 省略则新建一棵树并把问题报告文本写进根节点工作目录。
 * 任务问题从 --q 或 CHIP_Q 环境变量读；多轮续跑，打印工具调用与结果。
 */
import fs from 'node:fs';

const args = process.argv.slice(2);
const getArg = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const baseUrl = getArg('url', 'http://90.91.132.154:5555').replace(/\/+$/, '');
const clientId = getArg('client', `chip-${Date.now().toString(36)}`);
const maxRounds = Number(getArg('rounds', '12'));
const question = getArg('q', process.env.CHIP_Q || '');
const reportFile = getArg('report', 'skills/chip-coherence/references/problem-analysis-report.txt');

async function httpJson(method, path, body) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'x-client-id': clientId },
    body: body ? JSON.stringify(body) : undefined,
  });
  return res.json();
}

async function createTree() {
  const j = await httpJson('POST', '/api/ai/analysis-trees', { create: { title: '芯片一致性根因研究' } });
  if (!j.success) throw new Error('建树失败: ' + JSON.stringify(j).slice(0, 200));
  return j.tree;
}

async function seedReport(treeId, nodeId) {
  const content = fs.readFileSync(reportFile, 'utf8');
  const j = await httpJson('POST', '/api/ai/analysis-workspace', {
    treeId, nodeId, path: 'problem-analysis-report.txt', content,
  });
  console.log('[drive] seed report:', j.success ? 'ok' : JSON.stringify(j).slice(0, 150));
}

function execClientTool(tool, input) {
  // 画布/UI 工具在真实浏览器执行；驱动脚本按成功处理（渲染不影响结论）
  return { ok: true, tool };
}

async function runRound(treeId, nodeId, messages, eventsFile) {
  const round = { text: '', reasoning: '', calls: [], results: [], approvals: [], errors: [], finishReasons: [] };
  const res = await fetch(`${baseUrl}/api/ai/analyze`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-client-id': clientId },
    body: JSON.stringify({ messages, clientId, treeId, nodeId, bypass: true }),
  });
  if (!res.ok || !res.body) throw new Error(`analyze ${res.status}: ${(await res.text().catch(() => '')).slice(0, 300)}`);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '', done = false;
  // 实时落盘每个事件：大生成/长工具循环时客户端可能被外层超时杀掉，
  // 但只要事件已落盘，事后仍能复盘蓝天做了什么（服务端其实还在继续跑）。
  const logEvent = (ev) => { if (eventsFile) fs.appendFileSync(eventsFile, JSON.stringify(ev) + '\n'); };
  while (!done) {
    const { done: d, value } = await reader.read();
    if (d) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split('\n'); buf = lines.pop() || '';
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      let ev; try { ev = JSON.parse(line.slice(6)); } catch { continue; }
      logEvent(ev);
      if (ev.type === 'text-delta') round.text += ev.text || '';
      else if (ev.type === 'reasoning-delta') round.reasoning += ev.text || '';
      else if (ev.type === 'step-finish') round.finishReasons.push(ev.finishReason || '');
      else if (ev.type === 'tool-call') round.calls.push({ tool: ev.toolCall?.toolName, input: ev.toolCall?.input, id: ev.toolCall?.toolCallId, clientSide: !!ev.toolCall?.clientSide });
      else if (ev.type === 'tool-result') round.results.push({ tool: ev.toolResult?.toolName, output: ev.toolResult?.output, id: ev.toolResult?.toolCallId });
      else if (ev.type === 'tool-error') { round.errors.push(`[err] ${ev.toolError?.toolName}: ${ev.toolError?.error}`); }
      else if (ev.type === 'error') round.errors.push(String(ev.error));
      else if (ev.type === 'done') done = true;
    }
  }
  return round;
}

async function main() {
  let treeId = getArg('tree', '');
  let nodeId = getArg('node', '');
  let seed = false;
  if (!treeId) {
    const tree = await createTree();
    treeId = tree.id; nodeId = tree.nodes[0].id; seed = true;
    console.log('[drive] tree', treeId, 'node', nodeId);
  }
  if (seed) await seedReport(treeId, nodeId);

  let messages = [{ role: 'user', content: question }];
  const log = { treeId, nodeId, question, rounds: [], toolCalls: [], text: '' };
  const eventsFile = getArg('events', '') || `.tmp_bench/chip-events-${Date.now()}.jsonl`;
  console.log('[drive] 事件流实时落盘:', eventsFile);
  for (let r = 0; r < maxRounds; r++) {
    console.log(`\n=== round ${r + 1} ===`);
    const round = await runRound(treeId, nodeId, messages, eventsFile);
    log.rounds.push(round);
    log.text += round.text;
    for (const c of round.calls) {
      log.toolCalls.push(c);
      console.log('  ▶', c.tool, JSON.stringify(c.input).slice(0, 120));
    }
    for (const res of round.results) {
      const o = res.output;
      const brief = typeof o === 'object' ? JSON.stringify(o).slice(0, 160) : String(o).slice(0, 160);
      console.log('  ◀', res.tool, brief);
    }
    for (const e of round.errors) console.log('  ✗', e);
    if (round.reasoning) console.log('  💭', round.reasoning.slice(0, 300).replace(/\n/g, ' '));
    if (round.text) console.log('  📝', round.text.slice(0, 600).replace(/\n/g, ' '));

    // 树结构变更：跟随新分支
    for (const res of round.results) {
      const o = res.output;
      if (o && typeof o === 'object' && o.newNodeId) nodeId = o.newNodeId;
      if (o && typeof o === 'object' && o.currentNodeId) nodeId = o.currentNodeId;
    }
    const finish = round.finishReasons[round.finishReasons.length - 1] || '';
    // 供应商偶发 error（stopReason='error'）：重试同一请求（消息未推进，读类工具幂等），最多 4 次
    if (finish === 'error') {
      global.__retry = (global.__retry || 0) + 1;
      if (global.__retry <= 4) {
        console.log(`  ↻ 供应商 error，重试 ${global.__retry}/4（3s 后）`);
        await new Promise((rr) => setTimeout(rr, 3000));
        r--; continue;
      }
      console.log(`  ✗ error 重试耗尽，停止`);
    }
    global.__retry = 0;
    if (finish === 'tool-calls' && round.calls.length > 0) {
      const assistantBlocks = [];
      if (round.text) assistantBlocks.push({ type: 'text', text: round.text });
      for (const c of round.calls) assistantBlocks.push({ type: 'tool-call', toolCallId: c.id, toolName: c.tool, input: c.input });
      const resultBlocks = round.calls.map((c) => {
        const got = round.results.find((x) => x.id === c.id);
        const output = got ? got.output : execClientTool(c.tool, c.input);
        return { type: 'tool-result', toolCallId: c.id, toolName: c.tool, output: { type: 'json', value: output } };
      });
      messages = [...messages, { role: 'assistant', content: assistantBlocks }, { role: 'tool', content: resultBlocks }];
      continue;
    }
    break;
  }
  const out = getArg('out', `.tmp_bench/chip-${Date.now()}.json`);
  fs.writeFileSync(out, JSON.stringify(log, null, 2));
  console.log(`\n[drive] 记录写入 ${out}`);
  console.log(`[drive] 最终节点 ${nodeId}，工具调用 ${log.toolCalls.length} 次`);
}

main().catch((e) => { console.error('[drive] ERROR', e); process.exit(1); });
