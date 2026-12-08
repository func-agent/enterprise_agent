/**
 * 节点配置读取助手。
 *
 * `WorkflowNodeConfig` 是各节点配置的联合类型（末位成员是 `Record<string, unknown>`），
 * 测试按节点语义直接读字段（model / tool / serverId / allowedTools ...），
 * 但在联合类型上取这些键编译器不认 —— 联合的每个成员都得有该键才行。
 *
 * 这里先把配置确认成普通对象，再放宽成键值映射。
 * **只放宽类型，不改运行时对象** —— 和平台 `isPlainObject` 的收窄口径一致。
 */
export function nodeConfig(config: unknown): Record<string, unknown> {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return {};
  return config as Record<string, unknown>;
}
