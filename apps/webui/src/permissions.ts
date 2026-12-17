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
  missingIdentityAttributes as missingIdentityAttributesOf,
  approvalVotesOf,
  canAccessAssignedApproval,
} from '@eap/platform-core/types';
import type { Approval, Identity } from './types';

// 角色集合对外可见：审批卡片要用它判断「要不要显示补派审批人的入口」。
export { ADMIN_ROLES, APPROVER_ROLES };

/**
 * 身份**未确认的属性**列表 —— 判定逻辑在 `@eap/platform-core/types`
 * 的 `missingIdentityAttributes()`（**前后端共用的唯一实现**）。
 *
 * 这里只做**字段名**的映射：前端的 `Identity` 用 snake_case，
 * 共用实现用驼峰。判定逻辑**不复制** —— 复制一份的代价不是今天有 bug，
 * 而是后端加受检字段时前端悄悄漂移 ⇒ 界面显示「不受限」而服务端判「受限」。
 */
export function identityMissingAttributes(
  identity: Pick<Identity, 'missing_attributes'> & Partial<Pick<Identity, 'tenant_id' | 'dept_id' | 'sensitivity'>>,
): string[] {
  return missingIdentityAttributesOf({
    missingAttributes: identity.missing_attributes,
    tenantId: identity.tenant_id,
    deptId: identity.dept_id,
    sensitivity: identity.sensitivity,
  });
}

export function isIdentityRestricted(
  identity: Pick<Identity, 'missing_attributes'> & Partial<Pick<Identity, 'tenant_id' | 'dept_id' | 'sensitivity'>>,
): boolean {
  return identityMissingAttributes(identity).length > 0;
}

export function canViewAdminPages(identity: Identity): boolean {
  return !isIdentityRestricted(identity) && ADMIN_ROLES.has(identity.role);
}

/** 技能管理仅平台管理员（产品决定：技能的创建/发布是平台级动作）。 */
export function canManageSkills(identity: Identity): boolean {
  return !isIdentityRestricted(identity) && identity.role === 'platform-admin';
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
  const platformIdentity = {
    ...identity,
    tenantId: identity.tenant_id,
    userId: identity.user_id,
    deptId: identity.dept_id,
    claims: {},
    scopes: [identity.role],
    sensitivity: identity.sensitivity as 'public' | 'internal' | 'confidential',
  };
  return (
    approval.status === 'pending' &&
    !approval.assignmentIssue &&
    canApproveRequests(identity) &&
    approval.userId !== identity.user_id &&
    canAccessAssignedApproval(platformIdentity, approval) &&
    !approvalVotesOf(approval).some((vote) => vote.userId === identity.user_id)
  );
}
