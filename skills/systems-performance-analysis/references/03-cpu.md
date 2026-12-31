# CPU 分析方法论

> 来源：原书 Ch6（CPUs）§6.5。
> 用途：CPU 利用率/饱和、profiling、cycle analysis、绑定与优先级调优。

### 6.1 CPU（Ch6.5）

**推荐顺序**：performance monitoring → USE → profiling → micro-benchmarking → static tuning。

USE：
| 类型 | 指标 |
|---|---|
| Utilization | 忙时间（非 idle 线程）；**必须按 CPU 看**（发现线程扩展问题） |
| Saturation | runnable 线程排队程度（run-queue、scheduler latency） |
| Errors | CPU 错误，含可纠正 ECC（内核可能自动 offline CPU） |

- 有 CPU quota（cgroups/taskset）时：**以配额为分母**算 utilization；可能物理 CPU 远未满但配额已尽。
- Saturation 常系统级给出（含于 load average）。

工作负载特征化属性：
```
CPU load averages（利用率+饱和度）
user-time / system-time 比
syscall 速率
自愿上下文切换速率
中断速率
```
- 高 user = 应用自算；高 system = 内核；I/O 密集负载 system/syscall/自愿切换更高。
- 示例："48 CPU 服务器，负载 30–40，user/sys=95/5，325K syscalls/s，80K voluntary ctx/s"。

高级清单：整体/每 CPU 利用率、并行度与线程数、哪些应用/用户/内核线程用 CPU、中断占用、互连利用率、调用路径、stall cycle 类型。

**Cycle Analysis（Ch6.5.5）**：
```
先测 IPC（CPI 的倒数）
IPC 低 → 查 stall cycle 类型（L1/L2/L3 miss、内存/资源 I/O、浮点等）
IPC 高 → 找减少指令数的方法
参考：低 < 0.2，高 > 1（依处理器而定）
```
- PMC overflow 采样：每 N 次 L3 miss 中断采栈 → 构建 miss 代码路径画像（IDE 常用）。
- **skid / 乱序执行** 会记错指令 → Intel 用 PEBS（perf 支持）。
- 周期分析是高级活动，可能需要数天；Intel vTune / AMD uprof 可省时间。

静态调优：CPU 数/核/HT、GPU、单/多处理器、缓存大小与共享、主频与动态调频（Turbo/SpeedStep、BIOS）、处理器勘误表、微码（Spectre/Meltdown 缓解）、BIOS 版本 bug、CPU 资源限制。

调优手段：
| 手段 | 要点 |
|---|---|
| Priority tuning | nice/renice；实时调度类可抢占一切，但**死循环会锁死所有 CPU**；Linux `RLIMIT_RTTIME` 兜底 |
| Resource controls | 固定 limit 或 share |
| CPU binding | 绑核/独占 CPU 集（cpuset）→ 提升缓存热度与 NUMA 局部性 |

微基准目标：CPU 指令（整数/浮点/load-store/分支）、内存访问（各级缓存延迟与内存带宽）、高级语言、OS 操作（getpid、进程创建）。
警告：很多基准实际测的是**编译器优化差异**；单线程基准在多 CPU 系统上意义有限。
