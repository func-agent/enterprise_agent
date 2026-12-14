import { WorkflowNodeError } from './errors.js';
import { resolveRef } from './refs.js';
import type { ConditionContext } from './types.js';

export interface TemplateResolution {
  value?: unknown;
  missing?: boolean;
  missingRefs: string[];
}

export function resolveTemplate(
  value: unknown,
  context: ConditionContext,
  missingRefs: string[] = [],
): TemplateResolution {
  if (Array.isArray(value)) {
    const output: unknown[] = [];
    let dropped = 0;
    for (const item of value) {
      const resolved = resolveTemplate(item, context, missingRefs);
      if (resolved.missing) {
        dropped += 1;
        continue;
      }
      output.push(resolved.value);
    }
    if (dropped > 0 && output.length === 0) return { missing: true, missingRefs };
    return { value: output, missingRefs };
  }
  if (!value || typeof value !== 'object') return { value, missingRefs };
  if (Object.prototype.hasOwnProperty.call(value, '$ref')) {
    const record = value as { $ref?: unknown };
    if (Object.keys(record).length !== 1 || typeof record.$ref !== 'string') {
      throw new WorkflowNodeError('invalid_input', '引用对象只能包含字符串类型的 $ref 字段', {
        sideEffect: 'none', requestSent: false,
      });
    }
    const resolved = resolveRef(record.$ref, context);
    if (!resolved.valid) {
      throw new WorkflowNodeError('invalid_input', `引用格式非法：${record.$ref}`, {
        sideEffect: 'none', requestSent: false,
      });
    }
    if (!resolved.found) {
      missingRefs.push(record.$ref);
      return { missing: true, missingRefs };
    }
    return { value: resolved.value, missingRefs };
  }
  const output: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [key, item] of Object.entries(value)) {
    const resolved = resolveTemplate(item, context, missingRefs);
    if (!resolved.missing) output[key] = resolved.value;
  }
  return { value: output, missingRefs };
}

export function normalizeMissingRefs(refs: string[]): string[] {
  return [...new Set(refs)].sort();
}
