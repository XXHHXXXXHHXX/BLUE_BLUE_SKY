# 文件系统分析方法论

> 来源：原书 Ch8（File Systems）§8.5。
> 用途：四层延迟分析、事务成本、缓存调优、工作负载分离、微基准。

### 6.3 文件系统（Ch8.5）

**推荐顺序**：latency analysis → performance monitoring → workload characterization → micro-benchmarking → static tuning。

**Disk Analysis 陷阱（Ch8.5.1）**：只盯磁盘、忽略文件系统，会漏掉整类问题（逻辑 I/O vs 物理 I/O）。

**Latency Analysis（Ch8.5.2）**：
```
operation latency = 完成时间 - 请求时间
```
四个测量层及权衡：
| 层 | 优点 | 缺点 |
|---|---|---|
| Application | 最贴近对应用的影响；可判断是否发生在主业务路径/是否异步 | 技术随应用与版本变化 |
| Syscall | 接口有文档、易观测 | 包含非存储 FS（socket/stat）；同一功能多个 syscall（read/pread64/preadv/preadv2） |
| VFS | 所有 FS 的通用接口，单次调用 | 含非存储 FS，需过滤 |
| 文件系统顶 | 只测目标 FS，有内部上下文 | FS 特定，随版本变化 |

**事务成本**：
```
文件系统时间占比 = 100 × 总阻塞 FS 延迟 / 应用事务时间
```
例：200 ms 事务中 180 ms 等 FS → 90% → 上限 10x 提升；若只 2 ms → 1% → 应把调查转向别处。

工作负载特征化属性：操作速率与类型、文件 I/O 吞吐、I/O 大小、读写比、同步写比例、随机 vs 顺序。
性能特征化：平均操作延迟、高延迟离群、完整分布、是否有 FS/磁盘 I/O 资源控制生效。

静态调优：挂载数量、record size、atime、压缩/加密等选项、FS 缓存配置、其他缓存（目录/inode/buffer）、二级缓存、存储设备数与 RAID、FS 类型、版本、bug/补丁、I/O 资源控制。

- **Workload Separation（Ch8.5.7）**："separate spindles"——不同工作负载用独立 FS/磁盘（如 DB 日志 vs 数据文件），避免旋转盘上的随机 seek 相互干扰。
- 微基准关键因素：WSS（可能差几个数量级）、操作类型、I/O 大小、偏移模式、随机分布、同步/异步、并发、mmap、缓存冷热、FS 参数。
- 事件追踪：可记录全部 FS 操作，但开销大；**必须重度过滤**（如 `ext4slower(8)` 只记慢 I/O）。
