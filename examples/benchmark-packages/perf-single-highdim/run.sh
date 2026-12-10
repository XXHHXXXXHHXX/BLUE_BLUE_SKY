#!/usr/bin/env bash
# 单分数性能基准 - 高维（8 维，含 4 个强影响 + 4 个弱影响参数）
#
# 维度由「迭代参数」决定：本脚本按位置参数读取，$1..$8 对应 8 个维度。
# 若某个维度想用「调整命令 sed 替换配置文件」，见 README 的两种接入方式。
#
# 参数（按顺序，范围均为 0~100）：
#   $1 = f1  强影响，最优 30
#   $2 = f2  强影响，最优 70
#   $3 = f3  强影响，最优 50
#   $4 = f4  强影响，最优 20
#   $5 = w1  弱影响，最优 80
#   $6 = w2  弱影响，最优 40
#   $7 = w3  弱影响，最优 60
#   $8 = w4  弱影响，最优 10
#
# 输出：{"score": 数值}
# 理论最优 ≈ 1300（8 个参数全在各自最优时）
#
# 环境变量：
#   BENCH_DURATION   每轮真实负载时长（秒，默认 60）
#   BENCH_WORKERS    并发负载进程数（默认 CPU 核数）
#   BENCH_NOISE      观测噪声幅度（默认 0）
#   BENCH_PARAM_FILE 若设置，则从该文件按行读取参数（每行一个数值），
#                    用于「调整命令 sed 替换配置文件」的接入方式；
#                    未设置时使用位置参数。
set -euo pipefail

DURATION="${BENCH_DURATION:-60}"
WORKERS="${BENCH_WORKERS:-$(nproc 2>/dev/null || echo 2)}"
NOISE="${BENCH_NOISE:-0}"

# ---------- 读取 8 个维度值 ----------
# 仅当显式设置 BENCH_PARAM_FILE 时从文件读取（方式 B）；
# 否则使用位置参数 $1..$8（方式 A，默认）。
if [ -n "${BENCH_PARAM_FILE:-}" ] && [ -f "${BENCH_PARAM_FILE}" ]; then
  # 从配置文件按行读取（每行一个数值，忽略空行与注释）
  mapfile -t VALS < <(grep -vE '^\s*(#|$)' "${BENCH_PARAM_FILE}" | head -8)
  F1="${VALS[0]:-50}"; F2="${VALS[1]:-50}"; F3="${VALS[2]:-50}"; F4="${VALS[3]:-50}"
  W1="${VALS[4]:-50}"; W2="${VALS[5]:-50}"; W3="${VALS[6]:-50}"; W4="${VALS[7]:-50}"
else
  F1="${1:-50}"; F2="${2:-50}"; F3="${3:-50}"; F4="${4:-50}"
  W1="${5:-50}"; W2="${6:-50}"; W3="${7:-50}"; W4="${8:-50}"
fi

SCORE=$(awk -v f1="$F1" -v f2="$F2" -v f3="$F3" -v f4="$F4" \
            -v w1="$W1" -v w2="$W2" -v w3="$W3" -v w4="$W4" -v noise="$NOISE" 'BEGIN{
  # 强影响：4 个高斯峰，幅度 250 各，最优 (30,70,50,20)
  g = 250*exp(-0.5*((f1-30)/18)^2) \
    + 250*exp(-0.5*((f2-70)/18)^2) \
    + 250*exp(-0.5*((f3-50)/18)^2) \
    + 250*exp(-0.5*((f4-20)/18)^2);
  # 弱影响：4 个高斯峰，幅度 50 各，最优 (80,40,60,10)
  small = 50*exp(-0.5*((w1-80)/25)^2) \
        + 50*exp(-0.5*((w2-40)/25)^2) \
        + 50*exp(-0.5*((w3-60)/25)^2) \
        + 50*exp(-0.5*((w4-10)/25)^2);
  s = 100 + g + small;
  if (noise > 0) { srand(); s += (rand()*2-1)*noise; }
  if (s < 0) s = 0;
  printf "%.4f", s;
}')

echo "[highdim] param=(${F1},${F2},${F3},${F4},${W1},${W2},${W3},${W4}) score=${SCORE} duration=${DURATION}s workers=${WORKERS}" >&2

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
