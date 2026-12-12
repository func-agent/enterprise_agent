import { afterEach, describe, expect, it, vi } from 'vitest';
import { lookupUsers } from '../apps/webui/src/api';
import { displayUserName } from '../apps/webui/src/useUserNames';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('用户目录展示', () => {
  it('查询去重并按 100 个 ID 分批', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response(JSON.stringify({ data: [{ id: 'u-1', username: 'eap-demo' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }));
    const ids = [...Array.from({ length: 205 }, (_, index) => `user-${index}`), 'user-0', ' user-1 '];

    const users = await lookupUsers(ids);

    expect(calls).toHaveLength(3);
    expect(calls.every((url) => url.startsWith('/v1/users/lookup?ids='))).toBe(true);
    for (const url of calls) {
      const idsInRequest = decodeURIComponent(url.split('ids=')[1] ?? '').split(',');
      expect(idsInRequest.length).toBeLessThanOrEqual(100);
      expect(new Set(idsInRequest).size).toBe(idsInRequest.length);
    }
    expect(users).toHaveLength(3);
  });

  it('有用户名时显示用户名，未知或已删除用户保留原 ID', () => {
    const names = new Map([['user-1', 'eap-demo']]);
    expect(displayUserName(names, 'user-1')).toBe('eap-demo');
    expect(displayUserName(names, 'deleted-user')).toBe('deleted-user');
    expect(displayUserName(names, undefined)).toBe('—');
  });
});
