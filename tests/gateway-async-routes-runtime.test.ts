/**
 * **异步路由的运行时守卫**（C3 台账待办「形态守卫查不出『具名函数引用』形式的 handler」）。
 *
 * ## 这条待办是什么
 *
 * 原来的守卫是**形态**守卫：扫源码里的路由注册，找出「async handler 但没包
 * `asyncHandler`」的。**盲区**：`router.get('/x', handleX)` 这种**具名函数引用**
 * —— 源码里没有 `async` 关键字，也看不出它是不是异步的 ⇒ **整个被跳过**。
 *
 * ## 现在的形态
 *
 * `asyncHandler` 给包装后的函数打上**标记** ⇒ 守卫改成**运行时**检查：
 * 调用真实的路由工厂，遍历 express 真实注册的 handler ⇒
 * **不管**它是内联箭头函数、具名引用、还是从别的文件 import 进来的，
 * **只要它是路由 handler，就必须带这个标记** ⇒ **盲区关闭**。
 *
 * ## 判据
 *
 * - **10 个真实路由工厂**里的**所有**路由 handler 都带标记；
 * - 扫出来的路由数量**不为零**（守卫本身没扫空）；
 * - **具名引用**的专门用例：源码形态守卫**抓不到**（这是它的已知盲区），
 *   而运行时守卫**抓得到** ⇒ 盲区被关掉的**直接证据**；
 * - 标记的**单一来源**：`platform-core` 的 `markAsyncHandler` / `isAsyncHandlerWrapped`。
 *
 * ## 盲区
 *
 * - 守卫只覆盖**这 10 个工厂**注册出来的路由 —— 将来新增路由工厂
 *   **必须**把它加进本文件的清单，否则**不在覆盖范围**（清单本身就是判据）；
 * - **不覆盖** `app.use(...)` 注册的**中间件**（中间件不是路由 handler，
 *   抛错的处理方式不同）；
 * - **不覆盖** `router.use(...)` 挂在 router 上的中间件（同上）。
 */
import { describe, expect, it } from 'vitest';
import { Router, type Request, type Response } from 'express';
import { asyncHandler, isAsyncHandlerWrapped, markAsyncHandler } from '@eap/platform-core';
import { findUnwrappedAsyncRoutes } from './helpers/route-scan.js';
import { adminRoutes } from '../packages/gateway/src/routes/admin.js';
import { authRoutes } from '../packages/gateway/src/routes/auth.js';
import { chatRoutes } from '../packages/gateway/src/routes/chat.js';
import { knowledgeRoutes } from '../packages/gateway/src/routes/knowledge.js';
import { mcpRoutes } from '../packages/gateway/src/routes/mcp.js';
import { sessionRoutes } from '../packages/agent-core/src/session-routes.js';
import { workflowRoutes, workflowRunRoutes } from '../packages/agent-core/src/workflow/routes.js';
import { runRoutes } from '../packages/agent-core/src/workflow/run-routes.js';
import { workflowTemplateRoutes } from '../packages/agent-core/src/workflow/template-routes.js';

/**
 * 全部**真实**路由工厂。
 *
 * ⚠ 清单本身就是判据的一部分 —— 新增路由工厂**必须**加进来，
 * 否则它**不在守卫覆盖范围**里（而守卫不会提醒你）。
 */
const ROUTE_FACTORIES: { name: string; make: () => Router }[] = [
  { name: 'gateway/admin', make: () => adminRoutes({} as never) },
  { name: 'gateway/auth', make: () => authRoutes() },
  { name: 'gateway/chat', make: () => chatRoutes({} as never) },
  { name: 'gateway/knowledge', make: () => knowledgeRoutes({} as never) },
  { name: 'gateway/mcp', make: () => mcpRoutes({} as never) },
  { name: 'agent/session', make: () => sessionRoutes({} as never, {} as never) },
  { name: 'agent/workflow', make: () => workflowRoutes({} as never) },
  { name: 'agent/workflow-run', make: () => workflowRunRoutes({} as never) },
  { name: 'agent/run', make: () => runRoutes({} as never) },
  { name: 'agent/workflow-template', make: () => workflowTemplateRoutes({} as never) },
];

/** express 的 layer 里取出**路由**的 handler（中间件不算）。 */
function routeHandlers(router: Router): unknown[] {
  const stack = (router as unknown as { stack?: { route?: { stack?: { handle?: unknown }[] } }[] }).stack ?? [];
  const out: unknown[] = [];
  for (const layer of stack) {
    if (!layer.route) continue; // 中间件
    for (const sub of layer.route.stack ?? []) out.push(sub.handle);
  }
  return out;
}

describe('异步路由守卫（运行时 · 零盲区）', () => {
  it('所有真实路由的 handler **都**是 asyncHandler 的产物', () => {
    const problems: string[] = [];
    let total = 0;
    for (const { name, make } of ROUTE_FACTORIES) {
      for (const handler of routeHandlers(make())) {
        total += 1;
        if (!isAsyncHandlerWrapped(handler)) {
          problems.push(`${name}：有一个路由 handler 没包 asyncHandler`);
        }
      }
    }
    expect(problems, `没包 asyncHandler 的路由（会永久挂起）：\n${problems.join('\n')}`).toEqual([]);
    expect(total).toBeGreaterThan(30);
  });

  it('**具名函数引用**形式的 handler：形态守卫**抓不到**，运行时守卫**抓得到**（盲区已关）', () => {
    // —— 一段**真实形态**的源码：handler 是**具名引用**，而且**没包** asyncHandler。
    const source = [
      "const handleX = async (req: Request, res: Response) => {",
      '  res.json({});',
      '};',
      "router.get('/v1/x', handleX);",
    ].join('\n');

    // —— 形态守卫（源码扫描）：**抓不到** —— 源码里没有 `async` 关键字
    //    （`const handleX = async (…)` 那行不是路由注册），它判不出这个 handler 是不是异步的。
    expect(findUnwrappedAsyncRoutes(source)).toEqual([]);

    // —— 运行时守卫：注册一个**真的**具名引用 handler（**没包**）⇒ **抓得到**。
    const router = Router();
    const handleX = async (_req: Request, res: Response) => {
      res.json({});
    };
    router.get('/v1/x', handleX);
    const handlers = routeHandlers(router);
    expect(handlers).toHaveLength(1);
    expect(isAsyncHandlerWrapped(handlers[0])).toBe(false);

    // —— 包上之后**立刻**被抓不到问题 —— 同一段代码，只差一个包装。
    router.get('/v1/y', asyncHandler(handleX));
    expect(isAsyncHandlerWrapped(routeHandlers(router)[1])).toBe(true);
  });

  it('标记的**单一来源**：`markAsyncHandler` 打、`isAsyncHandlerWrapped` 认', () => {
    const fn = () => undefined;
    expect(isAsyncHandlerWrapped(fn)).toBe(false);
    const marked = markAsyncHandler(fn);
    expect(isAsyncHandlerWrapped(marked)).toBe(true);
    // —— 打标记**不改变**函数本身（返回同一个引用）。
    expect(marked).toBe(fn);
  });
});
