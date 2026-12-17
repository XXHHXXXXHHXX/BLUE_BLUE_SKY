/** 报告监控采样点按需读取 */
import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';

const REPORTS_DATA_DIR = path.join(process.cwd(), '.data', 'reports');

interface RouteParams {
  params: Promise<{ id: string }>;
}

/** 目录名/命令 id 只允许安全字符：它们会拼进文件名，必须阻止 `../` 越界 */
function isSafeSegment(value: string): boolean {
  return Boolean(value) && !value.includes('..') && !/[\\/]/.test(value) && value.length <= 200;
}

export async function GET(request: NextRequest, { params }: RouteParams) {
  try {
    const { id } = await params;
    const { searchParams } = new URL(request.url);
    const iteration = parseInt(searchParams.get('iteration') || '1', 10);
    const commandId = searchParams.get('commandId') || '';
    const offsetParam = parseInt(searchParams.get('offset') || '0', 10);
    const limitParam = parseInt(searchParams.get('limit') || '5000', 10);
    const offset = Number.isFinite(offsetParam) && offsetParam > 0 ? offsetParam : 0;
    const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 5000) : 5000;

    // 外部输入校验：id / commandId 会拼进文件路径，非法值（含 ../ 与分隔符）直接拒绝
    if (!isSafeSegment(id) || !isSafeSegment(commandId)) {
      return NextResponse.json({ success: false, message: '参数非法' }, { status: 400 });
    }

    const filePath = path.join(
      REPORTS_DATA_DIR,
      id,
      'dataPoints',
      `iteration-${iteration}-${commandId}.json`
    );
    // 二次确认最终路径仍在报告目录内（防御路径穿越）
    if (!path.resolve(filePath).startsWith(path.resolve(REPORTS_DATA_DIR) + path.sep)) {
      return NextResponse.json({ success: false, message: '参数非法' }, { status: 400 });
    }

    // 异步读取，避免大采样文件阻塞事件循环
    let all: Array<{ timestamp: string; value: number; raw: string }>;
    try {
      const raw = await fs.promises.readFile(filePath, 'utf-8');
      all = JSON.parse(raw);
    } catch {
      return NextResponse.json(
        { success: false, message: '数据不存在' },
        { status: 404 }
      );
    }

    return NextResponse.json({
      success: true,
      data: {
        commandId,
        iteration,
        total: all.length,
        dataPoints: all.slice(offset, offset + limit),
      },
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : '读取失败';
    console.error('[Reports Monitor Data] Error:', msg);
    return NextResponse.json({ success: false, message: msg }, { status: 500 });
  }
}
