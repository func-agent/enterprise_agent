/**
 * **应用（Applications）只读接口**。
 *
 * 应用是预算/限流与「技能应用级绑定（`skill.appIds`）」的载体。
 * 控制台需要一个只读入口让用户选当前应用上下文：切换后，技能目录 / 触发规则 /
 * AG-UI 的 `appId` 会一起变化，应用级绑定的技能只在该应用下出现。
 *
 * 为什么只读：应用的新增/配额调整涉及预算与租户配额（§8 治理口径），
 * 目前由运维在存储层/部署配置维护，不在控制台开放写操作。
 */
import { Router, type Request, type Response } from 'express';
import { asyncHandler } from '@eap/platform-core';
import { requireIdentity } from '@eap/auth-middleware';
import type { AppContext } from '../context.js';

export function appRoutes(ctx: AppContext) {
  const router = Router();

  router.get('/v1/apps', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const apps = await ctx.store.listApplications(identity.tenantId);
    res.json({
      data: apps
        .filter((app) => app.enabled)
        .map((app) => ({ id: app.id, name: app.name })),
    });
  }));

  return router;
}
