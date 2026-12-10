#!/usr/bin/env bash
# 单分数性能基准 - 带无效区域（验证约束修复与失败跳过）
#
# 参数（按顺序，范围均为 0~100）：
#   $1 = x
#   $2 = y
#   $3 = z
#
# 约束：x + y <= 120 且 z >= 20 才有效；违反时输出 score=0 并退出码 0，
# 用于验证寻优的 onInvalid=skip、约束修复（constraints）与“失败点回填”。
# 有效区域内为平滑单峰，最优 x=70,y=40,z=60，理论最优 1050。
#
# 环境变量：
#   BENCH_DURATION  每轮真实负载时长（秒，默认 60）
#   BENCH_WORKERS   并发负载进程数（默认 CPU 核数）
#   BENCH_STRICT    1=违反约束时返回退出码 3（默认 0，仅给 0 分）
set -euo pipefail

DURATION="${BENCH_DURATION:-60}"
WORKERS="${BENCH_WORKERS:-$(nproc 2>/dev/null || echo 2)}"
STRICT="${BENCH_STRICT:-0}"

X="${1:-50}"
Y="${2:-50}"
Z="${3:-50}"

# ---------- 约束判定 ----------
VALID=$(awk -v x="$X" -v y="$Y" -v z="$Z" 'BEGIN{ print (x+y<=120 && z>=20) ? 1 : 0 }')

if [ "$VALID" -eq 0 ]; then
  echo "[constraint] param=(${X},${Y},${Z}) 违反约束 (x+y<=120 且 z>=20)，本点无效" >&2
  if [ "$STRICT" = "1" ]; then
    echo "{\"score\": 0}"
    exit 3
  fi
  echo "{\"score\": 0}"
  exit 0
fi

SCORE=$(awk -v x="$X" -v y="$Y" -v z="$Z" 'BEGIN{
  sx=(x-70)/20; sy=(y-40)/20; sz=(z-60)/25;
  g=exp(-0.5*(sx*sx+sy*sy+sz*sz));
  printf "%.4f", 100+950*g;
}')

echo "[constraint] param=(${X},${Y},${Z}) 有效 score=${SCORE} duration=${DURATION}s" >&2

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
