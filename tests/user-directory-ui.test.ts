import { afterEach, describe, expect, it, vi } from 'vitest';
import { lookupUsers } from '../apps/webui/src/api';
import { displayUserName } from '../apps/webui/src/useUserNames';
import { lookupUserNames } from '../apps/webui/src/userDirectory';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/**
 * 记录每次请求的 ID 列表。
 *
 * 目录缓存是**模块级**的（按「租户 + ID」隔离），所以每个用例用各自的租户 ID，
 * 免得前一个用例的缓存让后一个用例不发请求。
 */
function stubDirectory(users: { id: string; username: string }[]): { calls: string[][] } {
  const calls: string[][] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const ids = decodeURIComponent(url.split('ids=')[1] ?? '').split(',');
    calls.push(ids);
    const wanted = new Set(ids);
    return new Response(JSON.stringify({ data: users.filter((user) => wanted.has(user.id)) }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }));
  return { calls };
}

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
    expect(displayUserName(names, ' user-1 ')).toBe('eap-demo');
    expect(displayUserName(names, 'deleted-user')).toBe('deleted-user');
    expect(displayUserName(names, undefined)).toBe('—');
    expect(displayUserName(names, '   ')).toBe('—');
  });

  it('缓存命中后不再重复请求，只补查没查过的 ID', async () => {
    const { calls } = stubDirectory([
      { id: 'c-1', username: 'alice' },
      { id: 'c-2', username: 'bob' },
    ]);

    const first = await lookupUserNames(['c-1', 'c-2'], 't-cache');
    expect(first.get('c-1')).toBe('alice');
    expect(first.get('c-2')).toBe('bob');
    expect(calls).toHaveLength(1);

    // 同一批 ID 再查 ⇒ 命中缓存，不发请求
    const again = await lookupUserNames(['c-1', 'c-2'], 't-cache');
    expect(again.get('c-1')).toBe('alice');
    expect(calls).toHaveLength(1);

    // 只多了一个新 ID ⇒ 只补查这一个
    const more = await lookupUserNames(['c-1', 'c-2', 'c-3'], 't-cache');
    expect(more.get('c-1')).toBe('alice');
    // 查不到的不进结果 ⇒ 调用方回落到原始 ID
    expect(more.has('c-3')).toBe(false);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(['c-3']);
  });

  it('带空白或重复的 ID 先归一化再查询和展示', async () => {
    const { calls } = stubDirectory([{ id: 'padded-1', username: 'alice' }]);

    const names = await lookupUserNames([' padded-1 ', 'padded-1'], 't-normalize');

    expect(calls).toEqual([['padded-1']]);
    expect(names.get('padded-1')).toBe('alice');
    expect(displayUserName(names, ' padded-1 ')).toBe('alice');
  });

  it('TTL 到期后使用新名字，已消失的用户不回退到过期缓存', async () => {
    vi.useFakeTimers();
    vi.setSystemTime('2026-12-12T00:00:00Z');
    const directory = [
      { id: 'ttl-renamed', username: 'before' },
      { id: 'ttl-deleted', username: 'deleted-before' },
    ];
    const { calls } = stubDirectory(directory);

    const first = await lookupUserNames(['ttl-renamed', 'ttl-deleted'], 't-expiry');
    expect(first.get('ttl-renamed')).toBe('before');
    expect(first.get('ttl-deleted')).toBe('deleted-before');

    directory.splice(0, 2, { id: 'ttl-renamed', username: 'after' });
    vi.setSystemTime(Date.now() + 30_001);
    const refreshed = await lookupUserNames(['ttl-renamed', 'ttl-deleted'], 't-expiry');

    expect(calls).toHaveLength(2);
    expect(refreshed.get('ttl-renamed')).toBe('after');
    expect(refreshed.has('ttl-deleted')).toBe(false);
  });

  it('并发查同一批 ID 只发一次请求', async () => {
    const { calls } = stubDirectory([{ id: 'p-1', username: 'alice' }]);

    const [a, b] = await Promise.all([
      lookupUserNames(['p-1'], 't-concurrent'),
      lookupUserNames(['p-1'], 't-concurrent'),
    ]);

    expect(a.get('p-1')).toBe('alice');
    expect(b.get('p-1')).toBe('alice');
    expect(calls).toHaveLength(1);
  });

  it('缓存按租户隔离，不会跨租户复用查到的用户名', async () => {
    const { calls } = stubDirectory([{ id: 'i-1', username: 'alice' }]);

    await lookupUserNames(['i-1'], 't-tenant-a');
    expect(calls).toHaveLength(1);

    // 换一个租户：不能复用上一个租户缓存到的名字，必须重新向服务端问
    await lookupUserNames(['i-1'], 't-tenant-b');
    expect(calls).toHaveLength(2);
  });
});
