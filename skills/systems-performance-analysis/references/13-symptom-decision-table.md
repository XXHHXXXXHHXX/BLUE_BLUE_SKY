# 症状 → 方法论 → 工具 速查

> 来源：原书综合（Ch2/5–10/12/16）。
> 用途：快速路由到正确的分析路径。

## 11. 决策表：症状 → 方法论（速查）

| 症状/线索 | 首选方法论 | 首选工具 |
|---|---|---|
| 不知道从哪开始 | Linux 60s → USE | uptime/vmstat/mpstat/pidstat/iostat/sar |
| 资源是否瓶颈 | USE | 见附录 A 表 |
| 单请求慢、资源不满 | Latency analysis / off-CPU | offcputime、strace、bpftrace |
| CPU 高但不知道为什么 | CPU profiling | perf record -g / profile(8) → 火焰图 |
| CPU 不高但慢 | Off-CPU analysis、Thread state | offcputime、runqlat |
| 用户态 vs 内核态归因 | Thread state analysis | pidstat %usr/%system |
| 内核 CPU 高（%sys） | Syscall analysis | syscount、strace、bpftrace |
| 锁/并行扩展差 | Lock analysis + 火焰图 icicle | perf、klockstat、pmlock.bt |
| 内存不足/换页 | 内存 USE + 使用特征化 | vmstat si/so、sar -B、PSI |
| 内存持续增长 | Leak detection | memleak(8)、堆转储 |
| 文件系统慢 | Latency analysis（四层） | strace、bpftrace VFS/FS、ext4slower |
| 磁盘延迟离群 | Latency analysis + 分布 | biolatency、biosnoop、热图 |
| 磁盘利用率 >60% | 排队论（M/D/1）+ Scaling | iostat、biolatency |
| 网络吞吐不足 | 网络 USE + 静态调优 + 微基准 | ip -s link、nstat、iperf |
| 网络延迟离群 | 延迟分解表 | tcpdump、SO_TIMESTAMPING、tcplife |
| 服务整体健康 | RED | rate/errors/duration |
| 微服务跨服务慢 | Distributed tracing → RED | 追踪系统 |
| 多租户性能差 | 资源控制 USE + 可观测性 | cgroups、`%steal`、宿主工具 |
| 基准结果可疑 | Sanity check + Active benchmarking | 算术验证、iostat/bpftrace |
| 要预测扩容 | 容量规划/排队论/USL | 资源极限法、因子分析、R |
| 要证明调优有效 | Quantifying gains | 延迟占比、before/after |
| 参数该不该改 | Static tuning + 基线 | 配置审查、基线对比 |

---
