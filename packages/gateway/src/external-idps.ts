/**
 * 控制台管理的「外部身份接入」登录快捷入口（经 Keycloak Identity Broker）。
 *
 * 与 `AUTH_EXTERNAL_IDPS` 环境变量同一份数据结构 `ExternalIdpEntry[]`：
 *   - 未在 runtime_settings 留有覆盖时，回退环境变量配置；
 *   - 管理员在「用户与权限」保存后写入 runtime_settings；`[]` 表示明确关闭；
 *   - 删除该设置即恢复环境变量。
 *
 * 只负责**平台侧快捷入口**（登录页按钮 + kc_idp_hint）；真正的 IdP 信任配置
 * （授权端点/密钥/Mapper）仍在 Keycloak realm，使用
 * `scripts/keycloak-admin.py configure-idp` 与模板完成。
 */
import type { ExternalIdpEntry } from '@eap/platform-core';

export const EXTERNAL_IDPS_SETTING_KEY = 'auth.external_idps';
export const MAX_EXTERNAL_IDPS = 8;
const ALIAS_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export class ExternalIdpConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExternalIdpConfigError';
  }
}

/** 校验并规范化管理员提交的快捷入口列表（错误信息面向中文控制台）。 */
export function normalizeExternalIdpInput(raw: unknown): ExternalIdpEntry[] {
  if (!Array.isArray(raw)) {
    throw new ExternalIdpConfigError('idps 必须是数组');
  }
  if (raw.length > MAX_EXTERNAL_IDPS) {
    throw new ExternalIdpConfigError(`外部身份源最多配置 ${MAX_EXTERNAL_IDPS} 个`);
  }
  const out: ExternalIdpEntry[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < raw.length; index += 1) {
    const item = raw[index];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new ExternalIdpConfigError(`第 ${index + 1} 项格式不正确`);
    }
    const record = item as Record<string, unknown>;
    const alias = String(record.alias ?? '').trim();
    const label = String(record.label ?? record.displayName ?? '').trim();
    if (!ALIAS_PATTERN.test(alias)) {
      throw new ExternalIdpConfigError(
        `第 ${index + 1} 项别名非法：只允许 1-64 位字母、数字、下划线或连字符（且需与 Keycloak identityProvider alias 一致）`,
      );
    }
    if (!label || label.length > 40) {
      throw new ExternalIdpConfigError(`第 ${index + 1} 项显示名必填且不超过 40 个字符`);
    }
    if (seen.has(alias)) {
      throw new ExternalIdpConfigError(`别名「${alias}」重复`);
    }
    seen.add(alias);
    out.push({ alias, label });
  }
  return out;
}

/** 解析 runtime_settings 中保存的覆盖值；不存在或损坏返回 null（回退环境变量）。 */
export function parseStoredExternalIdps(raw: string | undefined): ExternalIdpEntry[] | null {
  if (raw === undefined || raw === null) return null;
  try {
    return normalizeExternalIdpInput(JSON.parse(raw));
  } catch {
    return null;
  }
}
