# 工具输出字段级解读字典

> 来源：原书 Ch4/6/7/8/9/10 工具章节 + 附录 A + 实践经验。
> 用途：判读 `vmstat / mpstat / iostat / free / sar / perf / ss` 等输出，避免"按常识猜字段"。

## 通用规则
- 工具**第一行常是 since-boot 平均值**，后续行才是当前区间值。不要混读。
- 带间隔参数（`1 3`）时按区间差分计算；不带则可能是均值。
- 判断前先确认：单位（ms/μs/KB/MB）、分母（每 CPU / 每次 I/O）、间隔。

---

## vmstat(8)

```
procs -----------memory---------- ---swap-- -----io---- -system-- ------cpu-----
 r  b   swpd   free   buff  cache   si   so    bi    bo   in   cs us sy id wa st
```

| 列 | 含义 | 判读要点 |
|---|---|---|
| r | 可运行 + 正在 CPU 上运行的线程数 | **> CPU 数 = CPU 饱和**（注意 r 含正在运行，不纯是排队） |
| b | 不可中断睡眠（多为块 I/O） | 持续 >0 = 有线程被 I/O 阻塞 |
| swpd | 已用 swap 量 | 有值不一定有问题；看 si/so 是否活跃 |
| free | 空闲内存 | 低不一定是问题，看可回收 cache |
| buff | 块设备缓冲 | 元数据缓冲 |
| cache | 页缓存 | **可回收**，不代表被占用 |
| si/so | 换入/换出 KB/s | **非零即内存压力**（严重时性能断崖） |
| bi/bo | 块设备读/写 块/s | 与 iostat 交叉验证 |
| in | 中断/s | 高 = 中断风暴 / 软中断压力 |
| cs | 上下文切换/s | 极高 = 切换开销、调度压力；结合 on-CPU 时长看 |
| us | 用户态 CPU% | 应用自身计算 |
| sy | 系统态 CPU% | 内核（syscall/中断/调度） |
| id | 空闲% | — |
| wa | 等 I/O% | **不可靠**，仅参考；判 I/O 瓶颈用 iostat/biolatency/off-CPU |
| st | 被 hypervisor 偷走% | 云里 >0 且高 = 邻居争用/超卖 |

## mpstat(1)

`-P ALL` 看每 CPU。列：`%usr %nice %sys %iowait %irq %soft %steal %guest %idle`。

- 单核 100% 而整体低 → **线程不可扩展（架构问题）**。
- `%steal` 高 → 虚拟化争用。
- 计算 CPU 利用率 = 100 − (%idle + %iowait)（口径因工具而异，注明）。

## iostat -xz（扩展）

| 字段 | 含义 | 阈值/判读 |
|---|---|---|
| r/s w/s | 每秒读/写请求数 | IOPS |
| rkB/s wkB/s | 读/写吞吐 | — |
| r_await w_await | 平均等待+服务时间（**ms**） | >10 ms 需注意；显著上升=排队 |
| aqu-sz | 平均队列深度 | **>1 表示存在排队**（饱和度） |
| %util | 设备忙百分比（时间型） | **>60% 排队延迟上升**；100% ≠ 容量满 |
| rareq-sz wareq-sz | 平均请求大小（KB） | 小尺寸高 IOPS = 随机 I/O |
| rrqm/s wrqm/s | 合并请求/s | 合并高=顺序化 |

规则：`%util` 是**时间型**利用率；判断瓶颈要同时看 `aqu-sz`/`await`（饱和度）。

## free -m

关键看 **available**（可被应用回收使用），而不是 `free`。
`buff/cache` 高通常正常（页缓存可回收）。swap 使用量需结合 si/so。

## sar(1)

`-n DEV` 网卡吞吐；`-n EDEV` 网络错误/丢包；`-n TCP,ETCP` 连接率/重传；`-B` 内存页扫描（pgscan）；`-W` 换页；`-q` run queue；`-d` 磁盘；`-r` 内存；`-u` CPU。
- `sar` 可读历史（`-f /var/log/sa/saXX`），是**回看过去**的首选。

## perf

- `perf stat -p PID sleep 10`：看 `IPC`（<0.2 内存瓶颈，>1 尚可，视处理器）、`cache-misses`、`branch-misses`、context-switches。
- `perf record -F 99 -g`：采样栈；火焰图**宽度=采样占比，不是墙钟时间**。
- `perf report`/`perf script` 解读：`[k]`=内核符号，`[.]`=用户态；`Overhead`=采样占比。
- 缺符号 → 装 debuginfo；缺栈 → 需 frame pointer 或 `--call-graph dwarf`。

## ss / ip / nstat

| 工具 | 关键 |
|---|---|
| `ss -tiepm` | 每 socket 的 rtt/cwnd/limiter（`lim` 列显示瓶颈：send/recv/cwnd…） |
| `ip -s link` | RX/TX 的 bytes/packets/errors/dropped/overruns |
| `nstat -az` | TCP 计数器：`TcpRetransSegs`、`TcpExtTCPOFOQueue`（乱序）等 |

## 火焰图判读关键词（CPU 图里找 off-CPU 线索）
`ext4/xfs/btrfs/zfs`（FS）、`blk`（块 I/O）、`tcp`（网络）、`utex/futex`（锁）、`alloc/kmem`（内存分配）。
只表明"存在"，不表明"量级"——量级要用 off-CPU 分析测。

## cgroup / 容器关键文件
```
cpu.stat          → nr_throttled / throttled_usec   非零 = 被 quota 限流
cpu.pressure      → some/full avg10                  饱和信号
memory.current / memory.max / memory.events          OOM/high 事件
io.stat / io.pressure                                块 I/O 限流与压力
```
