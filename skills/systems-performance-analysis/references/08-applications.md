# 应用层分析方法论

> 来源：原书 Ch5（Applications）§5.4 + Ch6 profiling 交叉引用。
> 用途：CPU profiling、off-CPU、syscall、九状态线程模型、锁、分布式追踪。

## 5. 应用层方法论（Ch5.4）★

### 5.0 顺序（按表序执行）
```
CPU profiling → Off-CPU analysis → Syscall analysis → USE
→ Thread state analysis → Lock analysis → Static tuning → Distributed tracing
```
外加：工作负载特征化、drill-down、以及语言/应用专属技巧。

### 5.1 CPU Profiling（Ch5.4.1, Ch6.5.4）

- 两种：
  - **定时采样**：典型 99 Hz/CPU（避开 100 Hz 的锁步采样偏差；生产可降频延长时间）
  - **函数追踪**：每次调用插桩，精细但开销常 ≥10%，不适合生产
- 采样只在 on-CPU 时发生：短命函数 C() 可能完全采不到。
- 完整 profile 必须同时记录 user 与 kernel 栈。
- 也可只记录 instruction pointer（开销更低，有时够用）。

**采样处理两大问题**：
1. 存储 I/O：47040 个栈写文件会扰动生产 → BPF `profile(8)` 在内核聚合，只输出摘要
2. 理解：需摘要与可视化 → **火焰图**

**火焰图读法**：
- 每个矩形=栈帧；y 轴=代码流（下→上是调用关系）；宽度=采样占比；x 轴顺序无意义（字母序）。
- 找**大平台/高塔**。
- 方法：
  1. 自顶向下（叶→根）找大平台 → 快速收益（例：`unmap_page_range`/`page_remove_rmap` → 改用大页）
  2. 自底向上看层级 → 找更高层收益（例：bash 调 execve → 改用内建命令）
  3. 再自顶向下找分散但常见的 CPU 使用（如锁自旋）→ **反转合并顺序成 icicle graph** 更易见
- **CPU profile 也能发现 off-CPU 问题的"脚印"**（只看得到存在，看不到量级）：
  - 搜索关键词：`ext4/btrfs/xfs/zfs`（文件系统）、`blk`（块 I/O）、`tcp`（网络）、`utex/mutex/futex`（锁）、`alloc/object`（内存分配）

### 5.2 Off-CPU Analysis（Ch5.4.2）

- 对象：当前不在 CPU 上运行的线程；原因含磁盘 I/O、网络 I/O、锁竞争、显式 sleep、调度抢占。
- 三种实现：
  | 方式 | 说明 | 开销 |
  |---|---|---|
  | 采样 | 定时采样 off-CPU 线程（或全部线程=wallclock） | 极高：线程数可能 1 万 → 比 CPU 采样高 1000x |
  | 调度追踪 | 插桩调度器，记录 off-CPU 时长+栈 | 高：可能 10 万调度事件/s |
  | 应用插桩 | 应用自带阻塞点插桩 | 低但**看不到调度抢占/缺页**，且带应用上下文 |
- 优化：只记录超过极短阈值的 off-CPU 事件；用 BPF 在内核聚合栈。
- 生产使用前**必须测试环境评估开销**。
- 可视化：**off-CPU time flame graph**（同理找最宽的塔）。
- on-CPU + off-CPU = 代码路径的完整时间视图。**不要合并成 hot/cold 图**：off-CPU 线程数可比 on-CPU 多两个数量级，导致 99% 是等待。

**等待时间（wait time）问题**：off-CPU 图常被 idle/等活线程淹没（`pthread_cond_wait`/`futex`）。
两招：
1. 放大/过滤到请求处理函数（如 MySQL 的 `do_command()`）
2. 采集时内核过滤（Linux `TASK_UNINTERRUPTIBLE` 聚焦多数有价值的 off-CPU，但会漏一些）

锁等待下钻：需查**持锁者为何久不释放**；高级手段：插桩 waker 事件（`wakeuptime(8)`、`offwaketime(8)`）。

### 5.3 Syscall Analysis（Ch5.4.3）

目标：找出 syscall 时间花在哪、何种 syscall、为何调用。
| 目标 | 做法 |
|---|---|
| 新进程追踪 | trace `execve(2)` → `execsnoop(8)`，发现短命进程 |
| I/O profiling | trace read/write/send/recv 及变体，看 I/O 大小/标志/代码路径，发现小 I/O 过多 |
| 内核时间分析 | 高 `%sys` 时用 `syscount(8)` 定位 |

注意：syscall 解释**大部分**但非全部内核 CPU 时间；缺页、异步内核线程、中断不算。syscall 是同步调用 → 栈可追溯到应用代码路径。

### 5.4 线程状态分析（Ch5.4.5）★★ 作者首选

目标：把线程时间分到有意义的**九种状态**，快速定位。

| 状态 | 含义 | 调查方向 |
|---|---|---|
| User | on-CPU 用户态 | CPU profiling |
| Kernel | on-CPU 内核态 | CPU profiling / syscall |
| Runnable | off-CPU 等 CPU | 查系统 CPU 负载与 CPU limit |
| Swapping | 等匿名页换入 | 查内存用量与 limit |
| Disk I/O | 等块设备 I/O（含缺页） | 工作负载特征化（文件名/I/O 大小/类型） |
| Net I/O | 等网络 I/O（socket 读写） | 主机名/协议/吞吐 |
| Sleeping | 主动 sleep | 查原因与时长 |
| Lock | 等同步锁 | 锁、持有者、持有者为何久持 |
| Idle | 等工作 | **不需要优化** |

规则：**除 Idle 外每种状态的时间都值得降低**。
陷阱：由于应用等活的方式，Net I/O 与 Lock 状态常实际是 idle（HTTP keep-alive 等下一请求、条件变量等唤醒）。

Linux 测量映射：
| 状态 | 线索（clue） | 直接测量 |
|---|---|---|
| User | pidstat `%usr` | `/proc/PID/stat`、getrusage |
| Kernel | pidstat `%system` | 同上 |
| Runnable | vmstat `r`（系统级） | `/proc/PID/schedstat`（ns）、`perf sched`、`runqlat(8)` |
| Swapping | vmstat `si/so` | delay accounting、`getdelays.c` |
| Disk I/O | pidstat -d `iodelay`（含 swapping） | delay accounting、`biotop(8)` |
| Net I/O | sar -n DEV `rxkB/s txkB/s` | `tcptop(8)`、应用插桩 |
| Sleeping | 不易得 | `syscalls:sys_enter_nanosleep`、`naptime.bt` |
| Lock | perf top（自旋） | `klockstat(8)`、`pmlock.bt`/`pmheld.bt` |
| Idle | 不易得 | 插桩等活代码路径 |

Linux 内核态映射：Runnable=`TASK_RUNNING`(R)、Disk=`TASK_UNINTERRUPTIBLE`(D)、Sleep=`TASK_INTERRUPTIBLE`(S)。
应用"完全睡眠"时：用 `pstack(1)`/`gdb(1)` 或 `/proc/PID/stack`（**注意会暂停目标应用**）。

### 5.5 Lock Analysis（Ch5.4.6）

两步：
1. 查**当前是否有竞争**
2. 查**是否有过长持锁**（当前不一定有问题，但并行度提高后会）

每步都尝试识别：锁名、使用它的代码路径。
- 自旋锁竞争：CPU profile 里能看到 CPU 时间
- 自适应互斥锁：部分自旋可见，但**阻塞睡眠部分不在 CPU profile 中**（只能看到一部分）

### 5.6 应用静态调优清单（Ch5.4.7）

- 版本与依赖；是否有更新，release notes 是否提及性能
- 已知性能问题 / bug database
- 配置；哪些偏离默认、原因（测量 or 猜测）
- 是否有对象缓存？如何定大小？
- 并发配置（线程池大小）
- 是否处于特殊模式（debug 模式、debug build）
- 系统库版本；内存分配器；是否用大页
- 编译器/版本/选项/64 位；是否用 SIMD
- 是否出错进入降级模式，或长期错误配置
- 是否有系统强加的 CPU/内存/FS/磁盘/网络资源限制（云环境常见）

### 5.7 Distributed Tracing（Ch5.4.8）

记录每个服务请求信息并合并：
- 唯一请求 ID（external request ID）
- 在依赖层级中的位置
- 起止时间、错误状态

- 挑战：日志量巨大（每请求多条）。
- **Head-based sampling**：请求入口决定是否采样（如万分之一）；对间歇性错误/离群分析困难。
- **Tail-based**：先全采，再按延迟/错误决定保留。
- 定位到问题服务后再用其他方法论深挖。

---
