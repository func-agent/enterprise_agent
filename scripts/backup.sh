#!/usr/bin/env bash
#
# 平台备份脚本 —— PostgreSQL + 对象存储（含**策略文档**）+ Infinity 数据目录。
#
# ## 为什么必须有这个脚本
#
# 此前仓库里**没有**可执行的备份入口：恢复演练只存在于
# `tests/storage-migration-backup.test.ts`（覆盖 PG/SQLite 的结构与数据），
# **不覆盖对象存储**。而第二轮修复把**安全策略**持久化到了对象存储
# （`policy/active.json`）⇒ 只恢复 PG 的话，策略会静默回到内置默认
# —— 这正是最不能接受的恢复形态（安全配置在灾难后悄悄失效）。
#
# ## 用法
#
#   bash scripts/backup.sh                     # 真备份到 ./data/backups/<时间戳>
#   bash scripts/backup.sh --out /mnt/nas/bk    # 指定目录
#   bash scripts/backup.sh --plan              # 只打印计划（JSON），不动任何数据
#
# ## 数据来源（环境变量）
#
#   POSTGRES_URL            完整连接串（优先）
#   PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE  或按分量拼
#   MINIO_ENDPOINT/MINIO_PORT/MINIO_ACCESS_KEY/MINIO_SECRET_KEY/MINIO_BUCKET
#   INFINITY_DATA_DIR       Infinity 数据目录（可空 ⇒ 跳过该目标）
#   PG_CONTAINER            用 docker exec 兜底取 PG（未装本地 pg_dump 时）
#
# ## 退出码
#
#   0 成功（或 --plan 成功）  1 失败
set -euo pipefail

PLAN_ONLY=0
OUT_DIR=""
SKIP_OBJECTS=0

die() { echo "备份失败：$*" >&2; exit 1; }
log() { echo "[backup] $*" >&2; }

while [ $# -gt 0 ]; do
  case "$1" in
    --plan) PLAN_ONLY=1; shift ;;
    --out) OUT_DIR="${2:-}"; [ -n "$OUT_DIR" ] || die "--out 缺少目录"; shift 2 ;;
    --skip-objects) SKIP_OBJECTS=1; shift ;;
    -h|--help) sed -n '2,30p' "$0"; exit 0 ;;
    *) die "未知参数：$1（可用：--plan / --out <目录> / --skip-objects）" ;;
  esac
done

# —— 目标解析 ——
PG_URL="${POSTGRES_URL:-}"
if [ -z "$PG_URL" ] && [ -n "${PGHOST:-}" ]; then
  PG_URL="postgresql://${PGUSER:-postgres}:${PGPASSWORD:-postgres}@${PGHOST}:${PGPORT:-5432}/${PGDATABASE:-eap}"
fi
MINIO_HOST="${MINIO_ENDPOINT:-127.0.0.1}"
MINIO_PORT="${MINIO_PORT:-9000}"
MINIO_BUCKET="${MINIO_BUCKET:-eap-audit}"
INFINITY_DIR="${INFINITY_DATA_DIR:-}"

have_pg_dump=0
command -v pg_dump >/dev/null 2>&1 && have_pg_dump=1

# —— 计划输出（CI 可校验；不碰任何数据）——
if [ "$PLAN_ONLY" = "1" ]; then
  cat <<JSON
{
  "mode": "plan",
  "targets": [
    { "name": "postgres", "kind": "pg_dump", "available": ${have_pg_dump}, "command": "pg_dump -Fc -f <out>/platform.dump <POSTGRES_URL>" },
    { "name": "objects", "kind": "mc_mirror", "skipped": ${SKIP_OBJECTS}, "bucket": "${MINIO_BUCKET}", "endpoint": "${MINIO_HOST}:${MINIO_PORT}", "includes": ["policy/active.json", "audit/"] },
    { "name": "infinity", "kind": "tar", "dir": "${INFINITY_DIR}", "skipped": $([ -n "$INFINITY_DIR" ] && echo false || echo true) }
  ],
  "manifest": "manifest.json",
  "checksums": "sha256"
}
JSON
  exit 0
fi

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
[ -n "$OUT_DIR" ] || OUT_DIR="./data/backups/$STAMP"
mkdir -p "$OUT_DIR"
log "备份目录：$OUT_DIR"

# —— 1) PostgreSQL ——
if [ -z "$PG_URL" ]; then
  die "未配置 POSTGRES_URL（或 PGHOST 等分量），无法备份元数据库"
fi
if [ "$have_pg_dump" = "1" ]; then
  log "pg_dump 元数据库…"
  pg_dump -Fc -f "$OUT_DIR/platform.dump" "$PG_URL"
elif [ -n "${PG_CONTAINER:-}" ]; then
  log "用容器 $PG_CONTAINER 内的 pg_dump…"
  docker exec "$PG_CONTAINER" pg_dump -Fc "$PG_URL" > "$OUT_DIR/platform.dump"
else
  die "既没有本地 pg_dump，也没配置 PG_CONTAINER（见 docs/operations.md 备份章节）"
fi
[ -s "$OUT_DIR/platform.dump" ] || die "PG 备份产物为空"

# —— 2) 对象存储（含策略文档 policy/active.json）——
if [ "$SKIP_OBJECTS" = "0" ]; then
  if ! command -v mc >/dev/null 2>&1; then
    die "缺少 mc 客户端（MinIO）：对象存储没备 ⇒ 恢复后策略会回到内置默认，不允许跳过"
  fi
  log "mc mirror 对象存储（含 policy/ 前缀）…"
  MC_ALIAS="eap-backup-$$"
  mc alias set "$MC_ALIAS" "$MINIO_HOST" "$MINIO_ACCESS_KEY" "$MINIO_SECRET_KEY" >/dev/null
  mkdir -p "$OUT_DIR/objects"
  mc mirror --overwrite "$MC_ALIAS/$MINIO_BUCKET" "$OUT_DIR/objects" >/dev/null
  mc alias rm "$MC_ALIAS" >/dev/null 2>&1 || true
  if [ ! -f "$OUT_DIR/objects/policy/active.json" ]; then
    log "提示：本次备份里没有 policy/active.json（尚未配置过策略，或该实例用文件持久化）"
  fi
fi

# —— 3) Infinity 数据目录 ——
if [ -n "$INFINITY_DIR" ] && [ -d "$INFINITY_DIR" ]; then
  log "打包 Infinity 数据目录…"
  tar -czf "$OUT_DIR/infinity.tar.gz" -C "$(dirname "$INFINITY_DIR")" "$(basename "$INFINITY_DIR")"
fi

# —— 4) 校验和 + 清单 ——
log "计算校验和…"
( cd "$OUT_DIR" && find . -type f ! -name 'manifest.json' ! -name 'SHA256SUMS' -print0 \
    | sort -z | xargs -0 sha256sum > SHA256SUMS )
cat > "$OUT_DIR/manifest.json" <<JSON
{
  "createdAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "postgres": "platform.dump",
  "objects": "objects/",
  "objectsIncludesPolicy": true,
  "infinity": $([ -f "$OUT_DIR/infinity.tar.gz" ] && echo '"infinity.tar.gz"' || echo null),
  "checksums": "SHA256SUMS"
}
JSON
log "完成：$OUT_DIR"
echo "$OUT_DIR"
