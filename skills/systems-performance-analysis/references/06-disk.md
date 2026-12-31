# 磁盘 I/O 分析方法论

> 来源：原书 Ch9（Disks）§9.5。
> 用途：磁盘/控制器 USE、延迟分析、扩展计算、微基准。

### 6.4 磁盘（Ch9.5）

**推荐顺序**：USE → performance monitoring → workload characterization → latency analysis → micro-benchmarking → static analysis → event tracing。

USE（设备）：
| 类型 | 指标 |
|---|---|
| Utilization | 设备忙时间（虚拟盘可能不反映物理盘） |
| Saturation | I/O 排队程度 |
| Errors | 设备错误（含 SMART；RAID 中坏盘可能被忽略） |

USE（控制器/传输）：
- Utilization 用**吞吐与操作率相对于上限**（不是时间）
- 也检查控制器到盘的传输链路
- 工具常只有 per-disk：单控制器可求和；多控制器需按归属分组求和
- 若不同负载下总吞吐/IOPS 总在同一水平封顶 → 控制器/传输可能是瓶颈

工具法检查点：`iostat -x`（>60% util、service time >10 ms）、`iotop/biotop`、`biolatency`（多峰/离群 >100 ms）、`biosnoop`、perf/BCC/bpftrace、控制器厂商工具。

工作负载特征化：I/O 速率、吞吐、I/O 大小、读写比、随机 vs 顺序。
示例："350 IOPS 随机读，3 MB/s，96% 读；偶发 2–5 s 顺序写突发至 4,800 IOPS/560 MB/s；读 8 KB、写 128 KB"。
性能特征化：每盘忙/饱和、平均服务时间、平均等待时间、延迟离群、完整分布、I/O 限流是否生效、非数据传输命令延迟。

**Latency Analysis（Ch9.5.5）**：逐层测量 I/O 延迟，若各层相近 → 源头在磁盘/驱动；若上层远大于下层 → 文件系统层（锁/排队）。注意**各层可能拆分/合并 I/O**（大小、数量、延迟不同，可能只看到 1 个 10 ms 的 I/O 而忽略元数据 I/O）。

静态调优：盘数量/类型(SMR/MLC)/大小、固件版本、控制器与接口、插槽速率、每 HBA 盘数、电池备份电量、RAID 级别与条带宽度、多路径、驱动版本、内存大小与 page/buffer cache、驱动 bug/补丁、I/O 资源控制。
经典教训：RAID-Z2 半 JBOD（12 盘宽条带）性能接近单盘。

**Scaling（Ch9.5.10）**：
```
1. 确定目标吞吐与 IOPS（按用户量外推；缓存不扩容时磁盘负载会上升）
2. 计算所需盘数（考虑 RAID；不要按 100% 利用率，取 ~50% 目标）
3. 计算所需控制器数
4. 检查传输限制并扩容
5. 计算每 I/O CPU 周期 → 所需 CPU 数
```

微基准因素：方向、偏移模式、偏移范围、I/O 大小(512 B–1 MB)、并发、设备数。
典型测试：最大吞吐（128 KB/1 MB 顺序读）、最大 IOPS（512 B offset 0）、最大随机读（512 B 随机）、延迟曲线（顺序，不同大小）、随机延迟曲线（不同偏移区）。
注意：offset 0 只测盘缓存；有的厂商对 sector 0 有加速固件（换个 sector 复测）。
