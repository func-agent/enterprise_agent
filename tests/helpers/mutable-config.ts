/**
 * 测试专用的「可变配置视图」。
 *
 * `packages/platform-core/src/config.ts` 的 `config` 用 `as const` 声明，
 * 因此所有属性在类型层都是 `readonly` —— 这是平台有意的不可变保证。
 * 但不少用例需要改配置来搭场景（切 devMode、改服务账号凭证、改出网代理地址…），
 * 于是运行时改得到、类型层却不让改。
 *
 * 这里给出一个**只改类型、不改对象**的视图：
 * `mutableConfig(config)` 返回的就是原来那个对象引用，
 * 运行时行为与直接改 `config` 完全一致，只是类型层去掉了 readonly。
 *
 * 重要：必须对**被测模块用的那一份** config 调用——
 * `config` 从源码导入与从包入口（dist）导入是**两个不同的对象**，
 * 改错一份断言不会生效（`tests/service-token.test.ts` 顶部已有同源说明）。
 */
export type Mutable<T> =
  // 函数保持原样（不展开成对象类型，否则会丢掉可调用性）
  T extends (...args: never[]) => unknown ? T
  // 数组逐元素展开
  : T extends readonly (infer U)[] ? Mutable<U>[]
  // 对象逐属性展开，去掉每一层的 readonly
  : T extends object ? { -readonly [K in keyof T]: Mutable<T[K]> }
  : T;

/** 返回 config 的可变视图；运行时是同一个对象引用。 */
export function mutableConfig<T extends object>(config: T): Mutable<T> {
  return config as unknown as Mutable<T>;
}
