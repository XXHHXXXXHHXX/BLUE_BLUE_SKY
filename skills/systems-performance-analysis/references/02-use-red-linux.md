# USE / RED 与 Linux 60 秒清单

> 来源：原书 Ch1.10.1、Ch4、附录 A、Ch2.5.9–2.5.10。
> 用途：资源/服务体检；USE 指标到 Linux 工具的映射。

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


### 9.1 Linux 60 秒检查清单（Ch1.10.1）★

| # | 命令 | 检查什么 | 章节 |
|---|---|---|---|
| 1 | `uptime` | 负载均值趋势（1/5/15 分钟） | 6.6.1 |
| 2 | `dmesg -T \| tail` | 内核错误，含 OOM | 7.5.11 |
| 3 | `vmstat -SM 1` | run queue、换页、整体 CPU | 7.5.1 |
| 4 | `mpstat -P ALL 1` | 每 CPU 均衡；单 CPU 忙=线程扩展差 | 6.6.3 |
| 5 | `pidstat 1` | 每进程 CPU；意外消费者；user/system 拆分 | 6.6.7 |
| 6 | `iostat -sxz 1` | IOPS/吞吐/await/%util | 9.6.1 |
| 7 | `free -m` | 内存与 FS 缓存 | 8.6.2 |
| 8 | `sar -n DEV 1` | 网卡包与吞吐 | 10.6.6 |
| 9 | `sar -n TCP,ETCP 1` | 连接率、重传 | 10.6.6 |
| 10 | `top` | 总览 | 6.6.6 |

可在监控 GUI 上等价执行（指标相同）。

### 9.2 USE 指标 → Linux 工具（附录 A 摘要）

| 资源 | 类型 | 工具/指标 |
|---|---|---|
| CPU | U | `mpstat -P ALL 1`（sum 非 idle 列）/ `sar -P ALL`；系统级 `vmstat 1` us+sy；进程级 top/pidstat %CPU |
| CPU | S | `vmstat 1` r > CPU 数；`sar -q` runq-sz；`runqlat`/`runqlen`；`/proc/PID/schedstat` 第2字段；`perf sched latency` |
| CPU | E | dmesg 中 MCE、rasdaemon/`ras-mc-ctl --summary`、PMC 错误事件、`ipmitool sel/sdr` |
| Memory | U | `free -m`、`vmstat 1` free/swap、`sar -r %memused`、`slabtop -s c`；进程 RES/VIRT |
| Memory | S | `vmstat 1` si/so、`sar -B` pgscank+pgscand、`sar -W`、`getdelays.c`、minor fault 率、`dmesg \| grep killed` |
| Memory | E | dmesg/rasdaemon/`edac-util`/dmidecode、IPMI、uretprobe 抓 malloc 失败 |
| Net iface | U | `ip -s link` RX/TX 吞吐/最大带宽、`sar -n DEV`、`/proc/net/dev` |
| Net iface | S | `nstat` TcpRetransSegs、`sar -n EDEV` drop/fifo、`/proc/net/dev` drop、bpftrace 队列 |
| Net iface | E | `ip -s link` errors、`sar -n EDEV`、`/proc/net/dev` errs/drop、`/sys/class/net/*/statistics/*error*` |
| Storage I/O | U | `iostat -xz 1 %util`、`sar -d %util`、iotop/biotop |
| Storage I/O | S | `iostat -xnz 1` avgqu-sz>1 或高 await、`sar -d`、perf block tracepoint、`biolatency` |
| Storage I/O | E | `/sys/devices/.../ioerr_cnt`、`smartctl`、`bioerr`、I/O 子系统返回码追踪 |
| Storage cap | U | swap：`swapon -s`/`free`/`/proc/meminfo`；FS：`df -h` |
| Storage cap | S | 基本无意义（满了即 ENOSPC；接近满时依 FS 算法可能变慢） |
| Storage cap | E | `strace` 抓 ENOSPC、动态追踪、/var/log/messages |
| Storage ctrl | U | `iostat -sxz 1` 求和对比每卡 IOPS/吞吐上限 |
| Net ctrl | U | 由 `ip -s link` + 已知控制器上限推断 |
| CPU interconnect | U/S/E | `perf stat` PMC（端口吞吐、stall cycles） |
| Memory interconnect | U | PMC 内存总线吞吐/上限（Intel `uncore_imc/data_reads` 等）；或 IPC < ~0.2；注意 local/remote 计数 |
| Memory interconnect | S | PMC stall cycles |
| I/O interconnect | U/S/E | PMC（吞吐/上限、stall）；否则用 iostat/ip 推断 |

通用注记：
- Linux load average **包含不可中断 I/O 状态任务**，故附录未将其列为 CPU 指标。
- 有资源控制的环境：对**每个 resource control** 分别做 USE。

软件资源（附录 A）：
| 资源 | U | S | E |
|---|---|---|---|
| Kernel mutex | `CONFIG_LOCK_STATS` `/proc/lock_stat` holdtime-total/acquisitions | waittime-total/contentions；自旋可用 perf 采样 | 动态追踪（递归锁）；kdump/crash |
| User mutex | valgrind drd 持锁时间；动态追踪 lock→unlock | drd 推断竞争；`pmlock.bt`；perf 用户栈看自旋 | drd；追踪 `pthread_mutex_lock` 的 EAGAIN/EINVAL/EDEADLK… |
| Task capacity | top/htop Tasks；`threads-max` | 线程阻塞于内存分配（此时应有页扫描） | `can't fork()`；`pthread_create` 失败；`kernel_thread()` ENOMEM |
| File descriptors | `sar -v` file-nr vs `file-max`；`/proc/PID/fd/*` vs `ulimit -n` | 通常无意义 | `strace` EMFILE；`opensnoop -x` |

### 9.3 工具类型学（Ch4.2）

| 维度 | 取值 |
|---|---|
| 范围 | system-wide / per-process |
| 机制 | counter（固定、近零开销）/ profiling（采样）/ tracing（每事件） |
| 静态 vs 动态 | 静息配置审查 vs 运行期插桩 |

- 内核计数器常成对：事件计数 + 总时间 → 差分得每秒计数与平均延迟。
- 危机工具包（Ubuntu 包名）：`procps`、`util-linux`、`sysstat`、`iproute2`、`numactl`、`linux-tools-*`、`bcc-tools`、`bpftrace`、`perf-tools-unstable`、`trace-cmd`、`nicstat`、`ethtool`、`tiptop`、`msr-tools`，以及 pmc-cloud-tools（pmcarch/cpucache/icache/tlbstat/resstalls）。
- 默认发行版通常只有 `procps` + `util-linux`。
- 容器环境：准备**特权调试容器**。
- 装包不够：还需内核 `CONFIG_FTRACE`/`CONFIG_BPF`，以及 frame pointer 或 debuginfo 支持栈回溯 → **危机前就验证每个工具可用**。

### 9.4 静态性能工具（Ch4.1.1）

用于静息状态审查配置（对应 Static Performance Tuning）：`lscpu`、`dmesg`、`dmidecode`、`ethtool`、`/proc/*` 配置项、`sysctl` 等。**很多性能问题只是配置错误**。
