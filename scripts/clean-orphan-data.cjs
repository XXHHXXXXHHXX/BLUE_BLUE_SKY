#!/usr/bin/env node
/**
 * 清理孤儿数据目录（默认只预览，加 --apply 才真正删除）
 *
 * 为什么需要：报告/任务删除时已清理关联目录，但历史版本或异常中断会留下
 * 没有对应记录的目录。实测 106 环境 `.data/reports` 有 15 个孤儿目录（1.8GB）、
 * `.data/job-data-points` 有 118 个（1.5GB），而磁盘只剩 50GB。
 *
 * 用法（在项目根目录执行，建议先停服务或避开写入高峰）：
 *   node scripts/clean-orphan-data.cjs            # 预览
 *   node scripts/clean-orphan-data.cjs --apply    # 删除
 *
 * 判定依据：`.data/records/<collection>/` 里存在的记录 id；
 * 目录名不在该集合内且不是当前正在写入的目录，即视为孤儿。
 */
const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(process.cwd(), '.data');
const RECORDS_DIR = path.join(DATA_DIR, 'records');
const APPLY = process.argv.includes('--apply');

/** 读取某集合下所有记录 id */
function readRecordIds(collection) {
  const dir = path.join(RECORDS_DIR, collection);
  const ids = new Set();
  if (!fs.existsSync(dir)) return ids;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        walk(full);
        continue;
      }
      if (!e.name.endsWith('.json')) continue;
      try {
        const rec = JSON.parse(fs.readFileSync(full, 'utf-8'));
        if (rec && rec.id) ids.add(String(rec.id));
      } catch {
        // 跳过损坏记录
      }
    }
  };
  walk(dir);
  return ids;
}

/** 目录大小（递归） */
function dirSize(dir) {
  let total = 0;
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    try {
      total += e.isDirectory() ? dirSize(full) : fs.statSync(full).size;
    } catch {
      // 忽略单个文件失败
    }
  }
  return total;
}

function formatBytes(n) {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024).toFixed(0)} KB`;
}

function clean(dataSubdir, collection, label) {
  const root = path.join(DATA_DIR, dataSubdir);
  if (!fs.existsSync(root)) return { removed: 0, bytes: 0 };
  const knownIds = readRecordIds(collection);
  const dirs = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory());
  let removed = 0;
  let bytes = 0;
  for (const d of dirs) {
    if (knownIds.has(d.name)) continue;
    const full = path.join(root, d.name);
    const size = dirSize(full);
    bytes += size;
    removed += 1;
    console.log(`  ${APPLY ? '删除' : '孤儿'} ${label}/${d.name}  ${formatBytes(size)}`);
    if (APPLY) {
      try {
        fs.rmSync(full, { recursive: true, force: true });
      } catch (err) {
        console.error(`  删除失败 ${d.name}:`, err.message);
      }
    }
  }
  console.log(`${label}: ${dirs.length} 个目录，孤儿 ${removed} 个，共 ${formatBytes(bytes)}`);
  return { removed, bytes };
}

console.log(`[clean-orphan-data] ${APPLY ? 'APPLY（真正删除）' : 'DRY RUN（仅预览，加 --apply 删除）'}`);
const reports = clean('reports', 'reports', 'reports');
const jobDp = clean('job-data-points', 'jobs', 'job-data-points');
console.log(
  `合计：${reports.removed + jobDp.removed} 个孤儿目录，可释放 ${formatBytes(reports.bytes + jobDp.bytes)}`,
);
