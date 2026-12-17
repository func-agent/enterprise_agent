#!/usr/bin/env bash
#
# 平台恢复脚本 —— 与 `scripts/backup.sh` 配套。
#
# ## 恢复顺序（不要改）
#
#   1. 校验清单与校验和（**不匹配即中止**）——
#      拿一个损坏的备份去恢复，比不恢复更糟。
#   2. 元数据库（pg_restore）。
#   3. 对象存储（mc mirror 反向）—— **含 `policy/active.json`**：
#      策略在对象存储里，恢复漏了它 ⇒ 安全策略静默回到内置默认。
#      脚本在恢复后会**显式校验**策略文档是否在位，缺失就打印醒目告警。
#   4. Infinity 数据目录（解包）。
#
# ## 用法
#
#   bash scripts/restore.sh --from ./data/backups/20260101T000000Z
#   bash scripts/restore.sh --from <dir> --plan     # 只打印计划
#
# ## 危险动作
#
# pg_restore 会**覆盖**目标库（--clean --if-exists）。执行前请确认目标环境；
# 建议先在同一台机器上恢复到临时库验证，再切正式库。
set -euo pipefail

die() { echo "恢复失败：$*" >&2; exit 1; }
log() { echo "[restore] $*" >&2; }

FROM_DIR=""
PLAN_ONLY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --from) FROM_DIR="${2:-}"; [ -n "$FROM_DIR" ] || die "--from 缺少目录"; shift 2 ;;
    --plan) PLAN_ONLY=1; shift ;;
    -h|--help) sed -n '2,25p' "$0"; exit 0 ;;
    *) die "未知参数：$1（可用：--from <目录> / --plan）" ;;
  esac
done
[ -n "$FROM_DIR" ] || die "必须用 --from <备份目录> 指定备份"

PG_URL="${POSTGRES_URL:-}"
if [ -z "$PG_URL" ] && [ -n "${PGHOST:-}" ]; then
  PG_URL="postgresql://${PGUSER:-postgres}:${PGPASSWORD:-postgres}@${PGHOST}:${PGPORT:-5432}/${PGDATABASE:-eap}"
fi
MINIO_HOST="${MINIO_ENDPOINT:-127.0.0.1}"
MINIO_PORT="${MINIO_PORT:-9000}"
MINIO_BUCKET="${MINIO_BUCKET:-eap-audit}"
INFINITY_DIR="${INFINITY_DATA_DIR:-}"

if [ "$PLAN_ONLY" = "1" ]; then
  cat <<JSON
{
  "mode": "plan",
  "from": "${FROM_DIR}",
  "steps": [
    { "name": "verify", "detail": "校验 manifest.json 与 SHA256SUMS" },
    { "name": "postgres", "detail": "pg_restore --clean --if-exists <POSTGRES_URL>" },
    { "name": "objects", "detail": "mc mirror ${FROM_DIR}/objects -> ${MINIO_BUCKET}", "includes": ["policy/active.json"] },
    { "name": "infinity", "detail": "解包 infinity.tar.gz", "dir": "${INFINITY_DIR}" },
    { "name": "policy-check", "detail": "恢复后校验 policy/active.json 是否在位（缺失即告警）" }
  ]
}
JSON
  exit 0
fi

[ -d "$FROM_DIR" ] || die "备份目录不存在：$FROM_DIR"

# —— 1) 校验 ——
[ -f "$FROM_DIR/manifest.json" ] || die "缺少 manifest.json：这不是本脚本产出的备份目录"
if [ -f "$FROM_DIR/SHA256SUMS" ]; then
  log "校验校验和…"
  ( cd "$FROM_DIR" && sha256sum -c SHA256SUMS >/dev/null ) || die "校验和不匹配：备份已损坏，拒绝恢复"
else
  log "警告：备份目录里没有 SHA256SUMS，跳过校验和检查"
fi

# —— 2) 元数据库 ——
if [ -f "$FROM_DIR/platform.dump" ]; then
  [ -n "$PG_URL" ] || die "未配置 POSTGRES_URL，无法恢复元数据库"
  if command -v pg_restore >/dev/null 2>&1; then
    log "pg_restore 元数据库…"
    pg_restore --clean --if-exists -d "$PG_URL" "$FROM_DIR/platform.dump"
  elif [ -n "${PG_CONTAINER:-}" ]; then
    log "用容器 $PG_CONTAINER 内的 pg_restore…"
    docker exec -i "$PG_CONTAINER" pg_restore --clean --if-exists -d "$PG_URL" < "$FROM_DIR/platform.dump"
  else
    die "既没有本地 pg_restore，也没配置 PG_CONTAINER"
  fi
fi

# —— 3) 对象存储（含策略文档）——
if [ -d "$FROM_DIR/objects" ]; then
  if ! command -v mc >/dev/null 2>&1; then
    die "缺少 mc 客户端：对象存储没恢复 ⇒ 策略会回到内置默认，不允许跳过"
  fi
  log "mc mirror 恢复对象存储…"
  MC_ALIAS="eap-restore-$$"
  mc alias set "$MC_ALIAS" "$MINIO_HOST" "$MINIO_ACCESS_KEY" "$MINIO_SECRET_KEY" >/dev/null
  mc mirror --overwrite "$FROM_DIR/objects" "$MC_ALIAS/$MINIO_BUCKET" >/dev/null

  # 策略在位校验（**必须在删 alias 之前查**）：这是本脚本存在的主要理由之一
  policy_present=0
  mc stat "$MC_ALIAS/$MINIO_BUCKET/policy/active.json" >/dev/null 2>&1 && policy_present=1
  [ -f "$FROM_DIR/objects/policy/active.json" ] && policy_present=1
  mc alias rm "$MC_ALIAS" >/dev/null 2>&1 || true

  if [ "$policy_present" = "1" ]; then
    log "策略文档已恢复（policy/active.json）"
  else
    echo "⚠⚠ 警告：恢复后对象存储里**没有** policy/active.json —— 安全策略会回到内置默认，请立即在控制台重新下发策略。" >&2
  fi
fi

# —— 4) Infinity ——
if [ -f "$FROM_DIR/infinity.tar.gz" ] && [ -n "$INFINITY_DIR" ]; then
  log "解包 Infinity 数据目录到 $INFINITY_DIR…"
  mkdir -p "$INFINITY_DIR"
  tar -xzf "$FROM_DIR/infinity.tar.gz" -C "$(dirname "$INFINITY_DIR")"
fi

log "恢复完成：$FROM_DIR"
