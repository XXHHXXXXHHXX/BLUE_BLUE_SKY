/** 分析树节点工作目录的浏览 API
 *
 * GET ?treeId&nodeId&path=  → 列出目录内容
 * GET ?treeId&nodeId&file=  → 读取文件内容（文本，限制大小）
 *
 * 只暴露该节点自己的工作区目录，不允许越界。
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { nodeWorkspaceDir } from '../../../../src/server/storage/analysisTreeStore';

const MAX_READ = 512 * 1024;

function safeJoin(root: string, rel: string): string | null {
  const clean = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const resolved = path.resolve(root, clean || '.');
  const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep;
  if (resolved !== root && !resolved.startsWith(rootWithSep)) return null;
  return resolved;
}

export async function GET(request: NextRequest) {
  const sp = request.nextUrl.searchParams;
  const treeId = sp.get('treeId') || '';
  const nodeId = sp.get('nodeId') || '';
  if (!treeId || !nodeId) {
    return NextResponse.json({ success: false, message: '缺少 treeId 或 nodeId' }, { status: 400 });
  }
  const root = nodeWorkspaceDir(treeId, nodeId);

  try {
    const fileRel = sp.get('file');
    if (fileRel) {
      const abs = safeJoin(root, fileRel);
      if (!abs) return NextResponse.json({ success: false, message: '路径越界' }, { status: 400 });
      if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
        return NextResponse.json({ success: false, message: '文件不存在' }, { status: 404 });
      }
      if (fs.statSync(abs).size > MAX_READ) {
        return NextResponse.json({ success: false, message: '文件过大' }, { status: 400 });
      }
      const content = fs.readFileSync(abs, 'utf-8');
      return NextResponse.json({ success: true, file: fileRel, content });
    }

    const dirRel = sp.get('path') || '';
    const abs = safeJoin(root, dirRel);
    if (!abs) return NextResponse.json({ success: false, message: '路径越界' }, { status: 400 });
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      return NextResponse.json({ success: true, path: dirRel, entries: [] });
    }
    const entries = fs
      .readdirSync(abs, { withFileTypes: true })
      .map((d) => {
        const full = path.join(abs, d.name);
        let size: number | undefined;
        try {
          if (d.isFile()) size = fs.statSync(full).size;
        } catch {
          size = undefined;
        }
        const rel = path.relative(root, full).replace(/\\/g, '/');
        return { name: d.name, path: rel, type: d.isDirectory() ? 'dir' : 'file', size };
      })
      .sort((a, b) => (a.type !== b.type ? (a.type === 'dir' ? -1 : 1) : a.name.localeCompare(b.name)));
    return NextResponse.json({ success: true, path: dirRel, entries });
  } catch (error) {
    return NextResponse.json(
      { success: false, message: error instanceof Error ? error.message : '读取工作目录失败' },
      { status: 500 },
    );
  }
}
