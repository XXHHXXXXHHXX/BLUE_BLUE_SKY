/** 后台测试任务 API - 获取单个任务 */
import { NextRequest, NextResponse } from 'next/server';
import { getJob, toJobView, updateJobCustomAvgRanges, getJobCustomAvgRanges } from '../lib/jobStore';

interface RouteParams {
  params: Promise<{ id: string }>;
}

/** GET /api/test/jobs/[id] - 获取任务详情 */
export async function GET(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  const job = getJob(id);

  if (!job) {
    return NextResponse.json(
      { success: false, message: '任务不存在' },
      { status: 404 }
    );
  }

  const { searchParams } = new URL(request.url);
  const includeLogs = searchParams.get('includeLogs') !== 'false';
  const includeDataPoints = searchParams.get('includeDataPoints') !== 'false';
  // 结果明细：详情页轮询时置 false，只取状态/进度/新增日志；迭代推进或终态时再拉完整结果
  const includeResults = searchParams.get('includeResults') !== 'false';
  // 配置：详情页轮询时置 false（流水线 stages 可达上百 KB），首帧/重取时再要完整配置
  const includeConfig = searchParams.get('includeConfig') !== 'false';
  // 增量日志：logsAfterSeq 表示前端已收到的最大日志序号，只返回其后的新增日志
  const logsAfterSeqParam = Number(searchParams.get('logsAfterSeq'));
  const logsAfterSeq = Number.isFinite(logsAfterSeqParam) && logsAfterSeqParam >= 0
    ? Math.floor(logsAfterSeqParam)
    : undefined;
  const logsLimitParam = Number(searchParams.get('logsLimit'));
  const logsLimit = Number.isFinite(logsLimitParam) && logsLimitParam > 0
    ? Math.floor(logsLimitParam)
    : undefined;
  // 结果增量：resultsOffset 表示前端已有多少条结果，只回其后的新增行
  const resultsOffsetParam = Number(searchParams.get('resultsOffset'));
  const resultsOffset = Number.isFinite(resultsOffsetParam) && resultsOffsetParam > 0
    ? Math.floor(resultsOffsetParam)
    : undefined;

  const view = toJobView(job, {
    includeLogs,
    includeDataPoints,
    logsAfterSeq,
    logsLimit,
    includeResults,
    includeConfig,
    resultsOffset,
  });
  // 服务端当前最大日志序号与总条数，便于前端维护增量游标
  const logsTotal = job.logs.length;
  const lastLogSeq = job.logs.length > 0 ? job.logs[job.logs.length - 1].seq : undefined;
  // 结果总数：前端据此判断增量是否连续（任务被恢复/清空时需整体重建）
  const resultsTotal = job.results.length;

  try {
    return NextResponse.json({ success: true, job: view, logsTotal, lastLogSeq, resultsTotal });
  } catch (err) {
    // 兜底：极端情况下（历史内存仍残留超大采样点）单次 JSON 序列化会超 V8 字符串上限，
    // 此时退化为不含采样点的视图，保证任务详情/保存报告仍可完成
    if (err instanceof RangeError) {
      console.warn('[Jobs API] Job view too large to serialize, falling back without dataPoints:', id);
      const fallback = toJobView(job, {
        includeLogs,
        includeDataPoints: false,
        logsAfterSeq,
        logsLimit,
        includeResults,
        includeConfig,
        resultsOffset,
      });
      return NextResponse.json({ success: true, job: fallback, logsTotal, lastLogSeq, resultsTotal });
    }
    throw err;
  }
}

/** PATCH /api/test/jobs/[id] - 更新任务的自定义平均值计算范围 */
export async function PATCH(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  const body = await request.json();
  const { customAvgRanges } = body as {
    customAvgRanges?: Record<string, { avgStart?: number; avgEnd?: number }>;
  };

  if (!customAvgRanges) {
    return NextResponse.json(
      { success: false, message: '缺少 customAvgRanges 参数' },
      { status: 400 }
    );
  }

  const result = await updateJobCustomAvgRanges(id, customAvgRanges);
  if (!result.success) {
    return NextResponse.json(
      { success: false, message: result.message },
      { status: 404 }
    );
  }

  const job = getJob(id);
  return NextResponse.json({
    success: true,
    message: result.message,
    // 只需回摘要：前端只合并 customAvgRanges 与统计值，整份结果明细（大任务可达数十 MB）没必要传
    job: job ? toJobView(job, { includeLogs: false, includeDataPoints: false, summary: true }) : null,
    customAvgRanges: getJobCustomAvgRanges(id),
  });
}
