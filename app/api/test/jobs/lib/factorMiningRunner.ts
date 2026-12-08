/** 因子挖掘任务执行器
 *
 * 与 optimizationRunner 的关系：
 * - 复用同一套任务生命周期（jobStore）、主机排队（hostQueue）、用例包部署（deployTestPackage）
 * - 差异在控制层：寻优是「每轮根据历史决定下一个点」；因子挖掘是「DoE 一次性生成全部实验点」
 *
 * 流程：生成 DoE 设计 → 逐点下发调整命令 → 跑 run.sh → 解析分数 → 全部完成后做三阶段分析
 */
import { NodeSSH } from 'node-ssh';
import fs from 'fs';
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
  type FactorMiningJobConfig,
} from './jobStore';
import { parseScoreFromOutput } from '../../../../../src/utils/scoreParsing';
import { resolvePackage } from '../../lib/packageStore';
import { deployTestPackage } from '../../lib/deployPackage';
import {
  buildDesign,
  designToValues,
  analyzeFactorMining,
  type DoeRun,
  type RegisterSpec,
} from '../../../../../src/utils/factorMining';
import { paramPlaceholder } from './optimizationRunner';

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

function notifyHostQueue(jobId: string): void {
  const hook = (globalThis as Record<string, unknown>)['__blue_sky_job_finished_hook__'] as
    | ((id: string) => void)
    | undefined;
  hook?.(jobId);
}

/** 从已有结果恢复已完成的实验点（断点续跑） */
function restoreRuns(job: { results: JobResult[] }, fm: FactorMiningJobConfig): DoeRun[] {
  const runs: DoeRun[] = [];
  for (const r of job.results) {
    if (r.status !== 'success') continue;
    const values: Record<string, number> = {};
    for (const p of fm.params) {
      const raw = r.iterationValues?.[p.key];
      const num = raw === undefined ? NaN : Number(raw);
      if (!Number.isFinite(num)) continue;
      values[p.key] = num;
    }
    if (Object.keys(values).length !== fm.params.length) continue;
    runs.push({ index: r.iteration - 1, values, score: r.score });
  }
  return runs.sort((a, b) => a.index - b.index);
}

export async function runFactorMiningJob(jobId: string): Promise<void> {
  const job = getJob(jobId);
  if (!job) return;
  if (isJobRunnerActive(jobId)) {
    console.warn(`[FactorMiningRunner] Job ${jobId} 已有运行器，忽略重复启动`);
    return;
  }

  const config = job.config;
  const fm = config.factorMining;
  if (!fm) {
    addJobLog(jobId, 'error', '缺少因子挖掘配置');
    updateJob(jobId, { status: 'error', errorMessage: '缺少因子挖掘配置' });
    return;
  }

  const { host, port, username, password } = config;
  if (!host || !username || !password) {
    addJobLog(jobId, 'error', '缺少主机连接信息');
    updateJob(jobId, { status: 'error', errorMessage: '缺少主机连接信息' });
    return;
  }

  updateJob(jobId, { status: 'running' });
  addJobLog(jobId, 'info', `因子挖掘开始，设计 ${fm.design}，实验点 ${fm.samples} 个`);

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

    // ========== 生成 DoE 设计 ==========
    const specs: RegisterSpec[] = fm.params.map((p) => ({
      key: p.key,
      label: p.label,
      group: p.group,
      min: p.min,
      max: p.max,
      step: p.step,
      default: p.default,
      unit: p.unit,
      candidates: p.candidates,
      deps: p.deps,
    }));
    const designCfg = {
      design: fm.design,
      samples: fm.samples,
      shortlistSize: fm.shortlistSize,
      interactionPairs: fm.interactionPairs,
      interactionPoolSize: fm.interactionPoolSize,
      seed: fm.seed,
      surrogate: fm.surrogate,
    };
    const unitRows = buildDesign(specs, designCfg);
    const points = designToValues(specs, unitRows);
    const totalIterations = points.length;
    addJobLog(jobId, 'info', `DoE 设计生成完成：${totalIterations} 个实验点`);

    const existing = restoreRuns(getJob(jobId) || job, fm);
    const doneIterations = new Set(existing.map((r) => r.index + 1));
    if (existing.length > 0) {
      addJobLog(jobId, 'info', `从已有 ${existing.length} 个实验点恢复，跳过已完成轮次`);
    }

    const placeholderOf = new Map(specs.map((p) => [p.key, paramPlaceholder(p.key)]));

    for (let i = 0; i < points.length; i += 1) {
      const iteration = i + 1;
      if (doneIterations.has(iteration)) continue;
      if (isAborted()) {
        addJobLog(jobId, 'info', '因子挖掘已中止');
        updateJob(jobId, { status: 'aborted' });
        return;
      }

      const values = points[i];
      const iterationLabel = specs.map((p) => `${p.label}=${values[p.key]}`).join(', ');
      updateJob(jobId, {
        progress: { currentIteration: iteration, totalIterations, currentLabel: iterationLabel },
      });
      addJobLog(jobId, 'iteration_start', `第 ${iteration}/${totalIterations} 个实验点 - ${iterationLabel}`);

      // ========== 执行调整命令（下发参数） ==========
      let adjustFailed: string | null = null;
      for (const adjCmd of config.adjustmentCommands || []) {
        if (isAborted()) break;
        const adjSsh = new NodeSSH();
        try {
          const target = adjCmd.target === 'bmc' && adjCmd.bmcConfig ? adjCmd.bmcConfig : null;
          await withTimeout(adjSsh.connect({
            host: target ? target.host : host,
            port: (target ? target.port : port) || 22,
            username: target ? target.username : username,
            password: target ? target.password : password,
            readyTimeout: 30000,
          }), 45000, `调整命令 [${adjCmd.name}] SSH 连接`);

          let cmd = adjCmd.command;
          for (const p of specs) {
            const ph = placeholderOf.get(p.key)!;
            const value = String(values[p.key]);
            cmd = cmd
              .replaceAll(`{{${p.key}}}`, value)
              .replaceAll(`{{${ph}}}`, value)
              .replaceAll(`{{${p.label}}}`, value);
          }
          addJobLog(jobId, 'info', `[${adjCmd.name}] ${cmd.substring(0, 120)}`);
          const res = await withTimeout(adjSsh.execCommand(cmd), 120000, `调整命令 [${adjCmd.name}]`);
          if (res.stdout?.trim()) addJobLog(jobId, 'stdout', `[${adjCmd.name}] ${res.stdout.trim()}`);
          if (res.stderr?.trim()) addJobLog(jobId, 'stderr', `[${adjCmd.name}] ${res.stderr.trim()}`);
          if (res.code !== 0) throw new Error(`退出码 ${res.code}`);
        } catch (err) {
          adjustFailed = err instanceof Error ? err.message : String(err);
          addJobLog(jobId, 'error', `调整命令 [${adjCmd.name}] 失败: ${adjustFailed}`);
        } finally {
          try { adjSsh.dispose(); } catch { /* ignore */ }
        }
        if (adjustFailed) break;
      }

      if (isAborted()) {
        addJobLog(jobId, 'info', '因子挖掘已中止');
        updateJob(jobId, { status: 'aborted' });
        return;
      }

      // ========== 执行 run.sh ==========
      let roundOutput = '';
      let exitCode = 0;
      if (!adjustFailed) {
        const positionalArgs = specs.map((p) => String(values[p.key])).join(' ');
        const envExports = [
          `BLUE_SKY_ITERATION=${shellQuote(String(iteration))}`,
          `BLUE_SKY_HOST=${shellQuote(host)}`,
          `BLUE_SKY_PORT=${shellQuote(String(port ?? 22))}`,
          ...specs.map((p) => `${placeholderOf.get(p.key)}=${shellQuote(String(values[p.key]))}`),
          ...(config.envVars || []).map((e) => `${e.key}=${shellQuote(e.value)}`),
        ].map((e) => `export ${e}`).join(' && ');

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
          ]) as unknown as { code: number | null };
          exitCode = result.code ?? 0;
        } catch (err) {
          if (isAborted()) {
            addJobLog(jobId, 'info', '因子挖掘已中止');
            updateJob(jobId, { status: 'aborted' });
            return;
          }
          adjustFailed = err instanceof Error ? err.message : String(err);
          exitCode = -1;
        }
      }

      // ========== 解析分数 ==========
      let score = 0;
      let scores: Record<string, number> | undefined;
      if (!adjustFailed && exitCode === 0) {
        const parsed = parseScoreFromOutput(roundOutput);
        score = fm.scoreName ? (parsed.scores[fm.scoreName] ?? 0) : parsed.score;
        if (Object.keys(parsed.scores).length > 0) scores = parsed.scores;
      }

      const invalid = !!adjustFailed || exitCode !== 0 || !(score > 0);

      const resultItem: JobResult = {
        iteration,
        power: 0,
        score: invalid ? 0 : score,
        ...(scores ? { scores } : {}),
        status: invalid ? 'error' : 'success',
        iterationValues: Object.fromEntries(specs.map((p) => [p.key, String(values[p.key])])),
        iterationLabel,
        message: invalid ? (adjustFailed || `脚本退出码 ${exitCode} / 分数无效`) : undefined,
        timestamp: new Date().toISOString(),
        stageId: 'factor-mining',
        stageName: '因子挖掘',
      };
      await appendJobResult(jobId, resultItem);
      forceSaveJobs();

      if (invalid) {
        addJobLog(jobId, 'iteration_error', `第 ${iteration} 个实验点评估失败: ${resultItem.message}`);
        if ((fm.onInvalid || 'skip') === 'abort') {
          updateJob(jobId, { status: 'error', errorMessage: resultItem.message });
          return;
        }
        continue;
      }
      addJobLog(jobId, 'iteration_end', `第 ${iteration} 个实验点完成 - Score: ${score}`);
    }

    // ========== 三阶段分析 ==========
    const runs = restoreRuns(getJob(jobId) || job, fm);
    if (runs.length < 4) {
      addJobLog(jobId, 'error', `有效实验点仅 ${runs.length} 个，不足以做因子分析（至少 4 个）`);
      updateJob(jobId, { status: 'error', errorMessage: '有效实验点不足' });
      return;
    }
    addJobLog(jobId, 'info', `开始因子分析（${runs.length} 个有效实验点）...`);
    const analysis = analyzeFactorMining(specs, runs, designCfg);
    updateJob(jobId, { factorMiningResult: analysis });
    forceSaveJobs();

    const top = analysis.mainEffects.slice(0, 5).map((m) => `${m.label}(${(m.importance * 100).toFixed(1)}%)`).join('、');
    addJobLog(jobId, 'info', `主效应 Top: ${top || '无'}`);
    if (analysis.interactions.length > 0) {
      const pairs = analysis.interactions.slice(0, 5)
        .map((p) => `${p.labelA}×${p.labelB}(${(p.strength * 100).toFixed(1)}%)`).join('、');
      addJobLog(jobId, 'info', `显著交互: ${pairs}`);
    }
    addJobLog(jobId, 'complete', '因子挖掘完成');
    updateJob(jobId, { status: 'completed' });
  } catch (error) {
    if (isAborted() || (error instanceof Error && error.message === 'ABORTED_BY_USER')) {
      addJobLog(jobId, 'info', '因子挖掘已中止');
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
