import type { Approval, Identity } from './types';

const APPROVER_ROLES = new Set(['admin', 'platform-admin', 'manager']);
const ADMIN_PAGE_ROLES = new Set(['admin', 'platform-admin']);

export function canViewAdminPages(identity: Identity): boolean {
  return ADMIN_PAGE_ROLES.has(identity.role);
}

export function canManageUsers(identity: Identity): boolean {
  return identity.role === 'platform-admin';
}

export function canManageWorkflowTemplate(identity: Identity, scope: 'platform' | 'tenant'): boolean {
  return scope === 'platform' ? identity.role === 'platform-admin' : canViewAdminPages(identity);
}

export function canApproveRequests(identity: Identity): boolean {
  return APPROVER_ROLES.has(identity.role);
}

export function canDecideApproval(identity: Identity, approval: Approval): boolean {
  return (
    approval.status === 'pending' &&
    canApproveRequests(identity) &&
    approval.userId !== identity.user_id
  );
}
