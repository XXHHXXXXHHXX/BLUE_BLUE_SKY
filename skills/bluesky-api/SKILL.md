---
name: bluesky-api
description: "蓝天系统后端 REST API 速查与调用指南。当用户要操作蓝天系统后端——创建/修改/删除报告与目录、创建/中止/续跑测试任务、增删改配置模板（迭代参数/监控命令/环境变量）与分组、用例包与流水线模板、拓扑与版本、会话、火眼用例目录/队列/目标机——用 callApi 调用本 API 完成。触发词：创建监控模板、改配置、建任务、删报告、跑测试、查火眼、拓扑版本、用例包、配置分组、API、openapi。"
---

# 蓝天系统 API 调用指南

你可以用工具 **`callApi`** 直接调用蓝天系统自己的 REST 后端来操控系统。
不再依赖硬编码的「系统操作」工具——任何后端能力都通过这里完成。

## 一、怎么调用（callApi）

```
callApi({
  method: "POST",                 // GET / POST / PATCH / PUT / DELETE
  path: "/api/test/configs",      // 相对路径，自动拼到本服务地址，无需写 host
  query: { id: "..." },           // 可选，URL 查询参数
  body: { ... }                   // 可选，JSON 请求体
})
```

- 自动带 `x-client-id`（归属隔离）。
- 返回 `{ status, data }`（成功）或 `{ error, status, detail }`（失败）。**看 `data.success` 与 `data.message` 判断业务是否成功**。
- 不知道字段时先 `GET` 列表/详情看真实结构，再构造写请求。

## 二、接口全表（按域）

> 完整字段级规范见同目录 `openapi.json`（可 `readSkill file=openapi.json`）。下列是高频操作速查。

### 配置模板（迭代参数 / 监控命令 / 环境变量）——`/api/test/configs`
- `GET /api/test/configs?configType=iteration|monitor` → `{configs, groups}`
- `POST /api/test/configs` 新建模板：
  ```json
  { "name":"模板名", "configType":"monitor", "description":"",
    "iterationParams":[], "adjustmentCommands":[], "monitorCommands":[], "envVars":[], "groupId":null }
  ```
  （`configType` 为 `monitor` 时放 `monitorCommands`；为 `iteration` 时放 `iterationParams`+`adjustmentCommands`）
  > `iterationParams: {id,name,mode:'range'|'custom',start,end,step,values:string[]}`
  > `monitorCommands: {id,name,command,target:'host'|'bmc',interval,enabled, ...}`
  > `adjustmentCommands: {id,name,target,command,parameterName,sessionId?,bmcConfig?}`
- `POST /api/test/configs` 建分组：`{ "action":"createGroup", "name":"组名", "configType":"monitor" }`
- `PATCH /api/test/configs` 改名：`{ "id":"模板id","name":"新名" }` / 分组改名 `{groupId,groupName}` / 批量 `{ids:[],groupId}`
- `DELETE /api/test/configs?id=模板id` 或 `?groupId=组id`

### 测试任务——`/api/test/jobs`
- `GET /api/test/jobs?summary=true&limit=20&category=test|optimize&keyword=&host=` → `{jobs,total}`
- `GET /api/test/jobs/{id}` 详情（`includeLogs/includeDataPoints/includeResults/includeConfig` 可裁剪）
- `POST /api/test/jobs` 建任务：`{ name, clientId?, config: JobConfig, scheduledStartAt? }`
  > 普通任务 `config` 需 `host`、`iterationParams`，可选 `adjustmentCommands/monitorCommands/envVars/packageLibraryId/packageArchivePath`
- `POST /api/test/jobs/{id}/abort` 中止 / `POST /api/test/jobs/{id}/resume` 续跑
- `PATCH /api/test/jobs/{id}` 自定义均值 `{customAvgRanges:{列:{avgStart,avgEnd}}}`
- `GET /api/test/jobs/{id}/stages` 阶段可编辑性；`PATCH .../stages` 改阶段 `{stageId,patch}`；`POST .../stages` 追加阶段
- `GET /api/test/jobs/{id}/monitor-data?iteration=&commandId=&offset=&limit=` 采样点

### 报告与目录——`/api/test/reports`、`/api/test/report-folders`
- `GET /api/test/reports?id=` 单条 / `?folderId=&keyword=&limit=&offset=&summary=true` 列表
- `POST /api/test/reports` 保存：`{name,results:[],description?,folderId?,config?,environment?,jobId?}`
- `PATCH /api/test/reports` 改名/移动/均值：`{id,name?,description?,folderId?,customAvgRanges?}`
- `DELETE /api/test/reports?id=`
- `POST /api/test/reports/merge` `{report1Id,report2Id}`；`POST /api/test/reports/import` `{action:'scan'|'import',sourcePath,reportData?}`
- 目录：`GET/POST/PATCH/DELETE /api/test/report-folders`（POST `{parentId?,name}`，PATCH `{id,name}`，DELETE `?id=`）

### 用例包——`/api/test/packages`、包内文件 `/api/test/packages/files`
- `GET /api/test/packages` 列表；`GET /api/test/packages/files?id=&file=` 浏览内文件
- `PATCH /api/test/packages` 改环境变量 `{id,envConfig:{requiredEnvVars,envVarDefaults}}` / 改名 / 分组
- `POST /api/test/packages/files` 写文件 `{id,path,content}`；`DELETE ...?id=&file=`；`PATCH` 移动 `{id,from,to}`
- 上传新包：`POST /api/test/packages`（multipart，callApi 不便，通常用前端）

### 流水线模板——`/api/test/pipeline-templates`
- `GET` 列表；`POST {name,stages:[]}`；`PATCH` 改名/分组；`DELETE?id=`

### 拓扑与版本——`/api/topologies`、`/api/topology`
- `GET /api/topologies` 列表；`POST {name,description?,copyFromId?}` 新建；`GET/POST/PATCH/DELETE /api/topologies/{id}`
- `POST /api/topologies/{id}/switch` 切换；`POST .../reset` 重置；`GET/POST/DELETE .../bmc` 拓扑级 BMC 配置
- 版本（指定拓扑）：`GET /api/topologies/{id}/versions?summary=true`；`POST {data,label,notes?}` 存版本；
  `PATCH/DELETE /api/topologies/{id}/versions/{versionId}` 改元数据/删单版本；`DELETE .../versions` 清空；
  `POST .../versions/{versionId}/rollback` 回滚；`POST .../versions/auto {data}` 自动存（无改动返回 unchanged）
- 当前拓扑（单数，操作"正在用的那个"）：`GET/POST /api/topology`、`POST /api/topology/reset`、
  `GET/POST/DELETE /api/topology/versions`、`PATCH/DELETE /api/topology/versions/{id}`、`POST .../rollback`

### 会话 / 火眼 / 监控 / BMC
- `GET /api/test/sessions?kind=bmc|ssh|all`；`POST {kind,session}`；`DELETE?kind=&id=`
- `POST /api/test/ssh-connect {host,username,password,port?}` 测连
- 火眼：`GET /api/test/huoyan/catalog|targets|queues?baseUrl=`；`GET /api/test/huoyan/runs/{runId}?baseUrl=`
- `GET /api/monitor/state`；`POST /api/monitor/state {isPolling?,pollInterval?}`
- `GET /api/bmc/sensors?topologyId=`；`POST /api/bmc/test {config}`；`POST /api/control/execute {config,shell,value?}`
- `POST /api/data/poll {topologyId?|bmcConfig?}` 拉 BMC 数据更新拓扑

### 串口解析模板——`/api/test/serial-templates`
- `GET`；`POST {kind:'code'|'dsl',code?|dsl?,name?}`（`action:'test'` 试解析）；`PUT {id,...}`；`DELETE?id=`

## 三、典型任务配方

**「一句话建一个监控命令配置模板」**
```
1. 需要时先 GET /api/test/configs?configType=monitor 看现有模板结构与分组
2. POST /api/test/configs
   body: { name:"<模板名>", configType:"monitor",
           iterationParams:[], // 监控模板通常空
           monitorCommands:[{ id:"m1", name:"LOADAVG", command:"cat /proc/loadavg",
                              target:"host", interval:5, enabled:true }],
           adjustmentCommands:[], envVars:[], groupId:null }
3. 返回 data.config.id → 告诉用户已创建
```

**「把这个模板挂到新任务跑」**：`POST /api/test/jobs`，config 里填 host + 从模板取 iterationParams/monitorCommands。

**「改报告的名字/移到某目录」**：`PATCH /api/test/reports {id,name?,folderId?}`。

**「回滚拓扑到某版本」**：`GET /api/topologies/{id}/versions` 找 versionId → `POST .../versions/{versionId}/rollback`。

## 四、注意
- 写操作（POST/PATCH/DELETE）会改变系统状态；bypass 关闭时请先说明要做什么再调。
- 字段不确定就先 GET 观察真实返回，不要凭空猜字段名。
- 返回 `data.success===false` 时把 `data.message` 如实告诉用户，不要谎报成功。
