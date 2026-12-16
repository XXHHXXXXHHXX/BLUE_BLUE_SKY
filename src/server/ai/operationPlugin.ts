/** 系统操作插件：让 AI 感知并代做蓝天系统的各项操作
 *
 * 覆盖报告管理（改名/移动/删除/目录 CRUD）、任务（断点恢复/删除/改均值范围）、
 * 用例包（删除/环境变量）、配置模板（列表/改名/删除/分组）、会话（BMC/SSH 概览）、
 * 火眼（用例目录/目标机/队列）、拓扑（重命名/删除/重置/版本保存与回滚）。
 *
 * 服务端只声明 schema 与真实执行函数；写操作统一标 requiresApproval，
 * 前端弹出确认框展示具体参数，由用户决定是否执行（bypass 模式自动放行）。
 */
import { z } from 'zod';
import type { AiPlugin } from './pluginTypes';
import { getJobDetail } from './testTools';
import {
  createReportFolder,
  createConfigGroup,
  deleteJobById,
  deleteReportById,
  deleteReportFolder,
  deleteTestConfig,
  deleteTestPackage,
  deleteTopologyById,
  listHuoyanCatalog,
  listHuoyanQueues,
  listHuoyanTargets,
  listSessionSummaries,
  listTestConfigs,
  listTopologyVersions,
  renameReportFolder,
  renameTestConfig,
  renameTopology,
  resetTopologyById,
  resumeAbortedJob,
  rollbackTopologyVersion,
  saveTopologyVersion,
  setJobCustomAvgRanges,
  setPackageEnvConfig,
  updateReportMeta,
} from './operationTools';
import { appendPipelineStage, updatePendingStage } from '../../../app/api/test/jobs/lib/jobStore';

const ITERATION_PARAM = z.object({
  id: z.string(),
  name: z.string(),
  mode: z.enum(['range', 'custom']),
  start: z.number(),
  end: z.number(),
  step: z.number(),
  values: z.array(z.string()),
});

const MONITOR_COMMAND = z.object({
  id: z.string().optional(),
  name: z.string(),
  command: z.string(),
  target: z.enum(['host', 'bmc']).optional(),
  interval: z.number().optional(),
  enabled: z.boolean().optional(),
});

const HUOYAN_CONF = z.object({
  queueId: z.string(),
  definitionId: z.string(),
  definitionName: z.string().optional(),
  arguments: z.array(z.object({ name: z.string(), value: z.any() })).optional(),
  bindings: z.array(z.object({ role: z.string(), target_name: z.string() })).optional(),
  timeoutHours: z.number().optional(),
  baseUrl: z.string().optional(),
});

export const operationPlugin: AiPlugin = {
  id: 'core.system-operation',
  name: '系统操作',
  description:
    '报告管理与目录、任务恢复/删除/改配、用例包与配置模板维护、会话查看、火眼平台查询、拓扑重命名/重置/版本',
  source: 'builtin',
  promptHint:
    '你是一个可以直接替用户操作整个蓝天系统的助手。用户不会用某个功能时，先查清现状（列表类工具），' +
    '再按用户意图一步步调用操作工具替他们完成，并在回复里说明每一步做了什么。' +
    '常见能力：' +
    '① 报告：listReports/listFolders 查看，updateReport 改名/移动，deleteReport 删除，' +
    'createReportFolder/renameReportFolder/deleteReportFolder 管理目录；' +
    '② 任务：listJobs/getJobDetail 查看，resumeTestJob 恢复中止任务，deleteTestJob 删除，' +
    'setJobAvgRanges 调整监控均值范围，appendJobStage/updateJobStage 改配未开始阶段，createTestJob/stopTestJob 创建与停止；' +
    '③ 用例包：listTestPackages 查看，deleteTestPackage 删除，setPackageEnvConfig 设置必填环境变量；' +
    '④ 配置模板：listTestConfigs 查看，renameTestConfig/deleteTestConfig 维护，createConfigGroup 建分组；' +
    '⑤ 会话：listSessions 查看已保存的 BMC/SSH 会话（不含密码）；' +
    '⑥ 火眼：huoyanCatalog/huoyanTargets/huoyanQueues 查询平台用例、目标机与共享队列；' +
    '⑦ 拓扑：listTopologies/getTopology 查看，renameTopology/deleteTopology/resetTopology 管理，' +
    'listTopologyVersions/saveTopologyVersion/rollbackTopologyVersion 管理版本历史。' +
    '所有写操作都会弹出确认框，直接调用即可，不要只在文字里追问。',
  tools: [
    // ---------- 报告 ----------
    {
      name: 'updateReport',
      description: '重命名报告、修改描述或把报告移动到指定目录。会改变系统数据，需用户确认',
      requiresApproval: true,
      inputSchema: z.object({
        reportId: z.string(),
        name: z.string().optional(),
        description: z.string().optional(),
        folderId: z.string().optional().describe('目标目录 ID，可先用 listFolders 获取'),
      }),
      execute: async (args) => {
        try {
          return updateReportMeta(String(args.reportId), {
            name: typeof args.name === 'string' ? args.name : undefined,
            description: typeof args.description === 'string' ? args.description : undefined,
            folderId: typeof args.folderId === 'string' ? args.folderId : undefined,
          });
        } catch (err) {
          return { success: false, message: err instanceof Error ? err.message : 'updateReport 失败' };
        }
      },
    },
    {
      name: 'deleteReport',
      description: '删除一份测试报告及其日志。不可恢复，需用户确认',
      requiresApproval: true,
      inputSchema: z.object({ reportId: z.string() }),
      execute: async (args) => {
        try {
          return deleteReportById(String(args.reportId));
        } catch (err) {
          return { success: false, message: err instanceof Error ? err.message : 'deleteReport 失败' };
        }
      },
    },
    {
      name: 'createReportFolder',
      description: '新建一个报告目录（可指定父目录）。会改变系统数据，需用户确认',
      requiresApproval: true,
      inputSchema: z.object({
        name: z.string(),
        parentId: z.string().optional().describe('父目录 ID，缺省建在根目录'),
      }),
      execute: async (args) => {
        try {
          return createReportFolder(
            String(args.name),
            typeof args.parentId === 'string' ? args.parentId : undefined,
          );
        } catch (err) {
          return { success: false, message: err instanceof Error ? err.message : 'createReportFolder 失败' };
        }
      },
    },
    {
      name: 'renameReportFolder',
      description: '重命名一个报告目录。会改变系统数据，需用户确认',
      requiresApproval: true,
      inputSchema: z.object({ folderId: z.string(), name: z.string() }),
      execute: async (args) => {
        try {
          return renameReportFolder(String(args.folderId), String(args.name));
        } catch (err) {
          return { success: false, message: err instanceof Error ? err.message : 'renameReportFolder 失败' };
        }
      },
    },
    {
      name: 'deleteReportFolder',
      description: '删除报告目录及其子目录，目录内的报告会被移回未分类。需用户确认',
      requiresApproval: true,
      inputSchema: z.object({ folderId: z.string() }),
      execute: async (args) => {
        try {
          return deleteReportFolder(String(args.folderId));
        } catch (err) {
          return { success: false, message: err instanceof Error ? err.message : 'deleteReportFolder 失败' };
        }
      },
    },

    // ---------- 任务 ----------
    {
      name: 'getJobFullDetail',
      description: '查看任务完整详情（含阶段配置与最近日志），用于改配或排障',
      inputSchema: z.object({
        jobId: z.string(),
        includeLogs: z.boolean().optional().describe('是否附带最近 50 条日志，默认 true'),
      }),
      execute: async (args) => {
        try {
          const detail = getJobDetail(String(args.jobId), args.includeLogs !== false);
          return detail ?? { error: `任务不存在: ${args.jobId}` };
        } catch (err) {
          return { error: err instanceof Error ? err.message : 'getJobFullDetail 失败' };
        }
      },
    },
    {
      name: 'resumeTestJob',
      description: '恢复一个已中止（aborted）的任务，从中断处继续、不重跑已完成轮次。需用户确认',
      requiresApproval: true,
      inputSchema: z.object({ jobId: z.string() }),
      execute: async (args) => {
        try {
          return resumeAbortedJob(String(args.jobId));
        } catch (err) {
          return { success: false, message: err instanceof Error ? err.message : 'resumeTestJob 失败' };
        }
      },
    },
    {
      name: 'deleteTestJob',
      description: '删除一个已结束的测试任务（运行中需先停止）。不可恢复，需用户确认',
      requiresApproval: true,
      inputSchema: z.object({ jobId: z.string() }),
      execute: async (args) => {
        try {
          return deleteJobById(String(args.jobId));
        } catch (err) {
          return { success: false, message: err instanceof Error ? err.message : 'deleteTestJob 失败' };
        }
      },
    },
    {
      name: 'setJobAvgRanges',
      description:
        '调整任务里监控命令的平均值计算范围（1-based 起止索引），用于剔除抖动数据。需用户确认',
      requiresApproval: true,
      inputSchema: z.object({
        jobId: z.string(),
        ranges: z.record(
          z.string(),
          z.object({ avgStart: z.number().optional(), avgEnd: z.number().optional() }),
        ).describe('commandId → { avgStart, avgEnd }'),
      }),
      execute: async (args) => {
        try {
          return await setJobCustomAvgRanges(
            String(args.jobId),
            (args.ranges as Record<string, { avgStart?: number; avgEnd?: number }>) || {},
          );
        } catch (err) {
          return { success: false, message: err instanceof Error ? err.message : 'setJobAvgRanges 失败' };
        }
      },
    },
    {
      name: 'updateJobStage',
      description:
        '改配流水线任务中尚未开始的阶段（名称/迭代参数/监控命令/环境变量/火眼配置）。需用户确认',
      requiresApproval: true,
      inputSchema: z.object({
        jobId: z.string(),
        stageId: z.string(),
        name: z.string().optional(),
        iterationParams: z.array(ITERATION_PARAM).optional(),
        monitorCommands: z.array(MONITOR_COMMAND).optional(),
        envVars: z.array(z.object({ key: z.string(), value: z.string() })).optional(),
        packageMode: z.enum(['local', 'huoyan']).optional(),
        packageLibraryId: z.string().optional(),
        huoyan: HUOYAN_CONF.optional(),
      }),
      execute: async (args) => {
        try {
          const patch: Record<string, unknown> = {};
          for (const key of [
            'name',
            'iterationParams',
            'monitorCommands',
            'envVars',
            'packageMode',
            'packageLibraryId',
            'huoyan',
          ]) {
            if (args[key] !== undefined) patch[key] = args[key];
          }
          return updatePendingStage(String(args.jobId), {
            stageId: String(args.stageId),
            patch: patch as never,
          });
        } catch (err) {
          return { success: false, message: err instanceof Error ? err.message : 'updateJobStage 失败' };
        }
      },
    },
    {
      name: 'appendJobStage',
      description: '给运行中的流水线任务追加一个新阶段，排在现有阶段之后执行。需用户确认',
      requiresApproval: true,
      inputSchema: z.object({
        jobId: z.string(),
        name: z.string(),
        packageMode: z.enum(['local', 'huoyan']).optional(),
        packageLibraryId: z.string().optional(),
        iterationParams: z.array(ITERATION_PARAM).optional(),
        monitorCommands: z.array(MONITOR_COMMAND).optional(),
        envVars: z.array(z.object({ key: z.string(), value: z.string() })).optional(),
        huoyan: HUOYAN_CONF.optional(),
      }),
      execute: async (args) => {
        try {
          const result = appendPipelineStage(String(args.jobId), {
            id: '',
            name: String(args.name),
            order: 0,
            remotePath: '',
            packageLibraryId: typeof args.packageLibraryId === 'string' ? args.packageLibraryId : undefined,
            iterationParams: (args.iterationParams as never) || [],
            adjustmentCommands: [],
            monitorCommands: args.monitorCommands as never,
            envVars: args.envVars as never,
            packageMode: args.packageMode as 'local' | 'huoyan' | undefined,
            huoyan: args.huoyan as never,
          });
          return result;
        } catch (err) {
          return { success: false, message: err instanceof Error ? err.message : 'appendJobStage 失败' };
        }
      },
    },

    // ---------- 用例包 ----------
    {
      name: 'deleteTestPackage',
      description: '删除用例包库中的一个用例包（内置包不可删）。不可恢复，需用户确认',
      requiresApproval: true,
      inputSchema: z.object({ id: z.string() }),
      execute: async (args) => {
        try {
          return deleteTestPackage(String(args.id));
        } catch (err) {
          return { success: false, message: err instanceof Error ? err.message : 'deleteTestPackage 失败' };
        }
      },
    },
    {
      name: 'setPackageEnvConfig',
      description: '设置用例包的必填环境变量与其默认值（内置包不支持）。需用户确认',
      requiresApproval: true,
      inputSchema: z.object({
        id: z.string(),
        requiredEnvVars: z.array(z.string()).describe('必填环境变量名列表'),
        envVarDefaults: z.record(z.string(), z.string()).optional().describe('变量名 → 默认值'),
      }),
      execute: async (args) => {
        try {
          return setPackageEnvConfig(
            String(args.id),
            Array.isArray(args.requiredEnvVars) ? (args.requiredEnvVars as string[]).map(String) : [],
            (args.envVarDefaults as Record<string, string>) || {},
          );
        } catch (err) {
          return { success: false, message: err instanceof Error ? err.message : 'setPackageEnvConfig 失败' };
        }
      },
    },

    // ---------- 配置模板 ----------
    {
      name: 'listTestConfigs',
      description: '列出已保存的配置模板与分组（可按 iteration/monitor 过滤）',
      inputSchema: z.object({
        configType: z.enum(['iteration', 'monitor']).optional(),
      }),
      execute: async (args) => {
        try {
          return listTestConfigs(args.configType as 'iteration' | 'monitor' | undefined);
        } catch (err) {
          return { error: err instanceof Error ? err.message : 'listTestConfigs 失败' };
        }
      },
    },
    {
      name: 'renameTestConfig',
      description: '重命名一个配置模板。会改变系统数据，需用户确认',
      requiresApproval: true,
      inputSchema: z.object({ id: z.string(), name: z.string() }),
      execute: async (args) => {
        try {
          return renameTestConfig(String(args.id), String(args.name));
        } catch (err) {
          return { success: false, message: err instanceof Error ? err.message : 'renameTestConfig 失败' };
        }
      },
    },
    {
      name: 'deleteTestConfig',
      description: '删除一个配置模板（不影响已创建的任务）。不可恢复，需用户确认',
      requiresApproval: true,
      inputSchema: z.object({ id: z.string() }),
      execute: async (args) => {
        try {
          return deleteTestConfig(String(args.id));
        } catch (err) {
          return { success: false, message: err instanceof Error ? err.message : 'deleteTestConfig 失败' };
        }
      },
    },
    {
      name: 'createConfigGroup',
      description: '新建一个配置模板分组。会改变系统数据，需用户确认',
      requiresApproval: true,
      inputSchema: z.object({
        name: z.string(),
        configType: z.enum(['iteration', 'monitor']).optional(),
      }),
      execute: async (args) => {
        try {
          return createConfigGroup(
            String(args.name),
            (args.configType as 'iteration' | 'monitor') || 'iteration',
          );
        } catch (err) {
          return { success: false, message: err instanceof Error ? err.message : 'createConfigGroup 失败' };
        }
      },
    },

    // ---------- 会话 ----------
    {
      name: 'listSessions',
      description: '列出已保存的 BMC / SSH 会话（含名称/地址/用户名，不含密码）',
      inputSchema: z.object({
        kind: z.enum(['bmc', 'ssh', 'all']).optional().describe('默认 all'),
      }),
      execute: async (args) => {
        try {
          const kind = (args.kind as 'bmc' | 'ssh' | 'all') || 'all';
          return listSessionSummaries(kind);
        } catch (err) {
          return { error: err instanceof Error ? err.message : 'listSessions 失败' };
        }
      },
    },

    // ---------- 火眼 ----------
    {
      name: 'huoyanCatalog',
      description: '查询火眼平台的用例/套件目录（含参数 schema 与角色），用于编排火眼任务',
      inputSchema: z.object({
        baseUrl: z.string().optional().describe('火眼平台地址，缺省用系统默认'),
      }),
      execute: async (args) => {
        try {
          return await listHuoyanCatalog(typeof args.baseUrl === 'string' ? args.baseUrl : undefined);
        } catch (err) {
          return { error: err instanceof Error ? err.message : 'huoyanCatalog 失败' };
        }
      },
    },
    {
      name: 'huoyanTargets',
      description: '查询火眼平台的可用目标机列表',
      inputSchema: z.object({ baseUrl: z.string().optional() }),
      execute: async (args) => {
        try {
          return await listHuoyanTargets(typeof args.baseUrl === 'string' ? args.baseUrl : undefined);
        } catch (err) {
          return { error: err instanceof Error ? err.message : 'huoyanTargets 失败' };
        }
      },
    },
    {
      name: 'huoyanQueues',
      description: '查询火眼平台的共享队列（状态、排队项数、正在运行的用例）',
      inputSchema: z.object({ baseUrl: z.string().optional() }),
      execute: async (args) => {
        try {
          return await listHuoyanQueues(typeof args.baseUrl === 'string' ? args.baseUrl : undefined);
        } catch (err) {
          return { error: err instanceof Error ? err.message : 'huoyanQueues 失败' };
        }
      },
    },

    // ---------- 拓扑 ----------
    {
      name: 'renameTopology',
      description: '重命名拓扑或修改其描述。会改变系统数据，需用户确认',
      requiresApproval: true,
      inputSchema: z.object({
        topologyId: z.string(),
        name: z.string(),
        description: z.string().optional(),
      }),
      execute: async (args) => {
        try {
          return renameTopology(
            String(args.topologyId),
            String(args.name),
            typeof args.description === 'string' ? args.description : undefined,
          );
        } catch (err) {
          return { success: false, message: err instanceof Error ? err.message : 'renameTopology 失败' };
        }
      },
    },
    {
      name: 'deleteTopology',
      description: '删除一个拓扑及其版本历史（默认拓扑不可删）。不可恢复，需用户确认',
      requiresApproval: true,
      inputSchema: z.object({ topologyId: z.string() }),
      execute: async (args) => {
        try {
          return deleteTopologyById(String(args.topologyId));
        } catch (err) {
          return { success: false, message: err instanceof Error ? err.message : 'deleteTopology 失败' };
        }
      },
    },
    {
      name: 'resetTopology',
      description: '把拓扑重置为系统默认结构（会覆盖当前节点与连线）。需用户确认',
      requiresApproval: true,
      inputSchema: z.object({ topologyId: z.string() }),
      execute: async (args) => {
        try {
          return resetTopologyById(String(args.topologyId));
        } catch (err) {
          return { success: false, message: err instanceof Error ? err.message : 'resetTopology 失败' };
        }
      },
    },
    {
      name: 'listTopologyVersions',
      description: '列出指定拓扑保存过的版本历史（版本 ID、名称、时间、节点数）',
      inputSchema: z.object({ topologyId: z.string() }),
      execute: async (args) => {
        try {
          return listTopologyVersions(String(args.topologyId));
        } catch (err) {
          return { error: err instanceof Error ? err.message : 'listTopologyVersions 失败' };
        }
      },
    },
    {
      name: 'saveTopologyVersion',
      description: '把拓扑当前状态保存为一个版本（快照），便于后续回滚。需用户确认',
      requiresApproval: true,
      inputSchema: z.object({
        topologyId: z.string(),
        label: z.string().describe('版本名称'),
        notes: z.string().optional(),
      }),
      execute: async (args) => {
        try {
          return saveTopologyVersion(
            String(args.topologyId),
            String(args.label),
            typeof args.notes === 'string' ? args.notes : undefined,
          );
        } catch (err) {
          return { success: false, message: err instanceof Error ? err.message : 'saveTopologyVersion 失败' };
        }
      },
    },
    {
      name: 'rollbackTopologyVersion',
      description: '把拓扑回滚到指定历史版本（会覆盖当前结构）。需用户确认',
      requiresApproval: true,
      inputSchema: z.object({ topologyId: z.string(), versionId: z.string() }),
      execute: async (args) => {
        try {
          return rollbackTopologyVersion(String(args.topologyId), String(args.versionId));
        } catch (err) {
          return { success: false, message: err instanceof Error ? err.message : 'rollbackTopologyVersion 失败' };
        }
      },
    },
  ],
};
