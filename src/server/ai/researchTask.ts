/** 服务端托管「自主研究」任务管理器
 *
 * 背景：旧版自主研究循环跑在浏览器里（前端一轮一轮发 SSE 请求）。问题：
 *   1) 刷新/关页面即停；
 *   2) 并发>1 时多条 SSE 长连接撑满浏览器对单站点的连接配额，整站加载不出来；
 *   3) 循环决策与渲染都在浏览器主线程，长研究拖重 UI。
 *
 * 本模块把循环搬到服务端：任务在 Node 进程里跑一个 worker 池，逐个挑「最空的活叶子」
 * 深挖，每轮在**服务端内部**调用 runAgentStream（与 /api/ai/analyze 完全同一套 prompt/工具/
 * 落库逻辑），消费其 SSE 流并累积到分支状态。前端只做「启动任务 + 轮询状态」，刷新后
 * 仍能 GET 到正在跑的任务，UI 永不被 SSE 占满。
 *
 * 状态放内存（单进程部署；刷新不重启进程，故可恢复）。服务进程重启则任务丢失——
 * 与「进程被杀循环必停」一致，符合预期。
 */
import { runAgentStream } from './agentRuntime';
import { assembleAnalysisContext, buildAncestorContext } from './analysisContext';
import { branchTip, collectAncestors, leavesOf } from './analysisTreeLogic';
import { getTree } from '../storage/analysisTreeStore';
import { MAX_RESEARCH_CONCURRENCY, EMPTY_BRANCH_LEN, nodeResearchDone } from '../../types/analysisTree';
import type { AnalysisTree, AnalysisTreeNode } from '../../types/analysisTree';

/** 单次任务最多推进多少轮（防无限烧资源）；真正停止靠【研究结束】/无进展/力竭/用户停 */
const MAX_ROUNDS = 300;
/** 空叶子判定：正文总长 < 此值视为「只写了句立项说明、还没深挖」 */
const EMPTY_LEN = EMPTY_BRANCH_LEN;
/** 连续零进展多少轮判定力竭 */
const NO_PROGRESS_LIMIT = 4;
/** 连续出错多少轮暂停（只统计「真错误」；可重试的限流/超时不累加） */
const ERROR_LIMIT = 4;
/** 单轮因限流/超时重试次数上限：429/network 等瞬时错误退避重试，而不是直接判死整个任务 */
const ROUND_RETRY_LIMIT = 5;
/** 判定「可重试的瞬时错误」：限流(429/too many)、超时(timeout/timed out)、连接重置等。
 *  高并发(如 32)时模型服务很容易短时限流，若当成致命错误连击 4 次就 `status=error`，
 *  整棵树所有 worker 一起收工 = 用户实测「一开 32 并发整棵树就用不了」。 */
function isTransientError(msg: string): boolean {
  return /429|too many|rate.?limit|quota|timeout|timed out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|socket hang up|fetch failed|network|503|502|504|服务繁忙|请求过多|限流|超时/i.test(
    msg,
  );
}
/** 单任务并发度上限（同时并行深挖的分支数）：统一用前后端共享常量 */
const MAX_CONCURRENCY = MAX_RESEARCH_CONCURRENCY;

const INPUT_BUDGET = 460000;

export type BranchStatus = 'running' | 'done' | 'idle';

export interface ResearchBranch {
  nodeId: string;
  title: string;
  status: BranchStatus;
  /** 实时正文尾部（供 UI 展示正在写什么，限长） */
  textTail: string;
  updatedAt: number;
}

export interface ResearchTaskStatus {
  taskId: string;
  treeId: string;
  status: 'running' | 'stopped' | 'done' | 'error';
  concurrency: number;
  roundDone: number;
  startedAt: number;
  updatedAt: number;
  message: string;
  branches: ResearchBranch[];
}

interface ResearchTaskRuntime {
  status: ResearchTaskStatus;
  /** branches 用对象存，便于按 nodeId 覆盖 */
  branches: Record<string, ResearchBranch>;
  stopRequested: boolean;
  /** 正在被某 worker 占用、尚未完成的叶子节点 id（防两个 worker 抢同一条） */
  claimed: Set<string>;
  /** 已尝试填过却没填满的分支（试满 2 次还空 → 放弃），避免死循环 */
  fillTried: Map<string, number>;
  abandoned: Set<string>;
  firstUserText: string;
  /** 任务级 AbortController：停止时中断在途请求 */
  aborts: Set<AbortController>;
  /** 进展记账（连续无进展计数 / 连续出错计数） */
  noProgress: number;
  errors: number;
  /** 目标并发度：可运行时调整（用户在 UI 上改并发后实时生效）。
   *  worker 池按此值动态增缩：调大立即补 worker，调小让多余 worker 在下一轮自然退出。 */
  targetConcurrency: number;
  /** 当前活跃 worker 数（用于动态增缩判断） */
  activeWorkers: number;
  /** 拉起 worker 直到 targetConcurrency 的回调（调大并发时调用它即时补 worker） */
  launchMore?: () => void;
}

/** 内存任务表（taskId → runtime） */
const tasks = new Map<string, ResearchTaskRuntime>();
/** 每棵树当前只有 1 个任务：treeId → taskId */
const treeToTask = new Map<string, string>();

function newTaskId(): string {
  return `rt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

const leafLen = (n: AnalysisTreeNode) => n.turns.reduce((a, t) => a + (t.content?.length || 0), 0);
// 只认 assistant 轮：用户提示词里也含【研究结束】字样，扫全部轮会把继续分支误判为结束
const leafDone = (n: AnalysisTreeNode) => nodeResearchDone(n);

/** 把任务的运行时状态快照成可序列化的对外视图 */
function snapshot(rt: ResearchTaskRuntime): ResearchTaskStatus {
  return {
    ...rt.status,
    branches: Object.values(rt.branches),
  };
}

/** 更新某分支的实时文本（保留尾部若干字符） */
function setBranchTail(rt: ResearchTaskRuntime, nodeId: string, title: string, status: BranchStatus, text: string) {
  rt.branches[nodeId] = {
    nodeId,
    title,
    status,
    textTail: text.length > 4000 ? text.slice(-4000) : text,
    updatedAt: Date.now(),
  };
  rt.status.updatedAt = Date.now();
}

/** 依据消息历史 + 本轮引导文本构造发给模型的消息数组（与前端 runConversation 口径一致） */
function buildMessages(tree: AnalysisTree, nodeId: string, userText: string) {
  const chain = collectAncestors(tree, nodeId);
  const allTurns = chain.flatMap((n) => n.turns);
  const keepTurns = Math.max(10, Math.min(200, Math.floor(INPUT_BUDGET / 4000)));
  const msgs = allTurns.slice(-keepTurns).map((t) => ({ role: t.role, content: t.content as unknown }));
  if (msgs.length > 0 && msgs[0].role === 'assistant') {
    msgs[0] = { role: 'user', content: `【分析起点·已选报告与数据文件】\n${String(msgs[0].content)}` };
  }
  msgs.push({ role: 'user', content: userText });
  return msgs;
}

/** 选一个可挖的目标。
 *  优先级：①最空的「立项说明」节点（**含已是内部节点、有子节点但正文仍是空立项的**，
 *  这样被 fork 后脱离叶子集合的立项也能被回头填实，不再永久冻结）→ ②最新未结束叶子继续。 */
function pickTask(rt: ResearchTaskRuntime, tree: AnalysisTree): { nodeId: string; title: string; text: string } | null {
  const leaves = leavesOf(tree).filter(
    (n) => !leafDone(n) && !rt.abandoned.has(n.id) && !rt.claimed.has(n.id),
  );
  const leafIds = new Set(leaves.map((n) => n.id));
  // 「可回填的立项节点」：任何未结束、未放弃、未被占、且正文仍很短(立项)的节点——
  // 不再限定必须是叶子。内部节点只要正文还是空立项，也纳入回填候选（否则它永远不挖实）。
  const thinNodes = tree.nodes
    .filter(
      (n) =>
        n.kind !== 'root' &&
        n.parents.length > 0 &&
        !leafDone(n) &&
        !rt.abandoned.has(n.id) &&
        !rt.claimed.has(n.id) &&
        leafLen(n) < EMPTY_LEN,
    )
    // 叶子优先（挖透末端），其次内部节点；同类按正文长度升序（越空越先挖）
    .sort((a, b) => {
      const al = leafIds.has(a.id) ? 0 : 1;
      const bl = leafIds.has(b.id) ? 0 : 1;
      if (al !== bl) return al - bl;
      return leafLen(a) - leafLen(b);
    });
  const pickEmpty = thinNodes[0];
  const deepenText = (title: string) =>
    `现在你站在你自己开的分支「${title}」上，这条分支还只有一句立项说明、没真正深挖。` +
    '**专门把这条分支挖透**：围绕它的立论去取证、做实验、反汇编/重建数据结构，' +
    '把结论+实测数据(数值/次数/分位)+Markdown对照表+机理写进正文，并用 saveEvidence 存证；' +
    '挖到这条分支能定性或证伪为止。如果你判断这条分支该合并回主链，就 mergeBranches。别只写一句就停。';
  const continueText =
    '继续自主推进（这是你自己的研究，不用问我）：回顾本轮证据，判断还有哪些没被验证的假设、没锁死的机理——' +
    '有多个方向就 forkBranch 各开一条并行深挖，有可比的中间结论就 mergeBranches 汇合再追；' +
    '把你已开但仍空着的分支挖透，别让它们只剩一句立项说明。把本轮结论、实测数据、表格写进正文并用 saveEvidence 存证。' +
    '挖到任务有了结论、或你确信证据已充分能定性，才写【研究结束】。';

  const takeFirst = () => {
    const t = rt.firstUserText;
    rt.firstUserText = ''; // 只用一次
    return t || '';
  };

  if (pickEmpty) {
    const tried = (rt.fillTried.get(pickEmpty.id) || 0) + 1;
    rt.fillTried.set(pickEmpty.id, tried);
    if (tried > 2) {
      rt.abandoned.add(pickEmpty.id);
      return pickTask(rt, tree);
    }
    const first = takeFirst();
    return { nodeId: pickEmpty.id, title: pickEmpty.title, text: first || deepenText(pickEmpty.title) };
  }
  const tip = leaves.slice().sort((a, b) => b.createdAt - a.createdAt)[0];
  if (tip) {
    const first = takeFirst();
    return { nodeId: tip.id, title: tip.title, text: first || continueText };
  }
  return null;
}

/** 解析并消费 runAgentStream 的 SSE 流，累积分支文本、捕获落库节点与错误 */
async function consumeStream(
  rt: ResearchTaskRuntime,
  nodeId: string,
  title: string,
  stream: ReadableStream<Uint8Array>,
  abort: AbortController,
): Promise<{ persistedNodeId?: string; text: string; steps: number }> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let text = '';
  let steps = 0;
  let persistedNodeId: string | undefined;
  // 关键：把 abort 真正接到流上。stopResearch 调 abort.abort() → 这里 cancel reader →
  // 触发 pi 流的 cancel() → prepared.agent.abort()，才能真正杀死后台 agent。
  // 旧实现只 set stopRequested 但卡在 await reader.read()，永远等不到下一个 chunk，agent 照跑。
  const onAbort = () => { try { void reader.cancel(); } catch { /* ignore */ } };
  if (abort.signal.aborted) onAbort();
  else abort.signal.addEventListener('abort', onAbort);
  try {
    while (true) {
      if (rt.stopRequested || abort.signal.aborted) {
        try { await reader.cancel(); } catch { /* ignore */ }
        break;
      }
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        let ev: Record<string, unknown>;
        try { ev = JSON.parse(line.slice(6)) as Record<string, unknown>; } catch { continue; }
        const type = ev.type as string;
        // 每收到一个事件都刷新任务活跃时间：单轮内可能连续跑很久工具（crash 反汇编等）不落正文，
        // 只在轮末刷 updatedAt 会让 UI 看起来像"卡住/死了"。这里保证只要在干活就是新鲜的。
        rt.status.updatedAt = Date.now();
        if (type === 'text-delta' && typeof ev.text === 'string') {
          text += ev.text as string;
          setBranchTail(rt, nodeId, title, 'running', text);
        } else if (type === 'tool-call') {
          steps += 1;
          // 工具调用也算心跳，刷新该分支的 updatedAt（否则 running 分支时间戳不动像僵尸）
          setBranchTail(rt, nodeId, title, 'running', text);
        } else if (type === 'round-persisted' && typeof ev.nodeId === 'string') {
          persistedNodeId = ev.nodeId as string;
        } else if (type === 'error' && ev.error) {
          throw new Error(String(ev.error));
        } else if (type === 'done') {
          // 流结束由 done 标记
        }
      }
    }
  } finally {
    try { abort.signal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
    try { reader.releaseLock?.(); } catch { /* 已释放/已取消，忽略 */ }
    rt.aborts.delete(abort);
  }
  return { persistedNodeId, text, steps };
}

/** 跑一轮：在服务端内部调用 Agent 跑指定分支，消费 SSE；返回本轮文本与落库节点 */
async function runOneRound(
  rt: ResearchTaskRuntime,
  treeId: string,
  nodeId: string,
  title: string,
  userText: string,
): Promise<{ persistedNodeId?: string; text: string; steps: number }> {
  const tree = getTree(treeId);
  if (!tree) throw new Error('分析树不存在');
  // 该节点可能在领任务后、开跑前被别的 worker 合并/删分支删掉了：直接标记跳过，
  // 不要拿一个已删节点空跑一轮（会写孤儿目录、还浪费 noProgress 配额）。
  if (!tree.nodes.some((n) => n.id === nodeId)) throw new Error('__NODE_GONE__');
  const messages = buildMessages(tree, nodeId, userText);
  const ancestorContext = buildAncestorContext(tree, nodeId);
  const { extraSystem, workspaceRoot } = assembleAnalysisContext({
    treeId, nodeId, ancestorOverride: ancestorContext, autoResearch: true,
  });

  const abort = new AbortController();
  rt.aborts.add(abort);
  // 单轮看门狗：正常一轮（含多次工具调用、深度推理）通常几分钟内完成。若某轮因
  // 远程命令 hung、agent 卡在某个 await 而迟迟不返回，会永久占用 worker + 该节点
  // （claimed 不释放、roundDone 停滞、任务永远 running）。这里给单轮一个硬上限，
  // 到点就 abort 该轮（consumeStream 的 abort 监听会 reader.cancel → agent.abort），
  // 让 worker 把这一轮当失败处理、释放节点继续。默认 45 分钟，可用环境变量覆盖。
  const ROUND_TIMEOUT_MS = Number(process.env.AI_RESEARCH_ROUND_TIMEOUT_MS) || 45 * 60 * 1000;
  let watchdogFired = false;
  const watchdog = setTimeout(() => {
    watchdogFired = true;
    try { abort.abort(); } catch { /* ignore */ }
  }, ROUND_TIMEOUT_MS);
  if (typeof (watchdog as { unref?: () => void }).unref === 'function') (watchdog as { unref: () => void }).unref();
  // 关键：把 runAgentStream 也放进 try。旧实现它在 try 之外，一旦它本身抛错
  // （模型初始化失败等），watchdog 永不清除（每轮泄漏一个定时器）、abort 也一直
  // 留在 rt.aborts 里（停止时才清）。把 setup 纳入 try，finally 统一收尾。
  try {
    const stream = await runAgentStream({
      messages,
      clientId: rt.status.treeId + '-research',
      bypass: true, // 研究期间自动放行写操作（无浏览器可审批）
      modelName: process.env.AI_MODEL_NAME || 'gpt-4o-mini',
      extraSystem,
      workspaceRoot,
      capability: 'analysis',
      treeId,
      nodeId,
      // 服务端自驱：单请求内自动续跑；客户端工具剔除（无浏览器执行）
      autoResearch: true,
      disableClientTools: true,
    });
    const res = await consumeStream(rt, nodeId, title, stream, abort);
    // 看门狗触发的不是正常结束：当作可重试的单轮超时抛错，让 worker 退避重试同一分支，
    // 而不是把半截/空结果当成成功一轮。消息含 "timeout" → isTransientError 命中，不累加致命计数。
    if (watchdogFired && !rt.stopRequested) {
      throw new Error(`单轮超时（>${Math.round(ROUND_TIMEOUT_MS / 60000)} 分钟），已中止本轮并重试`);
    }
    return res;
  } finally {
    clearTimeout(watchdog);
    rt.aborts.delete(abort); // consumeStream 正常情况下也会删；此处兜底 setup 抛错的情况
  }
}

/** 单个 worker：不停领任务直到没活、被停、或达上限。
 *  并发度可运行时调整：worker 在每轮开始前检查自己是否「超出目标并发」，
 *  超出就退出（调小并发=让多余 worker 自然退场）；新补的 worker 由 pumpWorkers 拉起。 */
async function worker(rt: ResearchTaskRuntime, treeId: string) {
  rt.activeWorkers += 1;
  // 连续「瞬时错误」(429/超时/网络) 计数：成功一轮即清零；退避重试而非判死，避免高并发整树崩
  let transientStreak = 0;
  try {
    while (!rt.stopRequested && rt.status.status === 'running') {
      // 动态缩容：当前活跃 worker 数已超目标 → 让这个 worker 退出
      if (rt.activeWorkers > rt.targetConcurrency) return;
      if (rt.status.roundDone >= MAX_ROUNDS) {
        rt.status.status = 'done';
        rt.status.message = '已达最大轮数，研究停止。';
        return;
      }
      const tree = getTree(treeId);
      if (!tree) { rt.status.status = 'error'; rt.status.message = '分析树不存在'; return; }
      const task = pickTask(rt, tree);
      if (!task) {
        // 没活可领：若有同僚在跑就等一下（可能 fork 出新分支），否则收工
        const peerBusy = rt.claimed.size > 0;
        if (peerBusy) { await sleep(2000); continue; }
        rt.status.status = 'done';
        rt.status.message = '所有可挖分支都已尽力挖完，研究结束。';
        return;
      }
      rt.claimed.add(task.nodeId);
      setBranchTail(rt, task.nodeId, task.title, 'running', '');
      const nodesBefore = getTree(treeId)?.nodes.length ?? 0;
      try {
        const res = await runOneRound(rt, treeId, task.nodeId, task.title, task.text);
        rt.claimed.delete(task.nodeId);
        if (rt.stopRequested) return;
        rt.status.roundDone += 1;
        // 运行中的提示不要一直停在「研究启动中……」：跑完一轮就换成有意义的进展描述
        // （UI 会把 message 显示在「研究中·第 N 轮」上，退避重试文案也走这里）。
        rt.status.message = `第 ${rt.status.roundDone} 轮已完成，继续深挖中……`;
        // 分支实时文本最终状态。
        // 关键：本轮的发起节点(task.nodeId)与落库节点(res.persistedNodeId)可能不同——
        // 模型在空叶子上深挖时可能 fork 出新子节点，结论落到新节点。此时必须把**发起节点**
        // 那条 running 记录也置 done，否则它会永远停在 running，UI 上看起来像"还在挖一个
        // 已经有子节点的历史节点"（实测踩过：一个 08:10 就结束的节点一直显示 running 到 08:52）。
        const persistedId = res.persistedNodeId || task.nodeId;
        const finalTitle = getTree(treeId)?.nodes.find((n) => n.id === persistedId)?.title || task.title;
        setBranchTail(rt, persistedId, finalTitle, 'done', res.text);
        if (task.nodeId !== persistedId) {
          // 发起节点本身也收尾（它已不是正在跑的分支）
          const srcTitle = getTree(treeId)?.nodes.find((n) => n.id === task.nodeId)?.title || task.title;
          setBranchTail(rt, task.nodeId, srcTitle, 'done', '');
        }
        rt.status.updatedAt = Date.now();

        // 收敛：蓝天宣告研究结束（且没有别的活叶子）→ 全任务结束
        const afterTree = getTree(treeId);
        if (afterTree) {
          const hasChild = new Set<string>();
          for (const n of afterTree.nodes) for (const p of n.parents) hasChild.add(p);
          const liveLeaves = afterTree.nodes.filter(
            (n) => !hasChild.has(n.id) && !leafDone(n) && !rt.abandoned.has(n.id),
          );
          const concluded = /【研究结束】/.test(res.text) || /复现成功|已稳定复现|成功复现/.test(res.text.slice(-2500));
          if (concluded && liveLeaves.length === 0 && rt.claimed.size === 0) {
            rt.status.status = 'done';
            rt.status.message = '蓝天已宣告研究结束/复现，研究停止。';
            return;
          }
        }

        // 进展判定：本**轮**有没有实质产出（正文够长 / 调过工具 / 新增了节点），
        // 而不是跟「历史最大产出」比。旧实现用一个绝对值 noProgressMarker 当阈值，
        // 一旦某轮异常超长把 marker 抬得很高，后续正常但较小的产出都小于它，noProgress
        // 会持续累加、误判力竭（并发多 worker 共享这个计数时更易踩到）。改为逐轮判「有没有干活」。
        const nodesAfter = getTree(treeId)?.nodes.length ?? nodesBefore;
        const produced = res.text.trim().length >= 200 || res.steps > 0 || nodesAfter > nodesBefore;
        if (produced) {
          rt.noProgress = 0;
        } else if (++rt.noProgress >= NO_PROGRESS_LIMIT) {
          rt.status.status = 'done';
          rt.status.message = '连续多轮无新进展，判断已尽力，研究停止。';
          return;
        }
        if (/error|失败|异常/.test(res.text.slice(-400)) && res.steps === 0) {
          if (++rt.errors >= ERROR_LIMIT) {
            rt.status.status = 'done';
            rt.status.message = '连续出错过多，研究停止。';
            return;
          }
        } else {
          rt.errors = 0;
        }
        transientStreak = 0; // 成功跑完一轮：瞬时错误连击清零
      } catch (err) {
        rt.claimed.delete(task.nodeId);
        // 出错/停止时也要把发起节点收尾，别留下 running 残留
        const srcTitle = getTree(treeId)?.nodes.find((n) => n.id === task.nodeId)?.title || task.title;
        setBranchTail(rt, task.nodeId, srcTitle, 'done', '');
        if (rt.stopRequested) return;
        const msg = err instanceof Error ? err.message : String(err);
        if (msg === '__NODE_GONE__') {
          // 领任务后节点被合并/删掉了：放弃该分支即可，不计错误、不惩罚进展，接着领下一个
          rt.abandoned.add(task.nodeId);
          continue;
        }
        // 瞬时错误（429/超时/网络）→ 指数退避后重试同一批活，不累加致命错误计数。
        // 高并发下模型服务短时限流很常见，若直接判死会让整棵树所有 worker 一起收工。
        if (isTransientError(msg)) {
          transientStreak += 1;
          if (transientStreak <= ROUND_RETRY_LIMIT) {
            const backoff = Math.min(30000, 1500 * Math.pow(2, transientStreak - 1));
            rt.status.message = `模型服务繁忙/超时，${Math.round(backoff / 1000)}s 后自动重试（第 ${transientStreak} 次）……`;
            rt.status.updatedAt = Date.now();
            // 把该节点放回待挖集合（它没被挖成功），退避后再领
            rt.fillTried.delete(task.nodeId);
            await sleep(backoff);
            continue;
          }
          // 退避重试用尽：才按致命错误处理（重置连击，让下一轮还能重新享受完整重试预算）
          transientStreak = 0;
        }
        if (++rt.errors >= ERROR_LIMIT) {
          rt.status.status = 'error';
          rt.status.message = `研究出错：${msg}`;
          return;
        }
        // 连续出错但未达上限：稍等再继续，避免立刻又撞同一错误形成忙等
        await sleep(1500);
      }
    }
  } finally {
    rt.activeWorkers -= 1;
  }
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

/** 把并发度夹到 [1, MAX_CONCURRENCY]（MAX_CONCURRENCY 由前后端共享常量 MAX_RESEARCH_CONCURRENCY 决定） */
function clampConcurrency(n: number): number {
  return Math.max(1, Math.min(MAX_CONCURRENCY, Math.round(n) || 1));
}

/** 启动一个研究任务（每棵树只允许一个；已有运行中的则更新并发度后复用） */
export function startResearch(opts: {
  treeId: string;
  firstUserText: string;
  concurrency: number;
}): ResearchTaskStatus {
  const { treeId, firstUserText } = opts;
  const concurrency = clampConcurrency(opts.concurrency);
  // 已在跑 → 不重启，只把并发度调成新值（实时增缩 worker 池）
  const existingId = treeToTask.get(treeId);
  if (existingId) {
    const ex = tasks.get(existingId);
    if (ex && ex.status.status === 'running') {
      const s = setResearchConcurrency(treeId, concurrency);
      if (s) return s;
    }
  }
  const tree = getTree(treeId);
  if (!tree) throw new Error('分析树不存在');
  const taskId = newTaskId();
  const rt: ResearchTaskRuntime = {
    status: {
      taskId,
      treeId,
      status: 'running',
      concurrency,
      roundDone: 0,
      startedAt: Date.now(),
      updatedAt: Date.now(),
      message: '研究启动中……',
      branches: [],
    },
    branches: {},
    stopRequested: false,
    claimed: new Set(),
    fillTried: new Map(),
    abandoned: new Set(),
    firstUserText,
    aborts: new Set(),
    noProgress: 0,
    errors: 0,
    targetConcurrency: concurrency,
    activeWorkers: 0,
  };
  tasks.set(taskId, rt);
  treeToTask.set(treeId, taskId);

  // 异步跑 worker 池（不阻塞 HTTP 响应）。
  // 用「泵」而非固定 N 个 Promise：随时按 targetConcurrency 补 worker（调大并发即时生效），
  // 多余 worker 在自己那一轮结束后的循环顶部自然退出（调小并发即时收敛）。
  void (async () => {
    try {
      await new Promise<void>((resolve) => {
        const maybeResolve = () => {
          // 结束条件：状态已不是 running 且没有活跃 worker
          if (rt.status.status !== 'running' && rt.activeWorkers === 0) resolve();
        };
        const launch = () => {
          while (
            rt.status.status === 'running' &&
            !rt.stopRequested &&
            rt.activeWorkers < rt.targetConcurrency
          ) {
            void worker(rt, treeId)
              .catch((err) => {
                rt.status.status = 'error';
                rt.status.message = `研究异常：${err instanceof Error ? err.message : String(err)}`;
              })
              .finally(() => {
                launch(); // 空出槽位就补 worker（若仍需）
                maybeResolve();
              });
          }
        };
        rt.launchMore = launch;
        launch();
        maybeResolve(); // 万一一个都没起来（理论上不会），避免永久挂起
      });
      if (rt.status.status === 'running') {
        rt.status.status = 'done';
        rt.status.message = rt.status.message || '研究结束。';
      }
    } catch (err) {
      rt.status.status = 'error';
      rt.status.message = `研究异常：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      // 任务收尾：把所有还挂在 running 的分支翻成 done，避免 UI 上留下"永远在跑"的僵尸分支
      for (const b of Object.values(rt.branches)) {
        if (b.status === 'running') b.status = 'done';
      }
      rt.status.updatedAt = Date.now();
      // 只有当映射仍指向本任务时才删：同树快速重启时，旧任务的 finally 可能晚于
      // 新任务 treeToTask.set 执行，无条件 delete 会把**新任务**的注册误删，
      // 导致新任务在跑却查不到（GET 返回 null）——实测复现过。
      if (treeToTask.get(treeId) === taskId) treeToTask.delete(treeId);
      pruneTasks();
    }
  })();

  return snapshot(rt);
}

/** 清理已完成任务，防内存泄漏：`tasks` 里每棵已结束的树只留最新一个
 *  （getResearchStatus 的 latest 回退要用它），运行中的任务永不删；
 *  总量再超 MAX_KEPT_TASKS 时删最老的已结束任务。否则每次研究结束都把整份
 *  branches/textTail 永久留在内存里，长跑越积越多。 */
const MAX_KEPT_TASKS = 40;
function pruneTasks() {
  // 1) 每棵已结束的树只保留最新一个（按 updatedAt）
  const latestByTree = new Map<string, { id: string; at: number }>();
  for (const [id, r] of tasks) {
    if (r.status.status === 'running') continue;
    const prev = latestByTree.get(r.status.treeId);
    if (!prev || r.status.updatedAt > prev.at) latestByTree.set(r.status.treeId, { id, at: r.status.updatedAt });
  }
  for (const [id, r] of [...tasks]) {
    if (r.status.status === 'running') continue;
    const keep = latestByTree.get(r.status.treeId);
    if (keep && keep.id !== id) tasks.delete(id);
  }
  // 2) 总量超限：删最老的已结束任务
  if (tasks.size > MAX_KEPT_TASKS) {
    const finished = [...tasks].filter(([, r]) => r.status.status !== 'running');
    finished.sort((a, b) => a[1].status.updatedAt - b[1].status.updatedAt);
    let excess = tasks.size - MAX_KEPT_TASKS;
    for (const [id] of finished) {
      if (excess <= 0) break;
      tasks.delete(id);
      excess -= 1;
    }
  }
}

/** 运行时调整某棵树研究的并发度：调大即时补 worker，调小让多余 worker 自然退出。
 *  返回调整后的状态；无运行中任务则返回最近状态（或 null）。 */
export function setResearchConcurrency(treeId: string, concurrency: number): ResearchTaskStatus | null {
  const taskId = treeToTask.get(treeId);
  const rt = taskId ? tasks.get(taskId) : undefined;
  if (!rt || rt.status.status !== 'running') return getResearchStatus(treeId);
  const c = clampConcurrency(concurrency);
  rt.targetConcurrency = c;
  rt.status.concurrency = c;
  rt.status.updatedAt = Date.now();
  rt.launchMore?.(); // 调大时立刻补 worker
  return snapshot(rt);
}

/** 停止某棵树的研究任务 */
export function stopResearch(treeId: string): boolean {
  const taskId = treeToTask.get(treeId);
  const rt = taskId ? tasks.get(taskId) : undefined;
  if (!rt || !taskId) return false;
  // 1) 置停止标志：worker 主循环在下一轮开始处会退出（含 sleep 中的等待）。
  rt.stopRequested = true;
  rt.status.status = 'stopped';
  rt.status.message = '已手动停止。';
  rt.status.updatedAt = Date.now();
  // 2) 真正杀死所有在途 agent：每个在跑的 round 都有 AbortController，
  //    abort() 会被 consumeStream 的监听接到 → reader.cancel() → pi 的 agent.abort()。
  for (const a of rt.aborts) { try { a.abort(); } catch { /* ignore */ } }
  rt.aborts.clear();
  rt.claimed.clear();
  // 3) 分支状态全部收尾，避免 UI 残留 running。
  for (const b of Object.values(rt.branches)) b.status = 'done';
  // 4) 彻底清空该树的任务记录：getResearchStatus 之后返回 null，前端即视为已停止，
  //    不会因为「后台还有个 status=stopped 的僵尸任务」而复跑或显示残留。
  //    仅在映射仍指向本任务时删除，避免误删同树并发启动的新任务。
  if (treeToTask.get(treeId) === taskId) treeToTask.delete(treeId);
  tasks.delete(taskId);
  return true;
}

/** 查询某棵树的研究状态（无任务返回 null） */
export function getResearchStatus(treeId: string): ResearchTaskStatus | null {
  const taskId = treeToTask.get(treeId);
  const rt = taskId ? tasks.get(taskId) : undefined;
  if (rt) return snapshot(rt);
  // 任务已结束但可能还想看最近一次结果：保留最近一次（按树找最近的已完成任务）
  let latest: ResearchTaskRuntime | undefined;
  for (const r of tasks.values()) {
    if (r.status.treeId === treeId && (!latest || r.status.updatedAt > latest.status.updatedAt)) latest = r;
  }
  return latest ? snapshot(latest) : null;
}

/** 是否有该树的运行中任务 */
export function isResearchRunning(treeId: string): boolean {
  const taskId = treeToTask.get(treeId);
  const rt = taskId ? tasks.get(taskId) : undefined;
  return !!rt && rt.status.status === 'running';
}

/** 列出所有正在研究中的树（treeId + 当前轮次）。
 *  供前端「刷新页面/重进」时一次性把各树的研究徽标点亮——否则只有当前浏览的那棵树
 *  能被 GET 到状态、别的树在跑却没有「● 研究中」标记，用户会误以为已停。 */
export function listRunningResearch(): Array<{ treeId: string; roundDone: number }> {
  const out: Array<{ treeId: string; roundDone: number }> = [];
  for (const [, taskId] of treeToTask) {
    const rt = tasks.get(taskId);
    if (rt && rt.status.status === 'running') out.push({ treeId: rt.status.treeId, roundDone: rt.status.roundDone });
  }
  return out;
}
