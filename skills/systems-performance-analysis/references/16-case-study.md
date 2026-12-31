# 真实案例：方法论的实战串联

> 来源：原书 Ch16（Netflix 微服务 VM→容器延迟下降 3–4x 的完整分析）。
> 用途：学习计数器→PMC→事件→追踪的串联方式，可作分析模板。

## 10. 案例：方法论的实战串联（Ch16）

场景：微服务从 VM 迁到容器后延迟降 3–4x（3–4 s → 1 s），需解释并判断是否持久。

**串联过程（可作为模板）**：

```
1. Problem statement：什么应用/环境/两组件，一个在容器上；延迟 3-4x 差异
2. 对比分析设计：负载均衡可分流 → 同一时刻在两台跑同一命令对比
3. Linux 60s + USE：
   uptime → VM load 85，容器 17.9
   mpstat → VM 48 CPU 98% 利用（idle 2%），容器 64 CPU 22%（idle 78%）
   vmstat r ≈ load → 确认是 CPU 型负载
   iostat/sar → 磁盘/网络很少
   → CPU 饱和，run queue 等待
4. 量化：85/48 - 1 ≈ 77% 时间在等；理论加速 1/(1-0.77) ≈ 4x（量级吻合，但原因未明）
5. Static tuning：/proc/cpuinfo → 主频 2.5 vs 2.3 GHz，LLC 33 vs 45 MB（容器更大）
6. PMC：IPC 0.57 vs 1.52（2.6x）；LLC 命中率 30% vs 90%
7. Software event：perf stat -e cs → VM ~200 万 context switch/s，容器 ~1000/s
8. Tracing：cpudist → VM on-CPU 常 <7 μs（多为非自愿切换），容器 2-4 ms
9. 结论（三个叠加原因）：
   - 容器无邻居，独享 CPU 缓存与 CPU（测试期有利，长期不成立）
   - LLC 更小 + 工作负载更复杂 + 高切换率 → LLC 命中率低 → IPC 低
   - CPU 负载更高 → 饱和 → 200 万次/s 切换 + run queue 延迟 → 约 4x 变慢
```

**方法论要点**：
- 先用 60s/USE 定性（CPU 饱和），再用 PMC 定量（IPC/LLC），再用 tracing 找机制（切换/on-CPU 时长）。
- 对比分析（同负载、同时刻、双系统）是最强手段。
- 结论要回答"哪些原因、各占多少、是否持久"。

---
