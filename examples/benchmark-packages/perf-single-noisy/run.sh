#!/usr/bin/env bash
# 单分数性能基准 - 带噪声（验证抗噪与重复评估）
#
# 参数（按顺序，范围均为 0~100）：
#   $1 = x  （最优 55）
#   $2 = y  （最优 45）
#
# 真实目标平滑单峰，但每次评估叠加较大观测噪声，
# 用于验证代理模型的 noise 参数、EI 探索强度与重复评估策略。
# 理论最优（无噪声）= 1000
#
# 环境变量：
#   BENCH_DURATION  每轮真实负载时长（秒，默认 60）
#   BENCH_WORKERS   并发负载进程数（默认 CPU 核数）
#   BENCH_NOISE     观测噪声幅度（默认 80，标准差近似）
set -euo pipefail

DURATION="${BENCH_DURATION:-60}"
WORKERS="${BENCH_WORKERS:-$(nproc 2>/dev/null || echo 2)}"
NOISE="${BENCH_NOISE:-80}"

X="${1:-50}"
Y="${2:-50}"

SCORE=$(awk -v x="$X" -v y="$Y" -v noise="$NOISE" 'BEGIN{
  sx=(x-55)/25; sy=(y-45)/25;
  g=exp(-0.5*(sx*sx+sy*sy));
  s=100 + 900*g;
  if (noise > 0) {
    # 用两个均匀分布近似正态（Irwin–Hall），避免依赖 gawk 的 randn
    srand();
    n=((rand()+rand()+rand()+rand()+rand()+rand())-3.0)*(noise/1.732);
    s += n;
  }
  if (s < 0) s = 0;
  printf "%.4f", s;
}')

echo "[noisy] param=(${X},${Y}) true~$(awk -v x="$X" -v y="$Y" 'BEGIN{printf "%.1f",100+900*exp(-0.5*(((x-55)/25)^2+((y-45)/25)^2))}') observed=${SCORE} noise=${NOISE}" >&2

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
