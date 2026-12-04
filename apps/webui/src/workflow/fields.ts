const FORBIDDEN_FIELD_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

export type RenameFieldResult<T> =
  | { ok: true; key: string; value: Record<string, T> }
  | { ok: false; error: string };

export function renameFieldKey<T>(
  fields: Record<string, T>,
  key: string,
  nextKey: string,
  fieldValue: T,
): RenameFieldResult<T> {
  const trimmed = nextKey.trim();
  if (!trimmed) return { ok: false, error: '字段名不能为空' };
  if (FORBIDDEN_FIELD_KEYS.includes(trimmed)) {
    return { ok: false, error: `字段名「${trimmed}」会造成原型污染，服务端也会拒绝` };
  }
  if (trimmed !== key && Object.prototype.hasOwnProperty.call(fields, trimmed)) {
    return { ok: false, error: `字段名「${trimmed}」已存在，重命名会覆盖它` };
  }
  const value = { ...fields };
  delete value[key];
  value[trimmed] = fieldValue;
  return { ok: true, key: trimmed, value };
}

export function nextFieldKey(fields: Record<string, unknown>): string {
  let index = Object.keys(fields).length + 1;
  while (Object.prototype.hasOwnProperty.call(fields, `field${index}`)) index += 1;
  return `field${index}`;
}
