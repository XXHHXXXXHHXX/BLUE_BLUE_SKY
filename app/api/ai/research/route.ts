/** 服务端托管「自主研究」任务 API
 *
 * POST { action:'start', treeId, firstUserText, concurrency } → 启动（返回初始状态）
 * POST { action:'stop',  treeId }                             → 停止
 * GET  ?treeId=...                                            → 查询当前任务状态
 *
 * 研究循环在服务端跑（见 src/server/ai/researchTask.ts），前端只轮询 GET，
 * 刷新页面任务照常进行，不再占用浏览器长连接。
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

import { NextRequest, NextResponse } from 'next/server';
import { startResearch, stopResearch, getResearchStatus, setResearchConcurrency, listRunningResearch } from '@/src/server/ai/researchTask';

export async function POST(request: NextRequest) {
  try {
    const body = (await request.json()) as {
      action?: 'start' | 'stop' | 'concurrency';
      treeId?: string;
      firstUserText?: string;
      concurrency?: number;
    };
    const treeId = String(body.treeId || '');
    if (!treeId) return NextResponse.json({ success: false, message: '缺少 treeId' }, { status: 400 });

    if (body.action === 'stop') {
      const ok = stopResearch(treeId);
      return NextResponse.json({ success: true, stopped: ok, status: getResearchStatus(treeId) });
    }

    // 实时调整并发度（不重启任务）：调大即时补 worker，调小让多余 worker 自然退出
    if (body.action === 'concurrency') {
      const status = setResearchConcurrency(treeId, Number(body.concurrency) || 1);
      return NextResponse.json({ success: true, status });
    }

    // 默认 start
    const status = startResearch({
      treeId,
      firstUserText: String(body.firstUserText || '开始自主研究：先摸清当前树里已有的数据与证据，再自行决定往哪深挖。'),
      concurrency: Number(body.concurrency) || 1,
    });
    return NextResponse.json({ success: true, status });
  } catch (error) {
    const msg = error instanceof Error ? error.message : '研究任务启动失败';
    return NextResponse.json({ success: false, message: msg }, { status: 500 });
  }
}

export async function GET(request: NextRequest) {
  // ?all=1：一次返回所有研究中的树（刷新后点亮全部徽标用），不需要 treeId
  if (request.nextUrl.searchParams.get('all') === '1') {
    return NextResponse.json({ success: true, running: listRunningResearch() });
  }
  const treeId = request.nextUrl.searchParams.get('treeId') || '';
  if (!treeId) return NextResponse.json({ success: false, message: '缺少 treeId' }, { status: 400 });
  return NextResponse.json({ success: true, status: getResearchStatus(treeId) });
}
