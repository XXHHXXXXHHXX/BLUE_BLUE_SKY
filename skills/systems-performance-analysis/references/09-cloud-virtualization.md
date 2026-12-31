# 云与虚拟化分析方法论

> 来源：原书 Ch11（Cloud Computing）。
> 用途：多租户、虚拟化类型与开销、cgroup/quota、Kubernetes。

## 7. 云与虚拟化（Ch11）★

### 7.1 云带来的方法论变化

| 维度 | 变化 |
|---|---|
| 容量规划 | 从长期采购转向**动态伸缩（dynamic sizing/auto scaling）**；可用大云环境短时做**可扩展性测试** |
| 成本 | 按分钟/秒计费；实例数减少立即省钱；性能调优可直接降本 |
| 风险 | auto scaling 可能因 DoS/性能回归而**过度扩容**；需监控验证 |
| 建模 | 可直接在真实云上测扩展性，得到实测 knee point（优于理论模型）；也可能发现模型遗漏的 limiter |

- 示例：Pinterest 自动关机 $54/h→$20/h；Shopify 空闲率 61%→19%。
- Bursting：短暂借用空闲 CPU，作为扩容前的缓冲。

### 7.2 多租户（Ch11.1.5）

- 问题：**noisy neighbor**（同宿主机其他租户压满磁盘/网络）；邻居甚至可能在跑微基准故意打满。
- 对策：
  1. **资源控制/性能隔离**（per-tenant CPU/内存/磁盘/网络 limit 或优先级）
  2. **可观测多租户竞争**（取决于虚拟化类型），以便调 limit、平衡租户
- 存储：本地盘（ephemeral，随实例销毁）vs 网络存储（file/block/object，共享设备，**性能可预测性差**，靠缓存与 IOPS 预购缓解）。

### 7.3 虚拟化类型与开销（Ch11.2–11.4）

| 类型 | 说明 | 性能注意 |
|---|---|---|
| Hardware virtualization (Type 1/2, Config A/B) | VM 跑完整 OS 与内核 | 开销来自 I/O 路径、CPU 调度、内存映射等；需看 `%steal` |
| OS virtualization (containers) | 共享宿主内核，namespace + cgroups | 开销极低，但**可观测性受限**、邻居共享页缓存 |
| Lightweight virtualization | 如 gVisor 等 | 介于两者之间 |

云观测要点：
- 容器内可能**无法看到宿主机/其他租户**，某些问题无法从容器内定位（需宿主访问或特权调试容器）。
- 资源控制（cgroups）会先于物理资源成为瓶颈 → USE 必须对**每个 limit**再做一遍。
- `%steal`（被宿主夺走的 CPU）是虚拟化特有的饱和信号。

### 7.4 Kubernetes（Ch11.1.6）

- 调度：依据 CPU/内存 requests 与 limits、taints、label selectors；**当前不限制块 I/O**（blkio 未来可能）→ 磁盘竞争是潜在问题。
- 网络：CNI 插件选择影响性能（Calico=netfilter/iptables，Cilium=BPF）；负载均衡（Cilium 可替代 kube-proxy）。
- HPA 按 CPU/自定义指标扩 Pod。

---
