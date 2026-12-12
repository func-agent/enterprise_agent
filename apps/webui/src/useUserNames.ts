import { useEffect, useState } from 'react';
import { lookupUsers } from './api';

export function useUserNames(ids: readonly (string | undefined)[]): Map<string, string> {
  const key = [...new Set(ids.filter((id): id is string => Boolean(id?.trim())))].sort().join('\n');
  const [userNames, setUserNames] = useState<Map<string, string>>(new Map());

  useEffect(() => {
    if (!key) {
      setUserNames(new Map());
      return;
    }
    const controller = new AbortController();
    void lookupUsers(key.split('\n'), controller.signal)
      .then((users) => {
        if (controller.signal.aborted) return;
        setUserNames((previous) => new Map([
          ...previous,
          ...users.map((user) => [user.id, user.username] as const),
        ]));
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [key]);

  return userNames;
}

export function displayUserName(userNames: ReadonlyMap<string, string>, id: string | undefined): string {
  if (!id) return '—';
  return userNames.get(id) ?? id;
}
