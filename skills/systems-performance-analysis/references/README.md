# 参考知识库索引

> 本目录是 `systems-performance-analysis` 技能的知识分片。**按需读取，不要全量加载。**
> 所有内容源自 Brendan Gregg《Systems Performance》第 2 版，每片标注原书章节号。

## 文件清单

| 文件 | 内容 | 何时读 |
|---|---|---|
| `00-core-concepts.md` | 元模型、延迟公式、利用率/饱和度、时间尺度、负载vs架构、缓存、统计与可视化 | 需要定义/公式/阈值 |
| `01-methodologies.md` | 22 种方法论 + 选用顺序 + 建模（Amdahl/USL/排队论）+ 容量规划 | 不知道从哪开始 |
| `02-use-red-linux.md` | USE/RED 判定表、Linux 60 秒清单、USE→工具映射 | 资源/服务体检 |
| `03-cpu.md` | CPU USE、profiling、cycle analysis、绑定/优先级/资源控制 | CPU 问题 |
| `04-memory.md` | 内存 USE、泄漏检测、WSS、内存收缩、NUMA | 内存问题 |
| `05-filesystem.md` | 四层延迟分析、事务成本、缓存调优、工作负载分离 | 文件系统慢 |
| `06-disk.md` | 磁盘/控制器 USE、I/O 调度器、扩展计算、微基准 | 磁盘 I/O 问题 |
| `07-network.md` | 网络 USE、延迟分解表、TCP 分析、包捕获 | 网络问题 |
| `08-applications.md` | CPU profiling、off-CPU、syscall、九状态线程模型、锁、分布式追踪 | 应用/服务慢 |
| `09-cloud-virtualization.md` | 多租户、虚拟化类型与开销、cgroup/quota、K8s | 云/容器问题 |
| `10-benchmarking.md` | 好基准属性、16 种失败模式、主动基准、sanity check、ramping、提问清单 | 做/评审基准 |
| `11-tool-output-dictionary.md` | vmstat/mpstat/iostat/free/sar/perf/ss/cgroup 字段解读 | 判读工具输出 |
| `12-tracing-tools.md` | perf/Ftrace/BCC/bpftrace 分场景用法与一行命令 | 需要动态追踪 |
| `13-symptom-decision-table.md` | 症状→方法论→工具 速查 | 快速路由 |
| `14-gotchas.md` | 37 条常见陷阱 | 自查 |
| `15-glossary.md` | 术语与公式速查 | 术语 |
| `16-case-study.md` | 真实案例完整分析链路 | 学习串联 |

## 检索建议

- 先看 `13-symptom-decision-table.md` 路由，再读对应资源文件。
- 判读任何工具输出前先看 `11-tool-output-dictionary.md`。
- 下任何结论前过一遍 `14-gotchas.md`。
- 需要公式/阈值查 `00`，需要方法论步骤查 `01`。
