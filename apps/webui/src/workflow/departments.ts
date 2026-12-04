import type { Identity } from '../types';

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [];
}

/**
 * 身份所属的部门列表 —— 与服务端 `identityDepartmentIds` 同口径。
 *
 * 服务端从 claims 里读 `dept_ids` / `department_ids`；控制台在登录时就把它们
 * 归一化进 `identity.dept_ids`（主部门 + 全部附加部门），这里直接用。
 */
export function identityDepartmentIds(identity: Identity): string[] {
  return [...new Set([
    identity.dept_id,
    ...strings(identity.dept_ids),
  ].filter((item) => item.trim().length > 0))];
}
