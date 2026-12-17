/** 工作目录写时拷贝（Copy-on-Write）
 *
 * 分析树每个节点都有独立工作目录，fork / merge / 新建子节点时若整棵复制，
 * 同一份报告 CSV（几 MB）会在每条分支各存一份，磁盘随分支数线性膨胀。
 *
 * 这里用「硬链接 + 写入前断链」实现 CoW：
 * - 克隆目录：只建目录、给文件建硬链接（不占额外空间），跨盘/不支持硬链接时回退为复制
 * - 写入文件：先断开硬链接（生成新 inode）再写，保证只影响当前节点，父/兄弟节点不变
 *
 * 注意：硬链接共享 inode，任何「原地修改」都必须先断链，
 * 因此所有写入路径（文件工具、工作区 API、报告导出、shell 命令）都要走本模块。
 */
import fs from 'fs';
import path from 'path';

/** 单个文件断链：若有多条硬链接，复制成独立 inode 后再写 */
export function ensureOwnedFile(absPath: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(absPath);
  } catch {
    return;
  }
  if (!stat.isFile() || stat.nlink <= 1) return;
  const tmp = `${absPath}.cow-${process.pid}-${Date.now().toString(36)}`;
  fs.copyFileSync(absPath, tmp);
  fs.renameSync(tmp, absPath);
}

/** 写入文件（先断链，再写）；自动创建父目录 */
export function writeFileCoW(absPath: string, data: string | Buffer, encoding?: BufferEncoding): void {
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  ensureOwnedFile(absPath);
  if (typeof data === 'string') fs.writeFileSync(absPath, data, encoding ?? 'utf-8');
  else fs.writeFileSync(absPath, data);
}

/** 克隆单个文件（优先硬链接，失败回退复制）；目标已存在时先移除 */
export function cloneFile(from: string, to: string): boolean {
  try {
    if (fs.existsSync(to)) fs.rmSync(to, { force: true });
    fs.linkSync(from, to);
    return true;
  } catch {
    try {
      fs.copyFileSync(from, to);
      return true;
    } catch {
      return false;
    }
  }
}

/** 递归克隆目录：建目录 + 文件硬链接（目标已存在的文件跳过） */
export function cloneWorkspaceDir(fromDir: string, toDir: string, onlyIfMissing = true): void {
  fs.mkdirSync(toDir, { recursive: true });
  if (!fs.existsSync(fromDir)) return;
  for (const d of fs.readdirSync(fromDir, { withFileTypes: true })) {
    const src = path.join(fromDir, d.name);
    const dst = path.join(toDir, d.name);
    if (d.isDirectory()) {
      cloneWorkspaceDir(src, dst, onlyIfMissing);
    } else if (!onlyIfMissing || !fs.existsSync(dst)) {
      cloneFile(src, dst);
    }
  }
}

/** 把目录整棵替换为目标（fork 语义：目标内容完全来自源） */
export function replaceWorkspaceDir(fromDir: string, toDir: string): void {
  if (fs.existsSync(toDir)) fs.rmSync(toDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(toDir), { recursive: true });
  cloneWorkspaceDir(fromDir, toDir, false);
}

/** 执行 shell 前把所有硬链接断开
 *
 * shell 命令（如 `>>` 追加、脚本原地改写）无法拦截每一次写入，
 * 只能先给当前工作区里仍与他人共享 inode 的文件复制一份，避免改穿父节点。
 */
export function breakAllHardlinks(root: string, maxFiles = 5000): number {
  if (!fs.existsSync(root)) return 0;
  let count = 0;
  const walk = (dir: string) => {
    if (count >= maxFiles) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of entries) {
      if (count >= maxFiles) return;
      const full = path.join(dir, d.name);
      if (d.isDirectory()) {
        walk(full);
        continue;
      }
      try {
        if (fs.statSync(full).nlink > 1) {
          ensureOwnedFile(full);
          count += 1;
        }
      } catch {
        /* 忽略单个文件 */
      }
    }
  };
  walk(root);
  return count;
}
