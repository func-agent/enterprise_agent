/**
 * 身份派生工具 —— 部门范围等「同一口径」的统一实现。
 *
 * 部门可见范围在平台里有三处消费方：工作流资源白名单、网关下发的用户上下文、
 * MCP 层的行级过滤。三处各算各的就会出现「白名单放行、检索层拒绝」
 * 这类互相打架的误拒 —— 口径必须同源（见 3.2 部门可见范围、5.2 透传用户上下文）。
 */
import {
  normalizeIdentityClaim,
  parseSensitivityLevel,
  type Identity,
} from './types.js';

/**
 * 身份所属部门列表。
 *
 * 主部门来自 `dept_id`；多部门用户在令牌里下发 `dept_ids` / `department_ids`，
 * 两者与主部门的并集就是该身份的部门范围。
 */
export function identityDepartmentIds(identity: Pick<Identity, 'deptId' | 'claims'>): string[] {
  const claims = identity.claims ?? {};
  const extra = [claims.dept_ids, claims.department_ids]
    .flatMap((value) => (Array.isArray(value) ? value : []))
    .map(normalizeIdentityClaim)
    .filter((value): value is string => !!value);
  const primary = normalizeIdentityClaim(identity.deptId);
  return [...new Set([...(primary ? [primary] : []), ...extra])];
}

/** 身份是否具备平台管理权限（跨部门可见）。 */
export function identityIsAdmin(identity: Pick<Identity, 'role'>): boolean {
  return identity.role === 'admin' || identity.role === 'platform-admin';
}

/**
 * 身份**未确认的属性**列表（Batch 2 / C6）。
 *
 * 外部 IdP 映射缺失或非法时，平台**不替用户猜**——
 * 记录未确认字段，不静默兜底成 `dept-general` / `internal`。
 */
export function identityMissingAttributes(
  identity: Pick<Identity, 'missingAttributes'> & Partial<Pick<Identity, 'tenantId' | 'deptId' | 'sensitivity'>>,
): string[] {
  const missing = new Set(identity.missingAttributes ?? []);
  if (identity.tenantId !== undefined && !normalizeIdentityClaim(identity.tenantId)) missing.add('tenant_id');
  if (identity.deptId !== undefined && !normalizeIdentityClaim(identity.deptId)) missing.add('dept_id');
  if (identity.sensitivity !== undefined && !parseSensitivityLevel(identity.sensitivity)) missing.add('sensitivity');
  return [...missing];
}

/**
 * 身份是否处于**受限状态**（Batch 2 / C6）。
 *
 * 受限 = 有属性没确认。后果：
 * - 禁止知识写入；
 * - 禁止一切商业模型外发；
 * - 只能读「全员可见（`deptId='all'`）」且非涉密的资源。
 *
 * **判定口径统一在这里** —— 各处不要自己判 `missingAttributes.length > 0`，
 * 否则加新限制时容易漏改一处。
 */
export function identityIsRestricted(identity: Pick<Identity, 'missingAttributes'>): boolean {
  return identityMissingAttributes(identity).length > 0;
}

/**
 * 受限状态的**统一提示**（Batch 2 / C6）。
 *
 * 明确说出「缺哪个属性」与「找谁补」——
 * 用户看到一个笼统的 403 是没法自助的。
 */
export function identityRestrictionMessage(identity: Pick<Identity, 'missingAttributes'>): string {
  const missing = identityMissingAttributes(identity);
  const names = missing.length ? missing.join('、') : '身份属性';
  return (
    `身份属性未确认（缺失或无效：${names}），当前处于受限状态：` +
    '禁止业务写入、管理操作与一切出域调用，只能读取全员可见的非涉密资源。' +
    '请联系管理员补齐或修正属性后重新登录。'
  );
}
