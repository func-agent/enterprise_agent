/**
 * **资料空间回收站保留期清理**（后台维护任务）。
 *
 * 配置 `LIBRARY_TRASH_RETENTION_DAYS`（默认 0 = 关闭）：
 *   - > 0 时，按 `deleted_at < cutoff` 分批（每批 200，单轮最多 10 批）取出回收站条目；
 *   - 逐条调用 `purgeLibraryItem`（与手动彻底删除走**同一段**元数据逻辑，容量计数同步释放）；
 *   - 元数据删掉后再删对象；对象删除失败只记 WARN，不推翻已完成的清理
 *     （留下的对象会成为孤儿，由 `GET /v1/admin/storage/orphans` 巡检兜底）；
 *   - 回填审计 `library.trash.purged`（**只记数量，不记文件名**），按租户一条。
 *
 * 顺序按 `deleted_at` 升序：被删子项一定早于（或等于）父目录被删，
 * 这样先删子项后删父目录，不会因「文件夹非空」反复跳过。
 */
import { createLogger, uuid, type Identity } from '@eap/platform-core';
import type { AppContext } from '../context.js';
import { getEffectiveTrashRetentionDays, recordTrashRun, refreshMaintenanceOverrides } from '../maintenance-status.js';

const log = createLogger('gateway:library:maintenance');
export const TRASH_PURGE_BATCH = 200;
export const TRASH_PURGE_MAX_BATCHES = 10;

export interface TrashPurgeResult {
  /** 配置为 0（关闭）时直接返回，不查询 */
  retentionDays: number;
  purged: number;
  objectsDeleted: number;
  skipped: number;
  batches: number;
  cutoff?: string;
}

export async function purgeExpiredLibraryTrash(
  ctx: Pick<AppContext, 'store' | 'objects' | 'audit'>,
  options: { now?: Date; retentionDays?: number } = {},
): Promise<TrashPurgeResult> {
  // 多副本一致：每次运行直接读 DB 覆盖值（控制台修改后无需重启）。
  await refreshMaintenanceOverrides(ctx.store, { force: true });
  const retentionDays = options.retentionDays ?? getEffectiveTrashRetentionDays();
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
    return { retentionDays: retentionDays > 0 ? retentionDays : 0, purged: 0, objectsDeleted: 0, skipped: 0, batches: 0 };
  }
  const now = options.now ?? new Date();
  const cutoff = new Date(now.getTime() - retentionDays * 86_400_000).toISOString();

  let purged = 0;
  let objectsDeleted = 0;
  let skipped = 0;
  let batches = 0;
  const perTenant = new Map<string, number>();

  for (let batch = 0; batch < TRASH_PURGE_MAX_BATCHES; batch += 1) {
    const expired = await ctx.store.listExpiredLibraryTrash(cutoff, TRASH_PURGE_BATCH);
    if (expired.length === 0) break;
    batches += 1;
    let purgedThisBatch = 0;
    for (const item of expired) {
      try {
        const versions = await ctx.store.listLibraryItemVersions(item.tenantId, item.id);
        const removed = await ctx.store.purgeLibraryItem(item.id, item.tenantId);
        if (!removed) {
          skipped += 1;
          continue;
        }
        purged += 1;
        purgedThisBatch += 1;
        perTenant.set(item.tenantId, (perTenant.get(item.tenantId) ?? 0) + 1);
        const objectKeys = [removed.objectKey, ...versions.map((version) => version.objectKey)].filter(
          (key): key is string => Boolean(key),
        );
        for (const key of objectKeys) {
          try {
            await ctx.objects.delete(key);
            objectsDeleted += 1;
          } catch (err) {
            log.warn('回收站过期资料对象清理失败（元数据已删，孤儿交给巡检兜底）', {
              itemId: removed.id,
              error: String(err),
            });
          }
        }
      } catch (err) {
        // folder_not_empty / not_found 等：本轮跳过，下轮再试
        skipped += 1;
        log.warn('回收站过期资料清理跳过', { itemId: item.id, error: String(err) });
      }
    }
    // 本批一个都没删掉（例如只剩「文件夹非空」等待子项清理）⇒ 停止，避免原地打转
    if (purgedThisBatch === 0) break;
    if (expired.length < TRASH_PURGE_BATCH) break;
  }

  for (const [tenantId, count] of perTenant) {
    const systemIdentity: Identity = {
      tenantId,
      userId: 'system-library-retention',
      role: 'platform-admin',
      deptId: 'all',
      scopes: [],
      sensitivity: 'internal',
      claims: {},
    };
    await ctx.audit
      .record({
        kind: 'admin',
        identity: systemIdentity,
        traceId: `library-trash-retention-${uuid()}`,
        status: 'ok',
        reason: 'library.trash.purged',
        detail: { purged: count, retentionDays, cutoff },
      })
      .catch((err) => log.warn('回收站保留期清理审计写入失败', { tenantId, error: String(err) }));
  }

  recordTrashRun({
    at: now.toISOString(),
    retentionDays,
    purged,
    objectsDeleted,
    skipped,
    batches,
    cutoff,
  });
  if (purged > 0) {
    log.info('已清理超过保留期的回收站资料', {
      purged,
      objectsDeleted,
      skipped,
      batches,
      retentionDays,
      cutoff,
    });
  }
  return { retentionDays, purged, objectsDeleted, skipped, batches, cutoff };
}
