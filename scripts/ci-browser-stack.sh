#!/usr/bin/env bash
# 可选浏览器 CI 最小栈：Keycloak 容器 + 网关 + MCP Hub + 控制台预览（可选 agent-core）。
#
# 设计目标：不依赖真实商业模型 / 外部网络 / 重型 compose 栈，只验证控制台与网关的
# OIDC 登录、管理页、模型选择（拦截响应）、资料空间、知识库 PDF 等无模型浏览器路径。
# 存储默认用临时 SQLite + 文件对象存储（每次全新），不写仓库数据目录；
# 所有进程共享同一份临时库，启动顺序固定为 网关（先建表）→ MCP Hub → agent-core → 前端。
# 轻栈默认注入 AUTH_EXTERNAL_IDPS=feishu=飞书（仅用于登录页外部 IdP 入口验收；不配置
# Keycloak identityProvider，verify-console-login 用请求拦截核对 kc_idp_hint）。
#
# 用法：
#   bash scripts/ci-browser-stack.sh start   # 启动并等待就绪
#   bash scripts/ci-browser-stack.sh stop    # 停掉本次启动的进程与 Keycloak 容器
#
# 可覆盖环境变量：
#   EAP_CI_DIR（默认 /tmp/eap-ci-browser）、GATEWAY_PORT(8080)、WEBUI_PORT(5173)、
#   KEYCLOAK_PORT(8082)、AGENT_PORT(8090)、MCP_KNOWLEDGE_PORT(8091)、
#   MCP_CHATBI_PORT(8092)、MCP_BUSINESS_PORT(8093)、EAP_CI_WITH_AGENT_CORE(0|1，默认 1)、
#   REDIS_URL（agent-core 租约）、TEMPORAL_ADDRESS（agent-core 工作流客户端）、
#   EAP_*_PASSWORD（必需，四个演示账号口令，与 scripts/demo-credentials.mjs 同口径）。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

ACTION="${1:-start}"
EAP_CI_DIR="${EAP_CI_DIR:-/tmp/eap-ci-browser}"
LOG_DIR="$EAP_CI_DIR/logs"
PID_DIR="$EAP_CI_DIR/pids"
KEYCLOAK_CONTAINER="${EAP_CI_KEYCLOAK_CONTAINER:-eap-ci-keycloak}"

GATEWAY_PORT="${GATEWAY_PORT:-8080}"
AGENT_PORT="${AGENT_PORT:-8090}"
WEBUI_PORT="${WEBUI_PORT:-5173}"
KEYCLOAK_PORT="${KEYCLOAK_PORT:-8082}"
MCP_KNOWLEDGE_PORT="${MCP_KNOWLEDGE_PORT:-8091}"
MCP_CHATBI_PORT="${MCP_CHATBI_PORT:-8092}"
MCP_BUSINESS_PORT="${MCP_BUSINESS_PORT:-8093}"
MOCK_LLM_PORT="${MOCK_LLM_PORT:-18095}"
TEMPORAL_ADDRESS="${TEMPORAL_ADDRESS:-127.0.0.1:7233}"
REDIS_URL="${REDIS_URL:-redis://127.0.0.1:6379}"
WITH_AGENT_CORE="${EAP_CI_WITH_AGENT_CORE:-1}"

stop_stack() {
  if [ -d "$PID_DIR" ]; then
    for f in "$PID_DIR"/*.pid; do
      [ -f "$f" ] || continue
      local pid
      pid="$(cat "$f" 2>/dev/null || true)"
      if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then
        kill "$pid" 2>/dev/null || true
      fi
      unlink "$f" 2>/dev/null || true
    done
  fi
  docker rm -f "$KEYCLOAK_CONTAINER" >/dev/null 2>&1 || true
}

if [ "$ACTION" = "stop" ]; then
  stop_stack
  exit 0
fi

mkdir -p "$LOG_DIR" "$PID_DIR" "$EAP_CI_DIR/objects" "$EAP_CI_DIR/traces"
stop_stack

missing=()
for var in EAP_ADMIN_PASSWORD EAP_OPS_PASSWORD EAP_DEMO_PASSWORD EAP_MANAGER_PASSWORD; do
  if [ -z "${!var:-}" ]; then missing+=("$var"); fi
done
if [ "${#missing[@]}" -gt 0 ]; then
  echo "缺少演示账号口令环境变量：${missing[*]}（CI 用固定测试口令，本地请从 .env 注入）" >&2
  exit 1
fi
if ! command -v docker >/dev/null 2>&1; then
  echo "需要 docker 启动 Keycloak 容器" >&2
  exit 1
fi

wait_http() {
  local name="$1" url="$2" tries="${3:-60}"
  for _ in $(seq 1 "$tries"); do
    if curl -fsS -o /dev/null --max-time 3 "$url" 2>/dev/null; then return 0; fi
    sleep 2
  done
  echo "[$name] 等待就绪超时：$url" >&2
  return 1
}

wait_port() {
  local name="$1" host="$2" port="$3" tries="${4:-60}"
  for _ in $(seq 1 "$tries"); do
    if timeout 1 bash -c "exec 3<>/dev/tcp/${host}/${port}" 2>/dev/null; then return 0; fi
    sleep 1
  done
  echo "[$name] 等待端口就绪超时：${host}:${port}" >&2
  return 1
}

dump_and_fail() {
  local name="$1"
  echo "[$name] 启动失败，日志尾部：" >&2
  tail -n 80 "$LOG_DIR/${name}.log" >&2 || true
  stop_stack
  exit 1
}

echo "启动 Keycloak 容器（:$KEYCLOAK_PORT）..."
docker run -d --name "$KEYCLOAK_CONTAINER" \
  -p "127.0.0.1:${KEYCLOAK_PORT}:8080" \
  -v "$ROOT/deploy/compose/keycloak/realm-eap.json:/opt/keycloak/data/import/realm-eap.json:ro" \
  -v "$ROOT/deploy/compose/keycloak/themes:/opt/keycloak/themes:ro" \
  -e KC_BOOTSTRAP_ADMIN_USERNAME=ci-bootstrap \
  -e KC_BOOTSTRAP_ADMIN_PASSWORD=ci-bootstrap-password \
  -e KC_HTTP_ENABLED=true \
  -e KC_HOSTNAME_STRICT=false \
  -e KC_PROXY_HEADERS=xforwarded \
  -e KC_HEALTH_ENABLED=true \
  -e KC_FEATURES=token-exchange \
  -e "EAP_PUBLIC_WEB_ORIGIN=http://127.0.0.1:${WEBUI_PORT}" \
  -e "EAP_PUBLIC_RAGFLOW_ORIGIN=http://127.0.0.1:8095" \
  -e RAGFLOW_OAUTH_CLIENT_SECRET=eap-ragflow-local-secret-2026 \
  -e "EAP_ADMIN_PASSWORD=$EAP_ADMIN_PASSWORD" \
  -e "EAP_OPS_PASSWORD=$EAP_OPS_PASSWORD" \
  -e "EAP_DEMO_PASSWORD=$EAP_DEMO_PASSWORD" \
  -e "EAP_MANAGER_PASSWORD=$EAP_MANAGER_PASSWORD" \
  quay.io/keycloak/keycloak:26.0 start-dev --import-realm >/dev/null
wait_http keycloak "http://127.0.0.1:${KEYCLOAK_PORT}/realms/enterprise/.well-known/openid-configuration" 90 || {
  docker logs --tail 80 "$KEYCLOAK_CONTAINER" >&2 || true
  stop_stack
  exit 1
}

# 导入的 realm 里 eap-gateway 服务账号还没有 realm-management 的 view/manage-users 角色，
# 不授权的话 /v1/admin/users 会返回 503 keycloak_admin_forbidden（用户与权限页打不开）。
echo "配置 Keycloak 用户管理服务账号权限..."
KC_BASE_URL="http://127.0.0.1:${KEYCLOAK_PORT}" \
KC_ADMIN_USER=ci-bootstrap \
KC_ADMIN_PASSWORD=ci-bootstrap-password \
  python3 "$ROOT/scripts/keycloak-admin.py" ensure-user-admin enterprise >/dev/null

COMMON_ENV=(
  "STORE_KIND=metadata"
  "STORE_SQLITE_PATH=$EAP_CI_DIR/platform.db"
  "CACHE_KIND=memory"
  "OBJECT_STORE_KIND=fs"
  "OBJECT_STORE_FS_ROOT=$EAP_CI_DIR/objects"
  "EAP_ENVIRONMENT=local"
  "EAP_DATA_DIR=$EAP_CI_DIR"
  "AUTH_DEV_MODE=false"
  "KEYCLOAK_REALM=enterprise"
  "KEYCLOAK_BASE_URL=http://127.0.0.1:${KEYCLOAK_PORT}"
  "KEYCLOAK_PUBLIC_URL=http://127.0.0.1:${KEYCLOAK_PORT}"
  "KEYCLOAK_ISSUER=http://127.0.0.1:${KEYCLOAK_PORT}/realms/enterprise"
  "KEYCLOAK_WEB_CLIENT_ID=eap-webui"
  "KEYCLOAK_SERVICE_CLIENT_ID=eap-agent"
  "KEYCLOAK_SERVICE_CLIENT_SECRET=eap-agent-local-secret-2026"
  "KEYCLOAK_USER_ADMIN_CLIENT_ID=eap-gateway"
  "KEYCLOAK_USER_ADMIN_CLIENT_SECRET=eap-gateway-local-secret-2026"
  "GATEWAY_API_ROOT=http://127.0.0.1:${GATEWAY_PORT}"
  "GATEWAY_OPENAI_BASE_URL=http://127.0.0.1:${GATEWAY_PORT}/v1"
  "MCP_SERVERS=knowledge=http://127.0.0.1:${MCP_KNOWLEDGE_PORT}/mcp,chatbi=http://127.0.0.1:${MCP_CHATBI_PORT}/mcp,business=http://127.0.0.1:${MCP_BUSINESS_PORT}/mcp"
  "CHATBI_ENABLED=true"
  "KNOWLEDGE_CONTEXTUAL_CHUNKS=true"
  "AUTH_EXTERNAL_IDPS=${AUTH_EXTERNAL_IDPS:-feishu=飞书}"
  "STORAGE_ORPHAN_GC_MODE=off"
  "LIBRARY_TRASH_RETENTION_DAYS=0"
  # 确定性本地伪模型 Provider（OpenAI 兼容）：不依赖真实商业模型/外网
  "MINIMAX_BASE_URL=http://127.0.0.1:${MOCK_LLM_PORT}/v1"
  "MINIMAX_PROTOCOL=openai"
  "MINIMAX_API_KEY=sk-mock-local"
  "MINIMAX_AUTH_MODE=bearer"
  "OPENAI_BASE_URL=http://127.0.0.1:${MOCK_LLM_PORT}/v1"
  "OPENAI_API_KEY=sk-mock-local"
  "OPENAI_AUTH_MODE=bearer"
  "EGRESS_ALLOWED_HOSTS=127.0.0.1,localhost"
  "EGRESS_PROXY_URL="
  "AGENT_SKILL_AUTO_INVOKE=true"
)

echo "启动本地 mock LLM（:$MOCK_LLM_PORT）..."
nohup env "MOCK_LLM_PORT=$MOCK_LLM_PORT" "MOCK_LLM_HOST=127.0.0.1" \
  node scripts/mock-llm.mjs > "$LOG_DIR/mock-llm.log" 2>&1 &
echo $! > "$PID_DIR/mock-llm.pid"
wait_port mock-llm 127.0.0.1 "$MOCK_LLM_PORT" 30 || dump_and_fail mock-llm

echo "启动网关（:$GATEWAY_PORT）..."
nohup env "${COMMON_ENV[@]}" \
  "GATEWAY_PORT=$GATEWAY_PORT" \
  node packages/gateway/dist/main.js > "$LOG_DIR/gateway.log" 2>&1 &
echo $! > "$PID_DIR/gateway.pid"
wait_http gateway "http://127.0.0.1:${GATEWAY_PORT}/healthz" 60 || dump_and_fail gateway

# 网关完成 SQLite 建表/补列后再启动 MCP Hub 与 agent-core（共用同一份临时库，
# 并行 init 会在补列 ALTER 上撞 SQLITE duplicate column）。
echo "启动 MCP Hub（:$MCP_KNOWLEDGE_PORT/:$MCP_CHATBI_PORT/:$MCP_BUSINESS_PORT）..."
nohup env "${COMMON_ENV[@]}" \
  "MCP_KNOWLEDGE_PORT=$MCP_KNOWLEDGE_PORT" \
  "MCP_CHATBI_PORT=$MCP_CHATBI_PORT" \
  "MCP_BUSINESS_PORT=$MCP_BUSINESS_PORT" \
  node packages/mcp-hub/dist/main.js > "$LOG_DIR/mcp-hub.log" 2>&1 &
echo $! > "$PID_DIR/mcp-hub.pid"
wait_port mcp-hub 127.0.0.1 "$MCP_KNOWLEDGE_PORT" 60 || dump_and_fail mcp-hub
wait_port mcp-hub 127.0.0.1 "$MCP_CHATBI_PORT" 60 || dump_and_fail mcp-hub
wait_port mcp-hub 127.0.0.1 "$MCP_BUSINESS_PORT" 60 || dump_and_fail mcp-hub
# 轻栈夹具：确保内置演示技能已发布（供技能目录/路径/自动触发脚本使用）
SEED_GATEWAY_URL="http://127.0.0.1:${GATEWAY_PORT}" \
SEED_KEYCLOAK_URL="http://127.0.0.1:${KEYCLOAK_PORT}" \
KEYCLOAK_REALM="${KEYCLOAK_REALM:-enterprise}" \
  node scripts/seed-browser-fixtures.mjs > "$LOG_DIR/seed-fixtures.log" 2>&1 || { cat "$LOG_DIR/seed-fixtures.log" >&2; exit 1; }

if [ "$WITH_AGENT_CORE" = "1" ]; then
  # agent-core 的会话互斥/工作流并发租约必须走 Redis，工作流客户端必须连 Temporal；
  # 两者由外部提供（CI 用 services / CLI，本地用已在跑的实例），缺失时尽早报清原因。
  redis_hostport="${REDIS_URL#*://}"
  redis_hostport="${redis_hostport%%/*}"
  redis_hostport="${redis_hostport##*@}"
  temporal_port="${TEMPORAL_ADDRESS##*:}"
  temporal_host="${TEMPORAL_ADDRESS%:*}"
  for check in "redis:$redis_hostport" "temporal:${temporal_host}:${temporal_port}"; do
    name="${check%%:*}"
    addr="${check#*:}"
    host="${addr%:*}"
    port="${addr##*:}"
    if ! timeout 2 bash -c "exec 3<>/dev/tcp/${host}/${port}" 2>/dev/null; then
      echo "agent-core 依赖 ${name} 不可达（${host}:${port}）；请先启动或设 EAP_CI_WITH_AGENT_CORE=0 跳过 agent-core" >&2
      stop_stack
      exit 1
    fi
  done
  echo "启动 agent-core（:$AGENT_PORT）..."
  nohup env "${COMMON_ENV[@]}" \
    "CACHE_KIND=redis" "REDIS_URL=$REDIS_URL" \
    "AGENT_PORT=$AGENT_PORT" \
    "TEMPORAL_ADDRESS=$TEMPORAL_ADDRESS" \
    node packages/agent-core/dist/main.js > "$LOG_DIR/agent-core.log" 2>&1 &
  echo $! > "$PID_DIR/agent-core.pid"
  wait_http agent-core "http://127.0.0.1:${AGENT_PORT}/healthz" 60 || dump_and_fail agent-core
fi

echo "启动控制台预览（:$WEBUI_PORT）..."
WEBUI_PROXY_GATEWAY="http://127.0.0.1:${GATEWAY_PORT}" \
WEBUI_PROXY_AGENT="http://127.0.0.1:${AGENT_PORT}" \
  nohup node node_modules/vite/bin/vite.js preview --config apps/webui/vite.config.ts --port "$WEBUI_PORT" --host 127.0.0.1 > "$LOG_DIR/webui.log" 2>&1 &
echo $! > "$PID_DIR/webui.pid"
wait_http webui "http://127.0.0.1:${WEBUI_PORT}/" 60 || dump_and_fail webui

echo "最小栈就绪：控制台 http://127.0.0.1:${WEBUI_PORT}，网关 http://127.0.0.1:${GATEWAY_PORT}，MCP Hub http://127.0.0.1:${MCP_KNOWLEDGE_PORT}，Keycloak http://127.0.0.1:${KEYCLOAK_PORT}"
