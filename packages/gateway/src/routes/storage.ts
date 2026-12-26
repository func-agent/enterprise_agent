/**
 * **对象存储孤儿巡检 / 清理（仅平台管理员）**。
 *
 * 背景：资料空间软删/覆盖、知识文档删除、PDF 驳回清理都会删对象，但
 * 异常中断（进程崩溃 / 对象存储超时）可能留下「DB 没有引用、对象还在」的孤儿。
 * 之前只能靠人工翻 bucket；这里提供只读清单 + 默认 dry-run 的清理接口：
 *   - `GET  /v1/admin/storage/orphans[?prefix=]`：列出未被数据库引用的对象 key；
 *   - `POST /v1/admin/storage/orphans/purge`：默认**只算不删**（dryRun），
 *     显式 `confirm: true` 才删除；每次最多删 200 个，且删除前重新计算引用（防并发误删）。
 *
 * `audit/` 前缀的归档对象由审计保留期清理逻辑管理，不在孤儿范围内。
 */
import { Router, type Request, type Response } from 'express';
import { asyncHandler, config, createLogger, identityIsRestricted, uuid } from '@eap/platform-core';
import { requireIdentity } from '@eap/auth-middleware';
import type { AppContext } from '../context.js';
import { getMaintenanceStatus, recordOrphanGcRun } from '../maintenance-status.js';

const MANAGED_PREFIXES = ['audit/'];
const MAX_LIST = 500;
const MAX_PURGE = 200;
const log = createLogger('gateway:storage:orphans');

export interface OrphanScanResult {
  orphans: string[];
  objectTotal: number;
  referenced: number;
}

interface OrphanCandidate {
  key: string;
  lastModified?: Date;
}

async function listObjectsWithMeta(
  ctx: Pick<AppContext, 'store' | 'objects'>,
  prefix = '',
): Promise<OrphanCandidate[]> {
  const objects = ctx.objects;
  if (typeof objects.listWithMeta === 'function') {
    return objects.listWithMeta(prefix);
  }
  return (await objects.list(prefix)).map((key) => ({ key }));
}

async function scanOrphanCandidates(
  ctx: Pick<AppContext, 'store' | 'objects'>,
  prefix = '',
): Promise<{ candidates: OrphanCandidate[]; objectTotal: number; referenced: number }> {
  const referencedKeys = await ctx.store.listReferencedObjectKeys();
  const referenced = new Set(referencedKeys);
  const objects = await listObjectsWithMeta(ctx, prefix);
  const candidates = objects
    .filter((item) => !MANAGED_PREFIXES.some((managed) => item.key.startsWith(managed)))
    .filter((item) => !referenced.has(item.key))
    .sort((a, b) => a.key.localeCompare(b.key));
  return { candidates, objectTotal: objects.length, referenced: referenced.size };
}

/** 计算「DB 没有引用、对象还在」的孤儿对象（忽略审计归档前缀）；巡检接口与自动 GC 共用。 */
export async function scanOrphanObjects(
  ctx: Pick<AppContext, 'store' | 'objects'>,
  prefix = '',
): Promise<OrphanScanResult> {
  const { candidates, objectTotal, referenced } = await scanOrphanCandidates(ctx, prefix);
  return { orphans: candidates.map((item) => item.key), objectTotal, referenced };
}

export interface OrphanObservationResult {
  enabled: boolean;
  objectTotal: number;
  referenced: number;
  orphanCount: number;
  sample: string[];
}

export type OrphanGcMode = 'off' | 'observe' | 'apply';

export interface OrphanGcResult extends OrphanObservationResult {
  mode: OrphanGcMode;
  eligibleCount: number;
  deletedCount: number;
  deletedKeys: string[];
  alert: boolean;
  skipped: {
    prefix: number;
    missingAge: number;
    tooNew: number;
    referenced: number;
    limit: number;
    tenantPolicy: number;
    perTenantLimit: number;
  };
}

/** 从对象 key 解析租户：`library/<tenant>/...` / `knowledge/<tenant>/...`。 */
function orphanKeyTenant(key: string): string | undefined {
  const parts = key.split('/');
  if (parts.length < 3) return undefined;
  if (parts[0] !== 'library' && parts[0] !== 'knowledge') return undefined;
  try {
    return decodeURIComponent(parts[1]!);
  } catch {
    return parts[1];
  }
}

/**
 * 孤儿对象自动 GC（供后台周期任务调用）。
 *
 *   - `off`：直接返回；
 *   - `observe`：只扫描并记录数量 + 前 10 个 key 样例，**绝不删除**；
 *   - `apply`：只删同时满足下列条件的孤儿（fail-closed）：
 *       1) key 命中 `allowPrefixes` 白名单（默认 `library/,knowledge/`）；
 *       2) 对象有 `lastModified` 且年龄 ≥ `minAgeMs`（缺失时间一律跳过）；
 *       3) 删除前**重新读取一次 DB 引用集**，仍无引用；
 *       4) 单轮最多删 `maxDeletePerRun` 个（默认 50，硬上限 200）。
 *     `audit/` 托管前缀始终排除，不在此逻辑内。
 */
export async function runOrphanGcOnce(
  ctx: Pick<AppContext, 'store' | 'objects'>,
  options: {
    mode?: OrphanGcMode;
    now?: Date;
    minAgeMs?: number;
    allowPrefixes?: string[];
    maxDeletePerRun?: number;
    tenantAllowlist?: string[];
    maxDeletePerTenant?: number;
    alertThreshold?: number;
  } = {},
): Promise<OrphanGcResult> {
  const mode = options.mode ?? config.objectStore.orphanGcMode;
  const emptySkipped = { prefix: 0, missingAge: 0, tooNew: 0, referenced: 0, limit: 0, tenantPolicy: 0, perTenantLimit: 0 };
  if (mode === 'off') {
    return {
      enabled: false, mode, objectTotal: 0, referenced: 0, orphanCount: 0, eligibleCount: 0,
      deletedCount: 0, deletedKeys: [], alert: false, skipped: emptySkipped, sample: [],
    };
  }
  const { candidates, objectTotal, referenced } = await scanOrphanCandidates(ctx);
  const sample = candidates.slice(0, 10).map((item) => item.key);
  const alertThreshold = Math.max(1, Math.floor(options.alertThreshold ?? config.objectStore.orphanGcAlertThreshold));
  if (mode === 'observe') {
    const alert = candidates.length >= alertThreshold;
    if (alert) {
      log.warn('对象存储孤儿巡检告警（观察模式）', {
        objectTotal, referenced, orphanCount: candidates.length, threshold: alertThreshold, sample,
      });
    } else {
      log.info('对象存储孤儿巡检（观察模式，不删除）', {
        objectTotal, referenced, orphanCount: candidates.length, sample,
      });
    }
    const at = new Date().toISOString();
    recordOrphanGcRun({
      at, mode, objectTotal, referenced, orphanCount: candidates.length, eligibleCount: 0,
      deletedCount: 0, alert, skipped: emptySkipped,
    });
    return {
      enabled: true, mode, objectTotal, referenced, orphanCount: candidates.length, eligibleCount: 0,
      deletedCount: 0, deletedKeys: [], alert, skipped: emptySkipped, sample,
    };
  }

  const now = options.now ?? new Date();
  const minAgeMs = options.minAgeMs ?? config.objectStore.orphanGcMinAgeMs;
  const allowPrefixes = options.allowPrefixes ?? config.objectStore.orphanGcAllowPrefixes;
  const maxDeletePerRun = Math.min(
    200,
    Math.max(1, Math.floor(options.maxDeletePerRun ?? config.objectStore.orphanGcMaxDeletePerRun)),
  );
  const tenantAllowlist = options.tenantAllowlist ?? config.objectStore.orphanGcTenantAllowlist;
  const maxDeletePerTenant = Math.min(
    200,
    Math.max(1, Math.floor(options.maxDeletePerTenant ?? config.objectStore.orphanGcMaxDeletePerTenant)),
  );
  const skipped = { ...emptySkipped };
  const eligible: OrphanCandidate[] = [];
  for (const item of candidates) {
    if (allowPrefixes.length === 0 || !allowPrefixes.some((prefix) => item.key.startsWith(prefix))) {
      skipped.prefix += 1;
      continue;
    }
    if (tenantAllowlist.length > 0) {
      const tenant = orphanKeyTenant(item.key);
      if (!tenant || !tenantAllowlist.includes(tenant)) {
        skipped.tenantPolicy += 1;
        continue;
      }
    }
    if (!item.lastModified || Number.isNaN(item.lastModified.getTime())) {
      skipped.missingAge += 1;
      continue;
    }
    if (now.getTime() - item.lastModified.getTime() < minAgeMs) {
      skipped.tooNew += 1;
      continue;
    }
    eligible.push(item);
  }

  // 删除前重新核对引用：防止扫描与删除之间出现新的引用（并发写入）
  let latestReferenced: Set<string> | null = null;
  try {
    latestReferenced = new Set(await ctx.store.listReferencedObjectKeys());
  } catch (err) {
    log.warn('孤儿自动清理前重算引用失败，本轮放弃删除', { error: String(err) });
    skipped.referenced += eligible.length;
    const at = new Date().toISOString();
    recordOrphanGcRun({
      at, mode, objectTotal, referenced, orphanCount: candidates.length, eligibleCount: 0,
      deletedCount: 0, alert: false, skipped,
    });
    return {
      enabled: true, mode, objectTotal, referenced, orphanCount: candidates.length, eligibleCount: 0,
      deletedCount: 0, deletedKeys: [], alert: false, skipped, sample,
    };
  }
  const deletedKeys: string[] = [];
  const perTenantCounts = new Map<string, number>();
  for (const item of eligible) {
    if (latestReferenced.has(item.key) || MANAGED_PREFIXES.some((managed) => item.key.startsWith(managed))) {
      skipped.referenced += 1;
      continue;
    }
    if (deletedKeys.length >= maxDeletePerRun) {
      skipped.limit += 1;
      continue;
    }
    const tenant = orphanKeyTenant(item.key) ?? '(unknown)';
    const tenantCount = perTenantCounts.get(tenant) ?? 0;
    if (tenantCount >= maxDeletePerTenant) {
      skipped.perTenantLimit += 1;
      continue;
    }
    try {
      await ctx.objects.delete(item.key);
      deletedKeys.push(item.key);
      perTenantCounts.set(tenant, tenantCount + 1);
    } catch (err) {
      log.warn('孤儿自动清理删除失败，跳过', { key: item.key, error: String(err) });
      skipped.referenced += 1;
    }
  }
  const alert = candidates.length >= alertThreshold || deletedKeys.length > 0;
  if (alert) {
    log.warn('对象存储孤儿自动清理告警', {
      objectTotal,
      referenced,
      orphanCount: candidates.length,
      eligibleCount: eligible.length,
      deletedCount: deletedKeys.length,
      threshold: alertThreshold,
      skipped,
      deletedSample: deletedKeys.slice(0, 10),
    });
  }
  const at = new Date().toISOString();
  recordOrphanGcRun({
    at, mode, objectTotal, referenced, orphanCount: candidates.length, eligibleCount: eligible.length,
    deletedCount: deletedKeys.length, alert, skipped,
  });
  return {
    enabled: true, mode, objectTotal, referenced, orphanCount: candidates.length, eligibleCount: eligible.length,
    deletedCount: deletedKeys.length, deletedKeys, alert, skipped, sample,
  };
}

/**
 * 兼容旧调用：观察模式（`enabled` 可选覆盖；`false` 直接跳过，`true`/缺省按 `STORAGE_ORPHAN_GC_MODE`）。
 * **不会删除任何对象** —— 即使配置是 apply，本函数也只按 observe 扫描，真正的删除走 `runOrphanGcOnce`。
 */
export async function observeOrphansOnce(
  ctx: Pick<AppContext, 'store' | 'objects'>,
  options: { enabled?: boolean } = {},
): Promise<OrphanObservationResult> {
  const mode = config.objectStore.orphanGcMode;
  const enabled = options.enabled ?? (mode !== 'off');
  if (!enabled) return { enabled: false, objectTotal: 0, referenced: 0, orphanCount: 0, sample: [] };
  const result = await runOrphanGcOnce(ctx, { mode: 'observe' });
  return {
    enabled: true,
    objectTotal: result.objectTotal,
    referenced: result.referenced,
    orphanCount: result.orphanCount,
    sample: result.sample,
  };
}

export function storageRoutes(ctx: AppContext) {
  const router = Router();

  const assertPlatformAdmin = (req: Request, res: Response): boolean => {
    const identity = requireIdentity(req);
    if (identityIsRestricted(identity)) {
      res.status(403).json({ error: 'identity_attributes_unconfirmed', message: '身份属性未确认，禁止存储管理操作' });
      return false;
    }
    if (identity.role !== 'platform-admin') {
      res.status(403).json({ error: 'forbidden', message: '存储巡检仅允许平台管理员操作' });
      return false;
    }
    return true;
  };

  const scanOrphans = (prefix: string): Promise<OrphanScanResult> => scanOrphanObjects(ctx, prefix);

  router.get('/v1/admin/storage/maintenance', asyncHandler(async (req: Request, res: Response) => {
    if (!assertPlatformAdmin(req, res)) return;
    res.json({ data: getMaintenanceStatus() });
  }));

  router.get('/v1/admin/storage/orphans', asyncHandler(async (req: Request, res: Response) => {
    if (!assertPlatformAdmin(req, res)) return;
    const prefix = typeof req.query.prefix === 'string' ? req.query.prefix.trim() : '';
    const { orphans, objectTotal, referenced } = await scanOrphans(prefix);
    res.json({
      data: {
        prefix,
        objectTotal,
        referencedObjectCount: referenced,
        orphanCount: orphans.length,
        orphans: orphans.slice(0, MAX_LIST),
        truncated: orphans.length > MAX_LIST,
        ignoredPrefixes: MANAGED_PREFIXES,
      },
    });
  }));

  router.post('/v1/admin/storage/orphans/purge', asyncHandler(async (req: Request, res: Response) => {
    if (!assertPlatformAdmin(req, res)) return;
    const identity = requireIdentity(req);
    const body = (req.body ?? {}) as { keys?: unknown; prefix?: unknown; confirm?: unknown };
    const prefix = typeof body.prefix === 'string' ? body.prefix.trim() : '';
    const wanted = Array.isArray(body.keys)
      ? [...new Set(body.keys.map((item) => String(item ?? '').trim()).filter(Boolean))]
      : undefined;
    const confirm = body.confirm === true;
    // 删除前重新计算引用：只删「此刻确实没人引用」的对象，避免用过期清单误删。
    const { orphans } = await scanOrphans(prefix);
    const orphanSet = new Set(orphans);
    const matched = (wanted ?? orphans).filter((key) => orphanSet.has(key));
    if (!confirm) {
      res.json({
        data: {
          dryRun: true,
          matchedCount: matched.length,
          deleted: 0,
          wouldDelete: matched.slice(0, MAX_LIST),
          skipped: (wanted ?? []).filter((key) => !orphanSet.has(key)).slice(0, MAX_LIST),
        },
      });
      return;
    }
    const targets = matched.slice(0, MAX_PURGE);
    let deleted = 0;
    for (const key of targets) {
      try {
        await ctx.objects.delete(key);
        deleted += 1;
      } catch {
        // 单个删除失败继续处理其它对象；审计里记总数
      }
    }
    await ctx.audit
      .record({
        kind: 'admin',
        identity,
        traceId: `storage-${uuid()}`,
        status: 'ok',
        reason: 'storage.orphans.purged',
        detail: { prefix, matchedCount: matched.length, deleted, remaining: matched.length - targets.length },
      })
      .catch(() => undefined);
    res.json({
      data: {
        dryRun: false,
        matchedCount: matched.length,
        deleted,
        remaining: Math.max(0, matched.length - targets.length),
        deletedKeys: targets.slice(0, MAX_LIST),
        skipped: (wanted ?? []).filter((key) => !orphanSet.has(key)).slice(0, MAX_LIST),
      },
    });
  }));

  return router;
}
