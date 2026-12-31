import { createHash } from 'node:crypto';
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import {
  asyncHandler,
  buildRateLimiter,
  config,
  createLogger,
  identityDepartmentIds,
  identityIsAdmin,
  identityIsRestricted,
  identityRestrictionMessage,
  isOfficeLibraryItem,
  isPdfLibraryItem,
  isTextLibraryItem,
  LIBRARY_MEMBER_SUBJECT_TYPES,
  LIBRARY_SPACE_ROLES,
  LibraryStoreError,
  parseSensitivityLevel,
  sensitivityClearance,
  uuid,
  type Identity,
  type LibraryAccessSource,
  type LibraryAclContext,
  type LibraryItem,
  type LibraryItemAccess,
  type LibraryItemMember,
  type LibraryItemVersion,
  type LibraryItemView,
  type LibrarySpace,
  type LibrarySpaceMember,
  type LibrarySpaceRole,
  type LibrarySpaceRoleMap,
  type LibraryMemberSubjectType,
  type LibraryUsage,
} from '@eap/platform-core';
import { requireIdentity } from '@eap/auth-middleware';
import type { AppContext } from '../context.js';
import { PdfParseError } from '../knowledge/pdf.js';
import { OfficeParseError } from '../knowledge/office.js';
import { PdfTaskBusyError, PdfTaskTextError, pdfTaskTextService } from '../library/pdf-task-text.js';
import { OfficeTaskTextBusyError, officeTaskTextService, type OfficePreview } from '../library/office-task-text.js';
import { recordRateLimitDegraded } from '../rate-limit-metrics.js';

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
const EMPTY_ACL: LibraryAclContext = {
  spaceRoles: {},
  folderRoles: {},
  folderParents: {},
  memberItemIds: [],
};
const ACL_ROLE_RANK: Record<string, number> = { viewer: 1, editor: 2, owner: 3 };

/** 目录级 ACL：从 id 本身（文件夹）或父链向上找，取最高角色。 */
function folderRoleForId(itemId: string | undefined, acl: LibraryAclContext): LibrarySpaceRole | undefined {
  let best: LibrarySpaceRole | undefined;
  const consider = (role: LibrarySpaceRole | undefined) => {
    if (role && (!best || ACL_ROLE_RANK[role] > ACL_ROLE_RANK[best])) best = role;
  };
  let current = itemId;
  const seen = new Set<string>();
  while (current && !seen.has(current) && seen.size < 64) {
    seen.add(current);
    consider(acl.folderRoles[current]);
    current = acl.folderParents[current];
  }
  return best;
}

function effectiveAclRole(item: LibraryItem, acl: LibraryAclContext): LibrarySpaceRole | undefined {
  if (item.space !== 'team') return undefined;
  const spaceRole = acl.spaceRoles[item.spaceId];
  const folderRole = folderRoleForId(item.kind === 'folder' ? item.id : item.parentId, acl);
  if (!spaceRole) return folderRole;
  if (!folderRole) return spaceRole;
  return ACL_ROLE_RANK[folderRole] > ACL_ROLE_RANK[spaceRole] ? folderRole : spaceRole;
}

function canModifyLibraryItem(identity: Identity, item: LibraryItem, acl: LibraryAclContext = EMPTY_ACL): boolean {
  if (item.tenantId !== identity.tenantId) return false;
  if (identityIsRestricted(identity)) return false;
  if (item.space === 'personal') return item.spaceId === identity.userId;
  if (identityIsAdmin(identity)) return true;
  if (item.spaceId === 'all' || identityDepartmentIds(identity).includes(item.spaceId)) return true;
  const role = effectiveAclRole(item, acl);
  return role === 'editor' || role === 'owner';
}

/**
 * 能不能**管理**（改密级 / 删除 / 还原 / 彻底删除）。
 *
 * 只有 owner 与平台管理员 —— 密级降级会让**别人原本看不到的资料变得可见**，
 * 删除会带走别人的东西，这两件事不能由同空间普通成员发起。
 */
function canManageLibraryItem(identity: Identity, item: LibraryItem, acl: LibraryAclContext = EMPTY_ACL): boolean {
  if (item.tenantId !== identity.tenantId || identityIsRestricted(identity)) return false;
  if (item.ownerId === identity.userId || identityIsAdmin(identity)) return true;
  // 团队空间显式 owner（空间级或目录继承）可管理该空间内资料
  return effectiveAclRole(item, acl) === 'owner';
}

/** 密级门槛 —— 调用者能不能看这一份。 */
function canViewLibraryItem(identity: Identity, item: LibraryItem, acl: LibraryAclContext = EMPTY_ACL): boolean {
  if (item.tenantId !== identity.tenantId) return false;
  if (identityIsRestricted(identity)) {
    return item.space === 'team' && item.spaceId === 'all' && sensitivityClearance(item.sensitivity) < sensitivityClearance('confidential');
  }
  if (sensitivityClearance(item.sensitivity) > sensitivityClearance(identity.sensitivity)) return false;
  if (item.space === 'personal') return item.spaceId === identity.userId;
  if (identityIsAdmin(identity) || identityDepartmentIds(identity).includes(item.spaceId) || item.spaceId === 'all') return true;
  return Boolean(effectiveAclRole(item, acl));
}

function scopeFor(identity: Identity, space?: LibrarySpace, acl: LibraryAclContext = EMPTY_ACL) {
  return {
    tenantId: identity.tenantId,
    userId: identity.userId,
    deptIds: identityDepartmentIds(identity),
    maxSensitivity: identity.sensitivity,
    admin: identityIsAdmin(identity),
    restricted: identityIsRestricted(identity),
    space,
    memberSpaceIds: Object.keys(acl.spaceRoles),
    memberItemIds: acl.memberItemIds,
  };
}

function targetSpace(identity: Identity, input: Record<string, unknown>, acl: LibraryAclContext = EMPTY_ACL): { space: LibrarySpace; spaceId: string } {
  const space = text(input.space);
  if (space !== 'personal' && space !== 'team') {
    throw new LibraryHttpError(400, 'invalid_library_space', '空间类型必须是 personal 或 team');
  }
  if (space === 'personal') return { space, spaceId: identity.userId };
  const spaceId = text(input.spaceId) || identity.deptId;
  if (!SPACE_ID_PATTERN.test(spaceId)) throw new LibraryHttpError(400, 'invalid_library_department', '团队空间部门 ID 无效');
  const explicitRole = acl.spaceRoles[spaceId];
  const parentRole = folderRoleForId(text(input.parentId) || undefined, acl);
  const canWriteExplicit = explicitRole === 'editor' || explicitRole === 'owner'
    || parentRole === 'editor' || parentRole === 'owner';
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
function assertSensitivityChangeAllowed(identity: Identity, item: LibraryItem, acl: LibraryAclContext = EMPTY_ACL): void {
  if (canManageLibraryItem(identity, item, acl)) return;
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
export function libraryItemView(identity: Identity, item: LibraryItem, acl: LibraryAclContext = EMPTY_ACL): LibraryItemView {
  const { objectKey: _objectKey, ...visible } = item;
  return {
    ...visible,
    canEdit: canModifyLibraryItem(identity, item, acl),
    canManage: canManageLibraryItem(identity, item, acl),
  };
}

const FOLDER_ROLE_RANK: Record<LibrarySpaceRole, number> = { viewer: 1, editor: 2, owner: 3 };

/**
 * 列表行「目录继承」徽标判定：只有当前用户在空间级（管理员/部门/全员/所有者/空间成员）
 * 拿不到同等或更高角色、而父链上的目录 ACL 给了更高角色时才返回来源目录。
 * 只读内存里的 acl.folderRoles/folderParents，不额外查库。
 */
export function inheritedFolderFor(
  identity: Identity,
  item: LibraryItem,
  acl: LibraryAclContext,
  folderNames: Map<string, string>,
): { id: string; name: string; role: LibrarySpaceRole } | undefined {
  if (item.space === 'personal') return undefined;
  const deptIds = identityDepartmentIds(identity);
  const spaceWideRole: LibrarySpaceRole | 'owner' | undefined = identityIsAdmin(identity)
    ? 'owner'
    : item.spaceId === 'all' || deptIds.includes(item.spaceId)
      ? 'editor'
      : item.ownerId === identity.userId
        ? 'owner'
        : acl.spaceRoles[item.spaceId];
  let baseRank = spaceWideRole === 'owner' ? 3 : spaceWideRole ? FOLDER_ROLE_RANK[spaceWideRole] : 0;
  if (item.kind === 'folder') {
    // 目录自身被直接授权不是「继承」，只作为基线；祖先目录给出更高角色时才算继承。
    const directRole = acl.folderRoles[item.id];
    if (directRole) baseRank = Math.max(baseRank, FOLDER_ROLE_RANK[directRole]);
  }
  if (baseRank >= 3) return undefined;
  let current = item.kind === 'folder' ? acl.folderParents[item.id] : item.parentId;
  const seen = new Set<string>();
  let best: { id: string; role: LibrarySpaceRole } | undefined;
  while (current && !seen.has(current) && seen.size < 64) {
    seen.add(current);
    const role = acl.folderRoles[current];
    if (role && (!best || FOLDER_ROLE_RANK[role] > FOLDER_ROLE_RANK[best.role])) {
      best = { id: current, role };
    }
    current = acl.folderParents[current];
  }
  if (!best || FOLDER_ROLE_RANK[best.role] <= baseRank) return undefined;
  const name = folderNames.get(best.id);
  if (!name) return undefined;
  return { id: best.id, name, role: best.role };
}

export function libraryRoutes(ctx: AppContext): Router {
  const router = Router();
  const rawFile = express.raw({ type: 'application/octet-stream', limit: config.library.maxFileBytes });
  const writeLimiter = buildRateLimiter({
    limit: config.rateLimit.libraryWritePerMinute,
    redisUrl: config.rateLimit.redisUrl,
    keyPrefix: 'eap:library:rate-limit',
    onDegraded: () => recordRateLimitDegraded('library'),
  });
  /** 资料空间写操作限流守卫（所有变更路由共用；按租户+用户计数）。 */
  const writeRateGuard = (req: Request, res: Response, next: NextFunction): void => {
    void (async () => {
      const identity = requireIdentity(req);
      const rate = await writeLimiter.check(`${identity.tenantId}:${identity.userId}`);
      if (!rate.allowed) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil((rate.retryAfterMs ?? 1000) / 1000))));
        res.status(429).json({ error: 'library_write_rate_limited', message: '资料空间写操作过于频繁，请稍后重试' });
        return;
      }
      next();
    })().catch(next);
  };

  const loadAcl = async (identity: Identity): Promise<LibraryAclContext> => {
    if (identityIsRestricted(identity)) return { ...EMPTY_ACL, spaceRoles: {}, folderRoles: {}, folderParents: {}, memberItemIds: [] };
    const deptIds = identityDepartmentIds(identity);
    const spaceRoles = await ctx.store.getLibrarySpaceRoles(identity.tenantId, identity.userId, deptIds);
    const folderRoles = await ctx.store.listLibraryFolderAclRoles(identity.tenantId, identity.userId, deptIds);
    const folderIds = Object.keys(folderRoles);
    if (folderIds.length === 0) {
      return { spaceRoles, folderRoles, folderParents: {}, memberItemIds: [] };
    }
    const [folderParents, memberItemIds] = await Promise.all([
      ctx.store.listLibraryFolderParents(identity.tenantId),
      ctx.store.listLibraryFolderSubtreeIds(identity.tenantId, folderIds),
    ]);
    return { spaceRoles, folderRoles, folderParents, memberItemIds };
  };

  const folderNamesForAcl = async (identity: Identity, acl: LibraryAclContext): Promise<Map<string, string>> => {
    const ids = Object.keys(acl.folderRoles);
    if (ids.length === 0) return new Map();
    const rows = await ctx.store.getLibraryItems(ids, identity.tenantId);
    return new Map(rows.map((folder) => [folder.id, folder.name]));
  };

  const viewWithInheritance = (
    identity: Identity,
    item: LibraryItem,
    acl: LibraryAclContext,
    folderNames: Map<string, string>,
  ): LibraryItemView => {
    const view = libraryItemView(identity, item, acl);
    const inherited = inheritedFolderFor(identity, item, acl, folderNames);
    return inherited ? { ...view, inheritedFromFolder: inherited } : view;
  };

  const getVisible = async (
    identity: Identity,
    id: string,
    aclArg?: LibraryAclContext,
  ): Promise<LibraryItem> => {
    const item = await ctx.store.getLibraryItem(id, identity.tenantId);
    const acl = aclArg ?? await loadAcl(identity);
    if (!item || item.deletedAt || !canViewLibraryItem(identity, item, acl)) {
      throw new LibraryHttpError(404, 'library_item_not_found', '资料不存在或不可访问');
    }
    return item;
  };

  /** 回收站里的资料 —— 仍按可见性口径取，但不做密级升级。 */
  const getDeleted = async (
    identity: Identity,
    id: string,
    aclArg?: LibraryAclContext,
  ): Promise<LibraryItem> => {
    const item = await ctx.store.getLibraryItem(id, identity.tenantId);
    const acl = aclArg ?? await loadAcl(identity);
    if (!item || !item.deletedAt || !canViewLibraryItem(identity, item, acl)) {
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
    const acl = await loadAcl(identity);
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

    const page = await ctx.store.listLibraryItems(scopeFor(identity, space, acl), {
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
    const folderNames = await folderNamesForAcl(identity, acl);

    const [personal, teamSpaces] = await Promise.all([
      ctx.store.getLibraryUsage({ ...scopeFor(identity, undefined, acl), space: 'personal' }, config.library.spaceQuotaBytes),
      ctx.store.listLibrarySpaceUsage({ ...scopeFor(identity, undefined, acl), space: 'team' }, config.library.spaceQuotaBytes),
    ]);
    const team: LibraryUsage & { spaces: { spaceId: string; usedBytes: number; quotaBytes: number }[] } = {
      usedBytes: teamSpaces.reduce((sum, space) => sum + space.usedBytes, 0),
      quotaBytes: config.library.spaceQuotaBytes,
      spaces: teamSpaces,
    };
    res.json({
      data: items.map((item) => viewWithInheritance(identity, item, acl, folderNames)),
      total: page.total,
      usage: {
        personal: { ...personal, quotaBytes: config.library.spaceQuotaBytes },
        team,
      },
    });
  }));

  // 受限的「资料正文搜索」：只遍历调用者可见文件（≤100 个候选、最多提取 20 个 PDF），
  // 文本直接匹配 / PDF 复用任务文本缓存与并发闸门；返回片段与扫描统计，不建持久索引。
  router.get('/v1/library/content-search', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const query = text(req.query.q).trim();
    if (!query) throw new LibraryHttpError(400, 'invalid_library_query', '请输入要搜索的正文关键词');
    if ([...query].length > 100) throw new LibraryHttpError(400, 'invalid_library_query', '关键词不能超过 100 个字符');
    const spaceText = text(req.query.space);
    if (spaceText && spaceText !== 'personal' && spaceText !== 'team') {
      throw new LibraryHttpError(400, 'invalid_library_space', '空间类型必须是 personal 或 team');
    }
    const space = spaceText ? spaceText as LibrarySpace : undefined;
    const limit = Math.min(positiveInt(req.query.limit, 10), 20);
    const acl = await loadAcl(identity);
    const MAX_SCAN = 100;
    const page = await ctx.store.listLibraryItems(scopeFor(identity, space, acl), {
      excludeFolders: true,
      limit: MAX_SCAN,
      offset: 0,
    });
    const needle = query.toLowerCase();
    const results: Array<{ item: LibraryItemView; snippet: string }> = [];
    let scanned = 0;
    let skipped = 0;
    let matched = 0;
    let pdfReads = 0;
    let officeReads = 0;
    for (const item of page.items) {
      if (results.length >= limit) break;
      if (item.kind !== 'file' || !item.objectKey) continue;
      const textFile = isTextLibraryItem(item);
      const pdfFile = isPdfLibraryItem(item);
      const officeFile = isOfficeLibraryItem(item);
      if (!textFile && !pdfFile && !officeFile) {
        skipped += 1;
        continue;
      }
      if ((pdfFile && pdfReads >= 20) || (officeFile && officeReads >= 20)) {
        skipped += 1;
        continue;
      }
      scanned += 1;
      let contentText: string;
      try {
        const buf = await ctx.objects.get(item.objectKey);
        if (pdfFile) {
          pdfReads += 1;
          contentText = await pdfTaskTextService.extract(item.objectKey, buf);
        } else if (officeFile) {
          officeReads += 1;
          contentText = await officeTaskTextService.extract(item.objectKey, buf, item.name);
        } else {
          if (buf.length > 2_000_000) {
            skipped += 1;
            continue;
          }
          contentText = buf.toString('utf8');
        }
      } catch {
        skipped += 1;
        continue;
      }
      const index = contentText.toLowerCase().indexOf(needle);
      if (index < 0) continue;
      matched += 1;
      const start = Math.max(0, index - 60);
      const end = Math.min(contentText.length, index + query.length + 60);
      const snippet = `${start > 0 ? '…' : ''}${contentText.slice(start, end).replace(/\s+/g, ' ').trim()}${end < contentText.length ? '…' : ''}`;
      results.push({ item: libraryItemView(identity, item, acl), snippet });
    }
    res.json({
      data: {
        items: results,
        scanned,
        matched,
        skipped,
        total: page.total,
        truncated: page.total > MAX_SCAN || results.length >= limit,
      },
    });
  }));

  router.get('/v1/library/folders', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const acl = await loadAcl(identity);
    const spaceText = text(req.query.space);
    if (spaceText && spaceText !== 'personal' && spaceText !== 'team') {
      throw new LibraryHttpError(400, 'invalid_library_space', '空间类型必须是 personal 或 team');
    }
    const space = spaceText ? spaceText as LibrarySpace : undefined;
    const folders = await ctx.store.listLibraryFolders(scopeFor(identity, space, acl));
    const folderNames = await folderNamesForAcl(identity, acl);
    res.json({ data: folders.map((item) => viewWithInheritance(identity, item, acl, folderNames)) });
  }));

  router.get('/v1/library/trash', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const acl = await loadAcl(identity);
    const page = await ctx.store.listLibraryTrash(scopeFor(identity, undefined, acl), {
      q: text(req.query.q) || undefined,
      limit: Math.min(positiveInt(req.query.limit, 50), MAX_PAGE_SIZE),
      offset: nonNegativeInt(req.query.offset, 0),
    });
    res.json({
      data: page.items.map((item) => libraryItemView(identity, item, acl)),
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
    const acl = await loadAcl(identity);
    res.json({
      data: {
        roles: acl.spaceRoles,
        spaces: Object.entries(acl.spaceRoles).map(([spaceId, role]) => ({ spaceId, role })),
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

  router.post('/v1/library/spaces/:spaceId/members', writeRateGuard, asyncHandler(async (req: Request, res: Response) => {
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

  router.post('/v1/library/spaces/:spaceId/members/batch', writeRateGuard, asyncHandler(async (req: Request, res: Response) => {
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

  router.delete('/v1/library/spaces/:spaceId/members/:subjectType/:subjectId', writeRateGuard, asyncHandler(async (req: Request, res: Response) => {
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

  // —— 目录级 ACL：授予文件夹后向下继承到全部子孙项 ——
  const parseAclMemberInput = (raw: unknown, index = 0): {
    subjectType: LibraryMemberSubjectType;
    subjectId: string;
    role: LibrarySpaceRole;
  } => {
    const item = raw && typeof raw === 'object' && !Array.isArray(raw)
      ? raw as Record<string, unknown>
      : {};
    const subjectType = text(item.subjectType) as LibraryMemberSubjectType;
    const subjectId = text(item.subjectId);
    const role = text(item.role);
    if (!LIBRARY_MEMBER_SUBJECT_TYPES.includes(subjectType)) {
      throw new LibraryHttpError(400, 'invalid_library_member_subject', `${index ? `第 ${index} 条：` : ''}subjectType 必须是 user 或 department`);
    }
    if (!MEMBER_SUBJECT_PATTERN.test(subjectId)) {
      throw new LibraryHttpError(400, 'invalid_library_member_subject', `${index ? `第 ${index} 条：` : ''}subjectId 格式无效`);
    }
    if (!LIBRARY_SPACE_ROLES.includes(role as (typeof LIBRARY_SPACE_ROLES)[number])) {
      throw new LibraryHttpError(400, 'invalid_library_member_role', `${index ? `第 ${index} 条：` : ''}role 必须是 viewer / editor / owner`);
    }
    return { subjectType, subjectId, role: role as LibrarySpaceRole };
  };

  const itemAclTarget = async (identity: Identity, rawId: unknown): Promise<LibraryItem> => {
    assertMemberAdmin(identity);
    const itemId = text(rawId);
    const item = await ctx.store.getLibraryItem(itemId, identity.tenantId);
    if (!item || item.deletedAt) {
      throw new LibraryHttpError(404, 'library_item_not_found', '资料不存在或不可访问');
    }
    if (item.space !== 'team') {
      throw new LibraryHttpError(400, 'invalid_library_acl_target', '只有团队空间目录支持成员权限');
    }
    if (item.kind !== 'folder') {
      throw new LibraryHttpError(400, 'invalid_library_acl_target', '目录权限只能授予文件夹');
    }
    return item;
  };

  const aclHistory = async (
    identity: Identity,
    predicate: (detail: Record<string, unknown>) => boolean,
  ): Promise<Array<Record<string, unknown>>> => {
    const events = await ctx.store.listAudit({ tenantId: identity.tenantId, kind: 'library', limit: 500 });
    return events
      .filter((event) => event.reason?.startsWith('library.space_member.')
        || event.reason?.startsWith('library.item_member.'))
      .filter((event) => predicate((event.detail ?? {}) as Record<string, unknown>))
      .map((event) => ({
        id: event.id,
        ts: event.ts,
        userId: event.userId,
        role: event.role,
        reason: event.reason,
        detail: event.detail,
      }));
  };

  router.get('/v1/library/spaces/:spaceId/members/history', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    assertMemberAdmin(identity);
    const spaceId = memberSpaceId(req.params.spaceId);
    const events = await aclHistory(identity, (detail) => detail.spaceId === spaceId);
    res.json({ data: events, limit: 500 });
  }));

  router.get('/v1/library/items/:id/members/history', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    assertMemberAdmin(identity);
    const itemId = text(req.params.id);
    const item = await ctx.store.getLibraryItem(itemId, identity.tenantId);
    if (!item || item.deletedAt) {
      throw new LibraryHttpError(404, 'library_item_not_found', '资料不存在或不可访问');
    }
    const events = await aclHistory(identity, (detail) => detail.itemId === itemId);
    res.json({ data: events, limit: 500 });
  }));

  router.get('/v1/library/items/:id/members', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const item = await itemAclTarget(identity, req.params.id);
    const members = await ctx.store.listLibraryItemMembers(identity.tenantId, item.id);
    res.json({ data: members });
  }));

  router.post('/v1/library/items/:id/members', writeRateGuard, asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const item = await itemAclTarget(identity, req.params.id);
    const input = parseAclMemberInput(req.body ?? {});
    const existing = (await ctx.store.listLibraryItemMembers(identity.tenantId, item.id)).find(
      (member) => member.subjectType === input.subjectType && member.subjectId === input.subjectId,
    );
    const now = new Date().toISOString();
    const member: LibraryItemMember = {
      tenantId: identity.tenantId,
      itemId: item.id,
      subjectType: input.subjectType,
      subjectId: input.subjectId,
      role: input.role,
      createdBy: existing?.createdBy ?? identity.userId,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    await ctx.store.upsertLibraryItemMember(member);
    await ctx.audit.record({
      kind: 'library',
      identity,
      traceId: `library-${uuid()}`,
      status: 'ok',
      reason: 'library.item_member.upsert',
      detail: {
        spaceId: item.spaceId, itemId: item.id, name: item.name,
        subjectType: member.subjectType, subjectId: member.subjectId, role: member.role,
      },
    });
    res.status(existing ? 200 : 201).json({ data: member });
  }));

  router.post('/v1/library/items/:id/members/batch', writeRateGuard, asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const item = await itemAclTarget(identity, req.params.id);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawMembers = body.members;
    if (!Array.isArray(rawMembers) || rawMembers.length === 0) {
      throw new LibraryHttpError(400, 'invalid_library_member_batch', 'members 必须是非空数组');
    }
    if (rawMembers.length > 100) {
      throw new LibraryHttpError(400, 'invalid_library_member_batch', '单次批量授权最多 100 条');
    }
    const deduped = new Map<string, ReturnType<typeof parseAclMemberInput>>();
    rawMembers.forEach((rawItem, index) => {
      const input = parseAclMemberInput(rawItem, index + 1);
      deduped.set(`${input.subjectType}:${input.subjectId}`, input);
    });
    const existingMap = new Map(
      (await ctx.store.listLibraryItemMembers(identity.tenantId, item.id)).map((member) => [
        `${member.subjectType}:${member.subjectId}`,
        member,
      ]),
    );
    const now = new Date().toISOString();
    const prepared: LibraryItemMember[] = [...deduped.entries()].map(([key, input]) => {
      const existing = existingMap.get(key);
      return {
        tenantId: identity.tenantId,
        itemId: item.id,
        subjectType: input.subjectType,
        subjectId: input.subjectId,
        role: input.role,
        createdBy: existing?.createdBy ?? identity.userId,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
    });
    for (const member of prepared) await ctx.store.upsertLibraryItemMember(member);
    await ctx.audit.record({
      kind: 'library',
      identity,
      traceId: `library-${uuid()}`,
      status: 'ok',
      reason: 'library.item_member.batch_upsert',
      detail: {
        spaceId: item.spaceId, itemId: item.id, name: item.name, count: prepared.length,
        subjects: prepared.slice(0, 20).map((member) => `${member.subjectType}:${member.subjectId}:${member.role}`),
      },
    });
    res.json({ data: { spaceId: item.spaceId, itemId: item.id, upserted: prepared.length, members: prepared } });
  }));

  router.delete('/v1/library/items/:id/members/:subjectType/:subjectId', writeRateGuard, asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const item = await itemAclTarget(identity, req.params.id);
    const subjectType = text(req.params.subjectType) as LibraryMemberSubjectType;
    const subjectId = text(req.params.subjectId);
    if (!LIBRARY_MEMBER_SUBJECT_TYPES.includes(subjectType)) {
      throw new LibraryHttpError(400, 'invalid_library_member_subject', 'subjectType 必须是 user 或 department');
    }
    const removed = await ctx.store.deleteLibraryItemMember(identity.tenantId, item.id, subjectType, subjectId);
    if (!removed) throw new LibraryHttpError(404, 'library_member_not_found', '成员权限不存在');
    await ctx.audit.record({
      kind: 'library',
      identity,
      traceId: `library-${uuid()}`,
      status: 'ok',
      reason: 'library.item_member.delete',
      detail: { spaceId: item.spaceId, itemId: item.id, name: item.name, subjectType, subjectId },
    });
    res.json({ data: { itemId: item.id, subjectType, subjectId, removed: true } });
  }));

  router.get('/v1/library/items/:id', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const acl = await loadAcl(identity);
    res.json({ data: libraryItemView(identity, await getVisible(identity, String(req.params.id), acl), acl) });
  }));

  router.post('/v1/library/items', writeRateGuard, asyncHandler(async (req: Request, res: Response) => {
    if (!assertConfirmed(req, res)) return;
    const identity = requireIdentity(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const kind = text(body.kind);
    if (kind !== 'folder' && kind !== 'link') throw new LibraryHttpError(400, 'invalid_library_kind', '此接口只能新建文件夹或链接');
    const acl = await loadAcl(identity);
    const { space, spaceId } = targetSpace(identity, body, acl);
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
    res.status(201).json({ data: libraryItemView(identity, item, acl) });
  }));

  router.post('/v1/library/files', writeRateGuard, rawFile, asyncHandler(async (req: Request, res: Response) => {
    if (!assertConfirmed(req, res)) return;
    const identity = requireIdentity(req);
    const acl = await loadAcl(identity);
    const { space, spaceId } = targetSpace(identity, req.query as unknown as Record<string, unknown>, acl);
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
    res.status(201).json({ data: libraryItemView(identity, item, acl) });
  }));

  router.put('/v1/library/items/:id', writeRateGuard, asyncHandler(async (req: Request, res: Response) => {
    if (!assertConfirmed(req, res)) return;
    const identity = requireIdentity(req);
    const acl = await loadAcl(identity);
    const current = await getVisible(identity, String(req.params.id), acl);
    if (!canModifyLibraryItem(identity, current, acl)) {
      throw new LibraryHttpError(403, 'library_edit_forbidden', '只能修改本人资料或本人所在团队空间的资料');
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const hasParent = Object.prototype.hasOwnProperty.call(body, 'parentId');
    const parentId = hasParent
      ? await resolveParent(identity, text(body.parentId) || undefined, current.space, current.spaceId)
      : current.parentId;
    if (current.kind === 'folder') await assertNoFolderCycle(identity, current, parentId);
    const nextSensitivity = body.sensitivity === undefined ? current.sensitivity : targetSensitivity(identity, body.sensitivity);
    if (nextSensitivity !== current.sensitivity) assertSensitivityChangeAllowed(identity, current, acl);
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
    res.json({ data: libraryItemView(identity, updated, acl) });
  }));

  router.put('/v1/library/files/:id/content', writeRateGuard, rawFile, asyncHandler(async (req: Request, res: Response) => {
    if (!assertConfirmed(req, res)) return;
    const identity = requireIdentity(req);
    const acl = await loadAcl(identity);
    const current = await getVisible(identity, String(req.params.id), acl);
    if (current.kind !== 'file' || !current.objectKey) throw new LibraryHttpError(404, 'library_item_not_found', '文件不存在或不可访问');
    if (!canModifyLibraryItem(identity, current, acl)) {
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
    res.json({ data: libraryItemView(identity, saved, acl) });
  }));

  router.get('/v1/library/items/:id/versions', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const acl = await loadAcl(identity);
    const item = await getVisible(identity, String(req.params.id), acl);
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

  const restoreFileVersion = async (
    identity: Identity,
    acl: LibraryAclContext,
    rawItemId: string,
    rawVersion: number,
  ): Promise<LibraryItem> => {
    const current = await getVisible(identity, rawItemId, acl);
    if (current.kind !== 'file' || !current.objectKey) {
      throw new LibraryHttpError(404, 'library_item_not_found', '文件不存在或不可访问');
    }
    if (!canModifyLibraryItem(identity, current, acl)) {
      throw new LibraryHttpError(403, 'library_edit_forbidden', '只能修改本人资料或本人所在团队空间的资料');
    }
    const targetVersionNo = rawVersion;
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
    return saved;
  };

  router.post('/v1/library/files/versions/batch-restore', writeRateGuard, asyncHandler(async (req: Request, res: Response) => {
    if (!assertConfirmed(req, res)) return;
    const identity = requireIdentity(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawItems = body.items;
    if (!Array.isArray(rawItems) || rawItems.length === 0) {
      throw new LibraryHttpError(400, 'invalid_library_version_batch', 'items 必须是非空数组');
    }
    if (rawItems.length > 50) {
      throw new LibraryHttpError(400, 'invalid_library_version_batch', '单次批量回滚最多 50 条');
    }
    const deduped = new Map<string, number>();
    rawItems.forEach((rawItem, index) => {
      const item = rawItem && typeof rawItem === 'object' && !Array.isArray(rawItem)
        ? rawItem as Record<string, unknown>
        : {};
      const id = text(item.id);
      const version = Number(item.version);
      if (!id) {
        throw new LibraryHttpError(400, 'invalid_library_version_batch', `第 ${index + 1} 条缺少 id`);
      }
      if (!Number.isInteger(version) || version <= 0) {
        throw new LibraryHttpError(400, 'invalid_library_version_batch', `第 ${index + 1} 条 version 必须是正整数`);
      }
      deduped.set(id, version);
    });
    const acl = await loadAcl(identity);
    const restored: Array<{ id: string; version: number; newVersion: number }> = [];
    const failed: Array<{ id: string; version: number; status: number; error: string; message: string }> = [];
    for (const [id, version] of deduped) {
      try {
        const saved = await restoreFileVersion(identity, acl, id, version);
        restored.push({ id, version, newVersion: Number(saved.version ?? 1) });
      } catch (err) {
        if (err instanceof LibraryHttpError) {
          failed.push({ id, version, status: err.status, error: err.code, message: err.message });
        } else if (err instanceof LibraryStoreError) {
          const status = err.code === 'not_found' ? 404 : 409;
          failed.push({ id, version, status, error: err.code, message: err.code === 'not_found' ? '文件不存在' : '回滚失败（容量或租户配额超限）' });
        } else {
          throw err;
        }
      }
    }
    await ctx.audit.record({
      kind: 'library',
      identity,
      traceId: `library-${uuid()}`,
      status: failed.length > 0 ? 'error' : 'ok',
      reason: 'library.file.version.batch_restore',
      detail: {
        requested: deduped.size,
        restored: restored.slice(0, 20),
        failed: failed.slice(0, 20),
      },
    });
    res.json({
      data: { restored, failed, restoredCount: restored.length, failedCount: failed.length },
    });
  }));

  router.post('/v1/library/files/:id/versions/:version/restore', writeRateGuard, asyncHandler(async (req: Request, res: Response) => {
    if (!assertConfirmed(req, res)) return;
    const identity = requireIdentity(req);
    const acl = await loadAcl(identity);
    const saved = await restoreFileVersion(
      identity,
      acl,
      String(req.params.id),
      Number(req.params.version),
    );
    res.json({ data: libraryItemView(identity, saved, acl) });
  }));

  router.delete('/v1/library/items/:id', writeRateGuard, asyncHandler(async (req: Request, res: Response) => {
    if (!assertConfirmed(req, res)) return;
    const identity = requireIdentity(req);
    const acl = await loadAcl(identity);
    const current = await getVisible(identity, String(req.params.id), acl);
    if (!canManageLibraryItem(identity, current, acl)) {
      throw new LibraryHttpError(403, 'library_delete_forbidden', '只有资料所有者或平台管理员可以删除资料');
    }
    if (!await ctx.store.deleteLibraryItem(current.id, identity.tenantId)) {
      throw new LibraryHttpError(404, 'library_item_not_found', '资料不存在或不可访问');
    }
    // 软删除：**对象保留** —— 还原后还能取回，彻底删除时才清理。
    await audit(identity, 'library.item.trash', current, { previousSensitivity: current.sensitivity });
    res.json({ data: { id: current.id, trashed: true } });
  }));

  router.post('/v1/library/items/:id/restore', writeRateGuard, asyncHandler(async (req: Request, res: Response) => {
    if (!assertConfirmed(req, res)) return;
    const identity = requireIdentity(req);
    const acl = await loadAcl(identity);
    const current = await getDeleted(identity, String(req.params.id), acl);
    if (!canManageLibraryItem(identity, current, acl)) {
      throw new LibraryHttpError(403, 'library_delete_forbidden', '只有资料所有者或平台管理员可以还原资料');
    }
    if (!await ctx.store.restoreLibraryItem(current.id, identity.tenantId, quotas())) {
      throw new LibraryHttpError(404, 'library_item_not_found', '资料不存在或不可访问');
    }
    await audit(identity, 'library.item.restore', current);
    res.json({ data: { id: current.id, restored: true } });
  }));

  router.delete('/v1/library/items/:id/purge', writeRateGuard, asyncHandler(async (req: Request, res: Response) => {
    if (!assertConfirmed(req, res)) return;
    const identity = requireIdentity(req);
    const acl = await loadAcl(identity);
    const current = await getDeleted(identity, String(req.params.id), acl);
    if (!canManageLibraryItem(identity, current, acl)) {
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
    const normalizedMime = mime.toLowerCase().split(';')[0]?.trim() ?? '';
    const textPreview = isTextLibraryItem(item) && mime !== 'text/html' && !mime.toLowerCase().includes('html');
    const imagePreview = IMAGE_MIME_TYPES.has(mime.toLowerCase());
    // PDF 允许内嵌预览（浏览器内置阅读器）；只有明确 PDF 类型或兜底 octet-stream + .pdf 才算，
    // 声明为 text/html 等其它类型的同名文件不会进入内联分支。
    const pdfPreview = isPdfLibraryItem(item)
      && (normalizedMime === 'application/pdf' || normalizedMime === 'application/x-pdf' || normalizedMime === 'application/octet-stream');
    const attachment = text(req.query.download) !== '1' ? (!textPreview && !imagePreview && !pdfPreview) : true;
    // 读取也要留痕 —— 机密资料的下载行为不该没有记录。
    await audit(identity, 'library.file.read', item, {
      attachment,
      ...(versionNo !== undefined ? { version: versionNo } : {}),
    });
    res.status(200);
    const responseMime = pdfPreview && normalizedMime === 'application/octet-stream'
      ? 'application/pdf'
      : textPreview && !mime.startsWith('text/')
        ? 'text/plain; charset=utf-8'
        : mime;
    res.setHeader('Content-Type', responseMime);
    res.setHeader('Content-Length', body.length);
    res.setHeader('Content-Disposition', contentDisposition(item, attachment));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(body);
  }));

  router.get('/v1/library/items/:id/access', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const acl = await loadAcl(identity);
    const item = await getVisible(identity, String(req.params.id), acl);
    const canEdit = canModifyLibraryItem(identity, item, acl);
    const canManage = canManageLibraryItem(identity, item, acl);
    const effectiveRole: LibraryItemAccess['effectiveRole'] = canManage ? 'owner' : canEdit ? 'editor' : 'viewer';
    const rank = (role: LibraryAccessSource['role'] | null | undefined): number =>
      role === 'owner' ? 3 : role === 'editor' ? 2 : role === 'viewer' ? 1 : 0;
    const effectiveRank = effectiveRole === 'owner' ? 3 : effectiveRole === 'editor' ? 2 : 1;
    const sources: LibraryAccessSource[] = [];
    const folderChain: LibraryItemAccess['folderChain'] = [];
    if (item.space === 'personal') {
      sources.push({ kind: 'personal-owner', role: 'owner', effective: true });
    } else {
      if (identityIsAdmin(identity)) sources.push({ kind: 'admin', role: 'owner', effective: effectiveRank === 3 });
      else if (item.spaceId === 'all' || identityDepartmentIds(identity).includes(item.spaceId)) {
        sources.push({ kind: 'department', role: 'editor', spaceId: item.spaceId, effective: rank('editor') === effectiveRank });
      }
      if (item.ownerId === identity.userId) sources.push({ kind: 'owner', role: 'owner', effective: effectiveRank === 3 });
      const spaceRole = acl.spaceRoles[item.spaceId];
      if (spaceRole) sources.push({ kind: 'space-member', role: spaceRole, spaceId: item.spaceId, effective: rank(spaceRole) === effectiveRank });

      // 目录名只对调用者可见的祖先暴露：有空间级可见性（管理员/部门/全员/空间成员）时全链可见；
      // 仅靠目录 ACL 进来时，只暴露到「最高的显式授权目录」为止（它以下的子孙因继承而可见，
      // 它以上的父目录调用者无权访问，不能回传名称）。
      const spaceLevelVisible = identityIsAdmin(identity)
        || item.spaceId === 'all'
        || identityDepartmentIds(identity).includes(item.spaceId)
        || Boolean(spaceRole);
      // 父链只查一次：结构走 folderParents 映射，名称用 getLibraryItems 批量取（避免每级一查）。
      // loadAcl 在用户没有任何目录 ACL 时会短路不查 folderParents；空间级可见用户需要在这里补查。
      const parentMap = Object.keys(acl.folderParents).length > 0
        ? acl.folderParents
        : spaceLevelVisible
          ? await ctx.store.listLibraryFolderParents(identity.tenantId)
          : {};
      const chainIds: string[] = [];
      let current = item.kind === 'folder' ? item.id : item.parentId;
      const seenIds = new Set<string>();
      while (current && !seenIds.has(current) && chainIds.length < 64) {
        seenIds.add(current);
        chainIds.push(current);
        current = parentMap[current];
      }
      const folderRows = chainIds.length > 0
        ? await ctx.store.getLibraryItems(chainIds, identity.tenantId)
        : [];
      const folderById = new Map(folderRows.map((folder) => [folder.id, folder]));
      const rawChain: Array<{ id: string; name: string; role: LibrarySpaceRole | null; depth: number }> = [];
      chainIds.forEach((id, index) => {
        const folder = folderById.get(id);
        if (!folder) return;
        rawChain.push({
          id: folder.id,
          name: folder.name,
          role: acl.folderRoles[id] ?? null,
          depth: index + 1,
        });
      });

      let visibleCount = rawChain.length;
      if (!spaceLevelVisible) {
        let highestRoleIndex = -1;
        rawChain.forEach((row, index) => {
          if (row.role && index > highestRoleIndex) highestRoleIndex = index;
        });
        visibleCount = highestRoleIndex + 1;
      }
      for (const row of rawChain.slice(0, visibleCount)) {
        folderChain.push({ id: row.id, name: row.name, role: row.role });
        if (row.role) {
          sources.push({
            kind: 'folder-acl',
            role: row.role,
            folderId: row.id,
            folderName: row.name,
            depth: row.depth,
            effective: rank(row.role) === effectiveRank,
          });
        }
      }
    }
    res.json({
      data: {
        effectiveRole,
        canView: true,
        canEdit,
        canManage,
        sources,
        folderChain,
      } satisfies LibraryItemAccess,
    });
  }));

  router.get('/v1/library/items/:id/task-context', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const acl = await loadAcl(identity);
    const item = await getVisible(identity, String(req.params.id), acl);
    const rawVersion = text(req.query.version);
    let versionNo: number | undefined;
    if (rawVersion) {
      versionNo = Number(rawVersion);
      if (!Number.isInteger(versionNo) || versionNo <= 0) {
        throw new LibraryHttpError(400, 'invalid_library_version', '版本号必须是正整数');
      }
      if (item.kind !== 'file') {
        throw new LibraryHttpError(400, 'invalid_library_version', '只有文件资料支持指定版本');
      }
    }
    let objectKey = item.objectKey;
    let effectiveMime = item.mimeType ?? 'application/octet-stream';
    const currentVersion = Number(item.version ?? 1);
    if (versionNo !== undefined && versionNo !== currentVersion) {
      const version = await ctx.store.getLibraryItemVersion(identity.tenantId, item.id, versionNo);
      if (!version) throw new LibraryHttpError(404, 'library_version_not_found', '历史版本不存在或已清理');
      objectKey = version.objectKey;
      effectiveMime = version.mimeType ?? effectiveMime;
    }
    const effectiveItem = { name: item.name, mimeType: effectiveMime };
    let content: string;
    let officePreview: OfficePreview | undefined;
    if (item.kind === 'link') {
      content = `资料名称：${item.name}\n网页链接：${item.url ?? ''}`;
    } else if (item.kind === 'file' && objectKey && isTextLibraryItem(effectiveItem)) {
      content = (await ctx.objects.get(objectKey)).toString('utf8').replace(/^\uFEFF/, '');
    } else if (item.kind === 'file' && objectKey && isPdfLibraryItem(effectiveItem)) {
      const buf = await ctx.objects.get(objectKey);
      try {
        // 缓存按对象 key（内容版本唯一）命中；并发解析上限 2，排队上限 8。
        const text = await pdfTaskTextService.extract(objectKey, buf);
        content = `资料名称：${item.name}\n${text}`;
      } catch (err) {
        if (err instanceof PdfTaskBusyError) {
          throw new LibraryHttpError(429, 'pdf_parse_busy', err.message);
        }
        if (err instanceof PdfTaskTextError) {
          throw new LibraryHttpError(422, err.code, err.message);
        }
        if (err instanceof PdfParseError) {
          throw new LibraryHttpError(422, err.code, `PDF 解析失败：${err.message}`);
        }
        throw err;
      }
    } else if (item.kind === 'file' && objectKey && isOfficeLibraryItem(effectiveItem)) {
      const buf = await ctx.objects.get(objectKey);
      try {
        const extracted = await officeTaskTextService.extractWithPreview(objectKey, buf, item.name);
        content = `资料名称：${item.name}\n${extracted.text}`;
        officePreview = extracted.preview;
      } catch (err) {
        if (err instanceof OfficeTaskTextBusyError) {
          throw new LibraryHttpError(429, 'office_parse_busy', err.message);
        }
        if (err instanceof OfficeParseError) {
          throw new LibraryHttpError(422, err.code, `Office 解析失败：${err.message}`);
        }
        throw err;
      }
    } else {
      throw new LibraryHttpError(409, 'unsupported_library_task_context', '当前仅支持文本文件、PDF、Office（Word/Excel/PPT）文件和网页链接加入工作任务');
    }
    const truncated = content.length > config.library.taskContextChars;
    await audit(identity, item.kind === 'file' ? 'library.file.read' : 'library.item.read', item, {
      attachment: false,
      purpose: 'task-context',
      ...(versionNo !== undefined ? { version: versionNo } : {}),
    });
    res.json({
      data: {
        item: libraryItemView(identity, item, acl),
        content: truncated ? content.slice(0, config.library.taskContextChars) : content,
        truncated,
        ...(officePreview ? {
          sourceType: officePreview.sourceType,
          pages: officePreview.pages,
        } : {}),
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
