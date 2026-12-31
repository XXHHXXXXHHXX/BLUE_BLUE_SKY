# 方法论总库与建模

> 来源：原书 Ch2.5（方法论）、Ch2.6–2.7（建模与容量规划）。
> 用途：不知道从哪开始时，先读 §方法论分类与选用顺序。

## 2. 方法论总库（Ch2.5）——核心资产

### 2.0 方法论分类与选用顺序

| 编号 | 方法论 | 类型 | 一句话 |
|---|---|---|---|
| 2.5.1 | Streetlight 反方法 | 观察 | 只照有光的地方（只会 top） |
| 2.5.2 | Random change 反方法 | 实验 | 乱改参数直到变好 |
| 2.5.3 | Blame-someone-else 反方法 | 假设 | 甩锅给别的团队 |
| 2.5.4 | Ad hoc checklist | 观察+实验 | 临时检查清单，易过期 |
| 2.5.5 | **Problem statement** | 信息收集 | **新问题第一步** |
| 2.5.6 | Scientific method | 观察 | 问题→假设→预测→实验→分析 |
| 2.5.7 | Diagnosis cycle | 生命周期 | 假设→插桩→数据→新假设 |
| 2.5.8 | Tools method | 观察 | 遍历工具→指标→解释 |
| 2.5.9 | **USE method** | 观察 | 每个资源查 U/S/E |
| 2.5.10 | **RED method** | 观察 | 每个服务查 rate/errors/duration |
| 2.5.11 | **Workload characterization** | 观察+容量 | who/why/what/how |
| 2.5.12 | **Drill-down analysis** | 观察 | 监控→识别→分析（+5 Whys） |
| 2.5.13 | **Latency analysis** | 观察 | 延迟二分拆解 |
| 2.5.14 | Method R | 观察 | 基于 trace event 的响应时间法 |
| 2.5.15 | Event tracing | 观察 | 逐事件检查 input/times/result |
| 2.5.16 | Baseline statistics | 观察 | 正常态基线快照 |
| 2.5.17 | Static performance tuning | 观察+容量 | 静态配置审查 |
| 2.5.18 | Cache tuning | 观察+调优 | 6 步缓存调优 |
| 2.5.19 | Micro-benchmarking | 实验 | 人造简化负载 |
| 2.5.20 | **Performance mantras** | 调优 | 7 条行动优先级 |
| 2.6.5 | Queueing theory | 统计+容量 | 排队模型 |
| 2.7 | Capacity planning | 容量+调优 | 资源极限/因子分析 |
| 2.8.1 | Quantifying gains | 统计 | 量化收益 |
| 2.9 | Performance monitoring | 观察+容量 | 时间序列 |

**推荐起手顺序**：
```
新问题：Problem statement → Linux 60s → USE → (RED) → 按线索选专用方法论
无明确线索：USE → Workload characterization → Drill-down → Latency analysis
应用问题：Thread state analysis → CPU profiling → Off-CPU → Syscall analysis
基准测试：Active benchmarking → USE → CPU profiling → Sanity check → Ramping load
```

---

### 2.1 Problem Statement（Ch2.5.5）★第一步

六问（逐字照问）：
1. 你凭什么认为有性能问题？
2. 这个系统**曾经**好过吗？
3. 最近**改了什么**？软件？硬件？负载？
4. 问题能否用**延迟或运行时间**表达？
5. 是影响所有人/所有应用，还是只有你？
6. 环境是什么？软件/硬件/版本/配置？

规则：仅靠这六问就能电话解决大量问题，无需登录服务器。

---

### 2.2 Scientific Method（Ch2.5.6）

```
Question → Hypothesis → Prediction → Test → Analysis
```
- Test 可以是观察型或实验型。
- **一次只改一个因素**；实验失败要**回滚**再提新假设。
- 负向实验（故意让性能变差来学习）也是合法手段（例：逐步减小 record size 观察变差）。
- 观察型示例：怀疑 noisy neighbor 抢磁盘 → 测查询期间文件系统延迟占比 → 若 <5% 则排除磁盘。
- 实验型示例：怀疑跨机房 → 迁移主机 → 复测。

### 2.3 Diagnosis Cycle（Ch2.5.7）

```
hypothesis → instrumentation → data → hypothesis
```
强调**快速**从假设到数据，尽早淘汰错误理论（同医生分步化验）。

### 2.4 Tools Method（Ch2.5.8）

```
1. 列出可用工具（必要时安装/购买）
2. 列出每个工具的有用指标
3. 列出每个指标的可能解释
```
- 优点：上手快，产出 prescriptive checklist。
- 缺点：**只覆盖已有工具能看到的**（与 streetlight 同类盲区），且工具多时耗时。
- 规则：工具法不能替代 USE（USE 按资源迭代，工具法按工具迭代）。

---

### 2.5 USE Method（Ch2.5.9）★★★

**一句话：For every resource, check utilization, saturation, and errors.**

#### 2.5.1 定义
| 项 | 定义 |
|---|---|
| Resource | 物理功能组件（CPU、总线…）；语义合理的软件资源也可 |
| Utilization | 给定时间区间内资源忙于服务工作的百分比；忙时仍可能接单，接不了的程度由 saturation 表示 |
| Saturation | 资源有额外工作无法处理的程度（通常排队）；又称 pressure |
| Errors | 错误事件计数 |

#### 2.5.2 执行顺序（重要）
```
1. Errors（最快解释、最客观，可先排除）
2. Saturation（任何非零都可能是问题）
3. Utilization（最后看；100% 才通常意味着瓶颈）
```
流程图逻辑：先 error 非零？→ 再 saturation 非零？→ 再 utilization 接近 100%？→ 都正常则该资源可能不是瓶颈（过程排除法）。

#### 2.5.3 资源清单模板
```
CPU: sockets / cores / HW threads
Main memory: DRAM
Network interfaces: Ethernet / InfiniBand
Storage devices: disks / adapters
Accelerators: GPU / TPU / FPGA
Controllers: storage / network
Interconnects: CPU / memory / I/O
```
- 组件可能属于多种资源类型：存储设备同时是 I/O 资源和容量资源。
- **硬件缓存不要放进 USE**（缓存在高利用率时改善性能，不是瓶颈）；用其他方法论。
- 不确定是否包含某资源 → **包含它**，再看指标是否可用。

#### 2.5.4 指标表达规范
- Utilization：区间百分比（"一个 CPU 90%"）
- Saturation：等待队列长度（"CPU 平均 run-queue 4"）
- Errors：错误计数（"该盘 50 个错误"）

#### 2.5.5 解释规则
| 指标 | 判定 |
|---|---|
| Utilization | 100% 通常=瓶颈（用 S 和影响确认）；**>60% 可能已是问题**（5 分钟均值掩盖短时 100%；磁盘不可中断，排队延迟随 U 上升） |
| Saturation | **任何非零都算问题**（队列长度或排队时间） |
| Errors | 非零且随性能恶化增长 → 调查 |

**关键洞察（收费站类比）**：全天平均 40% 利用率无法告诉你高峰期是否排过队。短时 100% 足以造成饱和。→ 监控间隔必须足够细（秒级），并同时看 saturation。

#### 2.5.6 高级组合（难以测量，需 PMC/动态追踪）
| 资源 | 类型 | 指标 |
|---|---|---|
| CPU | Errors | MCE、CPU cache ECC 错误 |
| Memory | Errors | malloc 失败（Linux overcommit 下罕见） |
| Network | Saturation | overruns 等 |
| Storage controller | Utilization | 当前 IOPS/吞吐 vs 控制器上限 |
| CPU interconnect | Utilization | 每端口吞吐/最大带宽（PMC） |
| Memory interconnect | Saturation | memory stall cycles、高 CPI（PMC） |
| I/O interconnect | Utilization | 总线吞吐/最大带宽（Intel uncore 事件） |

#### 2.5.7 软件资源扩展
| 软件资源 | Utilization | Saturation | Errors |
|---|---|---|---|
| Mutex lock | 持锁时间 | 排队等锁线程数 | 递归锁等错误 |
| Thread pool | 忙线程占比 | 等待请求队列长度 | 拒绝/失败请求 |
| Process/thread 容量 | 已用/上限 | 等待分配被阻塞 | `cannot fork` |
| File descriptor 容量 | 已用/上限 | 等待 fd 阻塞线程 | `Too many open files` |

#### 2.5.8 资源控制（云/容器）扩展
cgroups 限制的 memory/CPU/磁盘 I/O/网络 I/O **各自当作一个资源做 USE**。
例：memory capacity utilization = 租户用量 / 租户 cap；saturation = 因 limit 触发的分配失败或换页（即使宿主机内存充足）。

#### 2.5.9 微服务上的 USE（Netflix 实例）
- Utilization：整个实例集群的平均 CPU 利用率
- Saturation：p99 延迟 − 平均延迟（假设 p99 由饱和驱动）
- Errors：请求错误数

---

### 2.6 RED Method（Ch2.5.10）★服务视角

**For every service, check request rate, errors, and duration.**

| 指标 | 定义 |
|---|---|
| Request rate | 服务请求数/s |
| Errors | 失败请求数 |
| Duration | 请求完成时间（均值 + 分位数） |

- 作者：Tom Wilkie。与 USE 互补：**USE 管机器健康，RED 管用户健康**。
- 任务：画出微服务架构图，确保每个服务都监控这三项（分布式追踪可提供拓扑）。
- 诊断价值：request rate 提供"负载 vs 架构"的第一线索。
  - rate 平稳 + duration 上升 → **架构问题**
  - rate 与 duration 同升 → **负载问题** → 转 Workload Characterization

---

### 2.7 Workload Characterization（Ch2.5.11）★

四个问题（who / why / what / how）：
1. **Who** 制造负载？PID、UID、远端 IP
2. **Why** 被调用？代码路径、栈
3. **What** 负载特征？IOPS、吞吐、方向、类型；附标准差
4. **How** 随时间如何变化？是否有日周期

规则：
- **即使确信答案也要查**（例：以为只有 Web 服务器访问 DB，实际是 DoS 攻击）。
- 最大收益来自**消除不必要的工作**（死循环、高峰期备份、错误配置、攻击）。
- 无法消除 → 用资源控制限流（如限制备份的 CPU/网络）。
- 输出可作为**模拟基准**的输入；除均值外要收集分布与方差。

---

### 2.8 Drill-Down Analysis（Ch2.5.12）★

三阶段：
```
1. Monitoring   持续记录高层统计，告警      （Atlas / Prometheus / SNMP）
2. Identification 缩小到具体资源/区域        （perf dashboards、vmstat/iostat）
3. Analysis     根因定位与量化               （strace/perf/BCC/bpftrace/Ftrace、源码）
```
- 逐层剥离软件栈，必要时到硬件。
- Netflix 实现：Atlas → perfdash → FlameCommander + CLI 工具。

**Five Whys**（下钻期使用）：
```
DB 变慢 → 为什么？被磁盘 I/O 拖慢（换页）
→ 为什么？内存使用过大
→ 为什么？分配器占用过多
→ 为什么？分配器有内存碎片问题   ← 真正根因
```
规则：连续问 5 次（或更多），直到触及可修复的核心。

---

### 2.9 Latency Analysis（Ch2.5.13）★

核心：**把延迟拆成两半，追较大的那一半，递归**（延迟的二分查找）。

```
1. 有延迟问题吗？
2. 时间主要花在 on-CPU 还是 off-CPU？
3. off-CPU 在等什么？（文件系统 I/O）
4. 文件系统 I/O 是磁盘 I/O 还是锁竞争？（磁盘 I/O）
5. 磁盘 I/O 是排队还是服务？（服务）
6. 服务时间是初始化还是数据传输？（数据传输）
```
- 从工作负载（应用）开始，向下经库、syscall、内核、驱动。
- 可与 Drill-down 组合：Latency analysis 决定"钻哪一层"。
- 数据库查询场景的工业实现 = Method R。

---

### 2.10 Method R（Ch2.5.14）

Oracle 数据库响应时间分析法，基于 Oracle trace events。目标：识别并量化查询中时间花在哪里。**思想可迁移到任何系统**。

---

### 2.11 Event Tracing（Ch2.5.15）★

系统由离散事件构成（CPU 指令、磁盘 I/O、网络包、syscall、库调用、事务、查询）。
检查三要素：

| 要素 | 内容 |
|---|---|
| Input | 请求的全部属性：类型、方向、大小… |
| Times | 开始时间、结束时间、延迟（差值） |
| Result | 错误状态、结果（如成功传输字节数） |

规则：
- 摘要会丢细节；个别事件需逐条看（tcpdump、biosnoop、strace）。
- **延迟离群值可能由前序事件造成**（队尾事件的延迟来自前面排队的请求），需看事件序列。
- 时间戳（尤其 delta）是分析延迟的关键。

---

### 2.12 Baseline Statistics（Ch2.5.16）

- 在"正常负载"下采集全部系统指标，存文件/DB，供日后对比。
- 可在**变更前后**采集，用于量化差异。
- 可包含 profiler/tracer 输出（注意开销）。
- 无基线且无监控时：用 `since-boot` 累计均值做粗略对比（总比没有好）。
- 监控看板常用"上周同时间"叠加线（Netflix 习惯）。

---

### 2.13 Static Performance Tuning（Ch2.5.17）★

在**系统静息、无负载**时审查配置。四个检查问题：
1. 该组件合理吗？（过时、性能不足）
2. 配置对目标负载合理吗？
3. 自动配置是否处于最优状态？
4. 组件是否出错而处于降级状态？

典型问题：
- 网卡协商成 1 Gbit/s 而非 10 Gbit/s
- RAID 池中有坏盘
- OS/应用/固件版本旧
- 文件系统接近满
- 文件系统 record size 与 I/O size 不匹配
- 误开 debug 模式
- 服务器误配成路由器（IP forwarding）
- 认证等资源走远端机房而非本地

规则：**检查容易，难的是记得检查**。

---

### 2.14 Cache Tuning（Ch2.5.18）

六步：
```
1. 尽量在栈的高层缓存（靠近工作发生处，命中开销低，元数据多，便于优化保留策略）
2. 确认缓存已启用且在工作
3. 检查 hit/miss ratio 与 miss rate
4. 若缓存大小动态，检查当前大小
5. 针对负载调缓存（缓存参数）
6. 针对缓存调负载（减少不必要的缓存消费者，释放空间）
```
- 警惕 double caching。
- 权衡层级收益：调 L1 只省 ns（miss 由 L2 承接）；调 L3 可避免更慢的 DRAM 访问 → 总收益更大。

---

### 2.15 Micro-Benchmarking（Ch2.5.19）

- 微基准：简单、人造、单因素；宏基准（行业基准）：真实、复杂。
- 微基准更易调试、复现、理解、稳定。
- 两种做法：用自带测量的微基准工具，或用纯负载生成器 + 其他观测工具。
- **最稳**：用微基准工具，同时用其他工具复核。
- 示例目标（含第二维）：
  - syscall 时间：fork/execve/open/read/close
  - 文件系统读：缓存文件，read size 1 B → 1 MB
  - 网络吞吐：TCP 端点间，变化 socket buffer
- 计算：`平均时间 = 运行时间 / 操作次数`。

---

### 2.16 Performance Mantras（Ch2.5.20）★★ 调优优先级

按有效性从高到低：
```
1. Don't do it.                 消除不必要的工作
2. Do it, but don't do it again. 缓存
3. Do it less.                  降低刷新/轮询/更新频率
4. Do it later.                 write-back 缓存
5. Do it when they're not looking. 挪到低峰期
6. Do it concurrently.          单线程→多线程
7. Do it more cheaply.          买更快的硬件
```
规则：调优时**从 1 往 7 走**；过早跳到 7（买硬件）通常最贵且收益最小。

---

### 2.17 三个反方法论（用来识别坏实践）

| 反方法 | 特征 | 识别/应对 |
|---|---|---|
| Streetlight | 只用熟悉/顺手的工具（只会 top） | 找到的问题"是问题但不是那个问题"；需量化排除误报 |
| Random change | 随机改参数、双向试、留有效者 | 耗时、可能留下无人理解的调优、峰值期反噬 |
| Blame-someone-else | 假设问题在别人负责的组件并转单 | 特征是**没有数据支撑假设**；要求对方提供截图+解释，再找人复核 |

---

## 3. 建模与容量规划（Ch2.6–2.7）

### 3.1 可扩展性模型

#### Amdahl's Law（Ch2.6.3）
```
C(N) = N / (1 + α(N-1))
C(N): 相对容量；N: 扩展维度（CPU 数/用户数）；α∈[0,1]: 串行度
```
步骤：
1. 采集一组 N 的数据（观测或微基准/负载生成）
2. 回归求 α（gnuplot / R 的 nls()）
3. 数据点 + 模型曲线同图展示，看偏差

gnuplot 片段：
```
inputN = 10
alpha = 0.1
amdahl(N) = N1 * N/(1 + alpha * (N - 1))
fit amdahl(x) filename every ::1::inputN using 1:2 via alpha
```

#### Universal Scalability Law（Ch2.6.4）
```
C(N) = N / (1 + α(N-1) + βN(N-1))
β: coherence 参数；β=0 时退化为 Amdahl
```
- USL 同时含 contention(α) 与 coherence(β)。
- 用前 N 个点拟合，用后续点验证预测。

### 3.2 可扩展性图形识别（Ch2.6.2）

| 形态 | 含义 |
|---|---|
| Linear | 线性增长（可能只是其他形态的前段） |
| Contention | 共享资源串行化，斜率下降 |
| Coherence | 一致性/传播开销超过收益，**曲线下弯** |
| Knee point | 某因素在特定点改变形态（如 8 线程 = 8 核） |
| Scalability ceiling | 硬上限（总线/互连/资源控制） |

规则：先可视化找 knee point，再查该点附近的应用/系统配置（如核数）。可换核数机器复测确认 knee 点移动。

### 3.3 排队论（Ch2.6.5）

- Little's Law：
```
L = λW
L: 系统中平均请求数；λ: 平均到达率；W: 平均停留时间
```
- Kendall 记号 `A/S/m`：A=到达过程（M=Markov/指数），S=服务时间分布（M/G/D），m=服务台数。
- 常见模型：M/M/1、M/M/c、M/G/1（旋转磁盘）、M/D/1。
- **M/D/1 响应时间**：
```
r = s(2 - ρ) / (2(1 - ρ))
r: 响应时间；s: 服务时间；ρ: 利用率
```
关键数字（服务时间 1 ms）：
| 利用率 | 平均响应时间 |
|---|---|
| 60% | 2 ms（翻倍） |
| 80% | 3 ms（三倍） |
| 100% | 趋近 ∞ |

结论：**磁盘超过 60% 利用率，平均延迟翻倍；p90/p99 退化更快**。原因：磁盘 I/O 通常不可中断（不像 CPU 可抢占）。这就是 USE 中"60% 利用率"规则的来源。

### 3.4 容量规划：资源极限法（Ch2.7.1）

```
1. 测服务器请求率并持续监控
2. 测硬件/软件资源使用率并持续监控
3. 把请求表达为资源消耗
4. 外推到各资源的已知/实验上限
```
计算模板：
```
每请求 CPU% = 总CPU% / 请求数 = (16 × 40%) / 1000 = 0.64%/req
最大请求/s = 100% × 16 / 0.64 = 2500 req/s
```
- 单数据点只能给**最佳情况估算**；有监控多数据点时用图外推更准。
- 需结合峰值模式（日均值可能极低，峰值极高：10 万/天 ≈ 1/s 平均，但可能集中在几秒）。

监控资源清单：
- 硬件：CPU、内存、磁盘 IOPS/吞吐/容量、网络吞吐
- 软件：虚拟内存、进程/线程、文件描述符

### 3.5 因子分析 Factor Analysis（Ch2.7.2）

用于在成本最低下达到性能要求。8 个二值因子全测要 256 次；用以下方法约 10 次：
```
1. 全部因子取最大配置，测性能
2. 逐个降级，测性能（应下降）
3. 为每个因子记录性能下降百分比与成本节省
4. 从最高性能/成本出发，按需降级组合，满足 req/s 要求
5. 复测选定配置
```
例：
```
2 × (1-0.30) × (1-0.25) = 1.04 GB/s ≥ 1 GB/s 要求
```
规则：组合后**必须复测**（组件间可能有交互效应）。

### 3.6 扩展方案（Ch2.7.3）

| 方案 | 说明 |
|---|---|
| Vertical scaling | 换更大的机器 |
| Horizontal scaling | 多机 + 负载均衡 |
| Cloud horizontal | 小实例细粒度扩缩 |
| Auto Scaling Group (ASG) | 按指标自动增减实例（Netflix 目标 CPU 60%） |
| HPA (Kubernetes) | 按 CPU/自定义指标扩 Pod |
| Sharding | 按分片键拆数据（如按客户名首字母）；**分片键选择决定均衡性** |

---
