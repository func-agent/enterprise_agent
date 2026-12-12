import { useEffect, useState } from 'react';
import { lookupUserNames, normalizeUserIds } from './userDirectory';

/**
 * 把一批用户 ID 解析成用户名。
 *
 * 用法约束：**要在列表层调用一次**，把结果 Map 传给各个条目组件 ——
 * 每张卡片各调一次会变成 N 次往返（每张卡片的 ID 集合都不同，缓存也命中不了）。
 */
export function useUserNames(ids: readonly (string | undefined)[]): Map<string, string> {
  const key = normalizeUserIds(ids).join('\n');
  const [userNames, setUserNames] = useState<Map<string, string>>(new Map());

  useEffect(() => {
    if (!key) {
      setUserNames(new Map());
      return;
    }
    // 不在这里 abort：请求是共享的，中断一个组件的查询会连累别的组件。
    let cancelled = false;
    void lookupUserNames(key.split('\n'))
      .then((names) => {
        if (!cancelled) setUserNames(names);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [key]);

  return userNames;
}

export function displayUserName(userNames: ReadonlyMap<string, string>, id: string | undefined): string {
  const normalized = id?.trim();
  if (!normalized) return '—';
  return userNames.get(normalized) ?? normalized;
}
