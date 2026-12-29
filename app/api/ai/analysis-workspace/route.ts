/** 分析树节点工作目录的浏览与编辑 API
 *
 * GET    ?treeId&nodeId&path=  → 列出目录内容
 * GET    ?treeId&nodeId&file=  → 读取文件内容（文本，限制大小）
 * POST   { treeId, nodeId, path, content } → 写入/覆盖一个文本文件
 * POST   multipart/form-data(treeId, nodeId, file) → 上传一个文件到当前目录
 * DELETE ?treeId&nodeId&file=  → 删除一个文件
 *
 * 只暴露该节点自己的工作区目录，不允许越界。
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { nodeWorkspaceDir } from '../../../../src/server/storage/analysisTreeStore';
import { writeFileCoW } from '../../../../src/server/storage/workspaceCow';
import { profileCsv } from '../../../../src/server/ai/dataProfile';

const MAX_READ = 512 * 1024;

/** 取文件状态；不存在/无权限返回 null（替代 existsSync + statSync 两次系统调用） */
function statOf(abs: string): fs.Stats | null {
  try {
    return fs.statSync(abs);
  } catch {
    return null;
  }
}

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
    // CSV 快速剖析：和 AI 的 profileData 用同一份逻辑，让用户看到 AI 眼中的数据形状
    const profileRel = sp.get('profile');
    if (profileRel) {
      const abs = safeJoin(root, profileRel);
      if (!abs) return NextResponse.json({ success: false, message: '路径越界' }, { status: 400 });
      const profileStat = statOf(abs);
      if (!profileStat || profileStat.isDirectory()) {
        return NextResponse.json({ success: false, message: '文件不存在' }, { status: 404 });
      }
      if (profileStat.size > 8 * 1024 * 1024) {
        return NextResponse.json({ success: false, message: '文件过大（>8MB）' }, { status: 400 });
      }
      return NextResponse.json({ success: true, profile: profileCsv(profileRel, fs.readFileSync(abs, 'utf-8')) });
    }

    const fileRel = sp.get('file');
    if (fileRel) {
      const abs = safeJoin(root, fileRel);
      if (!abs) return NextResponse.json({ success: false, message: '路径越界' }, { status: 400 });
      // stat 只取一次：原实现对同一路径做了 3~4 次 existsSync + statSync
      const fileStat = statOf(abs);
      if (!fileStat || fileStat.isDirectory()) {
        return NextResponse.json({ success: false, message: '文件不存在' }, { status: 404 });
      }
      // 原样下载（含二进制），只允许下载不预览
      if (sp.get('download')) {
        const buf = fs.readFileSync(abs);
        return new Response(new Uint8Array(buf), {
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Disposition': `attachment; filename="${encodeURIComponent(path.basename(abs))}"`,
          },
        });
      }
      if (fileStat.size > MAX_READ) {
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

/** 上传文件（multipart）或写入文本文件（JSON） */
export async function POST(request: NextRequest) {
  const contentType = request.headers.get('content-type') || '';
  if (contentType.includes('multipart/form-data')) {
    try {
      const form = await request.formData();
      const treeId = String(form.get('treeId') || '');
      const nodeId = String(form.get('nodeId') || '');
      const dir = String(form.get('path') || '');
      const file = form.get('file');
      if (!treeId || !nodeId || !file || typeof file === 'string') {
        return NextResponse.json({ success: false, message: '缺少参数或文件' }, { status: 400 });
      }
      if (file.size > 200 * 1024 * 1024) {
        return NextResponse.json({ success: false, message: '单个文件过大（>200MB）' }, { status: 400 });
      }
      const root = nodeWorkspaceDir(treeId, nodeId);
      // relpath：上传目录时前端带上文件在整个目录内的相对路径（含子目录），保留目录结构；
      // 不上传目录时缺省为空，退化为「只取文件名」。安全拼接前统一去盘符/前导斜杠。
      const rawRel = String(form.get('relpath') || '').replace(/\\/g, '/').replace(/^\/+/, '');
      const subName = rawRel || path.basename(file.name || 'upload.bin');
      const rel = [dir, subName].filter(Boolean).join('/');
      const abs = safeJoin(root, rel);
      if (!abs) return NextResponse.json({ success: false, message: '路径越界' }, { status: 400 });
      const buf = Buffer.from(await file.arrayBuffer());
      // 上传是显式覆盖：先断链再写，不能改穿其他分支共享的文件
      writeFileCoW(abs, buf);
      return NextResponse.json({ success: true, path: rel, size: buf.length });
    } catch (error) {
      return NextResponse.json(
        { success: false, message: error instanceof Error ? error.message : '上传失败' },
        { status: 500 },
      );
    }
  }

  try {
    const body = (await request.json()) as {
      treeId?: string;
      nodeId?: string;
      path?: string;
      content?: string;
    };
    if (!body.treeId || !body.nodeId || !body.path) {
      return NextResponse.json({ success: false, message: '缺少 treeId/nodeId/path' }, { status: 400 });
    }
    const root = nodeWorkspaceDir(body.treeId, body.nodeId);
    const abs = safeJoin(root, body.path);
    if (!abs) return NextResponse.json({ success: false, message: '路径越界' }, { status: 400 });
    if (abs === root || (fs.existsSync(abs) && fs.statSync(abs).isDirectory())) {
      return NextResponse.json({ success: false, message: '目标是一个目录' }, { status: 400 });
    }
    writeFileCoW(abs, String(body.content ?? ''), 'utf-8');
    return NextResponse.json({ success: true, path: body.path });
  } catch (error) {
    return NextResponse.json(
      { success: false, message: error instanceof Error ? error.message : '写入失败' },
      { status: 500 },
    );
  }
}

/** 删除一个文件 */
export async function DELETE(request: NextRequest) {
  const sp = request.nextUrl.searchParams;
  const treeId = sp.get('treeId') || '';
  const nodeId = sp.get('nodeId') || '';
  const fileRel = sp.get('file') || '';
  if (!treeId || !nodeId || !fileRel) {
    return NextResponse.json({ success: false, message: '缺少参数' }, { status: 400 });
  }
  try {
    const root = nodeWorkspaceDir(treeId, nodeId);
    const abs = safeJoin(root, fileRel);
    if (!abs) return NextResponse.json({ success: false, message: '路径越界' }, { status: 400 });
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) fs.rmSync(abs, { force: true });
    return NextResponse.json({ success: true });
  } catch (error) {
    return NextResponse.json(
      { success: false, message: error instanceof Error ? error.message : '删除失败' },
      { status: 500 },
    );
  }
}
