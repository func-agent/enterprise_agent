/**
 * **异步路由包装** —— Express 4 不会接管 async handler 抛出的 rejected promise。
 *
 * 未捕获时会出现两个后果：请求一直挂起直到客户端超时；
 * Node ≥15 默认以 throw 模式处理未处理 rejection，进程直接退出。
 *
 * 这里把异常转交给全局错误中间件，保证任何异步故障都能返回明确的 **500**
 * 而不是无声挂起或拖垮整个进程。
 *
 * ## 为什么放在 platform-core（**单一来源**）
 *
 * 以前 `packages/gateway/src/async-handler.ts` 与
 * `packages/agent-core/src/async-handler.ts` **各有一份** ——
 * 实现相同、注释不同 ⇒ 「两份各写各的」，改一处漏一处的温床。
 * ⇒ 现在**只有这一份**，两边都从这儿 import。
 *
 * ⚠ 不把 express 的类型拖进来：platform-core 是**底座**（不依赖任何 `@eap/*`）。
 * 而用**具体** express 类型替代泛型 ⇒ 那些**未标注**的箭头函数
 * （`asyncHandler((req, res) => …)`）会失去**上下文类型**
 * ⇒ 全仓路由的类型安全退化。
 * ⇒ 这里用**泛型**，并要求调用方在箭头参数上**显式标注**
 * （未标注的会落到 `any` —— 本仓已全部标注）。
 *
 * ## 为什么给包装后的函数**打标记**
 *
 * 形态守卫以前只能扫源码里的 `async` 关键字 ⇒
 * handler 写成**具名函数引用**（`router.get('/x', handleX)`）时**抓不到**
 * （源码里没有 `async`，也看不出它是不是异步的）—— 门控契约的已知盲区。
 *
 * 有了这个标记，守卫就能在**运行时**查真实注册的 handler：
 * **不管**它是内联箭头函数、具名引用、还是从别的文件 import 进来的，
 * **只要它是路由 handler，就必须带这个标记** ⇒ **盲区关闭**。
 *
 * ## 同步 handler 也能包（且同步抛错也会被接住）
 *
 * 参数类型是 `Promise<void> | void` ⇒ **同步**路由也能包，
 * 口径统一成「**所有**路由 handler 都必须包」。
 * 同步 handler **抛错**时，`try/catch` 会把它交给 `next`
 * ⇒ 同样变成 500，而不是让 Express 4 拿到一个异常同步函数。
 */

/** 包装后函数上的标记键 —— 运行时守卫靠它识别「已包 asyncHandler」。 */
export const ASYNC_HANDLER_MARKER = '__eapAsyncHandler' as const;

/** 被打上标记的 handler（运行时守卫读这个属性）。 */
export type MarkedAsyncHandler = ((...args: never[]) => unknown) & {
  [ASYNC_HANDLER_MARKER]?: true;
};

/** 给函数打上「已包 asyncHandler」的标记（**返回同一个函数**）。 */
export function markAsyncHandler<T>(fn: T): T {
  (fn as unknown as MarkedAsyncHandler)[ASYNC_HANDLER_MARKER] = true;
  return fn;
}

/**
 * 判断一个函数**是不是** `asyncHandler` 的产物。
 *
 * 守卫与运行时代码共用这一处判定 —— 不各自写一套。
 */
export function isAsyncHandlerWrapped(fn: unknown): boolean {
  return (
    typeof fn === 'function' &&
    (fn as MarkedAsyncHandler)[ASYNC_HANDLER_MARKER] === true
  );
}

/** 值是不是「带 `catch` 的 thenable」—— 用来分辨同步 / 异步 handler。 */
function isPromiseLike(value: unknown): value is Promise<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { catch?: unknown }).catch === 'function'
  );
}

/**
 * 把 handler 包成 Express 认得的 `(req, res, next)` 形式。
 *
 * @param handler 同步或异步 handler —— 同步抛错与异步 reject **都**交给 `next`。
 */
export function asyncHandler<Req = any, Res = any, Next = any>(
  handler: (req: Req, res: Res) => Promise<void> | void,
): (req: Req, res: Res, next: Next) => void {
  return markAsyncHandler((req: Req, res: Res, next: Next) => {
    // —— `Next` 是未约束的泛型 ⇒ 这里先落成「能调用」的形态。
    const fail = next as unknown as (reason?: unknown) => void;
    try {
      const result = handler(req, res);
      if (isPromiseLike(result)) {
        result.catch(fail);
      }
    } catch (err) {
      // —— **同步**抛错也要接住 —— 否则 Express 4 会拿到一个异常同步函数。
      fail(err);
    }
  });
}
