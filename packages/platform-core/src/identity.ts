/**
 * 身份派生工具 —— 部门范围等「同一口径」的统一实现。
 *
 * 部门可见范围在平台里有三处消费方：工作流资源白名单、网关下发的用户上下文、
 * MCP 层的行级过滤。三处各算各的就会出现「白名单放行、检索层拒绝」
 * 这类互相打架的误拒 —— 口径必须同源（见 3.2 部门可见范围、5.2 透传用户上下文）。
 */
import type { Identity } from './types.js';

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
    .filter((value): value is string => typeof value === 'string' && value.length > 0);
  return [...new Set([identity.deptId, ...extra].filter(Boolean))];
}

/** 身份是否具备平台管理权限（跨部门可见）。 */
export function identityIsAdmin(identity: Pick<Identity, 'role'>): boolean {
  return identity.role === 'admin' || identity.role === 'platform-admin';
}
