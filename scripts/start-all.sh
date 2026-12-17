#!/usr/bin/env bash
# 本地一键启动：MCP Hub + agentgateway + agent-core
# 生产形态见 deploy/compose/docker-compose.yml（见 9.2 部署形态）
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT="$(pwd)"

if [ -f .env ]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
fi

mkdir -p data/logs data/objects data/traces

start() {
  local name="$1"; shift
  echo "启动 $name ..."
  # setsid 建立独立进程组，便于整组回收，避免 npx 派生的 node 进程成为孤儿
  ( setsid "$@" > "data/logs/${name}.log" 2>&1 & echo $! > "data/logs/${name}.pid" )
}

# 本栈各服务的入口路径 —— 兜底清理时按它们匹配真实进程。
# 注意：不能用 "tsx packages/" 这种前缀匹配。npm 会派生出三层进程：
#   npm exec tsx packages/gateway/src/main.ts
#   sh -c 'tsx' packages/gateway/src/main.ts
#   node .../tsx/dist/loader.mjs packages/gateway/src/main.ts
# 只有第一层含 "tsx packages/" 字样，后两层的命令行是 "tsx' packages/" 和 "...loader.mjs packages/"，
# 匹配不上 → 旧进程活下来继续占端口 → 新进程端口冲突直接退出 → 脚本却报「启动成功」，
# 结果跑的还是旧代码。这是「改了后端包没生效」的经典坑。
STACK_ENTRY_PATTERNS=(
  "packages/(gateway|agent-core|mcp-hub|workflow-worker)/src/main\.ts"
  "scripts/loopback-bridge\.ts"
  "temporal server start-dev"
  "vite preview --config apps/webui"
)

# 收集自身与所有祖先的 pid —— 兜底清理时必须跳过它们，
# 否则调用方（CI、agent 的 shell）命令行里只要出现同样的路径就会被误杀。
ancestor_pids() {
  local p=$$ out=" $$ " stat
  while [ -n "$p" ] && [ "$p" != "0" ] && [ "$p" != "1" ]; do
    stat=$(<"/proc/$p/stat") 2>/dev/null || break
    # 进程名可能含空格，先去掉 pid 与括号里的 comm，再取 state 后的 ppid。
    stat="${stat##*) }"
    p="${stat#* }"
    p="${p%% *}"
    [ -n "$p" ] || break
    out="$out$p "
  done
  echo "$out"
}

# 按入口路径兜底清理残留进程（pid 文件失真时的最后一道保险）。
fallback_kill() {
  local ancestors pat pid
  ancestors=$(ancestor_pids)
  for pat in "${STACK_ENTRY_PATTERNS[@]}"; do
    for pid in $(pgrep -f "$pat" 2>/dev/null); do
      case "$ancestors" in *" $pid "*) continue ;; esac
      kill "$pid" 2>/dev/null || true
    done
  done
}

stop_all() {
  for f in data/logs/*.pid; do
    [ -f "$f" ] || continue
    local pid; pid=$(cat "$f")
    if kill -0 "$pid" 2>/dev/null; then
      kill -- -"$pid" 2>/dev/null || kill "$pid" 2>/dev/null || true
      echo "已停止 $(basename "$f" .pid) (pid=$pid)"
    fi
    rm -f "$f"
  done
  # 兜底：清理 pid 文件没覆盖到的残留进程（进程组 + 入口路径双重匹配）
  fallback_kill
  sleep 1
  fallback_kill
  sleep 1
}

# 端口是否可连接（子 shell 里开 fd，退出即释放）。
port_open() {
  local port="$1" host="${2:-127.0.0.1}"
  (exec 3<>"/dev/tcp/${host}/${port}") 2>/dev/null
}

require_port_free() {
  local name="$1" port="$2" host="${3:-127.0.0.1}"
  if ! [[ "$port" =~ ^[0-9]+$ ]] || [ "$port" -lt 1 ] || [ "$port" -gt 65535 ]; then
    echo "启动失败：${name} 的端口 ${port} 非法" >&2
    echo "当前状态：本机旧实例已停止，新实例未启动；请检查端口配置（.env）" >&2
    return 1
  fi
  if port_open "$port" "$host"; then
    echo "启动失败：${name} 目标端口 ${host}:${port} 已被占用，拒绝借用旧实例报告就绪" >&2
    echo "当前状态：本机旧实例已停止（stop_all），新实例未启动；" >&2
    echo "该端口仍被占用说明占用者不是本机旧实例，请先释放端口或改端口配置" >&2
    return 1
  fi
}

process_alive() {
  local pid="$1" state stat
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  # kill -0 对僵尸进程也成功；它已经退出，不能作为服务存活的证据。
  stat=$(<"/proc/$pid/stat") 2>/dev/null || return 1
  stat="${stat##*) }"
  state="${stat%% *}"
  [ "$state" != "Z" ] && [ "$state" != "X" ]
}

http_ready() {
  curl --noproxy '*' -fsS --max-time 2 "$1" >/dev/null 2>&1
}

service_probe() {
  local pid="$1" port="$2" health_url="$3" host="$4"
  process_alive "$pid" || return 1
  if [ -n "$health_url" ]; then
    http_ready "$health_url"
  else
    port_open "$port" "$host"
  fi
}

# 启动前已确认端口空闲；启动后同时验证新进程、真实健康端点/监听端口与稳定窗口。
wait_service() {
  local name="$1" port="$2" tries="${3:-30}" health_url="${4:-}" host="${5:-127.0.0.1}"
  local i pidfile="data/logs/${name}.pid" pid
  pid=$(cat "$pidfile" 2>/dev/null || true)
  for i in $(seq 1 "$tries"); do
    if service_probe "$pid" "$port" "$health_url" "$host"; then
      sleep 2
      if service_probe "$pid" "$port" "$health_url" "$host"; then
        return 0
      fi
    fi
    process_alive "$pid" || return 1
    sleep 1
  done
  return 1
}

wait_process() {
  local name="$1" tries="${2:-20}"
  local pidfile="data/logs/${name}.pid" pid i
  pid=$(cat "$pidfile" 2>/dev/null || true)
  for i in $(seq 1 "$tries"); do
    if process_alive "$pid"; then
      sleep 2
      process_alive "$pid" && return 0
    fi
    sleep 1
  done
  return 1
}

ensure_temporal() {
  local name="eap-temporal" network
  if port_open "${TEMPORAL_PORT:-7233}"; then return 0; fi
  if [ -x .cache/temporal/temporal ]; then
    start temporal .cache/temporal/temporal server start-dev \
      --ip 127.0.0.1 --port "${TEMPORAL_PORT:-7233}" \
      --ui-port "${TEMPORAL_UI_PORT:-8233}" --db-filename data/temporal.db \
      --sqlite-pragma busy_timeout=10000
  else
  command -v docker >/dev/null 2>&1 || { echo "缺少 Temporal：未安装 Docker，且开发 CLI 未下载" >&2; return 1; }
  if docker inspect "$name" >/dev/null 2>&1; then
    docker start "$name" >/dev/null
  else
    network=$(docker inspect eap-postgres --format '{{range $name, $_ := .NetworkSettings.Networks}}{{println $name}}{{end}}' 2>/dev/null | awk '/_ops$/{print; exit}')
    if [ -z "$network" ]; then
      echo "无法确定 PostgreSQL 所在 Docker 网络，Temporal 未启动" >&2
      return 1
    fi
    : "${POSTGRES_PASSWORD:?启动 Temporal 需要 POSTGRES_PASSWORD}"
    docker run -d --name "$name" --network "$network" \
      -p "127.0.0.1:${TEMPORAL_PORT:-7233}:7233" \
      -e DB=postgres12 -e DB_PORT=5432 \
      -e POSTGRES_USER="${POSTGRES_USER:-eap}" \
      -e POSTGRES_PWD="$POSTGRES_PASSWORD" \
      -e POSTGRES_SEEDS=eap-postgres \
      "${TEMPORAL_IMAGE:-temporalio/auto-setup:1.32.3}" >/dev/null
  fi
  fi
  local i
  for i in $(seq 1 60); do
    if port_open "${TEMPORAL_PORT:-7233}"; then return 0; fi
    sleep 1
  done
  echo "Temporal(:${TEMPORAL_PORT:-7233}) 未就绪，请查看 docker logs $name" >&2
  return 1
}

case "${1:-start}" in
  stop)
    stop_all
    ;;
  start)
    stop_all
    sleep 1
    # 先排除残留或外部占用，后续健康检查才不会把旧实例误认为新实例。
    require_port_free agentgateway "${GATEWAY_PORT:-8080}" || exit 1
    require_port_free agent-core "${AGENT_PORT:-8090}" || exit 1
    require_port_free mcp-knowledge "${MCP_KNOWLEDGE_PORT:-8091}" || exit 1
    require_port_free mcp-chatbi "${MCP_CHATBI_PORT:-8092}" || exit 1
    require_port_free mcp-business "${MCP_BUSINESS_PORT:-8093}" || exit 1
    if [ -f dist/webui/index.html ]; then
      require_port_free webui "${WEBUI_PORT:-5173}" || exit 1
    fi
    BRIDGE_PORTS="${LOOPBACK_BRIDGE_PORTS:-8080,8090,8091,8092,8093}"
    BRIDGE_BIND="${LOOPBACK_BRIDGE_BIND:-172.17.0.1}"
    if [ "${LOOPBACK_BRIDGE_ENABLED:-true}" = "true" ]; then
      IFS=',' read -ra BRIDGE_PORT_LIST <<< "$BRIDGE_PORTS"
      for raw_port in "${BRIDGE_PORT_LIST[@]}"; do
        port="${raw_port//[[:space:]]/}"
        [ -n "$port" ] || continue
        require_port_free loopback-bridge "$port" "$BRIDGE_BIND" || exit 1
      done
    fi
    start mcp-hub   npx tsx packages/mcp-hub/src/main.ts
    sleep 2
    start gateway   npx tsx packages/gateway/src/main.ts
    ensure_temporal || exit 1
    start workflow-worker npx tsx packages/workflow-worker/src/main.ts
    start agent-core npx tsx packages/agent-core/src/main.ts
    # 单一前端 —— 仅在已构建产物存在时启动
    if [ -f dist/webui/index.html ]; then
      start webui npx vite preview --config apps/webui/vite.config.ts --port "${WEBUI_PORT:-5173}" --host "${WEBUI_HOST:-127.0.0.1}"
    fi
    # 回环桥 —— 让容器（DB-GPT）能回调已收口到 127.0.0.1 的宿主服务，
    # 同时保持对外不可达（172.17.0.1 是本地 docker 网桥地址）。
    if [ "${LOOPBACK_BRIDGE_ENABLED:-true}" = "true" ]; then
      start loopback-bridge npx tsx scripts/loopback-bridge.ts
    fi
    sleep 4
    # 端口就绪自检：新进程端口冲突秒退时，当场报错而不是等下一轮测试才发现跑的是旧代码
    FAILED=""
    if ! wait_service gateway "${GATEWAY_PORT:-8080}" 20 "http://127.0.0.1:${GATEWAY_PORT:-8080}/healthz"; then
      FAILED="${FAILED} agentgateway(:${GATEWAY_PORT:-8080})"
    fi
    if ! wait_process workflow-worker 20; then
      FAILED="${FAILED} workflow-worker"
    fi
    if ! wait_service agent-core "${AGENT_PORT:-8090}" 20 "http://127.0.0.1:${AGENT_PORT:-8090}/healthz"; then
      FAILED="${FAILED} agent-core(:${AGENT_PORT:-8090})"
    fi
    if ! wait_service mcp-hub "${MCP_KNOWLEDGE_PORT:-8091}" 20; then
      FAILED="${FAILED} mcp-knowledge(:${MCP_KNOWLEDGE_PORT:-8091})"
    fi
    if ! wait_service mcp-hub "${MCP_CHATBI_PORT:-8092}" 20; then
      FAILED="${FAILED} mcp-chatbi(:${MCP_CHATBI_PORT:-8092})"
    fi
    if ! wait_service mcp-hub "${MCP_BUSINESS_PORT:-8093}" 20; then
      FAILED="${FAILED} mcp-business(:${MCP_BUSINESS_PORT:-8093})"
    fi
    if [ -f dist/webui/index.html ] && ! wait_service webui "${WEBUI_PORT:-5173}" 20 "http://127.0.0.1:${WEBUI_PORT:-5173}/"; then
      FAILED="${FAILED} webui(:${WEBUI_PORT:-5173})"
    fi
    if [ "${LOOPBACK_BRIDGE_ENABLED:-true}" = "true" ]; then
      for raw_port in "${BRIDGE_PORT_LIST[@]}"; do
        port="${raw_port//[[:space:]]/}"
        [ -n "$port" ] || continue
        if ! wait_service loopback-bridge "$port" 20 "" "$BRIDGE_BIND"; then
          FAILED="${FAILED} loopback-bridge(${BRIDGE_BIND}:${port})"
        fi
      done
    fi
    echo
    echo "──────────────────────────────────────────────"
    echo " agentgateway  http://127.0.0.1:${GATEWAY_PORT:-8080}"
    echo " agent-core    http://127.0.0.1:${AGENT_PORT:-8090}"
    echo " Temporal      ${TEMPORAL_ADDRESS:-127.0.0.1:7233} (${TEMPORAL_NAMESPACE:-default}/${TEMPORAL_TASK_QUEUE:-eap-workflows})"
    echo " Web 控制台    http://127.0.0.1:${WEBUI_PORT:-5173}"
    echo " MCP knowledge http://127.0.0.1:${MCP_KNOWLEDGE_PORT:-8091}/mcp"
    echo " MCP chatbi    http://127.0.0.1:${MCP_CHATBI_PORT:-8092}/mcp"
    echo " MCP business  http://127.0.0.1:${MCP_BUSINESS_PORT:-8093}/mcp"
    echo " 日志: data/logs/*.log"
    echo "──────────────────────────────────────────────"
    if [ -n "$FAILED" ]; then
      echo "启动失败，以下服务端口未就绪：${FAILED}" >&2
      # 回收本次已拉起的残留进程 —— 否则它们占着端口，下次 start 会被 require_port_free 拒绝
      stop_all
      echo "当前状态：本机旧实例已停止（stop_all），新实例未就绪，整个栈现在处于停止状态" >&2
      echo "请查看 data/logs/*.log 定位原因（常见：旧进程占着端口）" >&2
      exit 1
    fi
    ;;
  *)
    echo "用法: $0 [start|stop]" >&2
    exit 1
    ;;
esac
