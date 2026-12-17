/**
 * 测试进程的统一环境。
 *
 * 生产代码里 `AUTH_DEV_MODE` 的默认值已改为 **false**（漏配变量时不再静默打开
 * 本地 HS256 开发登录口）。但绝大多数单测/集成测试构造的身份与令牌交换都依赖
 * 开发模式（不连 Keycloak），所以这里在模块加载前显式打开 —— 只影响 vitest 进程。
 */
if (process.env.AUTH_DEV_MODE === undefined) {
  process.env.AUTH_DEV_MODE = 'true';
}
