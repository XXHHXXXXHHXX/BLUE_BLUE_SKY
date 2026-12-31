# 术语与公式速查

> 来源：原书 Glossary + 各章。

## 13. 极简术语表（AI 检索用）

| 术语 | 定义 |
|---|---|
| Latency | 操作耗时；首选量化指标 |
| Throughput | 操作/数据量每秒 |
| IOPS | I/O 操作每秒（类型相关，不可跨类型比较） |
| Utilization | 时间型=B/T；容量型=已用/总量 |
| Saturation | 超出处理能力的程度；排队/压力；非零即问题 |
| Errors | 错误事件计数 |
| Knee point | 可扩展性曲线形态改变点（线性→竞争） |
| Scalability ceiling | 硬性性能上限 |
| Contention | 对共享资源的竞争（Amdahl α） |
| Coherence | 维护数据一致性的开销（USL β） |
| Bandwidth | 最大可能传输率（常被误用为 throughput） |
| Working set size (WSS) | 实际访问的数据量；决定缓存是否命中 |
| Hit ratio | hits/(hits+misses)；非线性收益 |
| Miss rate | misses/s；与性能损失线性相关 |
| Cache warmth | cold/warm/hot |
| Observer effect | 观测本身改变被测系统 |
| Known-unknowns | 知道可查但尚未查的指标 |
| Off-CPU | 线程未在 CPU 上运行的状态（等待） |
| On-CPU | 线程正在 CPU 上运行 |
| Flame graph | 栈采样可视化；宽度=占比；找平台/塔 |
| Icicle graph | 火焰图反转（叶→根合并），利于找分散热点 |
| Heat map | x/y 分桶 + 颜色计数；延迟分析首选 |
| USE | 每资源查 U/S/E |
| RED | 每服务查 rate/errors/duration |
| Method R | 基于 trace event 的响应时间法 |
| Five Whys | 连续追问 5 次找根因 |
| Micro-benchmark | 人造简化单因素负载 |
| Macro-benchmark / Simulation | 模拟真实负载 |
| Replay | 回放 trace |
| ASG / HPA | 云/容器自动扩缩 |
| Noisy neighbor | 同宿主机其他租户造成的干扰 |
| Steal time | 被 hypervisor 夺走的 CPU 时间 |
| Bursting | 短暂借用空闲资源 |
| Baseline | 正常态指标快照 |
| Summary-since-boot | 自启动以来的累计均值 |
| Static tuning | 静息状态下的配置审查 |
| PGO kernel | profile-guided optimization 内核 |
| USDT | 用户态静态定义追踪点 |
| tracepoint / kprobe / uprobe | 内核静态 / 内核动态 / 用户动态追踪点 |
| PMC | 性能监控计数器（硬件事件） |
| PEBS | Intel 精确事件采样（解决 skid） |
| BQL / TSQ / EDT | Linux 网络发送队列控制机制 |
| M/D/1 | 马尔可夫到达、确定性服务、单服务台排队模型 |
| Little's Law | L = λW |

---
