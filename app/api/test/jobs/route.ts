/** 后台测试任务 API - 列表 & 创建 */
import { NextRequest, NextResponse } from 'next/server';
import {
  getAllJobs,
  getJob,
  createJob,
  updateJob,
  addJobLog,
  deleteJob,
  batchDeleteJobs,
  deleteJobsByStatus,
  toJobView,
  type JobConfig,
} from './lib/jobStore';
import { enqueueOrRun, restoreQueuedJobs } from './lib/hostQueue';
import { scheduleJobStart, cancelScheduledStart, restoreScheduledJobs } from './lib/jobScheduler';

/** GET /api/test/jobs - 获取任务列表（支持摘要模式与服务端分页） */
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const includeLogs = searchParams.get('includeLogs') !== 'false';
  const includeDataPoints = searchParams.get('includeDataPoints') !== 'false';
  // 摘要模式：不返回每轮结果明细，只返回统计值（任务列表页使用，避免历史任务多时撑爆内存）
  const summary = searchParams.get('summary') === 'true';
  const limitParam = Number(searchParams.get('limit'));
  const offsetParam = Number(searchParams.get('offset'));
  // 任务分类：test=用例测试，optimize=自动寻优（含贝叶斯寻优与因子挖掘）
  const category = searchParams.get('category');

  // 服务器重启后，前端首次拉取任务列表时重新挂起未执行的定时任务（幂等）
  restoreScheduledJobs();
  // 服务器重启后，为排队中的任务重新派发（幂等）
  restoreQueuedJobs();

  const isOptimizeKind = (kind?: string) => kind === 'optimization' || kind === 'factor-mining';
  const filteredJobs = category === 'optimize'
    ? getAllJobs().filter((job) => isOptimizeKind(job.config.kind))
    : category === 'test'
      ? getAllJobs().filter((job) => !isOptimizeKind(job.config.kind))
      : getAllJobs();

  const allJobs = filteredJobs;
  const total = allJobs.length;
  const offset = Number.isFinite(offsetParam) && offsetParam > 0 ? Math.floor(offsetParam) : 0;
  const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.floor(limitParam) : undefined;
  const pageJobs = limit !== undefined ? allJobs.slice(offset, offset + limit) : allJobs.slice(offset);

  const jobs = pageJobs.map((job) =>
    toJobView(job, { includeLogs, includeDataPoints, summary })
  );

  return NextResponse.json({ success: true, jobs, total, offset, limit: limit ?? total });
}

/** POST /api/test/jobs - 创建并启动新任务 */
export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { name, tabId, clientId, config, scheduledStartAt } = body as {
      name: string;
      tabId?: string;
      clientId?: string;
      config: JobConfig;
      /** 定时启动时间（ISO 字符串）；为空表示立即启动 */
      scheduledStartAt?: string;
    };

    // 寻优任务：需要参数空间与算法配置，不需要预枚举迭代参数
    if (config?.kind === 'optimization') {
      const opt = config.optimization;
      if (!config.host) {
        return NextResponse.json({ success: false, message: '缺少目标主机' }, { status: 400 });
      }
      if (!opt || !Array.isArray(opt.params) || opt.params.length === 0) {
        return NextResponse.json({ success: false, message: '缺少寻优参数空间' }, { status: 400 });
      }
      if (!opt.bayes || !(opt.bayes.maxIterations > 0)) {
        return NextResponse.json({ success: false, message: '缺少寻优算法配置' }, { status: 400 });
      }
      if (!config.packageLibraryId && !config.packageArchivePath) {
        return NextResponse.json({ success: false, message: '请选择用例包' }, { status: 400 });
      }
    } else if (config?.kind === 'factor-mining') {
      const fm = config.factorMining;
      if (!config.host) {
        return NextResponse.json({ success: false, message: '缺少目标主机' }, { status: 400 });
      }
      if (!fm || !Array.isArray(fm.params) || fm.params.length === 0) {
        return NextResponse.json({ success: false, message: '缺少参数空间' }, { status: 400 });
      }
      if (!(fm.samples > 0)) {
        return NextResponse.json({ success: false, message: '缺少实验设计配置' }, { status: 400 });
      }
      if (!config.packageLibraryId && !config.packageArchivePath) {
        return NextResponse.json({ success: false, message: '请选择用例包' }, { status: 400 });
      }
    } else if (config?.huoyan) {
      if (!config.huoyan.queueId || !config.huoyan.definitionId) {
        return NextResponse.json(
          { success: false, message: '火眼模式缺少队列或用例定义' },
          { status: 400 }
        );
      }
    } else if (!config || !config.host || !config.iterationParams) {
      return NextResponse.json(
        { success: false, message: '缺少必要参数' },
        { status: 400 }
      );
    }

    // 校验定时时间：必须是合法的未来时间
    let scheduleAt: string | undefined;
    if (scheduledStartAt) {
      const ts = new Date(scheduledStartAt).getTime();
      if (!Number.isFinite(ts)) {
        return NextResponse.json(
          { success: false, message: '定时启动时间格式无效' },
          { status: 400 }
        );
      }
      if (ts <= Date.now()) {
        return NextResponse.json(
          { success: false, message: '定时启动时间必须晚于当前时间' },
          { status: 400 }
        );
      }
      scheduleAt = new Date(ts).toISOString();
    }

    const job = createJob(config, name || '未命名任务', tabId, clientId);

    if (scheduleAt) {
      // 定时任务：保持 pending，由调度器到点启动
      updateJob(job.id, { scheduledStartAt: scheduleAt });
      addJobLog(job.id, 'info', `任务已排定，将于 ${new Date(scheduleAt).toLocaleString()} 自动开始`);
      scheduleJobStart(job.id, scheduleAt);
    } else {
      // 在后台启动任务；同主机已有任务在运行时自动进入排队
      enqueueOrRun(job.id);
    }

    return NextResponse.json({ success: true, job: getJob(job.id) || job });
  } catch (error) {
    const msg = error instanceof Error ? error.message : '创建任务失败';
    console.error('[Jobs API] Create error:', msg);
    return NextResponse.json({ success: false, message: msg }, { status: 500 });
  }
}

/** DELETE /api/test/jobs?id=xxx - 删除任务 */
/** DELETE /api/test/jobs?ids=id1,id2,id3 - 批量删除任务 */
/** DELETE /api/test/jobs?status=error,aborted - 删除指定状态的任务 */
export async function DELETE(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const id = searchParams.get('id');
  const ids = searchParams.get('ids');
  const status = searchParams.get('status');

  if (ids) {
    const idList = ids.split(',').filter(Boolean);
    idList.forEach(cancelScheduledStart);
    const result = batchDeleteJobs(idList);
    return NextResponse.json({
      success: true,
      message: `已删除 ${result.deleted.length} 个任务${result.failed.length > 0 ? `，${result.failed.length} 个不存在` : ''}`,
      deleted: result.deleted,
      failed: result.failed,
    });
  }

  if (status) {
    const statuses = status.split(',').filter((s) =>
      ['pending', 'queued', 'running', 'completed', 'aborted', 'error'].includes(s)
    ) as Array<'pending' | 'queued' | 'running' | 'completed' | 'aborted' | 'error'>;
    if (statuses.length === 0) {
      return NextResponse.json(
        { success: false, message: '无效的状态' },
        { status: 400 }
      );
    }
    const categoryParam = searchParams.get('category');
    const category = categoryParam === 'optimize' || categoryParam === 'test' ? categoryParam : undefined;
    const isOptimizeKind = (kind?: string) => kind === 'optimization' || kind === 'factor-mining';
    getAllJobs()
      .filter((job) => statuses.includes(job.status))
      .filter((job) => !category
        || (category === 'optimize' ? isOptimizeKind(job.config.kind) : !isOptimizeKind(job.config.kind)))
      .forEach((job) => cancelScheduledStart(job.id));
    const result = deleteJobsByStatus(statuses, category);
    return NextResponse.json({
      success: true,
      message: `已删除 ${result.deleted.length} 个${statuses.join('/')}状态的任务`,
      deleted: result.deleted,
    });
  }

  if (!id) {
    return NextResponse.json(
      { success: false, message: '缺少任务ID' },
      { status: 400 }
    );
  }

  cancelScheduledStart(id);
  const ok = deleteJob(id);
  if (!ok) {
    return NextResponse.json(
      { success: false, message: '任务不存在' },
      { status: 404 }
    );
  }

  return NextResponse.json({ success: true, message: '已删除' });
}
