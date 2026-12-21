/**
 * 会话管理接口 —— 列表、历史与运行结束后的永久删除。
 *
 * 隔离语义与既有会话读取一致：只允许本人访问自己的会话（见 session-auth.ts），
 * 租户管理员也不能删除他人会话，避免越权操作他人对话数据。
 * 删除只清理会话本身与其消息；审批、审计与 Trace 记录按留痕要求保留。
 */
import { Router, type Request, type Response } from 'express';
import { requireIdentity } from '@eap/auth-middleware';
import type { MetadataStore } from '@eap/platform-core';
import { hasSessionAccess } from './session-auth.js';
import { SessionConflictError, SessionLifecycle } from './session-lifecycle.js';
import { asyncHandler } from '@eap/platform-core';


export function sessionRoutes(store: MetadataStore, lifecycle: SessionLifecycle): Router {
  const router = Router();

  /** 会话列表 —— 仅当前用户的会话 */
  router.get('/', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const sessions = await store.listSessions(identity.tenantId, identity.userId);
    res.json({ data: sessions });
  }));

  /** 会话详情 —— 含**常驻做法卡**（skillIds） */
  router.get('/:id', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const session = await store.getSession(String(req.params.id));
    if (!session || !hasSessionAccess(session, identity)) {
      res.status(404).json({ error: '会话不存在' });
      return;
    }
    res.json({ data: session });
  }));

  /**
   * 读会话的**常驻做法卡**。
   *
   * 会话不存在（新会话还没落库 / 不是自己的）时返回**空清单**而不是 404 ——
   * 控制台在输入框挂载时就会读一次，新会话那一刻还没有库里的行；
   * 回 404 会让浏览器控制台多一条失败请求（验收脚本的「无失败请求」会红）。
   */
  router.get('/:id/skills', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const session = await store.getSession(String(req.params.id));
    if (!session || !hasSessionAccess(session, identity)) {
      res.json({ data: { skillIds: [] } });
      return;
    }
    res.json({ data: { skillIds: session.skillIds ?? [] } });
  }));

  /**
   * 改会话的**常驻做法卡**（本会话每轮都自动带正文）。
   *
   * 用户在输入框里把做法卡「钉」住 —— 与「本轮 @ 一次」的区别就在这：
   * 常驻是**这个会话**的事，服务端记在会话上，agent-core 每轮自己去读。
   */
  router.patch('/:id/skills', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const id = String(req.params.id);
    const session = await store.getSession(id);
    if (!session || !hasSessionAccess(session, identity)) {
      res.status(404).json({ error: '会话不存在' });
      return;
    }
    const body = (req.body ?? {}) as { skillIds?: unknown };
    if (!Array.isArray(body.skillIds)) {
      res.status(400).json({ error: 'skillIds 必须是数组' });
      return;
    }
    const skillIds = [...new Set(body.skillIds.map((item) => String(item ?? '').trim()).filter((item) => item.length > 0))].slice(0, 5);
    await store.updateSession(id, { skillIds });
    res.json({ data: { id, skillIds } });
  }));

  /** 会话消息历史 */
  router.get('/:id/messages', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const session = await store.getSession(String(req.params.id));
    if (!session || !hasSessionAccess(session, identity)) {
      res.status(404).json({ error: '会话不存在' });
      return;
    }
    res.json({ data: await store.listMessages(session.id) });
  }));

  /** 永久删除会话及其消息 —— 不存在或无权访问统一返回 404，不泄露存在性 */
  router.delete('/:id', asyncHandler(async (req: Request, res: Response) => {
    const identity = requireIdentity(req);
    const id = String(req.params.id);
    const session = await store.getSession(id);
    if (!session || !hasSessionAccess(session, identity)) {
      res.status(404).json({ error: '会话不存在' });
      return;
    }

    let releaseDeletion: () => void;
    try {
      releaseDeletion = await lifecycle.acquireDeletionAsync(id);
    } catch (err) {
      if (err instanceof SessionConflictError) {
        res.status(409).json({ error: err.message });
        return;
      }
      throw err;
    }
    try {
      await store.deleteSession(id);
      res.status(204).end();
    } finally {
      releaseDeletion();
    }
  }));

  return router;
}
