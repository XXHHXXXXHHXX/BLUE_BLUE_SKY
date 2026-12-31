# 内存分析方法论

> 来源：原书 Ch7（Memory）§7.4。
> 用途：内存 USE、泄漏检测、WSS、NUMA、swap、资源控制。

### 6.2 内存（Ch7.4）

**推荐顺序**：performance monitoring → USE → characterizing usage。

USE：
| 类型 | 指标 |
|---|---|
| Utilization | 已用/可用内存（物理+虚拟） |
| Saturation | 页扫描、分页、换页、OOM killer（内存压力） |
| Errors | 软/硬错误（malloc 失败、OOM、ECC） |

- 可先查 saturation（持续饱和即内存问题）。
- **工具口径差异大**：是否计入可回收的 file system cache / inactive 页。"仅剩 10 MB"可能实际有 10 GB 可回收缓存。
- 有 overcommit 时虚拟内存耗尽会导致分配失败。
- 有内存 limit 时：以 limit 为分母；可能宿主机内存充足但租户已 swap。

内存使用特征化：
```
系统级物理/虚拟利用率
饱和度（换页/OOM）
内核与文件系统缓存用量
每进程物理/虚拟内存
内存资源控制使用情况
```
示例："256 GB 内存，进程用 1%，FS 缓存 30%，最大进程 DB 占 2 GB RSS（沿用旧机配置 limit）"。

高级清单：WSS、内核内存（per slab）、FS 缓存 active/inactive、进程内存分布、分配调用路径、库映射异常、谁在被换出、谁曾被换出、是否有泄漏、NUMA 分布、IPC 与 memory stall、内存总线均衡、本地 vs 远端内存 I/O。

**Leak Detection（Ch7.4.6）**：
- 区分 **memory leak**（不再使用却未释放，改代码）与 **memory growth**（正常但增长过快，改配置/代码）。
- 先问："它本来就该这样吗？" 可能是缓存预热。
- 手段：分配器 debug 模式、堆转储分析、`memleak(8)`（列出区间内分配未释放及其调用路径；**高分配率时开销大**；无法区分泄漏与正常增长）。

**Memory Shrinking（Ch7.4.10）**：负向实验估算 WSS——逐步减少可用内存，观察性能骤降/换页骤增的拐点。**不要用于生产**。替代：`wss(8)`。

静态调优：总内存、应用配置、分配器、内存速度(DDR5)、是否测过(memtester)、NUMA/UMA、OS 是否 NUMA-aware、内存挂载与 socket 关系、内存总线数、缓存/TLB 大小、BIOS、大页、overcommit、其他参数、资源限制。
