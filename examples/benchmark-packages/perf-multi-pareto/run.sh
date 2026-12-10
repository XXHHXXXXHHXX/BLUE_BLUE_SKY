#!/usr/bin/env bash
# 多分数基准 - 帕累托权衡（性能 vs 功耗）
#
# 参数（按顺序，范围均为 0~100）：
#   $1 = perf_bias  （性能偏向：越高性能越高、功耗越高）
#   $2 = eff_bias   （能效偏向：越高单位功耗性能越好、功耗越低）
#   $3 = cap        （功耗上限档位：越高允许的功耗越高，越低越省电）
#
# 输出命名多分数：
#   {"scores": {"性能": perf, "功耗": power, "能效": perf/power*1000}}
#
# 性能与功耗正相关，形成一条帕累托前沿；cap 越低越省电但性能受限。
# 用于验证：
#   - 加权目标（性能 max + 功耗 min）能否逼近前沿
#   - 不同权重下最优点沿前沿移动
#
# 环境变量：
#   BENCH_DURATION  每轮真实负载时长（秒，默认 60）
#   BENCH_WORKERS   并发负载进程数（默认 CPU 核数）
set -euo pipefail

DURATION="${BENCH_DURATION:-60}"
WORKERS="${BENCH_WORKERS:-$(nproc 2>/dev/null || echo 2)}"

PB="${1:-50}"
EB="${2:-50}"
CAP="${3:-50}"

read -r PERF POWER EFF <<<"$(awk -v pb="$PB" -v eb="$EB" -v cap="$CAP" 'BEGIN{
  # 功耗：随 perf_bias 超线性上升；eff_bias 降功耗；cap 作为功耗上限
  raw_pw = 100 + 500*(pb/100)^1.6;
  pw_cap = 150 + 400*(cap/100);
  pw = (raw_pw < pw_cap ? raw_pw : pw_cap) * (1 - 0.35*(eb/100));
  if (pw < 1) pw = 1;
  # 性能：随 perf_bias 上升；eff_bias 轻微提升；被功耗上限约束（功耗不够则性能受限）
  base_perf = 800 + 1400*(pb/100) + 150*(eb/100);
  # 功耗封顶时性能也按比例受限，保证“低 cap ⇒ 低性能、低功耗”的干净权衡
  if (raw_pw > pw_cap) base_perf = base_perf * (pw_cap / raw_pw);
  perf = base_perf;
  eff = perf / pw * 1000;
  printf "%.2f %.2f %.2f", perf, pw, eff;
}')"

echo "[pareto] param=(pb=${PB},eb=${EB},cap=${CAP}) 性能=${PERF} 功耗=${POWER} 能效=${EFF} duration=${DURATION}s" >&2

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

echo "{\"scores\": {\"性能\": ${PERF}, \"功耗\": ${POWER}, \"能效\": ${EFF}}}"
