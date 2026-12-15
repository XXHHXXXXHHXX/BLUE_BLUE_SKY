#!/usr/bin/env bash
# 自动挑一个空闲的 bluesky-queue-000~004，跑 SPECCPU2017，
# 只把 intrate 分数输出到 stdout（无任何其他内容）。
#
# 用法:
#   ./run.sh [子项] [其他选项...]
#
# 示例:
#   ./run.sh                          # 跑 intrate 全套（默认目标机 137）
#   ./run.sh 505                      # 跑 505 子项
#   ./run.sh 505 --copies 192         # 指定核数
#   ./run.sh 505 --target 133         # 指定其他已注册的目标机
#   SCORE=$(./run.sh 505 2>/dev/null) # 只取分数
#
# 说明:
#   - 目标机默认 137，可用 --target 指定任意已在平台注册且可达的机器
#   - stdout 只有一个数字(intrate 分数)，其余日志全部走 stderr
set -euo pipefail

BASE="${FE_RUNNER_BASE:-http://141.61.5.137:7000}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ITEM_SCRIPT="${ITEM_SCRIPT:-$SCRIPT_DIR/run-spec2017-item.sh}"

# 默认目标机
DEFAULT_TARGET="137"

usage() { sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'; }

case "${1:-}" in
  -h|--help) usage; exit 0 ;;
esac

[[ -f "$ITEM_SCRIPT" ]] || { echo "找不到脚本: $ITEM_SCRIPT" >&2; exit 1; }
command -v curl   >/dev/null || { echo "需要 curl"   >&2; exit 1; }
command -v python >/dev/null || { echo "需要 python" >&2; exit 1; }

# ---------- 参数: 解析 --target ----------

ARGS=()
CHROOT_GIVEN=0
TARGET="${BLUE_SKY_HOST##*.}"


while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      if [[ -z "${2:-}" ]]; then
        echo "拒绝: --target 需要一个目标机名称" >&2
        exit 2
      fi
      TARGET="$2"
      shift 2 ;;
    --target=*)
      TARGET="${1#--target=}"
      if [[ -z "$TARGET" ]]; then
        echo "拒绝: --target 需要一个目标机名称" >&2
        exit 2
      fi
      shift ;;
    --chroot|--no-chroot)
      # 显式指定时以用户为准
      CHROOT_GIVEN=1
      ARGS+=("$1")
      [[ "$1" == "--chroot" ]] && { ARGS+=("${2:-}"); shift; }
      shift ;;
    *)
      ARGS+=("$1")
      shift ;;
  esac
done

# 默认走 --no-chroot（不假设目标机上有可复用的 SPECCPU chroot）
if [[ "${CHROOT_GIVEN:-0}" -eq 0 ]]; then
  ARGS+=(--no-chroot)
fi

TMPD=$(mktemp -d)
trap 'rm -rf "$TMPD"' EXIT

# ---------- 校验目标机已注册且可达 ----------
curl -sS -m 30 "$BASE/api/v1/targets" -o "$TMPD/targets.json" \
  || { echo "无法连接 $BASE" >&2; exit 1; }

python - "$TMPD/targets.json" "$TARGET" <<'PY' || exit 2
import json, sys

path, name = sys.argv[1], sys.argv[2]
targets = {t["name"]: t for t in json.load(open(path, encoding="utf-8"))}
t = targets.get(name)
if t is None:
    print("拒绝: 平台未注册目标机 %s" % name, file=sys.stderr)
    sys.exit(2)
if t.get("connectivity") != "available":
    print("拒绝: 目标机 %s 当前不可达 (%s)" % (name, t.get("connectivity")), file=sys.stderr)
    sys.exit(2)
PY

# ---------- 找空闲队列 ----------
curl -sS -m 30 "$BASE/api/v1/queues?page=1&page_size=200" -o "$TMPD/queues.json" \
  || { echo "无法连接 $BASE" >&2; exit 1; }

QUEUE=$(python - "$TMPD/queues.json" <<'PY'
import json, sys

ACTIVE = {"queued", "prechecking", "waiting_for_targets", "running"}
BUSY_STATUS = {"running", "scheduled", "needs_migration"}

data = json.load(open(sys.argv[1], encoding="utf-8"))
by_id = {q["queue_id"]: q for q in data.get("items", [])}

for n in range(5):
    qid = "bluesky-queue-%03d" % n
    q = by_id.get(qid)
    if q is None:
        continue
    if q["status"] in BUSY_STATUS:
        continue
    if any(i["status"] in ACTIVE for i in q.get("items", [])):
        continue
    print(qid)
    break
PY
)

if [[ -z "$QUEUE" ]]; then
  echo "没有空闲队列 (bluesky-queue-000~004 全部在跑或不可用)" >&2
  exit 1
fi

echo "使用空闲队列: $QUEUE  子项: $ITEM  目标: $TARGET" >&2

# ---------- 运行 ----------
if ! bash "$ITEM_SCRIPT" "$QUEUE" "$ITEM" --target "$TARGET" "${ARGS[@]+"${ARGS[@]}"}" \
     > "$TMPD/run.out"; then
  echo "运行失败, 最后 20 行输出:" >&2
  tail -20 "$TMPD/run.out" >&2
  exit 1
fi

# ---------- 只取 intrate 分数 ----------
SCORE=$(python - "$TMPD/run.out" <<'PY'
import re, sys

text = open(sys.argv[1], encoding="utf-8", errors="replace").read()
m = re.search(r"^\s*intrate\s+([0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)\s*$", text, re.M)
print(m.group(1) if m else "")
PY
)

if [[ -z "$SCORE" ]]; then
  echo "未能从输出中解析出 intrate 分数, 最后 20 行:" >&2
  tail -20 "$TMPD/run.out" >&2
  exit 1
fi

echo "{\"score\": ${SCORE}}"
