/** BMC / SSH 会话 API - 服务器端统一保存（所有用户共享）
 *
 * GET    ?kind=bmc|ssh|all   读取会话
 * POST   { kind, session }   新增或更新一条会话（按 id 覆盖）
 * DELETE ?kind=bmc|ssh&id=x  删除一条会话
 */
import { NextRequest, NextResponse } from 'next/server';
import {
  loadSessions,
  upsertSession,
  deleteSession,
  type SessionKind,
} from '@/src/server/storage/sessionStore';

function parseKind(value: string | null): SessionKind | 'all' | null {
  if (value === 'bmc' || value === 'ssh' || value === 'all') return value;
  return null;
}

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const kind = parseKind(searchParams.get('kind'));
  if (!kind) {
    return NextResponse.json({ success: false, message: '无效的会话类型' }, { status: 400 });
  }
  const data = loadSessions();
  if (kind === 'all') {
    return NextResponse.json({ success: true, bmc: data.bmc, ssh: data.ssh });
  }
  return NextResponse.json({ success: true, sessions: data[kind] });
}

export async function POST(request: NextRequest) {
  try {
    const body = (await request.json()) as { kind?: string; session?: Record<string, unknown> };
    const kind = parseKind(body.kind ?? null);
    if (!kind || kind === 'all') {
      return NextResponse.json({ success: false, message: '无效的会话类型' }, { status: 400 });
    }
    const result = upsertSession(kind, body.session || {});
    if (!result.success) {
      return NextResponse.json({ success: false, message: result.message }, { status: 400 });
    }
    return NextResponse.json(result);
  } catch (err) {
    const msg = err instanceof Error ? err.message : '保存会话失败';
    console.error('[Sessions API] POST error:', msg);
    return NextResponse.json({ success: false, message: msg }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const kind = parseKind(searchParams.get('kind'));
  const id = searchParams.get('id') || '';
  if (!kind || kind === 'all') {
    return NextResponse.json({ success: false, message: '无效的会话类型' }, { status: 400 });
  }
  const ok = deleteSession(kind, id);
  if (!ok) {
    return NextResponse.json({ success: false, message: '会话不存在' }, { status: 404 });
  }
  return NextResponse.json({ success: true });
}
