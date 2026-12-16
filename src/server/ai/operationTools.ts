/** 「系统操作」工具实现：报告/任务/用例包/配置模板/会话/火眼/拓扑版本
 *
 * 复用各业务路由背后的服务端存储函数，直接读写同一份 `.data`，
 * 与界面操作等价；写操作在插件层标 requiresApproval，由前端弹出确认框。
 */
import {
  DEFAULT_FOLDER_ID,
  getReportStore,
  getReportById,
  putReport,
  removeReport,
  loadFolders,
  saveFolders,
  collectFolderIds,
  type ReportFolderData,
} from '../storage/reportStore';
import {
  getJob,
  resumeJob,
  deleteJob,
  updateJobCustomAvgRanges,
} from '../../../app/api/test/jobs/lib/jobStore';
import { runJob } from '../../../app/api/test/jobs/lib/jobRunner';
import { loadIndex as loadPackageIndex, saveIndex as savePackageIndex, getPackageDir } from '../../../app/api/test/lib/packageStore';
import {
  loadConfigs,
  saveConfigs,
  loadGroups,
  saveGroups,
  migrateConfigs,
} from '../storage/configStore';
import { loadSessions, type SessionKind } from '../storage/sessionStore';
import { fetchCatalog, fetchTargets, fetchQueues, HuoyanError } from '../../../app/api/test/jobs/lib/huoyanClient';
import { topologiesStore, topologyStore, versionsStore, defaultTopology } from '../../../app/api/lib/store';
import { sanitizeTopologyData } from '../../utils/topologySanitize';

import fs from 'fs';
import path from 'path';

const DATA_DIR = path.join(process.cwd(), '.data');

// ==================== 报告 ====================

/** 重命名报告 / 移动到目录 */
export function updateReportMeta(
  reportId: string,
  patch: { name?: string; description?: string; folderId?: string },
): { success: boolean; message: string; report?: Record<string, unknown> } {
  const report = getReportById(reportId);
  if (!report) return { success: false, message: `报告不存在: ${reportId}` };
  if (patch.name !== undefined && !patch.name.trim()) {
    return { success: false, message: '报告名称不能为空' };
  }
  if (patch.folderId !== undefined) {
    const exists = loadFolders().some((f) => f.id === patch.folderId);
    if (!exists) return { success: false, message: `目录不存在: ${patch.folderId}` };
    report.folderId = patch.folderId;
  }
  if (patch.name !== undefined) report.name = patch.name.trim();
  if (patch.description !== undefined) report.description = patch.description;
  putReport(report);
  return { success: true, message: '报告已更新', report: { id: report.id, name: report.name, folderId: report.folderId } };
}

/** 删除报告（同时清理报告日志目录） */
export function deleteReportById(reportId: string): { success: boolean; message: string } {
  if (!removeReport(reportId)) return { success: false, message: `报告不存在: ${reportId}` };
  try {
    const dir = path.join(DATA_DIR, 'reports', reportId);
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* 日志清理失败不影响报告删除 */
  }
  return { success: true, message: '报告已删除' };
}

/** 新建报告目录 */
export function createReportFolder(
  name: string,
  parentId?: string,
): { success: boolean; message: string; folder?: ReportFolderData } {
  const trimmed = name.trim();
  if (!trimmed) return { success: false, message: '目录名称不能为空' };
  if (trimmed === '未分类') return { success: false, message: '目录名"未分类"为系统保留' };
  const folders = loadFolders();
  if (parentId && !folders.some((f) => f.id === parentId)) {
    return { success: false, message: `父目录不存在: ${parentId}` };
  }
  if (folders.some((f) => f.parentId === (parentId || null) && f.name === trimmed)) {
    return { success: false, message: '同一目录下已存在同名文件夹' };
  }
  const now = new Date().toISOString();
  const folder: ReportFolderData = {
    id: `folder-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    name: trimmed,
    parentId: parentId || null,
    createdAt: now,
    updatedAt: now,
  };
  folders.push(folder);
  saveFolders(folders);
  return { success: true, message: `已创建目录「${trimmed}」`, folder };
}

/** 重命名报告目录 */
export function renameReportFolder(folderId: string, name: string): { success: boolean; message: string } {
  const trimmed = name.trim();
  if (!trimmed) return { success: false, message: '目录名称不能为空' };
  if (folderId === DEFAULT_FOLDER_ID) return { success: false, message: '默认目录不可重命名' };
  if (trimmed === '未分类') return { success: false, message: '目录名"未分类"为系统保留' };
  const folders = loadFolders();
  const folder = folders.find((f) => f.id === folderId);
  if (!folder) return { success: false, message: `目录不存在: ${folderId}` };
  if (folders.some((f) => f.parentId === folder.parentId && f.id !== folderId && f.name === trimmed)) {
    return { success: false, message: '同一目录下已存在同名文件夹' };
  }
  folder.name = trimmed;
  folder.updatedAt = new Date().toISOString();
  saveFolders(folders);
  return { success: true, message: `目录已重命名为「${trimmed}」` };
}

/** 删除报告目录（含子目录，目录内报告移回未分类） */
export function deleteReportFolder(folderId: string): {
  success: boolean;
  message: string;
  movedReports?: number;
} {
  if (folderId === DEFAULT_FOLDER_ID) return { success: false, message: '默认目录不可删除' };
  let folders = loadFolders();
  if (!folders.some((f) => f.id === folderId)) {
    return { success: false, message: `目录不存在: ${folderId}` };
  }
  const idsToDelete = collectFolderIds(folderId, folders);

  const store = getReportStore();
  const affected = store.query({ filter: { folderId: idsToDelete } });
  let moved = 0;
  for (const report of affected.items) {
    report.folderId = DEFAULT_FOLDER_ID;
    putReport(report);
    moved++;
  }
  folders = folders.filter((f) => !idsToDelete.has(f.id));
  saveFolders(folders);
  return { success: true, message: '目录已删除', movedReports: moved };
}

// ==================== 任务 ====================

/** 恢复已中止的任务（从断点继续） */
export function resumeAbortedJob(jobId: string): { success: boolean; message: string; jobId?: string } {
  const job = resumeJob(jobId);
  if (!job) {
    const existing = getJob(jobId);
    return {
      success: false,
      message: existing ? `任务当前状态为 ${existing.status}，只有 aborted 状态可以恢复` : `任务不存在: ${jobId}`,
    };
  }
  runJob(job.id).catch((err) => {
    console.error(`[AI Operation] Resume job ${job.id} crashed:`, err);
  });
  return { success: true, message: `已恢复任务「${job.name}」`, jobId: job.id };
}

/** 删除任务（含关联文件） */
export function deleteJobById(jobId: string): { success: boolean; message: string } {
  const job = getJob(jobId);
  if (!job) return { success: false, message: `任务不存在: ${jobId}` };
  if (job.status === 'running' || job.status === 'queued' || job.status === 'pending') {
    return { success: false, message: `任务正在${job.status === 'running' ? '运行' : '等待'}中，请先停止再删除` };
  }
  return deleteJob(jobId)
    ? { success: true, message: `已删除任务「${job.name}」` }
    : { success: false, message: '删除失败' };
}

/** 调整任务监控命令的平均值计算范围 */
export async function setJobCustomAvgRanges(
  jobId: string,
  ranges: Record<string, { avgStart?: number; avgEnd?: number }>,
): Promise<{ success: boolean; message: string }> {
  if (!getJob(jobId)) return { success: false, message: `任务不存在: ${jobId}` };
  if (!ranges || Object.keys(ranges).length === 0) {
    return { success: false, message: '缺少自定义平均值范围' };
  }
  return updateJobCustomAvgRanges(jobId, ranges);
}

// ==================== 用例包 ====================

/** 删除用例包（内置包不可删） */
export function deleteTestPackage(id: string): { success: boolean; message: string } {
  if (id === 'demo-power-test' || id === 'demo-multi-score') {
    return { success: false, message: '内置用例包不可删除' };
  }
  const index = loadPackageIndex();
  const idx = index.findIndex((p) => p.id === id);
  if (idx === -1) return { success: false, message: `用例包不存在: ${id}` };
  const name = index[idx].name;
  try {
    const dir = getPackageDir(id);
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* 目录清理失败仍从索引移除 */
  }
  index.splice(idx, 1);
  savePackageIndex(index);
  return { success: true, message: `已删除用例包「${name}」` };
}

/** 设置用例包的必填环境变量与默认值 */
export function setPackageEnvConfig(
  id: string,
  requiredEnvVars: string[],
  envVarDefaults: Record<string, string> = {},
): { success: boolean; message: string } {
  if (id === 'demo-power-test' || id === 'demo-multi-score') {
    return { success: false, message: '内置用例包不支持修改环境变量配置' };
  }
  const index = loadPackageIndex();
  const pkg = index.find((p) => p.id === id);
  if (!pkg) return { success: false, message: `用例包不存在: ${id}` };
  const vars = requiredEnvVars.map((s) => String(s).trim()).filter(Boolean);
  const defaults: Record<string, string> = {};
  for (const key of vars) {
    const value = envVarDefaults[key];
    if (typeof value === 'string' && value.trim()) defaults[key] = value;
  }
  pkg.requiredEnvVars = vars;
  pkg.envVarDefaults = defaults;
  pkg.updatedAt = new Date().toISOString();
  savePackageIndex(index);
  return { success: true, message: `已更新用例包「${pkg.name}」的环境变量配置` };
}

// ==================== 配置模板 ====================

/** 配置模板概览（含分组） */
export function listTestConfigs(configType?: 'iteration' | 'monitor'): {
  configs: Array<Record<string, unknown>>;
  groups: Array<Record<string, unknown>>;
} {
  migrateConfigs();
  const configs = loadConfigs();
  const groups = loadGroups();
  const filter = <T extends { configType: string }>(arr: T[]) =>
    configType ? arr.filter((x) => x.configType === configType) : arr;
  return {
    configs: filter(configs).map((c) => ({
      id: c.id,
      name: c.name,
      configType: c.configType,
      groupId: c.groupId ?? null,
      iterationParamCount: c.iterationParams?.length ?? 0,
      monitorCommandCount: c.monitorCommands?.length ?? 0,
      envVarCount: c.envVars?.length ?? 0,
      updatedAt: c.createdAt,
    })),
    groups: filter(groups).map((g) => ({ id: g.id, name: g.name, configType: g.configType })),
  };
}

/** 删除配置模板（不影响已创建的任务） */
export function deleteTestConfig(id: string): { success: boolean; message: string } {
  migrateConfigs();
  const configs = loadConfigs();
  const idx = configs.findIndex((c) => c.id === id);
  if (idx === -1) return { success: false, message: `配置模板不存在: ${id}` };
  const name = configs[idx].name;
  configs.splice(idx, 1);
  saveConfigs(configs);
  return { success: true, message: `已删除配置模板「${name}」` };
}

/** 重命名配置模板 */
export function renameTestConfig(id: string, name: string): { success: boolean; message: string } {
  if (!name.trim()) return { success: false, message: '配置名称不能为空' };
  migrateConfigs();
  const configs = loadConfigs();
  const config = configs.find((c) => c.id === id);
  if (!config) return { success: false, message: `配置模板不存在: ${id}` };
  config.name = name.trim();
  saveConfigs(configs);
  return { success: true, message: `配置模板已重命名为「${config.name}」` };
}

/** 新建配置模板分组 */
export function createConfigGroup(
  name: string,
  configType: 'iteration' | 'monitor' = 'iteration',
): { success: boolean; message: string; group?: Record<string, unknown> } {
  if (!name.trim()) return { success: false, message: '分组名称不能为空' };
  const groups = loadGroups();
  const group = {
    id: `group-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    name: name.trim(),
    configType,
    createdAt: new Date().toISOString(),
  };
  groups.push(group);
  saveGroups(groups);
  return { success: true, message: `已创建分组「${group.name}」`, group };
}

// ==================== 会话 ====================

/** 列出会话（脱敏：不返回密码） */
export function listSessionSummaries(kind?: SessionKind | 'all'): Record<string, unknown> {
  const data = loadSessions();
  const mask = (s: object) => {
    const copy: Record<string, unknown> = { ...s };
    delete copy.password;
    delete copy.passwordEncrypted;
    return copy;
  };
  if (kind === 'bmc') return { bmc: data.bmc.map(mask) };
  if (kind === 'ssh') return { ssh: data.ssh.map(mask) };
  return { bmc: data.bmc.map(mask), ssh: data.ssh.map(mask) };
}

// ==================== 火眼 ====================

/** 火眼用例目录 */
export async function listHuoyanCatalog(baseUrl?: string): Promise<{ definitions?: unknown[]; error?: string }> {
  try {
    return { definitions: await fetchCatalog({ baseUrl }) };
  } catch (err) {
    const e = err as HuoyanError;
    return { error: e.message || '获取火眼用例目录失败' };
  }
}

/** 火眼目标机 */
export async function listHuoyanTargets(baseUrl?: string): Promise<{ targets?: unknown[]; error?: string }> {
  try {
    return { targets: await fetchTargets({ baseUrl }) };
  } catch (err) {
    const e = err as HuoyanError;
    return { error: e.message || '获取火眼目标机列表失败' };
  }
}

/** 火眼队列（含排队项摘要） */
export async function listHuoyanQueues(baseUrl?: string): Promise<{ queues?: unknown[]; error?: string }> {
  try {
    const queues = await fetchQueues({ baseUrl });
    return {
      queues: queues.map((q) => ({
        queueId: q.queue_id,
        name: q.name,
        status: q.status,
        revision: q.revision,
        itemCount: q.items?.length ?? 0,
        runningItem: q.items?.find((i) => i.status === 'running')?.spec?.definition?.name,
        waitingItems: q.items?.filter((i) => i.status === 'queued' || i.status === 'pending').length ?? 0,
      })),
    };
  } catch (err) {
    const e = err as HuoyanError;
    return { error: e.message || '获取火眼队列列表失败' };
  }
}

// ==================== 拓扑 ====================

/** 重命名拓扑 */
export function renameTopology(topologyId: string, name: string, description?: string): {
  success: boolean;
  message: string;
} {
  if (!name.trim()) return { success: false, message: '拓扑名称不能为空' };
  const meta = topologiesStore.data.topologies.find((t) => t.id === topologyId);
  if (!meta) return { success: false, message: `拓扑不存在: ${topologyId}` };
  topologiesStore.updateMeta(topologyId, {
    name: name.trim(),
    ...(description !== undefined ? { description } : {}),
  });
  return { success: true, message: `拓扑已重命名为「${name.trim()}」` };
}

/** 删除拓扑（默认拓扑不可删） */
export function deleteTopologyById(topologyId: string): { success: boolean; message: string } {
  const ok = topologyStore.deleteTopology(topologyId);
  return ok
    ? { success: true, message: '拓扑已删除' }
    : { success: false, message: '默认拓扑不可删除，或拓扑不存在' };
}

/** 把拓扑重置为系统默认结构 */
export function resetTopologyById(topologyId: string): { success: boolean; message: string } {
  const meta = topologiesStore.data.topologies.find((t) => t.id === topologyId);
  if (!meta) return { success: false, message: `拓扑不存在: ${topologyId}` };
  topologyStore.saveTopology(topologyId, defaultTopology);
  return { success: true, message: `拓扑「${meta.name}」已重置为默认结构` };
}

/** 列出拓扑版本历史 */
export function listTopologyVersions(topologyId: string): Array<Record<string, unknown>> {
  return versionsStore.getVersions(topologyId).map((v) => ({
    id: v.id,
    label: v.label,
    notes: v.notes,
    timestamp: v.timestamp,
    isAuto: v.isAuto,
    nodeCount: v.data?.nodes?.length ?? 0,
  }));
}

/** 保存当前拓扑为一个新版本 */
export function saveTopologyVersion(topologyId: string, label: string, notes?: string): {
  success: boolean;
  message: string;
  versionId?: string;
} {
  if (!label.trim()) return { success: false, message: '版本名称不能为空' };
  const meta = topologiesStore.data.topologies.find((t) => t.id === topologyId);
  if (!meta) return { success: false, message: `拓扑不存在: ${topologyId}` };
  const data = sanitizeTopologyData(topologyStore.getTopology(topologyId));
  const versions = versionsStore.getVersions(topologyId);
  const version = {
    id: `v-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
    label: label.trim(),
    notes,
    timestamp: new Date().toISOString(),
    isAuto: false,
    data,
  };
  versions.unshift(version);
  if (versions.length > 50) versions.splice(50);
  versionsStore.saveVersions(topologyId, versions);
  return { success: true, message: `已保存版本「${version.label}」`, versionId: version.id };
}

/** 回滚拓扑到指定版本 */
export function rollbackTopologyVersion(topologyId: string, versionId: string): {
  success: boolean;
  message: string;
} {
  const version = versionsStore.getVersions(topologyId).find((v) => v.id === versionId);
  if (!version) return { success: false, message: `版本不存在: ${versionId}` };
  topologyStore.saveTopology(topologyId, sanitizeTopologyData(version.data));
  return { success: true, message: `已回滚到版本「${version.label}」` };
}
