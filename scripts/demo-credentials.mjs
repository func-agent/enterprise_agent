/**
 * 演示账号口令的**统一入口**。
 *
 * 仓库不再保存任何固定明文口令：realm 文件用 `${EAP_ADMIN_PASSWORD}` 之类占位，
 * 验收脚本也从环境变量取。取值顺序：
 *
 *   1. 进程环境变量（`export EAP_ADMIN_PASSWORD=...`）
 *   2. `deploy/compose/.env`（compose 插值与 Keycloak 同步都读这里）
 *   3. 仓库根 `.env`（平台服务与 Python 脚本读这里）
 *
 * 三处都取不到就**直接报错**：宁可让验收脚本当场失败，
 * 也不要静默用空口令继续跑出一堆看不懂的失败。
 *
 * 按账号取口令时（`requiredPasswordFor`）候选变量依次是
 * `<用户名大写>_PASSWORD` → `KC_PWD_<用户名大写>` → `KC_PWD`（仅归属主账号）。
 * 旧的全局变量 `KC_PWD` 不跟账号走，只在归属主账号上认领，
 * 避免把一个账号的口令套到另一个账号上。
 *
 * 归属主账号全局唯一：`KC_USER` 指定，未指定时统一 `eap-admin`。
 * JS / Shell / Python 三处同一份口径，脚本不再各自决定。
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * 解析 KEY=VALUE 形式的 env 文件（忽略整行注释、空行与行尾注释）。
 *
 * @param {string} path env 文件路径
 * @returns {Record<string, string>} 键值映射；文件不存在时返回空对象
 */
export function parseEnvFile(path) {
  const out = {};
  if (!existsSync(path)) return out;
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const index = line.indexOf('=');
    const key = line.slice(0, index).trim();
    let value = line.slice(index + 1).trim();
    // 行尾注释只在值未被引号包裹时才有意义
    if (!/^["']/.test(value)) value = value.split(/\s+#/)[0].trim();
    value = value.replace(/^["']/, '').replace(/["']$/, '');
    if (key) out[key] = value;
  }
  return out;
}

let fileEnvCache;

/** 按声明顺序回落：Compose 配置优先于根配置，进程环境始终优先于文件。 */
function fileEnv() {
  if (!fileEnvCache) {
    fileEnvCache = parseEnvFile(resolve(ROOT, '.env'));
    // 空值表示未配置，必须继续向根配置回落，不能遮住下层已有的值。
    for (const [key, value] of Object.entries(parseEnvFile(resolve(ROOT, 'deploy/compose/.env')))) {
      if (value) fileEnvCache[key] = value;
    }
  }
  return fileEnvCache;
}

/** 读取必填口令；取不到直接抛错。 */
export function requiredPassword(name) {
  const value = process.env[name] || fileEnv()[name];
  if (!value) {
    throw new Error(
      `请先提供演示账号口令：环境变量 ${name}，`
      + '或写进 deploy/compose/.env / 仓库根 .env（仓库不再内置固定口令）',
    );
  }
  return value;
}

/**
 * 按账号名推导口令变量名 —— 与 `keycloak-admin.py sync-users` 的口径一致：
 * eap-demo → EAP_DEMO_PASSWORD，eap-manager → EAP_MANAGER_PASSWORD。
 */
export function passwordVarName(username) {
  return `${String(username).replace(/[^A-Za-z0-9]+/g, '_').toUpperCase()}_PASSWORD`;
}

/**
 * 旧变量 KC_PWD 的**归属主账号**：由 `KC_USER` 指定，未指定时统一为 `eap-admin`。
 *
 * 这条规则全局唯一，JS / Shell / Python 三处实现一致：
 * 脚本不再各自决定「KC_PWD 属于谁」，否则同一条命令在不同脚本里
 * 会解析到不同账号的口令 —— 排查时根本猜不到它到底落在谁身上。
 * 任何脚本都可以用第二个参数覆盖归属，但默认一律走这里。
 */
export const DEFAULT_LEGACY_OWNER = 'eap-admin';

/** 取当前归属主账号：`KC_USER`（进程环境 → Compose .env → 根 .env）→ 缺省 eap-admin。 */
export function legacyPrimaryAccount() {
  return process.env.KC_USER || fileEnv().KC_USER || DEFAULT_LEGACY_OWNER;
}

/**
 * 某账号的口令候选变量名（按优先级排列）。
 *
 * - `<用户名大写>_PASSWORD` —— 平台统一口径（Keycloak 导入、compose 插值都用它）。
 * - `KC_PWD_<用户名大写>` —— Keycloak 专用的账号级覆盖，给单个账号单独换口令时用。
 * - `KC_PWD` —— **旧变量，只对归属主账号生效**。
 *   它诞生于「一个账号一个口令」时代，本身不跟账号走：把它套到别的账号上，
 *   会得到「用户名对、口令错」的认证失败，而且错误信息完全指不到真因。
 *   所以只有当请求的账号就是归属主账号时才认它。
 */
export function passwordCandidates(username, legacyOwner) {
  const key = String(username).replace(/[^A-Za-z0-9]+/g, '_').toUpperCase();
  const names = [`${key}_PASSWORD`, `KC_PWD_${key}`];
  const owner = String(legacyOwner ?? legacyPrimaryAccount()).replace(/[^A-Za-z0-9]+/g, '_').toUpperCase();
  if (owner && owner === key) names.push('KC_PWD');
  return names;
}

/** 旧变量 KC_PWD 当前有没有值（用于生成迁移提示）。 */
function legacyPasswordValue() {
  return process.env.KC_PWD || fileEnv().KC_PWD || '';
}

/**
 * 迁移提示：旧变量 KC_PWD 有值、但当前账号不是它的归属主账号时，
 * 说明它为什么没被用上，并给出该账号应该用的变量名。
 */
export function legacyMigrationHint(username, legacyOwner) {
  if (!legacyPasswordValue()) return '';
  const owner = legacyOwner ?? legacyPrimaryAccount();
  const key = String(username).replace(/[^A-Za-z0-9]+/g, '_').toUpperCase();
  const ownerKey = String(owner).replace(/[^A-Za-z0-9]+/g, '_').toUpperCase();
  if (ownerKey === key) return '';
  return `旧变量 KC_PWD 按主账号 ${owner} 解释，对 ${username} 不生效；`
    + `请改用 ${key}_PASSWORD 或 KC_PWD_${key}`;
}

/**
 * 按候选变量名取第一个非空值。
 *
 * **来源优先级高于账号优先级**：进程环境 → Compose .env → 根 .env。
 * 因此运维在进程里显式 export 的口令永远压过文件里的同名配置。
 */
function firstPasswordValue(names) {
  const sources = [process.env, fileEnv()];
  for (const source of sources) {
    for (const name of names) {
      const value = source[name];
      if (value) return value;
    }
  }
  return undefined;
}

/**
 * 按账号名取口令（账号换了，口令变量名跟着变，不用记两套）。
 *
 * 归属主账号默认取全局规则（`KC_USER` → 缺省 `eap-admin`），
 * 传入 `legacyOwner` 可以覆盖 —— 但那是例外，不是常态。
 */
export function requiredPasswordFor(username, legacyOwner) {
  const owner = legacyOwner ?? legacyPrimaryAccount();
  const names = passwordCandidates(username, owner);
  const value = firstPasswordValue(names);
  if (!value) {
    const hint = legacyMigrationHint(username, owner);
    throw new Error(
      (hint ? `${hint}；` : '')
      + `请先提供 ${username} 的口令：环境变量 ${names.join(' / ')}，`
      + '或写进 deploy/compose/.env / 仓库根 .env（仓库不再内置固定口令）',
    );
  }
  return value;
}
