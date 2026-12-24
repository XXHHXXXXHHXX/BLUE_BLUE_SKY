# 基准测试方法论

> 来源：原书 Ch12（Benchmarking）。
> 用途：好基准属性、16 种失败模式、主动基准、sanity check、ramping load、提问清单。

## 8. 基准测试方法论（Ch12）★★

### 8.1 好基准的六个属性（Smaalders）

```
Repeatable 可复现
Observable 可观测（运行时可分析）
Portable 可移植（对手/版本间对比）
Easily presented 易呈现
Realistic 真实
Runnable 可快速跑
```
采购对比另加：price/performance（5 年资本成本）。

### 8.2 基准分析四问（Ch12.1.2）

1. 测的到底是什么？
2. limiter 是什么？
3. 有什么扰动会影响结果？
4. 能得出什么结论？

规则：**性能专家应在基准运行期间介入分析**，而不是跑完再解释。

### 8.3 基准失败清单（Ch12.1.3）★ 逐条自检

| # | 失败模式 | 要点 |
|---|---|---|
| 1 | Casual benchmarking | 测 A、实际测 B、结论说 C |
| 2 | Blind faith | 流行 ≠ 正确（argumentum ad populum） |
| 3 | Numbers without analysis | "研究不到一周的结果多半是错的"；列出未验证假设 |
| 4 | Complex benchmark tools | 工具太复杂妨碍分析；"benchmarking the benchmark"（单线程工具成 limiter）；微基准优先 C |
| 5 | Testing the wrong thing | 测磁盘但负载其实全在 FS 缓存；产品为基准而优化 |
| 6 | Ignoring the environment | 测试机默认配置 vs 生产调优配置 |
| 7 | Ignoring errors | 全部请求被防火墙挡掉 → 测出的是客户端超时 |
| 8 | Ignoring variance | 只用均值，忽略写突发/操作类型正交变化（可用 Markov 模型） |
| 9 | Ignoring perturbations | 备份/监控/邻居租户；**基准时长 ≥1 s**；重复跑看标准差 |
| 10 | Changing multiple factors | 两主机网络路径不同；云上实例性能不一 → 多实例取中位数或记录分布 |
| 11 | Benchmark paradox | 每个基准 50% 胜率，赢 3 个的概率 = 12.5% |
| 12 | Benchmarking the competition | 竞品未调优的结果不可信；要投入同等调优 |
| 13 | Friendly fire | 自测未调优/未压到极限 → 低估自家产品 |
| 14 | Misleading benchmarks | 省略价格/配置等细节的"2x faster"；厂商结果可当**性能上界** |
| 15 | Benchmark specials | 为基准特制优化，不反映真实性能；TPC 明令禁止 |
| 16 | Cheating | 编造结果（罕见） |

### 8.4 基准类型（Ch12.2）

| 类型 | 特点 | 风险 |
|---|---|---|
| Micro-benchmark | 人造、单因素、易复现 | 需映射到目标负载；"多数流行基准有缺陷" |
| Simulation (macro) | 模拟真实工作负载（可基于特征化） | 忽略方差；使用模式变化后过期；可分 stateless / stateful（Markov） |
| Replay | 回放 trace | **被测系统变化时客户端不会自然响应**；层级选错会得出相反结论（如只回放磁盘事件，漏掉新系统的大缓存） |
| Industry standard | TPC / SPEC，规则完善、需披露配置 | 需选最接近自身负载的那个 |

工具举例：CPU=SysBench；内存 I/O=lmbench；FS=fio；磁盘=hdparm/dd/fio(direct)；网络=iperf。

微基准设计示例（文件系统 5 测）：
| # | 测试 | 目的 |
|---|---|---|
| 1 | 顺序 512 B 读 | 最大（现实）IOPS |
| 2 | 顺序 1 MB 读 | 最大读吞吐 |
| 3 | 顺序 1 MB 写 | 最大写吞吐 |
| 4 | 随机 512 B 读 | 随机 I/O 影响 |
| 5 | 随机 512 B 写 | 重写影响 |

再乘两个维度：**WSS**（远小于内存=测 FS 软件；远大于内存=测磁盘）、**线程数**（单线程=测当前主频下 FS；多线程打满=测系统极限）。
另需 **cloudy/rainy day testing**：测非理想情况（竞争、扰动、负载方差），不能只测 sunny day。

### 8.5 基准方法论（Ch12.3）

#### Passive vs Active
| | Passive（反方法） | Active |
|---|---|---|
| 做法 | 跑完再看结果 | **运行期间用观测工具分析** |
| 风险 | 工具 bug/单线程/无关组件/配置/扰动/测错对象 | 成本更高但能确认真实 limiter |
| 规则 | 不应作为最终依据 | 推荐标准做法 |

**Active 案例（bonnie++）**：宣称测硬盘，`iostat` 显示零磁盘 I/O；bpftrace 显示只有 `block_dirty_buffer`，无 `block_rq_issue`；`cachestat` 显示 100% 命中 + 大量 dirty；VFS 追踪显示 117 万次 `vfs_write` 且 **每次 1 字节**。结论：第一项测试是 1 字节文件系统写，只进缓存。

#### 其他方法
- **CPU Profiling（基准期）**：同时 profile 被测系统与基准软件，快速发现异常。案例：62% 样本落在 `zfs_zone_io_throttle()` → 资源控制限流了基准。
- **USE（基准期）**：确保找到 limiter——要么某组件 100%，要么没压到极限。
- **Workload Characterization**：判断基准是否贴近生产。
- **Custom Benchmarks**：越短越好；C 适合微基准（注意编译器可能优化掉无用计算，需反汇编确认）；带 GC/JIT 的语言难控精度，但模拟客户端时又必须用。
- **Ramping Load**：小步加负载直到极限，画可扩展性曲线；**同时测延迟分布**。
  - 反例：990,000 IOPS / 5 ms 可接受；硬冲 1,000,000 IOPS / >50 ms 不可接受 → 报 990,000。
- **Sanity Check**：用简单算术验证是否突破物理上限（带宽/控制器/互连/磁盘 IOPS）。
  - 例：8 KB × 50,000 IOPS = 400 MB/s > 3.2 Gbit/s，但只有 1 Gbit/s 网卡 → 结果造假（多半测了客户端缓存）。
  - 1 Gbit/s 单向实际上限 ≈ 119 MB/s。
- **Statistical Analysis**：三步（选工具与指标 → 执行采集大数据 → 统计分析出报告）。适合大规模系统访问时间受限的场景。必须收集方差/分布/误差范围；用脚本采集 `/proc` 等全量快照供事后取证。

#### 基准检查清单（Ch12.3.10）
```
Why not double?   为什么速率没有翻倍？（= limiter 是什么）
Did it break limits? 是否突破物理上限？
Did it error?     是否有错误（错误路径性能不同）
Does it reproduce? 能否复现？
Does it matter?   这个负载与我相关吗？
Did it even happen? 测试真的打到目标了吗？
```

#### 向厂商提问清单（Ch12.4，节选）
通用：是否贴近我的负载？被测系统配置？单机还是集群？成本？客户端配置？时长与样本数？均值还是峰值？分布细节？limiter？成功率？操作属性及选取依据？是否模拟方差？是否用其他工具确认（要截图）？误差范围？可复现？
CPU/内存：处理器型号？是否超频/水冷？DIMM 数量与插法？是否禁用 CPU？系统级 CPU 利用率（轻载会 turbo 更快）？核还是超线程？内存容量与类型？BIOS 自定义？
存储：设备配置（数量/类型/协议/RAID/缓存/写回或写穿）？文件系统配置？WSS？缓存程度与位置？文件数？
网络：接口数与配置？拓扑？协议与 socket 选项？TCP/UDP 调优？

---
