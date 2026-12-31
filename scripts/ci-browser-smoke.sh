#!/usr/bin/env bash
# 可选浏览器 CI 验收运行器：按范围顺序跑无真实模型依赖的 verify-console-*.mjs。
#
# 用法：bash scripts/ci-browser-smoke.sh [smoke|full]
#   smoke：OIDC 登录 / 管理页 / 模型选择（拦截 AG-UI）/ 输入快捷键 / 技能管理
#   full ：视觉回归基线 / 布局几何基线 + smoke + mock LLM 驱动的技能目录/技能路径/自动触发/
#          流式对话/审批权限 + 应用与用户管理 / 资料空间（含批量回滚）/
#          知识库 PDF·Office / 审批分页 / 存储维护开关 / 视觉 v2 与聊天工作台 /
#          触控目标 / 可访问性
# 注：verify-console-knowledge.mjs 断言检索引擎必须是 infinity（依赖重型全栈的
#     Infinity + TEI），不纳入轻栈 CI；请在完整栈上单独运行。
# 环境：EAP_CONSOLE_URL / EAP_GATEWAY_URL / EAP_KEYCLOAK_URL 与四个演示账号口令。
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

SUITE="${1:-smoke}"
SMOKE=(
  scripts/verify-console-login.mjs
  scripts/verify-console-management-pages.mjs
  scripts/verify-console-model-selector.mjs
  scripts/verify-console-composer-shortcuts.mjs
  scripts/verify-console-skills.mjs
)
FULL=(
  # 基线与页头几何必须尽早跑（全新栈、状态未被后续脚本改变）
  scripts/verify-console-visual-baseline.mjs
  scripts/verify-console-layout-baseline.mjs
  "${SMOKE[@]}"
  # 本地 mock LLM 驱动的确定性模型/技能/流式/审批链路（不依赖真实商业模型）
  scripts/verify-console-skill-model.mjs
  scripts/verify-console-skill-paths.mjs
  scripts/verify-console-auto-skills.mjs
  scripts/verify-console-stream.mjs
  scripts/verify-console-approvals.mjs
  scripts/verify-console-app-admin.mjs
  scripts/verify-console-user-admin.mjs
  scripts/verify-console-library.mjs
  scripts/verify-console-library-batch.mjs
  scripts/verify-console-knowledge-pdf.mjs
  scripts/verify-console-approval-pagination.mjs
  scripts/verify-console-maintenance.mjs
  scripts/verify-console-ui-v2.mjs
  scripts/verify-console-touch-targets.mjs
  scripts/verify-console-a11y.mjs
  scripts/verify-console-perf.mjs
)

case "$SUITE" in
  smoke) SCRIPTS=("${SMOKE[@]}") ;;
  full) SCRIPTS=("${FULL[@]}") ;;
  *) echo "未知 suite：$SUITE（可选 smoke | full）" >&2; exit 2 ;;
esac

passed=0
failed=0
FAILED=()
for script in "${SCRIPTS[@]}"; do
  if [ ! -f "$script" ]; then
    echo "===== 跳过（脚本不存在）：$script ====="
    continue
  fi
  echo "===== 运行 $script ====="
  if node "$script"; then
    passed=$((passed + 1))
  else
    failed=$((failed + 1))
    FAILED+=("$script")
  fi
done

echo "浏览器套件（$SUITE）：通过 $passed 个脚本 / 失败 $failed 个脚本"
if [ "$failed" -gt 0 ]; then
  printf '失败脚本：\n'
  for name in "${FAILED[@]}"; do printf '  - %s\n' "$name"; done
  exit 1
fi
