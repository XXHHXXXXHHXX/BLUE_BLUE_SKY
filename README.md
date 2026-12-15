# 蓝天系统 (Blue Sky) — 服务器功耗域监控与优化平台

蓝天系统是一个基于 Web 的**服务器功耗拓扑监控与优化平台**。它以可视化拓扑图的方式，实时展示从交流电源（AC）到 PSU、VR，再到 CPU、内存、IO 等硬件模块的完整功耗分布链路，帮助运维和硬件工程师快速定位功耗异常、分析转换效率。

## 功能概览

- **拓扑监控**：以节点-连线图实时展示服务器功耗分配链路（AC → PSU → VR → CPU/Memory/IO/Disk 等）
- **功耗损耗追踪**：每条连线展示上下游功耗损耗与转换效率
- **CPU 功耗域详情**：查看 CPU 内部各功耗域（CORE_DVFS、DDRIO、UNCORE 等）的详细指标
- **拓扑设计模式**：通过拖拽方式自定义硬件拓扑结构
- **实时轮询**：可配置刷新间隔的实时数据更新
- **温度监控**：带颜色告警的温度追踪
- **🆕 BMC 直连（纯前端）**：在拓扑设计界面配置 BMC IP/账号/密码，各模块直接通过 Redfish API 从浏览器请求真实硬件数据

## 技术栈

| 类别 | 技术 |
|------|------|
| 前端框架 | React 19 + TypeScript |
| 构建工具 | Vite 7 |
| UI 组件库 | Ant Design 6 |
| 拓扑可视化 | React Flow (@xyflow/react) |
| 图表 | ECharts |
| 状态管理 | Zustand |
| 路由 | React Router 7 |

## 快速开始

### 环境要求

- [Node.js](https://nodejs.org/) >= 16（推荐 18+）
- npm（随 Node.js 一起安装）

### 安装与运行

```bash
# 1. 克隆仓库
git clone <仓库地址>
cd blue_sky

# 2. 安装依赖
npm install

# 3. 启动开发服务器
npm run dev
```

启动成功后，在浏览器中打开 `http://localhost:5173` 即可访问。

### 其他命令

```bash
npm run build     # 构建生产环境产物（输出到 dist/ 目录）
npm run preview   # 本地预览生产构建
npm run lint      # 运行 ESLint 代码检查
```

## 项目结构

```
src/
├── main.tsx                        # 应用入口
├── App.tsx                         # 路由配置
├── components/
│   ├── layout/
│   │   └── AppLayout.tsx           # 主布局（侧边栏 + 顶栏 + 轮询控制）
│   ├── topology/                   # 拓扑监控核心组件
│   │   ├── TopologyCanvas.tsx      # 拓扑图画布（React Flow）
│   │   ├── Toolbar.tsx             # 工具栏（复制/粘贴/删除/重置）
│   │   ├── nodes/                  # 各类硬件节点组件
│   │   │   ├── ACNode.tsx          #   交流电源节点
│   │   │   ├── ChassisNode.tsx     #   机箱节点
│   │   │   ├── CPUNode.tsx         #   CPU 节点
│   │   │   ├── MemoryNode.tsx      #   内存节点
│   │   │   ├── IONode.tsx          #   IO 节点
│   │   │   └── ...                 #   其他硬件节点
│   │   └── edges/
│   │       └── PowerEdge.tsx       # 自定义连线（显示功耗损耗数据）
│   ├── design/                     # 拓扑设计模式
│   │   ├── DesignCanvas.tsx        # 设计画布
│   │   ├── DesignToolbar.tsx       # 设计工具栏
│   │   ├── BMCConfigPanel.tsx      # BMC 连接配置面板
│   │   ├── NodeEditPanel.tsx       # 节点编辑面板
│   │   ├── ModulePalette.tsx       # 模块面板（可拖拽）
│   │   └── IconPicker.tsx          # 图标选择器
│   ├── panels/
│   │   ├── NodeDetailPanel.tsx     # 节点详情侧边栏
│   │   └── CPUPowerDomain.tsx      # CPU 功耗域详情弹窗
│   └── reserved/                   # 预留功能（骨架组件）
│       ├── TestSuitePanel.tsx      #   测试套件
│       └── OptimizationPanel.tsx   #   自动优化
├── stores/
│   ├── topologyStore.ts            # 拓扑状态（节点/连线的增删改查、复制粘贴）
│   └── monitorStore.ts            # 监控状态（轮询控制、数据刷新）
├── services/
│   ├── bmcApi.ts                   # BMC API 接口封装（支持 Mock 和直连）
│   └── mockData.ts                 # Mock 数据生成（带随机波动）
├── hooks/
│   └── useBMCData.ts               # BMC 数据获取 Hook（纯前端直连）
├── types/
│   ├── topology.ts                 # 拓扑相关类型定义
│   ├── power.ts                    # 功耗/PVT 数据类型
│   └── bmc.ts                      # BMC API 响应类型
├── utils/
│   └── formatters.ts               # 数值格式化与颜色映射工具
└── styles/
    └── global.css                  # 全局样式
```

## 页面路由

| 路径 | 页面 | 说明 |
|------|------|------|
| `/` | 拓扑监控 | 默认首页，实时展示功耗拓扑图 |
| `/design` | 拓扑设计 | 拖拽式自定义拓扑结构 |
| `/test` | 用例测试 | 测试包管理与流水线执行 |
| `/optimize` | 自动寻优 | 贝叶斯寻优 |
| `/analysis` | 数据分析 | 报告管理与趋势分析 |

## 数据流说明

### 模式一：Mock 数据（默认）
```
UI 组件  →  Zustand Store  →  Mock 数据
```

### 模式二：BMC 直连（纯前端）
```
UI 组件  →  Zustand Store  →  浏览器 fetch  →  BMC Redfish API
```

系统默认使用 **Mock 数据**运行，无需连接真实硬件即可体验全部功能。

### 使用 BMC 直连功能

1. **进入拓扑设计模式**：点击左侧菜单「拓扑设计」
2. **配置 BMC 连接**：点击工具栏的「BMC 配置」按钮
   - 输入 BMC IP 地址、用户名、密码
   - 选择协议（HTTP/HTTPS）和端口
   - 点击「测试连接」验证配置
   - 保存配置
3. **配置模块 API 路径**：双击节点打开编辑面板
   - 在「API 配置」标签页中，输入 Redfish API 路径
   - 可使用推荐的示例路径（点击标签自动填充）
   - 保存 API 配置
4. **返回监控界面**：系统会自动使用配置的 BMC 凭据轮询获取真实硬件数据

**注意事项**：
- 所有 BMC 配置仅保存在浏览器本地（localStorage），不会上传到任何服务器
- 由于浏览器安全限制（CORS），需要确保 BMC 已启用跨域支持，或通过代理服务器访问
- 支持的 Redfish API 版本：1.0+

## 常见问题

**Q: 启动后页面空白？**
确认 Node.js 版本 >= 16，并且 `npm install` 已成功完成。

**Q: 如何接入真实数据？**
有两种方式：
1. **BMC 直连（推荐）**：在拓扑设计界面的工具栏中点击「BMC 配置」，配置 BMC IP、账号、密码即可
2. **后端代理**：如需自定义后端接口，可修改 `src/services/bmcApi.ts` 实现自己的 API 调用逻辑

**Q: BMC 连接测试失败？**
- 确认 BMC IP、用户名、密码正确
- 确认 BMC 已启用 Redfish 服务
- 检查浏览器控制台是否有 CORS 错误，如有需要配置 BMC 的 CORS 策略或使用代理

**Q: 如何添加新的硬件节点类型？**
在 `src/components/topology/nodes/` 下创建新的节点组件，然后在 `TopologyCanvas.tsx` 中注册该节点类型。

---

## 自定义开发教程

### 一、前端自定义修改

#### 1. 添加新的硬件节点类型

**步骤 1：创建节点组件**
```typescript
// src/components/topology/nodes/CustomNode.tsx
import React from 'react';
import { type NodeProps } from '@xyflow/react';
import { HardwareNode } from './BaseNode';
import type { NodeData } from '../../../types/topology';

interface CustomNodeData extends NodeData {
  customField?: string;
}

const CustomNode: React.FC<NodeProps<CustomNodeData>> = ({ data }) => {
  return (
    <HardwareNode
      icon="🔌"
      title={data.displayAlias || '自定义节点'}
      type="custom"
    >
      {/* 自定义展示内容 */}
      <div>自定义数据: {data.customField}</div>
    </HardwareNode>
  );
};

export default CustomNode;
```

**步骤 2：注册节点类型**
```typescript
// src/components/topology/nodes/index.ts
import CustomNode from './CustomNode';

export const nodeTypes: NodeTypes = {
  // ... 其他节点
  custom: withScalable(CustomNode),
};
```

**步骤 3：添加到设计面板**
```typescript
// src/components/design/ModulePalette.tsx
const modules = [
  // ... 其他模块
  { type: 'custom', icon: '🔌', label: '自定义模块' },
];
```

#### 2. 修改节点数据流

**数据流架构：**
```
BMC API → bmcApi.ts → topologyStore.ts → React 组件
```

**修改数据解析逻辑：**
```typescript
// src/services/bmcApi.ts
export async function fetchCustomData(nodeId: string, apiPath: string) {
  const config = getBMCConfig();
  const response = await fetch(`${config.baseUrl}${apiPath}`, {
    headers: {
      'Authorization': `Basic ${btoa(`${config.username}:${config.password}`)}`,
    },
  });
  
  const data = await response.json();
  
  // 自定义数据转换逻辑
  return {
    voltage: data.Voltage?.Reading || 0,
    current: data.Current?.Reading || 0,
    power: data.Power?.Reading || 0,
    // 添加自定义字段
    customMetric: parseCustomMetric(data),
  };
}

function parseCustomMetric(data: any): number {
  // 自定义解析逻辑
  return data.CustomField?.Value || 0;
}
```

**在 Store 中使用：**
```typescript
// src/stores/topologyStore.ts
updateNodeData: async (nodeId: string, apiPath: string) => {
  const data = await fetchCustomData(nodeId, apiPath);
  set((state) => ({
    nodes: state.nodes.map((n) =>
      n.id === nodeId ? { ...n, data: { ...n.data, ...data } } : n
    ),
  }));
},
```

#### 3. 自定义节点渲染样式

**修改全局样式：**
```css
/* src/styles/global.css */

/* 自定义节点样式 */
.hardware-node.custom-node {
  border-color: #ff6b6b;
  background: linear-gradient(135deg, #ffe0e0 0%, #fff 100%);
}

/* 自定义 Handle 样式 */
.react-flow__handle.custom-handle {
  width: 12px;
  height: 12px;
  background: #ff6b6b;
  border: 2px solid #fff;
}
```

**动态样式（根据数据状态）：**
```typescript
// 在节点组件中
const getNodeClassName = (data: NodeData) => {
  const classes = ['hardware-node', 'custom-node'];
  if (data.temperature > 80) classes.push('warning-temp');
  if (data.efficiency < 0.85) classes.push('warning-efficiency');
  return classes.join(' ');
};
```

#### 4. 添加自定义图表组件

**使用 ECharts：**
```typescript
// src/components/panels/CustomChart.tsx
import React from 'react';
import ReactECharts from 'echarts-for-react';

const CustomChart: React.FC<{ data: any[] }> = ({ data }) => {
  const option = {
    xAxis: { type: 'category', data: data.map(d => d.time) },
    yAxis: { type: 'value' },
    series: [{
      data: data.map(d => d.value),
      type: 'line',
      smooth: true,
    }],
  };
  
  return <ReactECharts option={option} style={{ height: 300 }} />;
};

export default CustomChart;
```

### 二、后端自定义修改

本项目采用纯前端架构，数据直接来源于：
1. **Mock 数据**（本地生成）
2. **BMC Redfish API**（浏览器直接请求）

如需添加后端服务，可参考以下方案：

#### 方案 1：添加代理服务器（解决 CORS）

**Express 代理示例：**
```javascript
// backend/proxy.js
const express = require('express');
const { createProxyMiddleware } = require('http-proxy-middleware');

const app = express();

// 代理 BMC 请求
app.use('/api/bmc', createProxyMiddleware({
  target: process.env.BMC_URL,
  changeOrigin: true,
  pathRewrite: { '^/api/bmc': '' },
  onProxyReq: (proxyReq, req) => {
    // 添加认证头
    const auth = Buffer.from(`${process.env.BMC_USER}:${process.env.BMC_PASS}`).toString('base64');
    proxyReq.setHeader('Authorization', `Basic ${auth}`);
  },
}));

// 自定义 API 端点
app.get('/api/custom/metrics', async (req, res) => {
  // 自定义数据聚合逻辑
  const metrics = await aggregateMetrics();
  res.json(metrics);
});

app.listen(3001);
```

**前端配置代理：**
```typescript
// vite.config.ts
export default defineConfig({
  server: {
    proxy: {
      '/api': {
        target: 'http://localhost:3001',
        changeOrigin: true,
      },
    },
  },
});
```

#### 方案 2：数据持久化后端

**示例：拓扑数据保存到数据库**
```javascript
// backend/server.js
const express = require('express');
const mongoose = require('mongoose');

const app = express();
app.use(express.json());

// MongoDB 模型
const TopologySchema = new mongoose.Schema({
  id: String,
  name: String,
  nodes: Array,
  edges: Array,
  createdAt: { type: Date, default: Date.now },
});
const Topology = mongoose.model('Topology', TopologySchema);

// API 端点
app.get('/api/topology/:id', async (req, res) => {
  const topology = await Topology.findOne({ id: req.params.id });
  res.json(topology);
});

app.post('/api/topology', async (req, res) => {
  const { id, name, nodes, edges } = req.body;
  await Topology.findOneAndUpdate(
    { id },
    { id, name, nodes, edges },
    { upsert: true }
  );
  res.json({ success: true });
});
```

### 三、关键文件参考

| 功能 | 文件路径 |
|------|----------|
| 节点组件模板 | `src/components/topology/nodes/VRNode.tsx` |
| 数据类型定义 | `src/types/topology.ts` |
| BMC API 封装 | `src/services/bmcApi.ts` |
| 状态管理 | `src/stores/topologyStore.ts` |
| 全局样式 | `src/styles/global.css` |
| 颜色/格式工具 | `src/utils/formatters.ts` |

### 四、调试技巧

**1. 查看 React Flow 状态：**
```typescript
// 在浏览器控制台
const store = JSON.parse(localStorage.getItem('blue_sky_topology'));
console.log(store.nodes, store.edges);
```

**2. 模拟 BMC 响应：**
```typescript
// src/services/mockData.ts
export const mockCustomResponse = {
  Voltage: { Reading: 12.0, Units: 'V' },
  Current: { Reading: 5.5, Units: 'A' },
  // 添加自定义字段
};
```

**3. 热重载开发：**
```bash
# 修改代码后自动刷新
npm run dev
```

---

**更多问题？**
请提交 Issue 或查看项目 Wiki。
