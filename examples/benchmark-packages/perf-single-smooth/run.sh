#!/usr/bin/env bash
# 单分数性能基准 - 平滑单峰（已知全局最优）
#
# 参数（按顺序，范围均为 0~100）：
#   $1 = x  （最优 60）
#   $2 = y  （最优 40）
#   $3 = z  （最优 70）
#
# 输出：{"score": 数值}，理论最优 = 1100（x=60,y=40,z=70）
#
# 环境变量：
#   BENCH_DURATION  每轮真实负载时长（秒，默认 60；建议 60~300）
#   BENCH_WORKERS   并发负载进程数（默认 CPU 核数）
#   BENCH_NOISE     观测噪声幅度（默认 0，正数时叠加均匀噪声）
set -euo pipefail

DURATION="${BENCH_DURATION:-60}"
WORKERS="${BENCH_WORKERS:-$(nproc 2>/dev/null || echo 2)}"
NOISE="${BENCH_NOISE:-0}"

X="${1:-60}"
Y="${2:-40}"
Z="${3:-70}"

# ---------- 计算分数（高斯单峰，最优 1100） ----------
SCORE=$(awk -v x="$X" -v y="$Y" -v z="$Z" -v noise="$NOISE" 'BEGIN{
  sx=(x-60)/22; sy=(y-40)/22; sz=(z-70)/22;
  g=exp(-0.5*(sx*sx+sy*sy+sz*sz));
  s=100 + 1000*g;
  if (noise > 0) { srand(); s += (rand()*2-1)*noise; }
  if (s < 0) s = 0;
  printf "%.4f", s;
}')

echo "[smooth] param=(${X},${Y},${Z}) score=${SCORE} duration=${DURATION}s workers=${WORKERS}" >&2

# ---------- 真实 CPU 负载（让功耗监控有信号） ----------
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
