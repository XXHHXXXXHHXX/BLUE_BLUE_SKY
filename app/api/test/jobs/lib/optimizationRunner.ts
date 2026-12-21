/** 贝叶斯寻优任务执行器
 *
 * 与 jobRunner 的关系：
 * - 复用同一套任务生命周期（jobStore）、主机排队（hostQueue）、用例包部署（deployTestPackage）
 * - 差异只在控制层：用例测试是「预枚举所有组合」；寻优是「每轮根据历史决定下一个点」
 *
 * 每轮流程：建议 → 约束修复 → 下发调整命令 → 跑 run.sh → 解析分数 → 回填
 */
import { NodeSSH } from 'node-ssh';
import fs from 'fs';
import path from 'path';
import {
  getJob,
  updateJob,
  addJobLog,
  appendJobResult,
  registerJobRunner,
  unregisterJobRunner,
  isJobRunnerActive,
  forceSaveJobs,
  type JobResult,
  type OptimizationJobConfig,
} from './jobStore';
import { parseScoreFromOutput } from '../../../../../src/utils/scoreParsing';
import { computeObjective, breakdownToValues } from '../../../../../src/utils/optimizationObjective';
import { resolvePackage } from '../../lib/packageStore';
import { deployTestPackage } from '../../lib/deployPackage';
import { MonitorCollector } from './monitorCollector';
import {
  BayesianOptimizer,
  type ConstraintSpec,
  type ParamSpec,
  type SamplePoint,
} from '../../../../../src/utils/bayesCore';
import {
  MultiObjectiveOptimizer,
  computeParetoFront,
  type MultiSamplePoint,
} from '../../../../../src/utils/multiObjective';
import { buildParamEncoding } from '../../../../../src/utils/paramEncoding';
import { planOptimizationStep } from '../../../../../src/server/ai/optimizePlanner';

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} 超时（${timeoutMs}ms）`)), timeoutMs);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

function shellQuote(value: string): string {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

/** 用独立 SSH 连接终止一轮评估的远程进程树（run.sh → run_bluesky → runcpu → specinvoke/chroot/被测进程）。
 *  单轮超时或用户中止时调用：流式 ssh.exec 只断开本地连接不会杀远程进程，
 *  病态配置（如某些 lsu 寄存器组合令内存密集负载病态变慢）会一直占用目标机。 */
async function killRemoteEvaluation(
  host: string,
  port: number | undefined,
  username: string,
  password: string,
  label: string,
): Promise<void> {
  const k = new NodeSSH();
  try {
    await withTimeout(
      k.connect({ host, port: port || 22, username, password, readyTimeout: 10000 }),
      20000,
      `${label} SSH 连接`,
    );
    // 先 SIGTERM 给 run.sh 机会清理子进程，再对残余进程树兜底 SIGKILL
    const cmd = [
      'pkill -TERM -f "run.sh" 2>/dev/null',
      'pkill -TERM -f "run_bluesky" 2>/dev/null',
      'sleep 2',
      'pkill -KILL -f "run.sh" 2>/dev/null',
      'pkill -KILL -f "run_bluesky" 2>/dev/null',
      'pkill -KILL -f "runcpu" 2>/dev/null',
      'pkill -KILL -f "specinvoke" 2>/dev/null',
      'pkill -KILL -f "chroot.sh" 2>/dev/null',
      'pkill -KILL -f "mcf_r" 2>/dev/null',
      'echo done',
    ].join('; ');
    await withTimeout(k.execCommand(cmd), 30000, `${label} 终止进程`);
  } finally {
    try { k.dispose(); } catch { /* ignore */ }
  }
}

function notifyHostQueue(jobId: string): void {
  const hook = (globalThis as Record<string, unknown>)['__blue_sky_job_finished_hook__'] as
    | ((id: string) => void)
    | undefined;
  hook?.(jobId);
}

/** 参数空间 → 调整命令可用的占位符名（统一转成安全标识符） */
export function paramPlaceholder(key: string): string {
  return key.replace(/[^A-Za-z0-9_]/g, '_');
}

/** 把「同一脚本 + 纯 k=v 参数」的多条命令合并成一次脚本调用。
 *
 *  典型形态：`/root/set_xxx.sh key={{k}} strict=0 || true` 重复 N 条，只是字段不同。
 *  配置脚本常带 insmod/sleep/dmesg 固定开销，N 次调用 = N 倍固定开销，合并后只付一次。
 *  仅当所有命令都解析为 `前缀脚本 参数... 可选|| true`，且脚本前缀一致、参数都是安全
 *  的 `k=v`/`strict=x` 形式时才合并；任一不满足就返回 null，调用方退回逐条执行。
 *  参数名重复时以最后一条为准（与原顺序执行语义一致）。 */
export function mergeSameScriptCommands(commands: string[]): string | null {
  if (commands.length < 2) return null;
  let scriptPrefix: string | null = null;
  const args: string[] = [];
  const seen = new Map<string, number>();
  for (const raw of commands) {
    // 去掉尾部的 `|| true` / `2>&1` 等允许的兜底片段
    const cmd = raw.trim().replace(/\s*2>&1\s*$/, '').replace(/\s*\|\|\s*(true|:)\s*$/, '').trim();
    // 任何残留的 shell 控制符/重定向/变量展开都视为不可安全合并
    if (!cmd || /[;&|<>`$(){}]/.test(cmd)) return null;
    const m = cmd.match(/^(\S+)\s+(.*)$/);
    if (!m) return null;
    const [, script, rest] = m;
    if (!/\.(sh|bash|py)$/.test(script)) return null; // 只在明确的脚本文件上合并
    if (scriptPrefix === null) scriptPrefix = script;
    else if (script !== scriptPrefix) return null;
    const tokens = rest.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return null;
    for (const tok of tokens) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*=[^\s'"]+$/.test(tok)) return null; // 只接受无引号的安全 k=v
      const key = tok.split('=')[0];
      if (seen.has(key)) {
        args[seen.get(key)!] = tok; // 同名覆盖，保留最后一条
      } else {
        seen.set(key, args.length);
        args.push(tok);
      }
    }
  }
  if (!scriptPrefix || args.length === 0) return null;
  return `${scriptPrefix} ${args.join(' ')}`;
}

/** 从已有结果恢复优化器状态（断点续跑）
 * 结果里存的是原始参数值，恢复进优化器需先编码成展开空间（无序离散→单 bit）。
 */
function restoreSamples(
  job: { results: JobResult[] },
  opt: OptimizationJobConfig,
  encode: (v: Record<string, number>) => Record<string, number>,
  expandedKeys: string[],
): SamplePoint[] {
  const samples: SamplePoint[] = [];
  for (const r of job.results) {
    if (r.status !== 'success') continue;
    const orig: Record<string, number> = {};
    for (const p of opt.params) {
      const raw = r.iterationValues?.[p.key];
      const num = raw === undefined ? NaN : Number(raw);
      if (!Number.isFinite(num)) continue;
      orig[p.key] = num;
    }
    if (Object.keys(orig).length !== opt.params.length) continue;
    const values = encode(orig);
    if (Object.keys(values).length !== expandedKeys.length) continue;
    samples.push({
      iteration: r.iteration,
      values,
      repaired: [],
      source: 'model',
      score: r.score,
    });
  }
  return samples;
}

/** 多目标：从已有成功结果的 objectiveValues 恢复样本 */
function restoreMultiSamples(
  job: { results: JobResult[] },
  termKeys: string[],
  opt: OptimizationJobConfig,
  encode: (v: Record<string, number>) => Record<string, number>,
  expandedKeys: string[],
): MultiSamplePoint[] {
  const samples: MultiSamplePoint[] = [];
  for (const r of job.results) {
    if (r.status !== 'success' || !r.objectiveValues) continue;
    const orig: Record<string, number> = {};
    for (const p of opt.params) {
      const num = Number(r.iterationValues?.[p.key]);
      if (!Number.isFinite(num)) continue;
      orig[p.key] = num;
    }
    if (Object.keys(orig).length !== opt.params.length) continue;
    const values = encode(orig);
    if (Object.keys(values).length !== expandedKeys.length) continue;
    const objectives: Record<string, number> = {};
    for (const key of termKeys) {
      const v = r.objectiveValues[key];
      if (Number.isFinite(v)) objectives[key] = Number(v);
    }
    if (Object.keys(objectives).length !== termKeys.length) continue;
    samples.push({
      iteration: r.iteration,
      values,
      repaired: [],
      source: 'model',
      objectives,
    });
  }
  return samples;
}

export async function runOptimizationJob(jobId: string): Promise<void> {
  const job = getJob(jobId);
  if (!job) return;
  if (isJobRunnerActive(jobId)) {
    console.warn(`[OptimizationRunner] Job ${jobId} 已有运行器，忽略重复启动`);
    return;
  }

  const config = job.config;
  const opt = config.optimization;
  if (!opt) {
    addJobLog(jobId, 'error', '缺少寻优配置');
    updateJob(jobId, { status: 'error', errorMessage: '缺少寻优配置' });
    return;
  }

  const { host, port, username, password } = config;
  if (!host || !username || !password) {
    addJobLog(jobId, 'error', '缺少主机连接信息');
    updateJob(jobId, { status: 'error', errorMessage: '缺少主机连接信息' });
    return;
  }

  updateJob(jobId, { status: 'running' });
  addJobLog(jobId, 'info', `贝叶斯寻优开始，最大迭代 ${opt.bayes.maxIterations} 轮`);

  const ssh = new NodeSSH();
  let aborted = false;
  let abortReject: (() => void) | null = null;
  const abortPromise = new Promise<never>((_, reject) => {
    abortReject = () => reject(new Error('ABORTED_BY_USER'));
  });
  abortPromise.catch(() => { /* 避免未处理拒绝 */ });
  const isAborted = () => aborted || !!getJob(jobId)?.abortRequested;

  const abortHandler = () => {
    aborted = true;
    try { ssh.dispose(); } catch { /* ignore */ }
    abortReject?.();
  };

  let scriptDir = '';

  try {
    registerJobRunner(jobId, abortHandler);

    // ========== 部署用例包 ==========
    let remotePath = config.remotePath || '';
    if (remotePath) {
      await withTimeout(
        ssh.connect({ host, port: port || 22, username, password, readyTimeout: 30000 }),
        45000,
        'SSH 连接',
      );
      const exists = await withTimeout(
        ssh.execCommand(`test -d ${shellQuote(remotePath)} && echo exists || echo missing`),
        30000,
        '检查用例包目录',
      );
      if (exists.stdout.trim() !== 'exists') remotePath = '';
    }

    if (!remotePath) {
      let buffer: Buffer | null = null;
      let fileName = config.packageFileName || '';
      if (config.packageLibraryId) {
        addJobLog(jobId, 'info', `部署用例包（用例包库 ${config.packageLibraryId}）...`);
        const resolved = await resolvePackage(config.packageLibraryId);
        if (resolved) { buffer = resolved.buffer; fileName = resolved.filename; }
      } else if (config.packageArchivePath) {
        addJobLog(jobId, 'info', '部署用例包（服务端归档）...');
        if (fs.existsSync(config.packageArchivePath)) buffer = fs.readFileSync(config.packageArchivePath);
      }
      if (!buffer || !fileName) {
        addJobLog(jobId, 'error', '没有可用的用例包来源，请选择用例包');
        updateJob(jobId, { status: 'error', errorMessage: '缺少用例包' });
        return;
      }
      const deployed = await deployTestPackage({ host, port: port || 22, username, password }, buffer, fileName);
      if (!deployed.success || !deployed.remotePath) {
        addJobLog(jobId, 'error', `用例包部署失败: ${deployed.message}`);
        updateJob(jobId, { status: 'error', errorMessage: deployed.message });
        return;
      }
      remotePath = deployed.remotePath;
      updateJob(jobId, { config: { ...(getJob(jobId)?.config || config), remotePath } });
      addJobLog(jobId, 'info', `用例包已部署: ${remotePath}`);
    }

    // ========== 建立 SSH 连接 ==========
    if (!ssh.isConnected()) {
      // 部署或检查阶段可能已建立连接，这里只在未连接时重连
      addJobLog(jobId, 'info', `正在连接 ${host}:${port || 22}...`);
      await withTimeout(ssh.connect({ host, port: port || 22, username, password, readyTimeout: 30000 }), 45000, 'SSH 连接');
      addJobLog(jobId, 'info', 'SSH 连接成功');
    }

    const findResult = await withTimeout(ssh.execCommand(`find ${shellQuote(remotePath)} -name "run.sh" -type f | head -1`), 30000, '查找 run.sh');
    const runShPath = findResult.stdout.trim();
    if (!runShPath) {
      addJobLog(jobId, 'error', '未找到 run.sh');
      updateJob(jobId, { status: 'error', errorMessage: '未找到 run.sh' });
      return;
    }
    scriptDir = runShPath.substring(0, runShPath.lastIndexOf('/'));
    updateJob(jobId, { config: { ...(getJob(jobId)?.config || config), activeScriptDir: scriptDir } });

    // ========== 初始化优化器 ==========
    // 原始参数（run.sh 位置参数 / 占位符 / 展示 / 落库都用原始键）
    const origParams: ParamSpec[] = opt.params.map((p) => ({
      key: p.key,
      label: p.label,
      group: p.group,
      min: p.min,
      max: p.max,
      step: p.step,
      default: p.default,
      unit: p.unit,
      candidates: p.candidates,
      kind: p.kind,
      splitBits: p.splitBits,
    }));
    // 编码层：无序离散参数按 splitBits 决定「拆单 bit」或「整列一个类别维度」，优化器在展开空间搜索
    const encoding = buildParamEncoding(origParams);
    const params = encoding.expanded;
    const constraints: ConstraintSpec[] = opt.constraints || [];

    // 单目标 / 多目标两种算法：统一到同一套「建议→下发→跑→回填」循环
    const isMulti = opt.algorithm === 'multi' && !!opt.multi;
    const multiTerms = (opt.multi?.terms || []).map((t) => ({
      key: t.key,
      label: t.label,
      source: t.source,
      direction: t.direction,
    }));

    const singleOpt = isMulti ? null : new BayesianOptimizer(opt.bayes, params, constraints);
    const multiOpt = isMulti && opt.multi
      ? new MultiObjectiveOptimizer(
        {
          maxIterations: opt.multi.maxIterations,
          initSamples: opt.multi.initSamples,
          noise: opt.multi.noise,
          seed: opt.multi.seed,
          q: opt.multi.q,
          categoricalKernel: opt.multi.categoricalKernel,
          mcSamples: opt.multi.mcSamples,
          fitHyper: opt.multi.fitHyper,
        },
        params,
        constraints,
        multiTerms,
      )
      : null;
    if (singleOpt) {
      addJobLog(jobId, 'info', `代理模型: ${singleOpt.surrogateKind}`);
      if (singleOpt.aiMode) {
        addJobLog(jobId, 'info', 'AI 自主决策已开启：每轮把历史数据交给大模型选择代理模型与采集函数');
      }
    }
    if (multiOpt) {
      addJobLog(
        jobId,
        'info',
        `多目标优化：ModelListGP + qLogNEHVI，目标 [${multiTerms.map((t) => `${t.label}(${t.direction === 'max' ? '↑' : '↓'})`).join(', ')}]，q=${opt.multi?.q ?? 1}`,
      );
    }

    const expandedKeys = params.map((p) => p.key);
    if (singleOpt) {
      const existing = restoreSamples(getJob(jobId) || job, opt, encoding.encode, expandedKeys);
      if (existing.length > 0) {
        singleOpt.restore(existing);
        addJobLog(jobId, 'info', `从已有 ${existing.length} 轮结果恢复寻优`);
      }
    } else if (multiOpt) {
      // 多目标：从已有结果的 objectiveValues 恢复（score 字段为 0，不能走 restoreSamples）
      const restored = restoreMultiSamples(getJob(jobId) || job, multiTerms.map((t) => t.key), opt, encoding.encode, expandedKeys);
      if (restored.length > 0) {
        multiOpt.restore(restored);
        addJobLog(jobId, 'info', `从已有 ${restored.length} 轮结果恢复多目标寻优`);
      }
    }

    const placeholderOf = new Map(origParams.map((p) => [p.key, paramPlaceholder(p.key)]));
    const totalIterations = isMulti ? (opt.multi?.maxIterations ?? opt.bayes.maxIterations) : opt.bayes.maxIterations;

    const activeOpt = isMulti ? multiOpt! : singleOpt!;
    while (!activeOpt.finished) {
      if (isAborted()) {
        addJobLog(jobId, 'info', '寻优已中止');
        updateJob(jobId, { status: 'aborted' });
        return;
      }

      // 空间穷尽早停 + 收敛早停。
      // 关键：离散空间未枚举完时，收敛早停必须让位——小离散空间（如 64 组合）里
      // 「最近 patience 轮未提升」往往只是还没走到更好的组合，而非真收敛；此时提前停
      // 会漏掉大片未评估区域。只有在空间已全部枚举、或空间不可枚举（连续/大规模）时，
      // 才允许用「未提升」判据早停。
      if (!isMulti) {
        const exhausted = singleOpt!.spaceExhausted();
        if (exhausted?.exhausted) {
          addJobLog(
            jobId,
            'info',
            `枚举空间已全部评估（${exhausted.evaluated}/${exhausted.total} 个合法组合），提前结束`,
          );
          break;
        }
        // 空间可枚举但未枚举完 → 跳过收敛早停，继续把剩余组合补完
        const conv = exhausted ? null : singleOpt!.converged();
        if (conv?.converged) {
          addJobLog(
            jobId,
            'info',
            `已收敛，提前结束：最近 ${conv.patience} 轮去噪最优未提升（当前 ${conv.best.toFixed(2)}，` +
            `${conv.patience} 轮前 ${conv.priorBest.toFixed(2)}），已评估 ${activeOpt.currentIteration} 轮`,
          );
          break;
        }
      }

      // ========== AI 自主决策（仅单目标；模型阶段） ==========
      // 把「在做什么 + 参数空间 + 迄今全部历史 + 当前模型状态」交给大模型，由它挑选本轮的
      // 代理模型与采集函数；失败则沿用上一轮（或默认）的选择，绝不让整轮失败。
      if (!isMulti && singleOpt && singleOpt.aiMode && singleOpt.samples.length >= opt.bayes.initSamples) {
        const diag = singleOpt.diagnostics();
        const robust = singleOpt.robustBest();
        const defaultSample = singleOpt.samples.find((s) => s.source === 'default');
        const decision = await planOptimizationStep({
          jobName: job.name,
          params: origParams.map((p) => ({
            key: p.key,
            label: p.label,
            kind: p.kind === 'categorical' ? 'categorical' : p.kind === 'ordinal' ? 'ordinal' : 'continuous',
            min: p.min,
            max: p.max,
            step: p.step,
            candidates: p.candidates,
          })),
          samples: singleOpt.samples.map((s) => ({
            iteration: s.iteration,
            values: encoding.decode(s.values),
            score: s.score,
            source: s.source,
          })),
          current: { surrogate: singleOpt.surrogateKind, acquisition: singleOpt.effectiveAcquisition },
          modelState: diag
            ? { relNoise: diag.relNoise, signalVar: diag.signalVar, best: robust?.score, defaultScore: defaultSample?.score }
            : undefined,
          maxIterations: opt.bayes.maxIterations,
        });
        if (decision) {
          const prev = `${singleOpt.surrogateKind}+${singleOpt.effectiveAcquisition}`;
          // AI 候选以原始参数 key 给出，优化器工作在编码展开空间：先 encode 再交给它打分
          const encoded = decision.proposals?.map((p) => encoding.encode(p));
          singleOpt.applyAiDecision({ ...decision, proposals: encoded });
          const hp: string[] = [];
          if (decision.kappa != null) hp.push(`kappa=${decision.kappa}`);
          if (decision.noise != null) hp.push(`noise=${decision.noise}`);
          if (decision.trustRadius != null) hp.push(`trustRadius=${decision.trustRadius}`);
          addJobLog(
            jobId,
            'info',
            `AI 决策：代理模型=${singleOpt.surrogateKind}，采集函数=${singleOpt.effectiveAcquisition}` +
            `${prev !== `${singleOpt.surrogateKind}+${singleOpt.effectiveAcquisition}` ? `（上一轮 ${prev}）` : '（保持不变）'}` +
            (hp.length ? `，超参 ${hp.join(' ')}` : '') +
            (encoded?.length ? `，给出 ${encoded.length} 个候选点交由 GP/采集函数择优` : '') +
            `${decision.reason ? `，理由: ${decision.reason}` : ''}`,
          );
        } else {
          addJobLog(jobId, 'info', 'AI 决策不可用，沿用上一轮模型/采集函数');
        }
      }

      const suggestion = activeOpt.suggest();
      if (!suggestion) break;

      // 本轮模型诊断快照（仅单目标 GP 有；多目标/非 GP 返回 undefined）。
      // 必须在 suggest 之后取：模型阶段 suggest 内部已完成 fitModel，超参数是最新的；
      // 冷启动阶段未拟合，返回 null，本轮结果不记录 diagnostics。
      const diagnostics = (!isMulti && singleOpt ? singleOpt.diagnostics() : null) ?? undefined;

      const iteration = activeOpt.currentIteration;
      // 展开空间（含单 bit 维度）→ 原始参数值（还原为可写入的整数档位）
      const origValues = encoding.decode(suggestion.values);
      const iterationLabel = origParams.map((p) => `${p.label}=${origValues[p.key]}`).join(', ');
      updateJob(jobId, {
        progress: { currentIteration: iteration, totalIterations, currentLabel: iterationLabel },
      });
      const sourceLabel = suggestion.source === 'default'
        ? '默认值基准'
        : suggestion.source === 'random' ? '随机探索'
          : (!isMulti && singleOpt?.aiProposalAdopted) ? 'AI 候选（GP 择优）' : '模型建议';
      addJobLog(
        jobId,
        'iteration_start',
        `第 ${iteration}/${totalIterations} 轮（${sourceLabel}） - ${iterationLabel}`,
      );
      if (suggestion.repaired.length > 0) {
        addJobLog(jobId, 'info', `约束修复: ${suggestion.repaired.join(', ')}`);
      }

      // ========== 执行调整命令（下发参数） ==========
      // 复用连接：同一条主机上的多条调整命令共用一次 SSH 连接；主连接已建立，直接复用它，
      // 避免每条命令都新建/握手一次（7 条命令原本要 ~40s，实测占了整轮耗时的 1/3）。
      let adjustFailed: string | null = null;
      const bmcSshCache = new Map<string, NodeSSH>();
      // 同一主机的多条调整命令合并成一次 exec，把多条命令的往返压成一次。
      // 命令本身已带 `|| true`，用换行拼接顺序执行，单条失败不影响其它参数下发。
      const hostCommands = (config.adjustmentCommands || []).filter((c) => c.target !== 'bmc');
      const bmcCommands = (config.adjustmentCommands || []).filter((c) => c.target === 'bmc');

      const fillCmd = (template: string) => {
        let cmd = template;
        for (const p of origParams) {
          const ph = placeholderOf.get(p.key)!;
          const value = String(origValues[p.key]);
          cmd = cmd
            .replaceAll(`{{${p.key}}}`, value)
            .replaceAll(`{{${ph}}}`, value)
            .replaceAll(`{{${p.label}}}`, value);
        }
        return cmd;
      };

      // 主机目标：整组命令一次 exec
      if (hostCommands.length > 0 && !isAborted()) {
        try {
          if (!ssh.isConnected()) {
            await withTimeout(ssh.connect({ host, port: port || 22, username, password, readyTimeout: 30000 }), 45000, '调整命令 SSH 连接');
          }
          const filledHost = hostCommands.map((c) => fillCmd(c.command));
          for (const c of hostCommands) addJobLog(jobId, 'info', `[${c.name}] ${fillCmd(c.command).substring(0, 120)}`);
          // 同一脚本的 `k=v` 型命令合并成一次调用。
          // 这类配置脚本（如 set_xxx.sh）每次执行都要 insmod + delay + dmesg 全核回读，
          // 单次约 6s，7 个字段分开调 7 次就白付 6 倍固定开销；合并成一条命令后只剩 1 次。
          const merged = mergeSameScriptCommands(filledHost);
          // 无法安全合并时退回逐条；每条包一层并打印退出码哨兵，保留逐条失败语义。
          const batch = merged ?? hostCommands
            .map((c, i) => `( ${filledHost[i]} )\necho "__ADJ_RC_${i}=$?"`)
            .join('\n');
          if (merged) addJobLog(jobId, 'info', `调整命令合并为单次调用（${hostCommands.length} 条）`);
          const res = await withTimeout(ssh.execCommand(batch), 120000, '调整命令批次');
          const failedNames: string[] = [];
          const visibleStdout = (res.stdout || '')
            .split('\n')
            .filter((line) => {
              const m = line.match(/^__ADJ_RC_(\d+)=(\d+)$/);
              if (!m) return true;
              if (Number(m[2]) !== 0) failedNames.push(hostCommands[Number(m[1])]?.name || `#${m[1]}`);
              return false;
            })
            .join('\n')
            .trim();
          if (visibleStdout) addJobLog(jobId, 'stdout', visibleStdout);
          if (res.stderr?.trim()) addJobLog(jobId, 'stderr', res.stderr.trim());
          if (failedNames.length > 0) {
            adjustFailed = `调整命令失败: ${failedNames.join(', ')}`;
            addJobLog(jobId, 'error', adjustFailed);
          } else if (res.code !== 0) {
            adjustFailed = `退出码 ${res.code}`;
          }
        } catch (err) {
          adjustFailed = err instanceof Error ? err.message : String(err);
          addJobLog(jobId, 'error', `调整命令批次失败: ${adjustFailed}`);
        }
      }

      // BMC 目标：按 BMC 主机复用连接，逐条执行
      for (const adjCmd of bmcCommands) {
        if (isAborted()) break;
        const target = adjCmd.bmcConfig;
        if (!target) { adjustFailed = 'BMC 调整命令缺少配置'; break; }
        let adjSsh: NodeSSH;
        try {
          const key = `${target.host}:${target.port || 22}:${target.username}`;
          let cached = bmcSshCache.get(key);
          if (!cached) {
            cached = new NodeSSH();
            await withTimeout(cached.connect({
              host: target.host,
              port: target.port || 22,
              username: target.username,
              password: target.password,
              readyTimeout: 30000,
            }), 45000, `调整命令 [${adjCmd.name}] SSH 连接`);
            bmcSshCache.set(key, cached);
          }
          adjSsh = cached;

          const cmd = fillCmd(adjCmd.command);
          addJobLog(jobId, 'info', `[${adjCmd.name}] ${cmd.substring(0, 120)}`);
          const res = await withTimeout(adjSsh.execCommand(cmd), 120000, `调整命令 [${adjCmd.name}]`);
          if (res.stdout?.trim()) addJobLog(jobId, 'stdout', `[${adjCmd.name}] ${res.stdout.trim()}`);
          if (res.stderr?.trim()) addJobLog(jobId, 'stderr', `[${adjCmd.name}] ${res.stderr.trim()}`);
          if (res.code !== 0) throw new Error(`退出码 ${res.code}`);
        } catch (err) {
          adjustFailed = err instanceof Error ? err.message : String(err);
          addJobLog(jobId, 'error', `调整命令 [${adjCmd.name}] 失败: ${adjustFailed}`);
        }
        if (adjustFailed) break;
      }
      for (const c of bmcSshCache.values()) { try { c.dispose(); } catch { /* ignore */ } }

      if (isAborted()) {
        addJobLog(jobId, 'info', '寻优已中止');
        updateJob(jobId, { status: 'aborted' });
        return;
      }

      // ========== 启动监控命令（与用例测试页共用同一套配置与采集逻辑） ==========
      const monitorCommands = (config.monitorCommands || []).filter((c) => c.enabled);
      let monitor: MonitorCollector | null = null;
      if (!adjustFailed && monitorCommands.length > 0) {
        monitor = new MonitorCollector({
          jobId,
          host,
          port: port || 22,
          username,
          password,
          logDir: path.join(process.cwd(), '.data', 'logs', jobId, 'optimization', `iteration-${iteration}`),
          suppressMonitorLogs: true,
          onLog: (type, message) => addJobLog(jobId, type, message),
        });
        try {
          await monitor.start(monitorCommands);
          addJobLog(jobId, 'info', `已启动 ${monitorCommands.length} 条监控命令`);
        } catch (err) {
          addJobLog(jobId, 'warning', `监控启动失败: ${err instanceof Error ? err.message : String(err)}`);
          monitor = null;
        }
      }

      // ========== 执行 run.sh ==========
      let roundOutput = '';
      let exitCode = 0;
      if (!adjustFailed) {
        // run.sh 只接收原始参数（无序离散已还原为原始档位值，不是单 bit）
        const positionalArgs = origParams.map((p) => String(origValues[p.key])).join(' ');
        const envExports = [
          `BLUE_SKY_ITERATION=${shellQuote(String(iteration))}`,
          `BLUE_SKY_HOST=${shellQuote(host)}`,
          `BLUE_SKY_PORT=${shellQuote(String(port ?? 22))}`,
          ...origParams.map((p) => `${placeholderOf.get(p.key)}=${shellQuote(String(origValues[p.key]))}`),
          ...(config.envVars || []).map((e) => `${e.key}=${shellQuote(e.value)}`),
        ].map((e) => `export ${e}`).join(' && ');

        // 单轮超时（可选，缺省 0=不超时）：启用后超时即杀远程评估进程树并按无效点跳过，
        // 避免病态配置（如某些 lsu 寄存器组合令内存密集负载病态变慢）令整条寻优永久挂起。
        const iterationTimeoutMs = Math.max(0, opt.iterationTimeoutMinutes ?? 0) * 60 * 1000;
        let iterTimedOut = false;
        let iterTimer: ReturnType<typeof setTimeout> | null = null;
        const timeoutPromise = iterationTimeoutMs > 0
          ? new Promise<never>((_, reject) => {
              iterTimer = setTimeout(() => {
                iterTimedOut = true;
                reject(new Error(`ITERATION_TIMEOUT`));
              }, iterationTimeoutMs);
            })
          : null;
        timeoutPromise?.catch(() => { /* 避免未处理拒绝 */ });

        try {
          const result = await Promise.race([
            ssh.exec(`${envExports} && cd ${shellQuote(scriptDir)} && ./run.sh ${positionalArgs}`, [], {
              stream: 'both',
              cwd: scriptDir,
              onStdout: (chunk) => {
                roundOutput += chunk.toString();
                chunk.toString().split('\n').filter((l: string) => l.trim())
                  .forEach((l: string) => addJobLog(jobId, 'stdout', l));
              },
              onStderr: (chunk) => {
                roundOutput += chunk.toString();
                chunk.toString().split('\n').filter((l: string) => l.trim())
                  .forEach((l: string) => addJobLog(jobId, 'stderr', l));
              },
            }),
            abortPromise,
            ...(timeoutPromise ? [timeoutPromise] : []),
          ]) as unknown as { code: number | null };
          exitCode = result.code ?? 0;
        } catch (err) {
          if (isAborted()) {
            await killRemoteEvaluation(host, port, username, password, '中止').catch(() => { /* ignore */ });
            if (monitor) { await monitor.abort().catch(() => { /* ignore */ }); monitor = null; }
            addJobLog(jobId, 'info', '寻优已中止');
            updateJob(jobId, { status: 'aborted' });
            return;
          }
          if (iterTimedOut) {
            await killRemoteEvaluation(host, port, username, password, '超时').catch(() => { /* ignore */ });
            adjustFailed = `单轮评估超时（${Math.round(iterationTimeoutMs / 60000)} 分钟），已终止远程进程`;
            addJobLog(jobId, 'warning', `第 ${iteration} 轮${adjustFailed}，按无效点跳过`);
            exitCode = -1;
          } else {
            adjustFailed = err instanceof Error ? err.message : String(err);
            exitCode = -1;
          }
        } finally {
          if (iterTimer) clearTimeout(iterTimer);
        }
      }

      // ========== 停止监控并汇总采样 ==========
      let monitorResults: JobResult['monitorResults'];
      const monitorAverages: Record<string, number> = {};
      if (monitor) {
        try {
          const collected = await monitor.stop();
          monitorResults = collected;
          for (const [key, val] of Object.entries(collected)) {
            monitorAverages[key] = val.averageValue;
          }
          const summary = Object.values(collected)
            .map((v) => `${v.commandName}=${v.averageValue.toFixed(3)}`)
            .join(', ');
          if (summary) addJobLog(jobId, 'info', `监控均值: ${summary}`);
        } catch (err) {
          addJobLog(jobId, 'warning', `监控汇总失败: ${err instanceof Error ? err.message : String(err)}`);
        } finally {
          monitor = null;
        }
      }

      // ========== 解析分数 ==========
      let score = 0;
      let scores: Record<string, number> | undefined;
      if (!adjustFailed && exitCode === 0) {
        const parsed = parseScoreFromOutput(roundOutput);
        score = opt.scoreName ? (parsed.scores[opt.scoreName] ?? 0) : parsed.score;
        if (Object.keys(parsed.scores).length > 0) scores = parsed.scores;
      }

      // ========== 计算目标值 ==========
      let objectiveValue = 0;
      let objectiveValues: Record<string, number> | undefined;
      let invalid: boolean;
      // 多目标：各目标原始值（score + 每条监控目标的均值）直接作为独立维度
      const multiObserve: Record<string, number> = {};

      if (isMulti) {
        // 组装各目标原始值（缺失目标视为该轮无效）
        for (const t of opt.multi!.terms) {
          if (t.source === 'score') {
            multiObserve[t.key] = score;
          } else {
            const mk = t.monitorKey || t.key;
            if (monitorAverages[mk] !== undefined) multiObserve[t.key] = monitorAverages[mk];
          }
        }
        objectiveValues = multiObserve;
        invalid = !!adjustFailed || exitCode !== 0 || Object.keys(multiObserve).length !== opt.multi!.terms.length;
      } else {
        // 单目标：分数 + 监控均值合成单一标量
        const objective = computeObjective({ score, monitorAverages }, opt.objective);
        objectiveValue = objective ? objective.value : 0;
        objectiveValues = objective ? breakdownToValues(objective.breakdown) : undefined;
        invalid = !!adjustFailed || exitCode !== 0 || !objective;
      }

      const resultItem: JobResult = {
        iteration,
        // 寻优只有 score 语义，power 是兼容字段，不再用首个参数值伪造
        power: 0,
        // 多目标没有单一分数字段：score 置 0，明细走 objectiveValues
        score: invalid || isMulti ? 0 : objectiveValue,
        ...(scores ? { scores } : {}),
        ...(objectiveValues ? { objectiveValues } : {}),
        ...(monitorResults ? { monitorResults } : {}),
        status: invalid ? 'error' : 'success',
        // 落库用原始参数值（无序离散还原为原始档位，展示时仍是 1 个参数）
        iterationValues: Object.fromEntries(origParams.map((p) => [p.key, String(origValues[p.key])])),
        iterationLabel,
        source: suggestion.source,
        ...(diagnostics ? { diagnostics } : {}),
        // 模型对本轮点的预测（仅模型阶段 source=model 有）：用于「预测 vs 实测」核对模型准不准
        ...(typeof suggestion.predictedMean === 'number'
          ? { predictedMean: suggestion.predictedMean, predictedStd: suggestion.predictedStd }
          : {}),
        message: invalid ? (adjustFailed || `脚本退出码 ${exitCode} / 目标值无效`) : undefined,
        timestamp: new Date().toISOString(),
        stageId: 'optimization',
        stageName: isMulti ? '多目标寻优' : '贝叶斯寻优',
      };
      await appendJobResult(jobId, resultItem);
      forceSaveJobs();

      if (invalid) {
        addJobLog(jobId, 'iteration_error', `第 ${iteration} 轮评估失败: ${resultItem.message}`);
        if ((opt.onInvalid || 'skip') === 'abort') {
          updateJob(jobId, { status: 'error', errorMessage: resultItem.message });
          return;
        }
        if (isMulti) {
          // 跳过该点：不向多目标模型提供无效样本
          addJobLog(jobId, 'warning', '已跳过该点（多目标模型不学习无效样本）');
          continue;
        }
        // 单目标：该点评估无效，不喂给模型（避免把非法配置当成"像最优一样好"而反复推荐）
        singleOpt!.discard();
        addJobLog(jobId, 'warning', '已跳过该点（无效配置不参与模型训练，避免污染后验）');
        continue;
      }

      if (isMulti) {
        multiOpt!.observe(suggestion, multiObserve);
        const detail = opt.multi!.terms.map((t) => `${t.label}=${multiObserve[t.key].toFixed(2)}`).join(', ');
        addJobLog(jobId, 'iteration_end', `第 ${iteration} 轮完成 - ${detail}`);
      } else {
        // 单目标优化器学习的是组合目标值（纯分数模式下即 score 本身）
        singleOpt!.observe(suggestion, objectiveValue);
        addJobLog(jobId, 'iteration_end', `第 ${iteration} 轮完成 - 目标值: ${objectiveValue}`);
      }
    }

    if (isMulti) {
      const front = computeParetoFront(
        multiOpt!.sampleList.map((s) => ({ iteration: s.iteration, values: s.values, objectives: s.objectives })),
        multiTerms,
      );
      addJobLog(jobId, 'complete', `多目标寻优完成，帕累托前沿 ${front.length} 个非支配解`);
    } else {
      const rawBest = singleOpt!.best();
      // 最终答案按空间类型自适应：全离散用 GP 后验均值（类别核预测准，抗噪），
      // 混合/连续用观测均值（混合核小样本下后验平滑反而误导）。零额外评估。
      // 随机问题族基准：纯离散 posterior 优于 robust；混合空间 robust 优于 posterior。
      const robust = singleOpt!.selectionBest();
      const robustRaw = singleOpt!.robustBest();
      // 报告去噪最优（后验均值最优），并附原始单次最高分作对照：
      // 两者接近说明最优可信；差距大说明参数效应被噪声淹没，需更多重复测量。
      if (robust && rawBest) {
        addJobLog(
          jobId,
          'complete',
          `寻优完成，去噪最优目标值 ${robust.score.toFixed(1)}（后验均值最优，该组合评估 ${robust.count} 次；` +
          `参数 ${Object.entries(robust.values).map(([k, v]) => `${k}=${v}`).join(', ')}）；` +
          `原始单次最高 ${rawBest.score}（第 ${rawBest.iteration} 轮）` +
          (robustRaw ? `；观测均值最优 ${robustRaw.score.toFixed(1)}` : ''),
        );
        // 准确性守卫：最优相对默认基线的提升若未超过观测噪声，明确提示不要据此改动，
        // 避免把噪声涨落当成真实优化收益（对参数不敏感的负载尤其常见）。
        const sig = singleOpt!.bestIsSignificant();
        if (sig && !sig.significant) {
          addJobLog(
            jobId,
            'warning',
            `最优提升未超过观测噪声（提升 ${sig.gain.toFixed(2)} vs 噪声 sd ${sig.noiseSd.toFixed(2)}，` +
            `校正选择偏差后 z=${Number.isFinite(sig.z) ? sig.z.toFixed(2) : '∞'}）：该负载可能对参数不敏感，` +
            `或最优配置尚未重复测量（单次挑出的最高分含「最大值偏差」，会系统性偏高）。` +
            `不建议据此改动寄存器；可增大迭代轮数、增加重复测量或改用更具区分度的子项。`,
          );
        } else if (sig && sig.significant) {
          addJobLog(
            jobId,
            'complete',
            `最优较默认基线提升显著（+${sig.gain.toFixed(2)}，校正选择偏差后 z=${Number.isFinite(sig.z) ? sig.z.toFixed(2) : '∞'}）`,
          );
        }
      } else {
        addJobLog(jobId, 'complete', '寻优完成');
      }
    }
    updateJob(jobId, { status: 'completed' });
  } catch (error) {
    if (isAborted() || (error instanceof Error && error.message === 'ABORTED_BY_USER')) {
      addJobLog(jobId, 'info', '寻优已中止');
      updateJob(jobId, { status: 'aborted' });
      return;
    }
    const msg = error instanceof Error ? error.message : String(error);
    addJobLog(jobId, 'error', msg);
    updateJob(jobId, { status: 'error', errorMessage: msg });
  } finally {
    unregisterJobRunner(jobId);
    try { ssh.dispose(); } catch { /* ignore */ }
    notifyHostQueue(jobId);
  }
}
