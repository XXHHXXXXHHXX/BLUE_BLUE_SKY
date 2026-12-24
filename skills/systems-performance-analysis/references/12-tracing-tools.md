# 动态追踪工具分场景速查（perf / Ftrace / BCC / bpftrace）

> 来源：原书 Ch13 perf、Ch14 Ftrace、Ch15 BPF、附录 C。
> 用途：需要动态追踪时，按任务选工具与命令。所有命令在 Bash 中执行。

## 选型

| 需求 | 首选 |
|---|---|
| CPU 采样/PMC/调度分析 | **perf**（最适合 CPU） |
| 内核函数调用链、tracepoint 过滤/统计 | **Ftrace / trace-cmd** |
| 现成单用途工具（延迟直方图、慢操作、off-CPU） | **BCC**（`biolatency`/`runqlat`/`offcputime`/`ext4slower`…） |
| 临时自定义一行脚本 | **bpftrace** |
| 无 BPF 的旧内核 | perf-tools（基于 Ftrace） |

BCC vs bpftrace：BCC 适合复杂带选项的工具（Python/Lua/C + C 内核态，~228 行）；bpftrace 适合 ad hoc（~28 行，文本/JSON 输出，无库）。

---

## perf（Ch13）

### 事件源
`perf list` 查看：Hardware events（cycles/cache-misses/branch-misses）、Software events（context-switches/cpu-clock）、Tracepoints（`sched:*`/`block:*`/`syscalls:*`）、Probe events（kprobe/uprobe/USDT）、PMC。

### 常用命令
```bash
# 计数（PMC / 事件）
perf stat command
perf stat -p PID
perf stat -a sleep 5
perf stat -e LLC-loads,LLC-load-misses,LLC-stores command
perf stat -e raw_syscalls:sys_enter -I 1000 -a      # 每秒 syscall
perf stat -e 'block:*' -a sleep 10                  # 块 I/O 事件速率
perf stat -e cs -a -I 1000                          # 每秒上下文切换

# CPU 采样 + 火焰图
perf record -F 99 -a -g -- sleep 30                 # 系统级 99Hz 栈采样
perf record -F 99 -p PID --call-graph dwarf sleep 10  # 用 dwarf 展开栈
perf record -F 99 -e cpu-clock --cgroup=<path> -a sleep 10  # 按 cgroup 采容器
perf record -e LLC-load-misses -c 100 -ag sleep 5   # 每 100 次 LLC miss 采样
perf report --stdio
perf script | stackcollapse-perf.pl | flamegraph.pl > out.svg
perf script report flamegraph                       # Linux 5.8+

# 事件追踪
perf record -e sched:sched_switch -a -g sleep 1      # 上下文切换 + 栈
perf record -e sched:sched_process_exec -a           # 新进程
perf record -e block:block_rq_issue,block:block_rq_complete -a
perf record -e block:block_rq_issue --filter 'bytes >= 65536'
perf trace -e block:block_rq_issue                   # 实时输出
perf trace                                           # 实时 syscall（默认）

# 动态探针
perf probe --add tcp_sendmsg
perf probe 'tcp_sendmsg bytes=%cx'                   # 给参数起别名
perf record -e probe:tcp_sendmsg --filter 'bytes > 100'
perf probe 'tcp_sendmsg%return $retval'              # 返回值
perf probe -x /lib/x86_64-linux-gnu/libc.so.6 --add fopen  # 用户态函数
```

要点：
- `-a` 在 Linux 4.11+ 是默认。
- `-F 99` 取 99Hz 避开锁步偏差；生产可降频延长时间。
- `-g` 栈展开需 frame pointer；否则用 `--call-graph dwarf`（需 debuginfo）或 `lbr`（Intel）。
- PMC overflow 采样有 skid/乱序风险 → Intel 用 PEBS（`-e cycles:up`）。

---

## Ftrace / trace-cmd（Ch14）

tracefs 挂在 `/sys/kernel/debug/tracing`（新：`/sys/kernel/tracing`）。
可用 tracer：`function`、`function_graph`、`wakeup`、`wakeup_rt`、`irqsoff`、`preemptoff`、`hwlat`、`blk`。

### trace-cmd（推荐，perf 风格）
```bash
trace-cmd list
trace-cmd list -t                                   # 列出 tracers
trace-cmd list -e syscalls:                         # 列出 syscall tracepoint

# 函数追踪
trace-cmd record -p function -l 'tcp_*' sleep 10
trace-cmd record -p function -l 'vfs_*' -P 21124     # 指定 PID
# 调用图
trace-cmd record -p function_graph -g do_nanosleep sleep 10
# 事件追踪
trace-cmd record -e sched_process_exec
trace-cmd record -e block_rq_issue -T                # 带内核栈
trace-cmd record -e syscalls -F ls                   # 跟踪某命令的所有 syscall
trace-cmd report
```

### tracefs 直接使用（hist trigger 做内核内聚合）
```bash
echo 'hist:key=common_pid' > events/raw_syscalls/sys_enter/trigger
cat events/raw_syscalls/sys_enter/hist
echo '!hist:key=common_pid' > events/raw_syscalls/sys_enter/trigger  # 删除

# function_graph
echo function_graph > current_tracer
echo do_nanosleep > set_graph_function
cat trace
```

### hwlat（硬件延迟检测，检测外部扰动）
```bash
echo hwlat > current_tracer
# 参数：/sys/kernel/debug/tracing/hwlat_detector 的 width / window
```
注：作者把 hwlat 归为微基准而非纯观测工具。

### 特殊 tracer
- `wakeup` / `wakeup_rt`：测最大调度延迟。
- `irqsoff` / `preemptoff` / `preemptirqsoff`：测关中断/关抢占的最长区间（需 `CONFIG_PREEMPTIRQ_EVENTS`）。

---

## BCC（Ch15）

安装：包 `bcc-tools` / `bpfcc-tools`；需内核 ≥4.4（多数工具需 ≥4.9）与 `CONFIG_BPF*`。

### 单用途工具（按资源）
| 资源 | 工具 |
|---|---|
| CPU | `cpudist`（on/off-CPU 直方图）、`runqlat`（调度延迟）、`runqlen`、`runqslower`、`cpuunclaimed`、`llcstat`、`hardirqs`/`softirqs` |
| 内存 | `memleak`、`drsnoop`（直接回收）、`oomkill`、`kmem` |
| 文件系统 | `ext4dist`/`xfsdist`/`btrfsdist`/`zfsdist`/`nfsdist`（延迟直方图）、`*slower`（慢操作）、`opensnoop`、`filelife`、`syncsnoop` |
| 磁盘 | `biolatency`、`biosnoop`、`biotop`、`bitesize` |
| 网络 | `tcplife`、`tcptop`、`tcpretrans`、`gethostlatency` |
| 进程/调度 | `execsnoop`、`syscount`、`offcputime`、`offwaketime`、`wakeuptime` |
| 锁 | `klockstat` |
| DB | `dbslower`、`dbstat`、`mysqld_qslower` |

示例：
```bash
biolatency -mF                 # 磁盘 I/O 延迟直方图，按 flags 分组
runqlat 10 1                   # 10 秒调度延迟分布
offcputime -p PID 30           # off-CPU 栈
execsnoop                      # 短命进程
tcplife                        # TCP 会话生命周期
```

### 多用途工具
`funccount`（函数计数）、`funcslower`（慢函数）、`funclatency`（函数延迟直方图）、`stackcount`（栈计数）、`trace`（任意函数+过滤）、`argdist`（参数分布）。

```bash
funccount -i 1 'tcp_send*'          # TCP send 调用速率
stackcount t:block:block_rq_insert  # 谁发起块 I/O
stackcount -P ip_output             # 谁发 IP 包（含 PID）
trace 'do_sys_open "%s", arg2'      # 带文件名
argdist -H 'r::vfs_read()'          # 读返回大小分布
```

---

## bpftrace（Ch15）

适用：临时自定义一行/短脚本；输出文本或 JSON；支持 count/sum/avg/min/max/hist/lhist。

```bash
# CPU
bpftrace -e 'tracepoint:syscalls:sys_enter_execve { join(args->argv); }'
bpftrace -e 'profile:hz:99 { @[comm] = count(); }'
bpftrace -e 'profile:hz:49 { @[kstack, ustack, comm] = count(); }'
bpftrace -e 'tracepoint:sched:sched_switch { @[kstack] = count(); }'   # off-CPU 栈
bpftrace -e 'kprobe:vfs_* { @[func] = count(); }'

# 内存
bpftrace -e 'u:/lib/x86_64-linux-gnu/libc.so.6:malloc { @[ustack, comm] = sum(arg0); }'  # 高开销
bpftrace -e 't:kmem:kmem_cache_alloc { @bytes[kstack] = sum(args->bytes_alloc); }'
bpftrace -e 'software:page-fault:1 { @[comm, pid] = count(); }'
bpftrace -e 't:exceptions:page_fault_user { @[ustack, comm] = count(); }'
bpftrace -e 'kprobe:swap_readpage { @[comm, pid] = count(); }'

# 文件系统
bpftrace -e 't:syscalls:sys_enter_openat { printf("%s %s\n", comm, str(args->filename)); }'
bpftrace -e 't:syscalls:sys_enter_read { @ = hist(args->count); }'
bpftrace -e 't:syscalls:sys_exit_read /args->ret < 0/ { @[- args->ret] = count(); }'
bpftrace -e 'kprobe:ext4_file_read_iter { @[ustack, comm] = count(); }'

# 磁盘
bpftrace -e 't:block:block_rq_issue { @bytes = hist(args->bytes); }'
bpftrace -e 't:block:block_rq_issue { @[ustack] = count(); }'
bpftrace -e 't:block:block_rq_complete /args->error/ { printf("dev %d type %s error %d\n", args->dev, args->rwbs, args->error); }'

# 网络
bpftrace -e 'k:sock_sendmsg,k:sock_recvmsg { @[func, pid, comm] = count(); }'
bpftrace -e 'k:tcp_sendmsg { @send_bytes = hist(arg2); }'
bpftrace -e 'kr:tcp_recvmsg /retval >= 0/ { @recv_bytes = hist(retval); }'
bpftrace -e 't:tcp:tcp_retransmit_* { @[probe, ntop(2, args->saddr)] = count(); }'
bpftrace -e 't:net:net_dev_xmit { @[kstack] = count(); }'
```

注意：可能依赖特定 tracepoint/函数/内核版本/配置；高开销命令（malloc 追踪、`tcp_*` 全函数、驱动全函数）需谨慎，生产前评估。

---

## 生产使用铁律
1. 动态追踪有开销，**生产前先测试环境评估**。
2. 事件频率极高（调度、syscall、网络包）→ 优先内核聚合（BPF map / hist trigger），不要全部 dump 到用户态。
3. 缺符号/栈：装 debuginfo 或启用 frame pointer。
4. 容器内权限受限 → 需特权调试容器或宿主访问。
