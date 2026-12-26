import { createHash } from 'node:crypto';
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import {
  asyncHandler,
  config,
  createLogger,
  identityDepartmentIds,
  identityIsAdmin,
  identityIsRestricted,
  identityRestrictionMessage,
  isTextLibraryItem,
  LIBRARY_MEMBER_SUBJECT_TYPES,
  LIBRARY_SPACE_ROLES,
  LibraryStoreError,
  parseSensitivityLevel,
  sensitivityClearance,
  uuid,
  type Identity,
  type LibraryItem,
  type LibraryItemVersion,
  type LibraryItemView,
  type LibrarySpace,
  type LibrarySpaceMember,
  type LibrarySpaceRoleMap,
  type LibraryMemberSubjectType,
  type LibraryUsage,
} from '@eap/platform-core';
import { requireIdentity } from '@eap/auth-middleware';
import type { AppContext } from '../context.js';

const log = createLogger('gateway:route:library');
const NAME_PATTERN = /^[^/\\\0\r\n]+$/;
const SPACE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const MEMBER_SUBJECT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;
const IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const MAX_PAGE_SIZE = 200;

class LibraryHttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = 'LibraryHttpError';
  }
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function positiveInt(value: unknown, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
    throw new LibraryHttpError(400, 'invalid_pagination', '分页大小必须是有限正整数');
  }
  return parsed;
}

function nonNegativeInt(value: unknown, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 0) {
    throw new LibraryHttpError(400, 'invalid_pagination', '分页偏移必须是有限非负整数');
  }
  return parsed;
}

/** 队列上限 —— 配额用的两个值。 */
function quotas(): { spaceBytes: number; tenantBytes: number } {
  return { spaceBytes: config.library.spaceQuotaBytes, tenantBytes: config.library.tenantQuotaBytes };
}

/**
 * 能不能**改内容**（改名 / 移动 / 替换正文）。
 *
 * 团队空间是共享的：同空间的成员可以互相修正内容（协作语义），
 * 但**改密级与删除**另走 `canManageLibraryItem` —— 那两件事不可逆。
 */
function explicitSpaceRole(roles: LibrarySpaceRoleMap, item: LibraryItem): string | undefined {
  if (item.space !== 'team') return undefined;
  return roles[item.spaceId];
}

function canModifyLibraryItem(identity: Identity, item: LibraryItem, roles: LibrarySpaceRoleMap = {}): boolean {
  if (item.tenantId !== identity.tenantId) return false;
  if (identityIsRestricted(identity)) return false;
  if (item.space === 'personal') return item.spaceId === identity.userId;
  if (identityIsAdmin(identity)) return true;
  if (item.spaceId === 'all' || identityDepartmentIds(identity).includes(item.spaceId)) return true;
  const role = explicitSpaceRole(roles, item);
  return role === 'editor' || role === 'owner';
}

/**
 * 能不能**管理**（改密级 / 删除 / 还原 / 彻底删除）。
 *
 * 只有 owner 与平台管理员 —— 密级降级会让**别人原本看不到的资料变得可见**，
 * 删除会带走别人的东西，这两件事不能由同空间普通成员发起。
 */
function canManageLibraryItem(identity: Identity, item: LibraryItem, roles: LibrarySpaceRoleMap = {}): boolean {
  if (item.tenantId !== identity.tenantId || identityIsRestricted(identity)) return false;
  if (item.ownerId === identity.userId || identityIsAdmin(identity)) return true;
  // 团队空间的显式 owner 角色可管理该空间内资料
  return explicitSpaceRole(roles, item) === 'owner';
}

/** 密级门槛 —— 调用者能不能看这一份。 */
function canViewLibraryItem(identity: Identity, item: LibraryItem, roles: LibrarySpaceRoleMap = {}): boolean {
  if (item.tenantId !== identity.tenantId) return false;
  if (identityIsRestricted(identity)) {
    return item.space === 'team' && item.spaceId === 'all' && sensitivityClearance(item.sensitivity) < sensitivityClearance('confidential');
  }
  if (sensitivityClearance(item.sensitivity) > sensitivityClearance(identity.sensitivity)) return false;
  if (item.space === 'personal') return item.spaceId === identity.userId;
  if (identityIsAdmin(identity) || identityDepartmentIds(identity).includes(item.spaceId) || item.spaceId === 'all') return true;
  return Boolean(roles[item.spaceId]);
}

function scopeFor(identity: Identity, space?: LibrarySpace, roles: LibrarySpaceRoleMap = {}) {
  return {
    tenantId: identity.tenantId,
    userId: identity.userId,
    deptIds: identityDepartmentIds(identity),
    maxSensitivity: identity.sensitivity,
    admin: identityIsAdmin(identity),
    restricted: identityIsRestricted(identity),
    space,
    memberSpaceIds: Object.keys(roles),
  };
}

function targetSpace(identity: Identity, input: Record<string, unknown>, roles: LibrarySpaceRoleMap = {}): { space: LibrarySpace; spaceId: string } {
  const space = text(input.space);
  if (space !== 'personal' && space !== 'team') {
    throw new LibraryHttpError(400, 'invalid_library_space', '空间类型必须是 personal 或 team');
  }
  if (space === 'personal') return { space, spaceId: identity.userId };
  const spaceId = text(input.spaceId) || identity.deptId;
  if (!SPACE_ID_PATTERN.test(spaceId)) throw new LibraryHttpError(400, 'invalid_library_department', '团队空间部门 ID 无效');
  const explicitRole = roles[spaceId];
  const canWriteExplicit = explicitRole === 'editor' || explicitRole === 'owner';
  if (!identityIsAdmin(identity) && !identityDepartmentIds(identity).includes(spaceId) && !canWriteExplicit) {
    throw new LibraryHttpError(403, 'library_department_forbidden', '不能写入本人部门范围之外的团队空间');
  }
  return { space, spaceId };
}

/** 目标密级 —— 不能高于调用者自己的密级。 */
function targetSensitivity(identity: Identity, value: unknown): LibraryItem['sensitivity'] {
  const sensitivity = parseSensitivityLevel(value ?? 'internal');
  if (!sensitivity) throw new LibraryHttpError(400, 'invalid_sensitivity', '不支持的数据密级');
  if (sensitivityClearance(sensitivity) > sensitivityClearance(identity.sensitivity)) {
    throw new LibraryHttpError(403, 'library_sensitivity_forbidden', '不能把资料设置为高于本人的数据密级');
  }
  return sensitivity;
}

/**
 * 密级变更的额外门控。
 *
 * 降级（把资料改得更公开）会让**原本看不到它的人突然能看到**，
 * 所以只能由 owner 或平台管理员发起，并要求目标密级仍不低于调用者自己的密级。
 */
function assertSensitivityChangeAllowed(identity: Identity, item: LibraryItem, roles: LibrarySpaceRoleMap = {}): void {
  if (canManageLibraryItem(identity, item, roles)) return;
  throw new LibraryHttpError(403, 'library_sensitivity_forbidden', '只有资料所有者或平台管理员可以调整密级');
}

function assertConfirmed(req: Request, res: Response): boolean {
  const identity = requireIdentity(req);
  if (!identityIsRestricted(identity)) return true;
  res.status(403).json({
    error: 'identity_attributes_unconfirmed',
    message: identityRestrictionMessage(identity),
    missingAttributes: identity.missingAttributes ?? [],
  });
  return false;
}

function contentDisposition(item: LibraryItem, attachment: boolean): string {
  return `${attachment ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(item.name)}`;
}

/** 对外暴露的资料视图 —— 不带 objectKey，带上「你能做什么」的判定。 */
export function libraryItemView(identity: Identity, item: LibraryItem, roles: LibrarySpaceRoleMap = {}): LibraryItemView {
  const { objectKey: _objectKey, ...visible } = item;
  return {
    ...visible,
    canEdit: canModifyLibraryItem(identity, item, roles),
    canManage: canManageLibraryItem(identity, item, roles),
  };
}

export function libraryRoutes(ctx: AppContext): Router {
  const router = Router();
  const rawFile = express.raw({ type: 'application/octet-stream', limit: config.library.maxFileBytes });

  const loadRoles = (identity: Identity): Promise<LibrarySpaceRoleMap> =>
    ctx.store.getLibrarySpaceRoles(identity.tenantId, identity.userId, identityDepartmentIds(identity));

  const getVisible = async (
    identity: Identity,
    id: string,
    rolesArg?: LibrarySpaceRoleMap,
  ): Promise<LibraryItem> => {
    const item = await ctx.store.getLibraryItem(id, identity.tenantId);
    const roles = rolesArg ?? await loadRoles(identity);
    if (!item || item.deletedAt || !canViewLibraryItem(identity, item, roles)) {
      throw new LibraryHttpError(404, 'library_item_not_found', '资料不存在或不可访问');
    }
    return item;
  };

  /** 回收站里的资料 —— 仍按可见性口径取，但不做密级升级。 */
  const getDeleted = async (
    identity: Identity,
    id: string,
    rolesArg?: LibrarySpaceRoleMap,
  ): Promise<LibraryItem> => {
    const item = await ctx.store.getLibraryItem(id, identity.tenantId);
    const roles = rolesArg ?? await loadRoles(identity);
    if (!item || !item.deletedAt || !canViewLibraryItem(identity, item, roles)) {
      throw new LibraryHttpError(404, 'library_item_not_found', '资料不存在或不可访问');
    }
    return item;
  };

  const resolveParent = async (
    identity: Identity,
    parentId: string | undefined,
    space: LibrarySpace,
    spaceId: string,
  ): Promise<string | undefined> => {
    if (!parentId) return undefined;
    const parent = await getVisible(identity, parentId);
    if (parent.kind !== 'folder') throw new LibraryHttpError(400, 'invalid_library_parent', '父级位置不是文件夹');
    if (parent.space !== space || parent.spaceId !== spaceId) {
      throw new LibraryHttpError(400, 'invalid_library_parent', '父级文件夹与目标空间不一致');
    }
    return parent.id;
  };

  const assertNoFolderCycle = async (identity: Identity, item: LibraryItem, parentId: string | undefined): Promise<void> => {
    let cursor = parentId;
    const visited = new Set<string>([item.id]);
    while (cursor) {
      if (visited.has(cursor)) throw new LibraryHttpError(400, 'library_folder_cycle', '不能把文件夹移动到自身或其子目录中');
      visited.add(cursor);
      const parent = await ctx.store.getLibraryItem(cursor, identity.tenantId);
      if (!parent || parent.deletedAt || parent.space !== item.space || parent.spaceId !== item.spaceId) {
        throw new LibraryHttpError(400, 'invalid_library_parent', '父级目录与当前空间不一致');
      }
      cursor = parent.parentId;
    }
  };

  /**
   * 资料审计 —— `kind: 'library'`，**密级变更记录前后值**。
   *
   * 只记新值的话，「谁把什么从什么降成了什么」事后查不出来；
   * 降级动作会让原本不可见的资料变可见，这一步必须留痕。
   */
  const audit = async (
    identity: Identity,
    action: string,
    item: LibraryItem,
    extra: Record<string, unknown> = {},
  ): Promise<void> => {
    await ctx.audit.record({
      kind: 'library',
      identity,
      traceId: `library-${uuid()}`,
      status: 'ok',
      reason: action,
      detail: {
        itemId: item.id,
        name: item.name,
        kind: item.kind,
        space: item.space,
        spaceId: item.spaceId,
        sensitivity: item.sensitivity,
        sizeBytes: item.sizeBytes,
        ...extra,
      },
    });
  };

  router.get('/v1/library/items', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const roles = await loadRoles(identity);
    const spaceText = text(req.query.space);
    if (spaceText && spaceText !== 'personal' && spaceText !== 'team') {
      throw new LibraryHttpError(400, 'invalid_library_space', '空间类型必须是 personal 或 team');
    }
    const space = spaceText ? spaceText as LibrarySpace : undefined;
    const query = text(req.query.q);
    const limit = Math.min(positiveInt(req.query.limit, 50), MAX_PAGE_SIZE);
    const offset = nonNegativeInt(req.query.offset, 0);
    const recent = text(req.query.recent) === '1';
    // 目录过滤：只有给了 parentId 才按目录筛；`root=1` 显式要根目录。
    const parentParam = text(req.query.parentId);
    const rootOnly = text(req.query.root) === '1';
    const parentId = parentParam || (rootOnly ? null : undefined);

    const page = await ctx.store.listLibraryItems(scopeFor(identity, space, roles), {
      parentId,
      q: query || undefined,
      // 「最近更新」= 排除文件夹 —— 过滤在 SQL 里做，**分页照常生效**。
      // （早前在这里把 limit 压到 20、offset 归零，是「取前 20 条」时代的残留：
      //   排除改到 SQL 之后它就成了 bug —— 第 2 页会重复第 1 页，页大小选 50 还会漏 5 条。）
      excludeFolders: recent,
      limit,
      offset,
    });
    const items = page.items;

    const [personal, teamSpaces] = await Promise.all([
      ctx.store.getLibraryUsage({ ...scopeFor(identity, undefined, roles), space: 'personal' }, config.library.spaceQuotaBytes),
      ctx.store.listLibrarySpaceUsage({ ...scopeFor(identity, undefined, roles), space: 'team' }, config.library.spaceQuotaBytes),
    ]);
    const team: LibraryUsage & { spaces: { spaceId: string; usedBytes: number; quotaBytes: number }[] } = {
      usedBytes: teamSpaces.reduce((sum, space) => sum + space.usedBytes, 0),
      quotaBytes: config.library.spaceQuotaBytes,
      spaces: teamSpaces,
    };
    res.json({
      data: items.map((item) => libraryItemView(identity, item, roles)),
      total: page.total,
      usage: {
        personal: { ...personal, quotaBytes: config.library.spaceQuotaBytes },
        team,
      },
    });
  }));

  router.get('/v1/library/folders', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const roles = await loadRoles(identity);
    const spaceText = text(req.query.space);
    if (spaceText && spaceText !== 'personal' && spaceText !== 'team') {
      throw new LibraryHttpError(400, 'invalid_library_space', '空间类型必须是 personal 或 team');
    }
    const space = spaceText ? spaceText as LibrarySpace : undefined;
    const folders = await ctx.store.listLibraryFolders(scopeFor(identity, space, roles));
    res.json({ data: folders.map((item) => libraryItemView(identity, item, roles)) });
  }));

  router.get('/v1/library/trash', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const roles = await loadRoles(identity);
    const page = await ctx.store.listLibraryTrash(scopeFor(identity, undefined, roles), {
      q: text(req.query.q) || undefined,
      limit: Math.min(positiveInt(req.query.limit, 50), MAX_PAGE_SIZE),
      offset: nonNegativeInt(req.query.offset, 0),
    });
    res.json({
      data: page.items.map((item) => libraryItemView(identity, item, roles)),
      total: page.total,
      // 回收站保留期（天，0 = 未开启）—— 前端据此展示「剩余 N 天自动清理」
      retentionDays: config.library.trashRetentionDays,
    });
  }));

  // —— 团队空间成员级 ACL（仅管理员：admin / platform-admin）——
  const assertMemberAdmin = (identity: Identity): void => {
    if (identityIsRestricted(identity) || !identityIsAdmin(identity)) {
      throw new LibraryHttpError(403, 'library_member_forbidden', '只有管理员可以管理团队空间成员权限');
    }
  };
  const memberSpaceId = (value: unknown): string => {
    const spaceId = text(value);
    if (!SPACE_ID_PATTERN.test(spaceId) || spaceId === 'all') {
      throw new LibraryHttpError(400, 'invalid_library_department', '团队空间部门 ID 无效');
    }
    return spaceId;
  };

  router.get('/v1/library/spaces', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const roles = await loadRoles(identity);
    res.json({
      data: {
        roles,
        spaces: Object.entries(roles).map(([spaceId, role]) => ({ spaceId, role })),
      },
    });
  }));

  router.get('/v1/library/spaces/:spaceId/members', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    assertMemberAdmin(identity);
    const spaceId = memberSpaceId(req.params.spaceId);
    const members = await ctx.store.listLibrarySpaceMembers(identity.tenantId, spaceId);
    res.json({ data: members });
  }));

  router.post('/v1/library/spaces/:spaceId/members', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    assertMemberAdmin(identity);
    const spaceId = memberSpaceId(req.params.spaceId);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const subjectType = text(body.subjectType) as LibraryMemberSubjectType;
    const subjectId = text(body.subjectId);
    const role = text(body.role);
    if (!LIBRARY_MEMBER_SUBJECT_TYPES.includes(subjectType)) {
      throw new LibraryHttpError(400, 'invalid_library_member_subject', 'subjectType 必须是 user 或 department');
    }
    if (!MEMBER_SUBJECT_PATTERN.test(subjectId)) {
      throw new LibraryHttpError(400, 'invalid_library_member_subject', 'subjectId 格式无效');
    }
    if (!LIBRARY_SPACE_ROLES.includes(role as (typeof LIBRARY_SPACE_ROLES)[number])) {
      throw new LibraryHttpError(400, 'invalid_library_member_role', 'role 必须是 viewer / editor / owner');
    }
    const existing = (await ctx.store.listLibrarySpaceMembers(identity.tenantId, spaceId)).find(
      (member) => member.subjectType === subjectType && member.subjectId === subjectId,
    );
    const now = new Date().toISOString();
    const member: LibrarySpaceMember = {
      tenantId: identity.tenantId,
      spaceId,
      subjectType,
      subjectId,
      role: role as LibrarySpaceMember['role'],
      createdBy: existing?.createdBy ?? identity.userId,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    await ctx.store.upsertLibrarySpaceMember(member);
    await ctx.audit.record({
      kind: 'library',
      identity,
      traceId: `library-${uuid()}`,
      status: 'ok',
      reason: 'library.space_member.upsert',
      detail: { spaceId, subjectType, subjectId, role },
    });
    res.status(existing ? 200 : 201).json({ data: member });
  }));

  router.post('/v1/library/spaces/:spaceId/members/batch', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    assertMemberAdmin(identity);
    const spaceId = memberSpaceId(req.params.spaceId);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawMembers = body.members;
    if (!Array.isArray(rawMembers) || rawMembers.length === 0) {
      throw new LibraryHttpError(400, 'invalid_library_member_batch', 'members 必须是非空数组');
    }
    if (rawMembers.length > 100) {
      throw new LibraryHttpError(400, 'invalid_library_member_batch', '单次批量授权最多 100 条');
    }
    // 先整批校验，再一次性写入：任一条非法 => 400 且一条都不落库（避免半成功）
    const deduped = new Map<string, { subjectType: LibraryMemberSubjectType; subjectId: string; role: LibrarySpaceMember['role'] }>();
    for (const rawItem of rawMembers) {
      const item = rawItem && typeof rawItem === 'object' && !Array.isArray(rawItem)
        ? rawItem as Record<string, unknown>
        : {};
      const subjectType = text(item.subjectType) as LibraryMemberSubjectType;
      const subjectId = text(item.subjectId);
      const role = text(item.role);
      if (!LIBRARY_MEMBER_SUBJECT_TYPES.includes(subjectType)) {
        throw new LibraryHttpError(400, 'invalid_library_member_subject', 'subjectType 必须是 user 或 department');
      }
      if (!MEMBER_SUBJECT_PATTERN.test(subjectId)) {
        throw new LibraryHttpError(400, 'invalid_library_member_subject', `subjectId 格式无效：${subjectId.slice(0, 40)}`);
      }
      if (!LIBRARY_SPACE_ROLES.includes(role as (typeof LIBRARY_SPACE_ROLES)[number])) {
        throw new LibraryHttpError(400, 'invalid_library_member_role', 'role 必须是 viewer / editor / owner');
      }
      deduped.set(`${subjectType}:${subjectId}`, {
        subjectType,
        subjectId,
        role: role as LibrarySpaceMember['role'],
      });
    }
    const existingMap = new Map(
      (await ctx.store.listLibrarySpaceMembers(identity.tenantId, spaceId)).map((member) => [
        `${member.subjectType}:${member.subjectId}`,
        member,
      ]),
    );
    const now = new Date().toISOString();
    const prepared: LibrarySpaceMember[] = [...deduped.entries()].map(([key, input]) => {
      const existing = existingMap.get(key);
      return {
        tenantId: identity.tenantId,
        spaceId,
        subjectType: input.subjectType,
        subjectId: input.subjectId,
        role: input.role,
        createdBy: existing?.createdBy ?? identity.userId,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
    });
    for (const member of prepared) await ctx.store.upsertLibrarySpaceMember(member);
    await ctx.audit.record({
      kind: 'library',
      identity,
      traceId: `library-${uuid()}`,
      status: 'ok',
      reason: 'library.space_member.batch_upsert',
      detail: {
        spaceId,
        count: prepared.length,
        subjects: prepared.slice(0, 20).map((member) => `${member.subjectType}:${member.subjectId}:${member.role}`),
      },
    });
    res.json({ data: { spaceId, upserted: prepared.length, members: prepared } });
  }));

  router.delete('/v1/library/spaces/:spaceId/members/:subjectType/:subjectId', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    assertMemberAdmin(identity);
    const spaceId = memberSpaceId(req.params.spaceId);
    const subjectType = text(req.params.subjectType) as LibraryMemberSubjectType;
    const subjectId = text(req.params.subjectId);
    if (!LIBRARY_MEMBER_SUBJECT_TYPES.includes(subjectType)) {
      throw new LibraryHttpError(400, 'invalid_library_member_subject', 'subjectType 必须是 user 或 department');
    }
    const removed = await ctx.store.deleteLibrarySpaceMember(identity.tenantId, spaceId, subjectType, subjectId);
    if (!removed) throw new LibraryHttpError(404, 'library_member_not_found', '成员权限不存在');
    await ctx.audit.record({
      kind: 'library',
      identity,
      traceId: `library-${uuid()}`,
      status: 'ok',
      reason: 'library.space_member.delete',
      detail: { spaceId, subjectType, subjectId },
    });
    res.json({ data: { spaceId, subjectType, subjectId, removed: true } });
  }));

  router.get('/v1/library/items/:id', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const roles = await loadRoles(identity);
    res.json({ data: libraryItemView(identity, await getVisible(identity, String(req.params.id), roles), roles) });
  }));

  router.post('/v1/library/items', asyncHandler(async (req: Request, res: Response) => {
    if (!assertConfirmed(req, res)) return;
    const identity = requireIdentity(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const kind = text(body.kind);
    if (kind !== 'folder' && kind !== 'link') throw new LibraryHttpError(400, 'invalid_library_kind', '此接口只能新建文件夹或链接');
    const roles = await loadRoles(identity);
    const { space, spaceId } = targetSpace(identity, body, roles);
    const now = new Date().toISOString();
    const item: LibraryItem = {
      id: uuid(),
      tenantId: identity.tenantId,
      space,
      spaceId,
      parentId: await resolveParent(identity, text(body.parentId) || undefined, space, spaceId),
      kind,
      name: text(body.name),
      sizeBytes: 0,
      url: kind === 'link' ? libraryUrl(body.url) : undefined,
      sensitivity: targetSensitivity(identity, body.sensitivity),
      ownerId: identity.userId,
      updatedBy: identity.userId,
      createdAt: now,
      updatedAt: now,
    };
    item.name = itemName(item.name);
    await ctx.store.createLibraryItem(item, quotas());
    await audit(identity, `library.${kind}.create`, item);
    res.status(201).json({ data: libraryItemView(identity, item, roles) });
  }));

  router.post('/v1/library/files', rawFile, asyncHandler(async (req: Request, res: Response) => {
    if (!assertConfirmed(req, res)) return;
    const identity = requireIdentity(req);
    const roles = await loadRoles(identity);
    const { space, spaceId } = targetSpace(identity, req.query as unknown as Record<string, unknown>, roles);
    if (!Buffer.isBuffer(req.body)) throw new LibraryHttpError(400, 'invalid_library_file_body', '文件正文必须使用 application/octet-stream');
    const body = req.body as Buffer;
    const now = new Date().toISOString();
    const objectKey = `library/${encodeURIComponent(identity.tenantId)}/${uuid()}`;
    const item: LibraryItem = {
      id: uuid(),
      tenantId: identity.tenantId,
      space,
      spaceId,
      parentId: await resolveParent(identity, text(req.query.parentId) || undefined, space, spaceId),
      kind: 'file',
      name: itemName(req.query.name),
      mimeType: mimeType(req.query.mimeType),
      sizeBytes: body.length,
      objectKey,
      sensitivity: targetSensitivity(identity, req.query.sensitivity),
      ownerId: identity.userId,
      updatedBy: identity.userId,
      createdAt: now,
      updatedAt: now,
    };
    await ctx.objects.put(objectKey, body, item.mimeType);
    try {
      await ctx.store.createLibraryItem(item, quotas());
    } catch (err) {
      await ctx.objects.delete(objectKey).catch((cleanupError) => log.warn('资料元数据写入失败，对象清理失败', { error: String(cleanupError) }));
      throw err;
    }
    await audit(identity, 'library.file.create', item);
    res.status(201).json({ data: libraryItemView(identity, item, roles) });
  }));

  router.put('/v1/library/items/:id', asyncHandler(async (req: Request, res: Response) => {
    if (!assertConfirmed(req, res)) return;
    const identity = requireIdentity(req);
    const roles = await loadRoles(identity);
    const current = await getVisible(identity, String(req.params.id), roles);
    if (!canModifyLibraryItem(identity, current, roles)) {
      throw new LibraryHttpError(403, 'library_edit_forbidden', '只能修改本人资料或本人所在团队空间的资料');
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const hasParent = Object.prototype.hasOwnProperty.call(body, 'parentId');
    const parentId = hasParent
      ? await resolveParent(identity, text(body.parentId) || undefined, current.space, current.spaceId)
      : current.parentId;
    if (current.kind === 'folder') await assertNoFolderCycle(identity, current, parentId);
    const nextSensitivity = body.sensitivity === undefined ? current.sensitivity : targetSensitivity(identity, body.sensitivity);
    if (nextSensitivity !== current.sensitivity) assertSensitivityChangeAllowed(identity, current, roles);
    const updated: LibraryItem = {
      ...current,
      name: body.name === undefined ? current.name : itemName(body.name),
      parentId,
      url: current.kind === 'link' && body.url !== undefined ? libraryUrl(body.url) : current.url,
      sensitivity: nextSensitivity,
      updatedBy: identity.userId,
      updatedAt: new Date().toISOString(),
    };
    await ctx.store.updateLibraryItem(updated, quotas());
    await audit(identity, 'library.item.update', updated, {
      previousSensitivity: current.sensitivity,
      sensitivityChanged: current.sensitivity !== updated.sensitivity,
    });
    res.json({ data: libraryItemView(identity, updated, roles) });
  }));

  router.put('/v1/library/files/:id/content', rawFile, asyncHandler(async (req: Request, res: Response) => {
    if (!assertConfirmed(req, res)) return;
    const identity = requireIdentity(req);
    const roles = await loadRoles(identity);
    const current = await getVisible(identity, String(req.params.id), roles);
    if (current.kind !== 'file' || !current.objectKey) throw new LibraryHttpError(404, 'library_item_not_found', '文件不存在或不可访问');
    if (!canModifyLibraryItem(identity, current, roles)) {
      throw new LibraryHttpError(403, 'library_edit_forbidden', '只能修改本人资料或本人所在团队空间的资料');
    }
    if (!Buffer.isBuffer(req.body)) throw new LibraryHttpError(400, 'invalid_library_file_body', '文件正文必须使用 application/octet-stream');
    const body = req.body as Buffer;
    const objectKey = `library/${encodeURIComponent(identity.tenantId)}/${uuid()}`;
    const updated: LibraryItem = {
      ...current,
      mimeType: mimeType(req.query.mimeType ?? current.mimeType),
      sizeBytes: body.length,
      objectKey,
      updatedBy: identity.userId,
      updatedAt: new Date().toISOString(),
    };
    // 旧当前版进入历史版本表：对象**保留**（除非被保留策略立刻裁掉），并记录旧内容 sha256
    let previousSha256: string | undefined;
    try {
      const oldBody = await ctx.objects.get(current.objectKey);
      previousSha256 = createHash('sha256').update(oldBody).digest('hex');
    } catch {
      // 旧对象缺失不阻塞覆盖（旧版本记录仍然保留指针，下载时再报错）
    }
    const previousVersion: LibraryItemVersion = {
      tenantId: identity.tenantId,
      itemId: current.id,
      version: Number(current.version ?? 1),
      objectKey: current.objectKey,
      sizeBytes: current.sizeBytes,
      sha256: previousSha256,
      mimeType: current.mimeType,
      createdBy: current.updatedBy,
      createdAt: current.updatedAt,
    };
    await ctx.objects.put(objectKey, body, updated.mimeType);
    let saved: LibraryItem;
    let prunedObjectKeys: string[];
    try {
      const replaced = await ctx.store.replaceLibraryItemContent(
        updated,
        previousVersion,
        quotas(),
        config.library.versionRetention,
      );
      saved = replaced.item;
      prunedObjectKeys = replaced.prunedObjectKeys;
    } catch (err) {
      await ctx.objects.delete(objectKey).catch((cleanupError) => log.warn('资料更新失败，新对象清理失败', { error: String(cleanupError) }));
      throw err;
    }
    // 超出保留策略的旧版本对象在这里删除；单个失败只记日志（孤儿巡检兜底）
    for (const key of prunedObjectKeys) {
      await ctx.objects.delete(key).catch((err) => log.warn('历史版本对象清理失败', { itemId: current.id, error: String(err) }));
    }
    await audit(identity, 'library.file.update', saved, {
      previousSensitivity: current.sensitivity,
      version: saved.version,
      previousVersion: previousVersion.version,
      prunedVersions: prunedObjectKeys.length,
    });
    res.json({ data: libraryItemView(identity, saved, roles) });
  }));

  router.get('/v1/library/items/:id/versions', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const roles = await loadRoles(identity);
    const item = await getVisible(identity, String(req.params.id), roles);
    const versions = await ctx.store.listLibraryItemVersions(identity.tenantId, item.id);
    const currentVersion = Number(item.version ?? 1);
    const entries = [
      {
        version: currentVersion,
        current: true,
        sizeBytes: item.sizeBytes,
        mimeType: item.mimeType,
        createdBy: item.updatedBy,
        createdAt: item.updatedAt,
        sha256: null,
      },
      ...versions.map((version) => ({
        version: version.version,
        current: false,
        sizeBytes: version.sizeBytes,
        mimeType: version.mimeType,
        createdBy: version.createdBy,
        createdAt: version.createdAt,
        sha256: version.sha256 ?? null,
      })),
    ].sort((a, b) => b.version - a.version);
    res.json({ data: { currentVersion, versions: entries } });
  }));

  router.post('/v1/library/files/:id/versions/:version/restore', asyncHandler(async (req: Request, res: Response) => {
    if (!assertConfirmed(req, res)) return;
    const identity = requireIdentity(req);
    const roles = await loadRoles(identity);
    const current = await getVisible(identity, String(req.params.id), roles);
    if (current.kind !== 'file' || !current.objectKey) {
      throw new LibraryHttpError(404, 'library_item_not_found', '文件不存在或不可访问');
    }
    if (!canModifyLibraryItem(identity, current, roles)) {
      throw new LibraryHttpError(403, 'library_edit_forbidden', '只能修改本人资料或本人所在团队空间的资料');
    }
    const targetVersionNo = Number(req.params.version);
    if (!Number.isInteger(targetVersionNo) || targetVersionNo <= 0) {
      throw new LibraryHttpError(400, 'invalid_library_version', '版本号必须是正整数');
    }
    const currentVersion = Number(current.version ?? 1);
    if (targetVersionNo === currentVersion) {
      throw new LibraryHttpError(400, 'invalid_library_version', '目标版本已是当前版本，无需回滚');
    }
    const target = await ctx.store.getLibraryItemVersion(identity.tenantId, current.id, targetVersionNo);
    if (!target) throw new LibraryHttpError(404, 'library_version_not_found', '历史版本不存在或已清理');
    let body: Buffer;
    try {
      body = await ctx.objects.get(target.objectKey);
    } catch {
      throw new LibraryHttpError(404, 'library_version_not_found', '历史版本对象不存在或不可读');
    }
    // 回滚不重写历史：复制目标版本内容成新的当前版（version+1），原当前版进入历史表
    const newObjectKey = `library/${encodeURIComponent(identity.tenantId)}/${uuid()}`;
    const updated: LibraryItem = {
      ...current,
      mimeType: target.mimeType ?? current.mimeType,
      sizeBytes: body.length,
      objectKey: newObjectKey,
      updatedBy: identity.userId,
      updatedAt: new Date().toISOString(),
    };
    let previousSha256: string | undefined;
    try {
      const oldBody = await ctx.objects.get(current.objectKey);
      previousSha256 = createHash('sha256').update(oldBody).digest('hex');
    } catch {
      // 当前对象缺失不阻塞回滚（历史指针仍记录旧 key）
    }
    const previousVersion: LibraryItemVersion = {
      tenantId: identity.tenantId,
      itemId: current.id,
      version: currentVersion,
      objectKey: current.objectKey,
      sizeBytes: current.sizeBytes,
      sha256: previousSha256,
      mimeType: current.mimeType,
      createdBy: current.updatedBy,
      createdAt: current.updatedAt,
    };
    await ctx.objects.put(newObjectKey, body, updated.mimeType);
    let saved: LibraryItem;
    let prunedObjectKeys: string[];
    try {
      const replaced = await ctx.store.replaceLibraryItemContent(
        updated,
        previousVersion,
        quotas(),
        config.library.versionRetention,
      );
      saved = replaced.item;
      prunedObjectKeys = replaced.prunedObjectKeys;
    } catch (err) {
      await ctx.objects.delete(newObjectKey).catch((cleanupError) => log.warn('版本回滚失败，新对象清理失败', { error: String(cleanupError) }));
      throw err;
    }
    for (const key of prunedObjectKeys) {
      await ctx.objects.delete(key).catch((err) => log.warn('历史版本对象清理失败', { itemId: current.id, error: String(err) }));
    }
    await audit(identity, 'library.file.version.restore', saved, {
      fromVersion: currentVersion,
      toVersion: targetVersionNo,
      version: saved.version,
      prunedVersions: prunedObjectKeys.length,
    });
    res.json({ data: libraryItemView(identity, saved, roles) });
  }));

  router.delete('/v1/library/items/:id', asyncHandler(async (req: Request, res: Response) => {
    if (!assertConfirmed(req, res)) return;
    const identity = requireIdentity(req);
    const roles = await loadRoles(identity);
    const current = await getVisible(identity, String(req.params.id), roles);
    if (!canManageLibraryItem(identity, current, roles)) {
      throw new LibraryHttpError(403, 'library_delete_forbidden', '只有资料所有者或平台管理员可以删除资料');
    }
    if (!await ctx.store.deleteLibraryItem(current.id, identity.tenantId)) {
      throw new LibraryHttpError(404, 'library_item_not_found', '资料不存在或不可访问');
    }
    // 软删除：**对象保留** —— 还原后还能取回，彻底删除时才清理。
    await audit(identity, 'library.item.trash', current, { previousSensitivity: current.sensitivity });
    res.json({ data: { id: current.id, trashed: true } });
  }));

  router.post('/v1/library/items/:id/restore', asyncHandler(async (req: Request, res: Response) => {
    if (!assertConfirmed(req, res)) return;
    const identity = requireIdentity(req);
    const roles = await loadRoles(identity);
    const current = await getDeleted(identity, String(req.params.id), roles);
    if (!canManageLibraryItem(identity, current, roles)) {
      throw new LibraryHttpError(403, 'library_delete_forbidden', '只有资料所有者或平台管理员可以还原资料');
    }
    if (!await ctx.store.restoreLibraryItem(current.id, identity.tenantId, quotas())) {
      throw new LibraryHttpError(404, 'library_item_not_found', '资料不存在或不可访问');
    }
    await audit(identity, 'library.item.restore', current);
    res.json({ data: { id: current.id, restored: true } });
  }));

  router.delete('/v1/library/items/:id/purge', asyncHandler(async (req: Request, res: Response) => {
    if (!assertConfirmed(req, res)) return;
    const identity = requireIdentity(req);
    const roles = await loadRoles(identity);
    const current = await getDeleted(identity, String(req.params.id), roles);
    if (!canManageLibraryItem(identity, current, roles)) {
      throw new LibraryHttpError(403, 'library_delete_forbidden', '只有资料所有者或平台管理员可以彻底删除资料');
    }
    // 版本历史对象与当前对象一起清理（元数据事务会同步删版本表记录）
    const versions = await ctx.store.listLibraryItemVersions(identity.tenantId, current.id);
    const purged = await ctx.store.purgeLibraryItem(current.id, identity.tenantId);
    if (!purged) throw new LibraryHttpError(404, 'library_item_not_found', '资料不存在或不可访问');
    const objectKeys = [purged.objectKey, ...versions.map((version) => version.objectKey)].filter(
      (key): key is string => Boolean(key),
    );
    for (const key of objectKeys) {
      await ctx.objects.delete(key).catch((err) => log.warn('资料对象清理失败', { itemId: purged.id, error: String(err) }));
    }
    await audit(identity, 'library.item.purge', purged, { purgedVersions: versions.length });
    res.json({ data: { id: purged.id, purged: true } });
  }));

  router.get('/v1/library/files/:id/content', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const item = await getVisible(identity, String(req.params.id));
    if (item.kind !== 'file' || !item.objectKey) throw new LibraryHttpError(404, 'library_item_not_found', '文件不存在或不可访问');
    const rawVersion = text(req.query.version);
    let versionNo: number | undefined;
    if (rawVersion) {
      versionNo = Number(rawVersion);
      if (!Number.isInteger(versionNo) || versionNo <= 0) {
        throw new LibraryHttpError(400, 'invalid_library_version', '版本号必须是正整数');
      }
    }
    const currentVersion = Number(item.version ?? 1);
    let objectKey = item.objectKey;
    let mime = item.mimeType ?? 'application/octet-stream';
    if (versionNo !== undefined && versionNo !== currentVersion) {
      const version = await ctx.store.getLibraryItemVersion(identity.tenantId, item.id, versionNo);
      if (!version) throw new LibraryHttpError(404, 'library_version_not_found', '历史版本不存在或已清理');
      objectKey = version.objectKey;
      mime = version.mimeType ?? mime;
    }
    const body = await ctx.objects.get(objectKey);
    const textPreview = isTextLibraryItem(item) && mime !== 'text/html' && !mime.toLowerCase().includes('html');
    const imagePreview = IMAGE_MIME_TYPES.has(mime.toLowerCase());
    const attachment = text(req.query.download) === '1' || (!textPreview && !imagePreview);
    // 读取也要留痕 —— 机密资料的下载行为不该没有记录。
    await audit(identity, 'library.file.read', item, {
      attachment,
      ...(versionNo !== undefined ? { version: versionNo } : {}),
    });
    res.status(200);
    res.setHeader('Content-Type', textPreview && !mime.startsWith('text/') ? `text/plain; charset=utf-8` : mime);
    res.setHeader('Content-Length', body.length);
    res.setHeader('Content-Disposition', contentDisposition(item, attachment));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(body);
  }));

  router.get('/v1/library/items/:id/task-context', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const roles = await loadRoles(identity);
    const item = await getVisible(identity, String(req.params.id), roles);
    let content: string;
    if (item.kind === 'link') {
      content = `资料名称：${item.name}\n网页链接：${item.url ?? ''}`;
    } else if (item.kind === 'file' && item.objectKey && isTextLibraryItem(item)) {
      content = (await ctx.objects.get(item.objectKey)).toString('utf8').replace(/^\uFEFF/, '');
    } else {
      throw new LibraryHttpError(409, 'unsupported_library_task_context', '当前仅支持文本文件和网页链接加入工作任务');
    }
    const truncated = content.length > config.library.taskContextChars;
    await audit(identity, item.kind === 'file' ? 'library.file.read' : 'library.item.read', item, {
      attachment: false,
      purpose: 'task-context',
    });
    res.json({
      data: {
        item: libraryItemView(identity, item, roles),
        content: truncated ? content.slice(0, config.library.taskContextChars) : content,
        truncated,
      },
    });
  }));

  router.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (err instanceof LibraryHttpError) {
      res.status(err.status).json({ error: err.code, message: err.message });
      return;
    }
    if (err instanceof LibraryStoreError) {
      if (err.code === 'quota_exceeded') {
        res.status(409).json({ error: 'library_quota_exceeded', message: '当前空间容量不足，请清理文件后重试' });
        return;
      }
      if (err.code === 'tenant_quota_exceeded') {
        res.status(409).json({ error: 'library_tenant_quota_exceeded', message: '租户资料总量已达上限，请清理后重试' });
        return;
      }
      if (err.code === 'folder_not_empty') {
        res.status(409).json({ error: 'library_folder_not_empty', message: '文件夹不为空，请先移出或删除其中的内容' });
        return;
      }
      if (err.code === 'parent_deleted') {
        res.status(409).json({ error: 'library_parent_deleted', message: '父目录尚未还原，请先还原父目录' });
        return;
      }
      res.status(404).json({ error: 'library_item_not_found', message: '资料不存在或不可访问' });
      return;
    }
    const code = String((err as { code?: unknown })?.code ?? '');
    const message = String((err as { message?: unknown })?.message ?? '');
    if (code === '23505' || message.includes('UNIQUE constraint failed') || message.includes('idx_library_sibling_name')) {
      res.status(409).json({ error: 'library_name_conflict', message: '同一目录下已存在同名资料' });
      return;
    }
    next(err);
  });

  return router;
}

function itemName(value: unknown): string {
  const name = text(value);
  if (!name || name.length > 120 || name === '.' || name === '..' || !NAME_PATTERN.test(name)) {
    throw new LibraryHttpError(400, 'invalid_library_name', '名称须为 1–120 个字符，且不能包含斜杠、反斜杠或控制字符');
  }
  return name;
}

function mimeType(value: unknown): string {
  const mime = text(value) || 'application/octet-stream';
  if (mime.length > 120 || /[\r\n\0]/.test(mime)) {
    throw new LibraryHttpError(400, 'invalid_mime_type', '文件 MIME 类型无效');
  }
  return mime;
}

function libraryUrl(value: unknown): string {
  const raw = text(value);
  if (!raw || raw.length > 2048) throw new LibraryHttpError(400, 'invalid_library_url', '网页链接不能为空且不能超过 2048 字符');
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new LibraryHttpError(400, 'invalid_library_url', '请输入完整的 HTTPS 网页链接');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new LibraryHttpError(400, 'invalid_library_url', '仅支持不包含账号口令的 HTTPS 网页链接');
  }
  return parsed.toString();
}
