/**
 * 权限判定 —— 角色集合取自 `@eap/platform-core`，与网关、auth-middleware 共用。
 *
 * 以前这里各写一个 Set（`APPROVER_ROLES` / `ADMIN_PAGE_ROLES`），
 * 与 `packages/gateway/src/routes/admin.ts` 里的同名集合完全重复：
 * 后端收紧角色后前端仍会渲染出入口，用户点进去吃 403，且没有任何报错指向真因。
 * 现在只有一份定义，权限判定在前端与服务端不会分叉。
 */
import {
  ADMIN_ROLES,
  APPROVER_ROLES,
  normalizeIdentityClaim,
  parseSensitivityLevel,
} from '@eap/platform-core/types';
import type { Approval, Identity } from './types';

export function identityMissingAttributes(
  identity: Pick<Identity, 'missing_attributes'> & Partial<Pick<Identity, 'tenant_id' | 'dept_id' | 'sensitivity'>>,
): string[] {
  const missing = new Set(identity.missing_attributes ?? []);
  if (identity.tenant_id !== undefined && !normalizeIdentityClaim(identity.tenant_id)) missing.add('tenant_id');
  if (identity.dept_id !== undefined && !normalizeIdentityClaim(identity.dept_id)) missing.add('dept_id');
  if (identity.sensitivity !== undefined && !parseSensitivityLevel(identity.sensitivity)) missing.add('sensitivity');
  return [...missing];
}

export function isIdentityRestricted(
  identity: Pick<Identity, 'missing_attributes'> & Partial<Pick<Identity, 'tenant_id' | 'dept_id' | 'sensitivity'>>,
): boolean {
  return identityMissingAttributes(identity).length > 0;
}

export function canViewAdminPages(identity: Identity): boolean {
  return !isIdentityRestricted(identity) && ADMIN_ROLES.has(identity.role);
}

export function canManageUsers(identity: Identity): boolean {
  return !isIdentityRestricted(identity) && identity.role === 'platform-admin';
}

export function canManageWorkflowTemplate(identity: Identity, scope: 'platform' | 'tenant'): boolean {
  return scope === 'platform' ? canManageUsers(identity) : canViewAdminPages(identity);
}

export function canApproveRequests(identity: Identity): boolean {
  return !isIdentityRestricted(identity) && APPROVER_ROLES.has(identity.role);
}

export function canDecideApproval(identity: Identity, approval: Approval): boolean {
  return (
    approval.status === 'pending' &&
    canApproveRequests(identity) &&
    approval.userId !== identity.user_id
  );
}
