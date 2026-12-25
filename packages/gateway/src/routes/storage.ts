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
import { asyncHandler, identityIsRestricted, uuid } from '@eap/platform-core';
import { requireIdentity } from '@eap/auth-middleware';
import type { AppContext } from '../context.js';

const MANAGED_PREFIXES = ['audit/'];
const MAX_LIST = 500;
const MAX_PURGE = 200;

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

  const scanOrphans = async (prefix: string): Promise<{ orphans: string[]; objectTotal: number; referenced: number }> => {
    const referencedKeys = await ctx.store.listReferencedObjectKeys();
    const referenced = new Set(referencedKeys);
    const objects = await ctx.objects.list(prefix);
    const orphans = objects
      .filter((key) => !MANAGED_PREFIXES.some((managed) => key.startsWith(managed)))
      .filter((key) => !referenced.has(key))
      .sort();
    return { orphans, objectTotal: objects.length, referenced: referenced.size };
  };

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
