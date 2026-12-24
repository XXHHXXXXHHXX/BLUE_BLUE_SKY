---
name: chip-coherence
description: "Kunpeng920(CPU-X) 芯片级缓存一致性缺陷——内核 rq->lock 临界区写静默丢失导致 hard lockup/NULL deref/list BUG 的根因分析与复现指南。当要分析内核崩溃 vmcore、定位多 CPU 同期 hard LOCKUP、排查 rq->lock/qspinlock 僵尸锁、写用户态跨核 store 可见性复现代码、采集 SOC 级 perf（L3/DDRC/HHA-MATA）、判定 F1–F5 家族归属时使用。触发词：芯片一致性、rq->lock、qspinlock、hard LOCKUP、store 丢失、xchg_tail、MCS 链、僵尸锁、vmcore、crash、perf ddrc、HHA、MATA、L3、Kunpeng、CPU-X、48-71。"
---

# 芯片一致性缺陷（CPU-X 临界区写丢失）分析与复现指南

这是一份「已有一份极其详尽的根因分析报告 + 真实崩溃现场 + 真实复现分析机」的实战指南。
目标：让蓝天能读懂现场证据、在分析机上写用户态代码尝试复现、采集 SOC 级 perf 佐证，
最终定位「临界区内一笔内存写为何会静默丢失」。

## 一、先读什么（按需加载）

- 完整分析报告：`readSkill file=references/problem-analysis-report.txt`（**约 878 行/85KB，别一次性全读**，
  会撑爆上下文）。正确做法：先按下面的章节速览定位，再用 `readFile startLine/endLine` 或 `searchFiles` 只读需要的段落。
  - 0 结论摘要（1-37 行）：一句话结论 + 分层判定 + 关键数字
  - §1 家族全景与 F1–F5 判据（38-204）：写语义×粒度矩阵、放大链
  - §2 四类致命形态 × 双标签（205-280）：39 案分类
  - §3 两个正交维度、S01 定位（281-349）
  - §4 hard lockup 六维细分（350-413）
  - §5 S01 个案深剖（414-540）：**24 CPU 锁字表、MCS 链验证、调用栈**，最关键
  - §6 定量反证（541-591）：负载/硬件排除
  - §7 复现用例集评估与差距（592-715）
  - §8 结论建议与下一步验证动作（716-878）：P0/P1 动作
  工作目录里通常也有一份 `problem-analysis-report.txt`（同内容），可用 readFile 按行读、searchFiles 搜关键词（如 `xchg_tail`、`3b`、`MCS`、`锁字`）。
  **先读 §0 + §5 就够动手了；需要细节再按行读其他章节。**
- SOC 级 perf 事件表（采集指标的中文解释）：
  - `references/ddrc-events.csv`  —— DDRC（内存控制器）PMU 事件 0x00–0xFF
  - `references/l3-events.csv`    —— L3 缓存 CPIPE/SPIPE 事件
  - `references/hha-mata-events.csv` —— HHA（MATA，连接 L3 与 DDRC 的一致性管理模块）事件
    （含 ReadS/ReadE/CleanUnique/WriteUnique/BackInvalid 等一致性维护操作）
- 采集脚本：`references/generate_all.sh`（-m data/csv/tma，-c l3/hha/pa/ddrc），
  `references/tracetag.sh`（按 tracetag 过滤读/写/atomic 请求），
  `references/perf_{l3,ddrc,hha}_general.sh`（各模块 perf 封装）。

## 二、核心结论（一句话）

CPU-X（Kunpeng920，MIDR=0x481FD010）平台的**临界区内内存写会以极低概率静默丢失**，
未生效于全局一致性域 → 留下锁字残留（僵尸锁）/链表断链/计数器失配 → 运行时代码消费失配值
→ 以 hard lockup 锁风暴 / NULL 解引用 / list BUG 三种形态引爆整机。

**关键机制（S01 现场，必记）**：
- 24 个 CPU（48–71）同一毫秒卡死在 `queued_spin_lock_slowpath`。
- 23 个走负载均衡路径 `newidle_balance → load_balance → find_busiest_group → update_nohz_stats →
  update_blocked_averages → rq_lock`（跨核取远端 rq->lock，这是 rq->lock 跨核写最频繁的点）。
- 第 24 个（CPU 60 idle swapper）走 scheduler_tick 抢本核锁。
- **决定性证据**：24 把锁全部 `locked=1, pending=1, idx=0`——队列只有自己一个元素，
  属主既不在崩溃 CPU 中、也不在排队，锁被「不可能再释放的持有者」攥住 = 锁属主已丢失。

## 三、判据（F1–F5，判定是否同族）

- **F1** CPU-X 平台（MIDR=0x481FD010，BOARD-E*/OEM-10 系列）；
- **F2** 丢失发生在单 CPU 临界区内的写（持锁状态下，中途无其他 CPU 介入改该数据结构）；
- **F3** 程序序相邻的其他 store 正常落地（排除「整段没执行」「被编译器优化掉」）；
- **F4** 运行期无 MCE/EDAC/RAS 前驱（排除内存硬件/ECC 报错）；
- **F5** 运行时代码曾消费丢失前/后的值（证明丢失在运行期真实生效，不是转储伪影）。

一线 30 秒判据：**寄存器 x20 & 0xff == 0x01**（锁字低字节 locked+pending 都=1）。
x0/x6 逐核不同 → 各抢各的锁；x6 = &rq->lock；相邻 CPU 的 rq 地址 stride = **0xa0000**（640KB）。

## 四、写语义 × 粒度（排除「某条指令缺陷」）

已观测的丢失覆盖：普通 store（8B/相邻双 u32/跨缓存行 32B 扇区/cpumask 位图）、
释放 store（1B unlock 字节 stlrb）、原子交换写半（16bit xchg_tail，S01 即此类）、
RMW 写回。四种写语义、七种粒度、三种指令全部丢过 → 根因在**写路径/缓存一致性子系统**，
不在指令实现或编译器。**这也是为什么所有「查 MCE」的排查都得出否定结论。**

## 五、可用资源

### 1) 分析机 `analysis-252`（可写，用 remotePut/remoteExec）
- Kunpeng920 128 核 4 NUMA（0-31/32-63/64-95/96-127，32 核/节点，与 S01 布局吻合），941G 内存。
- 有 gcc 7.3、perf 4.19.90、crash、gdb。
- 工作目录 `/root/chip_repro`（remotePut 写代码到这里，remoteExec 编译运行）。
- 用途：写用户态跨核 store 可见性/MCS 锁/rq_lock 争用复现程序、编译、跑 perf 采 DDRC/HHA/L3。

### 2) vmcore 存档机 `vmcore-195`（只读，用 remoteExec 读命令 / remoteGet 读文件）
- `/data` 下 2.1T 归档：`00_vmcore_crash_playbook.md`（60 案台账/速查）、各案 vmcore + 匹配 vmlinux +
  vmcore-dmesg.txt。`/data/vmlinux/file/` 存放各内核版本 vmlinux。
- **只读**：remoteExec 只允许读类白名单命令；remoteGet 读文件；远程写一律拒绝（`> file` / rm / gcc 等一律拦）。

#### ★ 真实崩溃现场（现成、可直接分析，优先用它做根因佐证）
`/data/hard_lockup/vmcore-20261114-004311-hard_lockup/vmcore`（522M）
- 匹配 vmlinux：`/data/vmlinux/file/vmlinux-4.19.90-89.17.v2401.ky10`
- 纯文本 dmesg：`/data/hard_lockup/vmcore-dmesg-20261114-004311-hard_lockup.txt`（**先读它，不用 crash 就能拿到 90% 证据**）
- 现场：kernel 4.19.90-89.17，uptime 8871s，**7 个 CPU（4,8,9,10,13,15,17）同一毫秒 hard LOCKUP**，
  全部 `pc: queued_spin_lock_slowpath+0x204/0x3c8`，最后 `Kernel panic - not syncing: Hard LOCKUP`。
  这是与 S01 同族（F1 × 锁位点）的真实案例。
- 分析入口（按性价比）：
  1) **先 remoteGet 读 dmesg 文本**，grep `hard LOCKUP`/`queued_spin_lock_slowpath`/`x20`/`Call trace`，
     直接拿 7 个 CPU 的寄存器与调用栈 —— 快、无 crash 启动开销。
  2) 需要看锁字/MCS 链再用 crash。**crash 加载这个 522M dump 约需 4~5 分钟**（别用短 timeout，
     用 `timeout 520` + remoteExec timeoutMs 拉满；一次加载里连跑多条命令，不要反复加载）。
     典型命令（CPU 用 `-c`）：
     `crash -s <vmlinux> <vmcore> -c "bt -c 4; bt -c 8; p ((struct rq *)cpu_rq(4))->lock"`
- 判据（报告 §5）：qspinlock 锁字 `x20 & 0xff == 0x01`（locked+pending 都=1，idx=0 属主丢失）；
  调用链 23/24 走 `load_balance→find_busiest_group→update_nohz_stats→update_blocked_averages→rq_lock`；
  x6=&rq->lock 逐核 stride=0xa0000。详见报告 §5（414-540 行）。
- 其他案：`/data/hard_lockup/` 下还有农行/宁波/中央国债/广发/北京银行等多案，目录可能含空格（用引号）。

## 六、复现思路（写用户态代码，在 252 上跑）

报告 §7 给了现成方向和已知差距，按优先级：

1. **跨核 store 可见性**（最贴近根因，store_loss MODE0）：
   CPU A 持锁写一个值 + release fence，CPU B 持同一把锁读，校验 B 是否看到 A 的写。
   反复、大量、固定少量 cacheline slot、轮换 writer CPU，统计「丢失」次数。
2. **MCS 排队锁 + store 丢失**（mcs_lock.h 思路）：用户态复刻内核 qspinlock 的 MCS 排队，
   在 unlock 时对 tail 做原子写半（xchg_tail 对应），观察是否会 wedge（锁永不释放）。
3. **同 cacheline / 32B 扇区 / cpumask 位图** 的多核并发写 + 校验（覆盖不同粒度）。
4. **rq_lock 负载均衡争用**（若可跑内核模块或 ftrace）：制造远端 idle 核 + blocked load 持续变化。

采集佐证：复现程序跑的同时，用 perf 采 DDRC/HHA 事件（尤其 HHA 的 ReadS/ReadE/CleanUnique/
BackInvalid/WB 等一致性维护操作计数，以及 DDRC 的读写命令数），看异常是否与「本该落地的写没落地」相符。
注意：**先探单轮耗时和稳态**，不要一上来全 CPU 满压（报告 S01 负载仅 4.83%，高负载反而不出 hard lockup）。

## 七、写代码与长任务的工程纪律（重要，避免卡死）

复现程序动辄 200~300 行，**不要一次性生成整段大代码**——当前模型是推理模型，思考与
正文共享输出预算（max_tokens），一次性写大文件很容易：① 预算全被思考吃掉 → 正文为空
（finish_reason=length）；② 生成过久 → 请求超时 → 供应商返回 error。正确做法是**增量写**：

1. **先写骨架**：用 remotePut 只写最小可编译骨架（约 30~60 行：头文件、线程函数空壳、
   main 解析参数、`return 0`），立刻 remoteExec `gcc -O2 -pthread -o x x.c` 确认能编译。
2. **分块扩展**：远程写只有 remotePut（整文件覆盖）和 remoteExec（可 `cat >> f.c <<'EOF'` 追加），
   没有本地 editFile。所以**一次只生成一小段**：要么 remotePut 重写整文件但每次都保持小体量，
   要么 remoteExec 用 heredoc 追加一个函数。补完就 gcc 编译，错了就改。
   绝不要在一次工具调用里堆几百行——那正是触发 length/超时的根源。
3. **控制读报告体积**：只读 §5（414-540）或 searchFiles 命中行，别把 85KB 全读进来。
4. **长跑后台化**：`nohup ./x > out.log 2>&1 &` 再轮询，别让 SSH/工具调用阻塞在长跑上。
5. 若某次生成仍返回 `finish_reason=error` 或空正文，把任务拆更小、减少单次输出，重试。

## 八、纪律与边界

- 报告结论置信上限是「平台硬件层 MEDIUM-HIGH」：软件转储看不到一致性域微状态，
  突破需要硬件侧介入。蓝天应如实标注「这是推定，需硬件侧确认」。
- 分析机可写、vmcore 机只读，严格遵守。不要在 vmcore 机上写任何东西（会破坏共享归档）。
- 派长任务用 `nohup … &` 后台 + 轮询，别阻塞 SSH。
- 每验证一个假设就 forkBranch 记一笔，多条假设对比后 mergeBranches，让用户看清研究路径。
