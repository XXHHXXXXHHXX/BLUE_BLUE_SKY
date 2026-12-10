#!/usr/bin/env bash
# 多分数基准 - 能效比（吞吐 + 功耗 + 能效）
#
# 参数（按顺序，范围均为 0~100）：
#   $1 = freq   （频率档位，越高吞吐越高、功耗越高）
#   $2 = cores  （核数档位）
#   $3 = turbo  （加速档位，提升吞吐但功耗超线性增长）
#
# 输出命名多分数：
#   {"scores": {"吞吐": t, "功耗": p, "能效比": t/p*1000}}
#
# 能效比在中间偏高档位最高：频率/核数过高时功耗增长快于吞吐，能效下降。
# 用于验证“多任务能效比”类目标（吞吐↑、功耗↓，或直接最大化能效比）。
#
# 环境变量：
#   BENCH_DURATION  每轮真实负载时长（秒，默认 60）
#   BENCH_WORKERS   并发负载进程数（默认 CPU 核数）
set -euo pipefail

DURATION="${BENCH_DURATION:-60}"
WORKERS="${BENCH_WORKERS:-$(nproc 2>/dev/null || echo 2)}"

FREQ="${1:-50}"
CORES="${2:-50}"
TURBO="${3:-50}"

# ---------- 计算吞吐 / 功耗 / 能效比 ----------
read -r THROUGHPUT POWER EFF <<<"$(awk -v f="$FREQ" -v c="$CORES" -v t="$TURBO" 'BEGIN{
  # 吞吐：随频率、核数、turbo 单调上升，边际递减
  th = 1000 * (0.3 + 0.7*(f/100)) * (0.4 + 0.6*(c/100)) * (1 + 0.25*(t/100));
  # 功耗：基础 + 频率超线性 + 核数线性 + turbo 超线性
  pw = 80 + 260*(f/100)^1.8 + 160*(c/100) + 220*(t/100)^2.5;
  eff = th / pw * 1000;
  printf "%.2f %.2f %.2f", th, pw, eff;
}')"

echo "[efficiency] param=(freq=${FREQ},cores=${CORES},turbo=${TURBO}) 吞吐=${THROUGHPUT} 功耗=${POWER} 能效比=${EFF} duration=${DURATION}s" >&2

if command -v timeout >/dev/null 2>&1 && command -v yes >/dev/null 2>&1; then
  pids=()
  for _ in $(seq 1 "$WORKERS"); do
    timeout "$DURATION" yes >/dev/null 2>&1 &
    pids+=("$!")
  done
  wait "${pids[@]}" 2>/dev/null || true
else
  end=$(( $(date +%s) + DURATION ))
  while [ "$(date +%s)" -lt "$end" ]; do :; done
fi

echo "{\"scores\": {\"吞吐\": ${THROUGHPUT}, \"功耗\": ${POWER}, \"能效比\": ${EFF}}}"
