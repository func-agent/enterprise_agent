#!/usr/bin/env bash
# 供 Shell 验收脚本复用 demo-credentials.mjs，避免另一套 env 解析与优先级。
#
# 用法：
#   demo_password_for <用户名> [归属主账号]
#
# 口令候选：<用户名大写>_PASSWORD → KC_PWD_<用户名大写> → KC_PWD（仅归属主账号）。
#
# 归属主账号全局唯一：KC_USER 指定，未指定时统一 eap-admin。
# 第二个参数只是给个别脚本覆盖用的例外，默认一律走 demo-credentials.mjs 里的全局规则；
# 脚本不各自决定「KC_PWD 属于谁」—— 否则同一条命令在不同脚本里会解析到不同账号的口令。
# 旧变量不跟账号走，套到别的账号上会得到「用户名对、口令错」的认证失败。

_DEMO_CREDENTIALS_MODULE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/demo-credentials.mjs"

demo_password_for() {
  node --input-type=module -e '
    import { pathToFileURL } from "node:url";
    const { requiredPasswordFor } = await import(pathToFileURL(process.argv[1]).href);
    try {
      const owner = process.argv[3] ? process.argv[3] : undefined;
      process.stdout.write(requiredPasswordFor(process.argv[2], owner));
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
  ' "$_DEMO_CREDENTIALS_MODULE" "$1" "${2:-}"
}
