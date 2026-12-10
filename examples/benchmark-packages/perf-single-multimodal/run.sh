#!/usr/bin/env bash
# 单分数性能基准 - 多峰（易陷入局部最优）
#
# 参数（按顺序，范围均为 0~100）：
#   $1 = x  （全局最优 25）
#   $2 = y  （全局最优 80）
#
# 目标含多个局部极大，考验算法的全局探索能力。
# 理论全局最优 = 1200（x=25, y=80）
#
# 环境变量：
#   BENCH_DURATION  每轮真实负载时长（秒，默认 60）
#   BENCH_WORKERS   并发负载进程数（默认 CPU 核数）
#   BENCH_NOISE     观测噪声幅度（默认 0）
set -euo pipefail

DURATION="${BENCH_DURATION:-60}"
WORKERS="${BENCH_WORKERS:-$(nproc 2>/dev/null || echo 2)}"
NOISE="${BENCH_NOISE:-0}"

X="${1:-50}"
Y="${2:-50}"

SCORE=$(awk -v x="$X" -v y="$Y" -v noise="$NOISE" 'BEGIN{
  # 全局峰：x=25,y=80，高 1000；两个局部峰：x=80,y=20 / x=15,y=15，高 600/500
  g1=1000*exp(-0.5*(((x-25)/12)^2+((y-80)/12)^2));
  g2=600 *exp(-0.5*(((x-80)/14)^2+((y-20)/14)^2));
  g3=500 *exp(-0.5*(((x-15)/16)^2+((y-15)/16)^2));
  base=100;
  s=base+g1+g2+g3;
  if (noise > 0) { srand(); s += (rand()*2-1)*noise; }
  if (s < 0) s = 0;
  printf "%.4f", s;
}')

echo "[multimodal] param=(${X},${Y}) score=${SCORE} duration=${DURATION}s workers=${WORKERS}" >&2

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

echo "{\"score\": ${SCORE}}"
