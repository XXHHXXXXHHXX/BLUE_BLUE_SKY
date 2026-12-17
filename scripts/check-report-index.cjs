/**
 * 测试报告「单条记录 + 索引摘要」一致性检查（离线，只读）
 *
 * 为什么需要：存储引擎把报告正文放在 `.data/records/reports/`，列表摘要放在 `.data/.index/reports.json`。
 * 如果索引损坏/落后（例如手工删过记录、快照被外部改写），列表会少显示报告或摘要字段缺失，
 * 而页面看起来「正常」，很难发现。这里不改任何数据，只报告不一致项。
 *
 * 用法（项目根目录）：
 *   node scripts/check-report-index.cjs
 *
 * 退出码：0 = 一致；1 = 存在不一致（供 CI / 部署前检查用）。
 */
const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(process.cwd(), '.data');
const RECORDS_DIR = path.join(DATA_DIR, 'records', 'reports');
const INDEX_FILE = path.join(DATA_DIR, '.index', 'reports.json');

function walkJson(dir, out) {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walkJson(full, out);
    else if (e.name.endsWith('.json')) out.push(full);
  }
}

function main() {
  const problems = [];

  const recordFiles = [];
  walkJson(RECORDS_DIR, recordFiles);

  const recordIds = new Set();
  for (const file of recordFiles) {
    try {
      const rec = JSON.parse(fs.readFileSync(file, 'utf-8'));
      if (rec && rec.id) recordIds.add(String(rec.id));
      else problems.push(`记录缺少 id: ${file}`);
    } catch (err) {
      problems.push(`记录无法解析: ${file} (${err.message})`);
    }
  }

  let index = null;
  if (fs.existsSync(INDEX_FILE)) {
    try {
      index = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf-8'));
    } catch (err) {
      problems.push(`索引无法解析: ${INDEX_FILE} (${err.message})`);
    }
  } else if (recordFiles.length > 0) {
    problems.push(`存在 ${recordFiles.length} 条记录但没有索引文件: ${INDEX_FILE}`);
  }

  if (index) {
    if (index.version !== 2) problems.push(`索引版本为 ${index.version}，期望 2`);
    const entries = Array.isArray(index.entries) ? index.entries : [];
    const indexIds = new Set(entries.map((e) => String(e.id)));
    for (const id of recordIds) {
      if (!indexIds.has(id)) problems.push(`记录未进入索引: ${id}`);
    }
    for (const id of indexIds) {
      if (!recordIds.has(id)) problems.push(`索引条目没有对应记录: ${id}`);
    }
    const missingSummary = entries.filter((e) => !e.summary).length;
    if (missingSummary > 0) {
      problems.push(`索引中有 ${missingSummary} 条缺少 summary（列表会回退读正文，性能下降）`);
    }
  }

  console.log(
    `[check-report-index] 记录 ${recordFiles.length} 条，索引条目 ${index && Array.isArray(index.entries) ? index.entries.length : 0} 条`,
  );
  if (problems.length === 0) {
    console.log('[check-report-index] 一致 ✓');
    return 0;
  }
  for (const p of problems) console.log(`  - ${p}`);
  console.log(`[check-report-index] 发现 ${problems.length} 个问题`);
  return 1;
}

process.exitCode = main();
