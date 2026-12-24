# 网络分析方法论

> 来源：原书 Ch10（Network）§10.5。
> 用途：网络 USE、延迟分解表、TCP 分析、静态调优、包捕获。

### 6.5 网络（Ch10.5）

**推荐顺序**：performance monitoring → USE → static tuning → workload characterization。

USE（每个接口，**分 TX/RX 两个方向**）：
| 类型 | 指标 |
|---|---|
| Utilization | 接口忙时间；通常需计算：当前吞吐/协商速率（含所有协议头） |
| Saturation | 额外排队/缓冲/阻塞；**难测**（可用应用阻塞在 send 的时间、Linux overruns） |
| Errors | RX：坏校验和、帧过短/过长、冲突；TX：late collision |

- 有带宽 limit 时以 limit 为分母。
- TCP 重传率可作饱和指示，但跨网络、可能源自任一跳。
- 网络控制器：用接口吞吐求和 + 已知控制器上限推断（工具少）。
- Linux BQL 调节 NIC 队列大小以缓解饱和。

工作负载特征化（最基本）：
```
接口吞吐：RX/TX bytes/s
接口 IOPS：RX/TX frames/s
TCP 连接速率：active/passive conn/s
```
示例："写多于读；峰值写 200 MB/s + 21 万 pkt/s，峰值读 10 MB/s + 7 万 pkt/s；入站被动连接 3,000/s"。
高级：平均包大小、各层协议分布、活跃端口、广播/组播速率、哪些进程用网。

**延迟分析（Ch10.5.4）**——逐项测，缩小真实来源：
| 延迟 | 含义 |
|---|---|
| Name resolution | DNS 解析时间（常见问题源） |
| Ping | ICMP echo 往返（含两端内核栈） |
| TCP connection init | SYN → SYN,ACK（TFO 可降低） |
| TCP first byte (TTFB) | 连接建立到收到首字节（含调度与应用思考时间） |
| TCP retransmits | 可增加数千 ms |
| TCP TIME_WAIT | 本地关闭后等待迟到包的时长 |
| Connection lifespan | 连接从建立到关闭；keep-alive 可避免重复建连 |
| Syscall send/receive | socket 读写耗时 |
| Syscall connect | 建连（可能非阻塞） |
| Network RTT | 端到端往返 |
| Interrupt latency | 收包中断到被处理 |
| Inter-stack latency | 包穿过内核 TCP/IP 栈 |

- 延迟展示方式：按 client/server 对的区间均值、完整分布、逐操作延迟。
- **必须在负载下测**，不能只测空闲（部分延迟只在负载时出现）。
- Linux socket 选项：`SO_TIMESTAMP`、`SO_TIMESTAMPNS`、`SO_TIMESTAMPING`（可测发送延迟、RTT、栈内延迟，对隧道场景有用）。

**TCP Analysis（Ch10.5.7）**：socket 收发缓冲使用、backlog 队列、backlog 满导致内核丢包、拥塞窗口（含零窗口）、TIME_WAIT 期间收到 SYN。
端口耗尽：同一目的 IP:port 下，源端口 16 位（最多 65536），TIME_WAIT 60 s → >65,536 连接/分钟会冲突。解法：内核快速复用、多 IP、`SO_LINGER` 低 linger。

静态调优：接口数与速率（最大 vs 协商）、半/全双工、MTU、trunk、驱动/IP/TCP 参数、路由与网关、**数据路径上所有组件的最大吞吐（含交换机/路由器背板）**、路径 MTU 与分片、无线干扰、是否开启 forwarding、DNS 配置与距离、固件/驱动/内核 bug、防火墙、带宽资源控制。

包捕获：最后手段（CPU/存储开销大）。降低开销：ring buffer（perf ring buffer、AF_XDP）、内核过滤（BPF 编译/JIT）、带外嗅探（交换机 tap/mirror 或云厂商服务）。过载会丢包并记录丢包数。

微基准因素：方向、协议与端口、线程数、buffer 大小、MTU。100 Gbit/s 接口常需多客户端线程打满。

---
