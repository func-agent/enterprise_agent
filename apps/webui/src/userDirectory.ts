/**
 * 人物目录（ID → 用户名）的缓存层。
 *
 * **为什么要缓存**：服务端 `GET /v1/users/lookup` 每次都要把 Keycloak 的用户表
 * 扫一遍（网关侧有 30 秒快照缓存，但仍然是一次网络往返 + 一次租户过滤）。
 * 前端若每张卡片各查一次，一页 50 张卡就是 50 次往返。
 *
 * **为什么缓存键要带租户**：服务端按**调用者租户**过滤，前端跨租户复用缓存，
 * 就可能把别的租户的用户名显示出来。
 *
 * **只缓存查到的结果**：查不到（已删除 / 跨租户）不缓存 —— 否则账号新建后
 * 短时间内仍显示原始 ID。
 */
import { getStoredIdentity, lookupUsers } from './api';

/** 缓存存活时间 —— 用户名不会频繁变，30 秒足够挡住同一会话里的重复往返。 */
const NAME_CACHE_TTL_MS = 30_000;

/** 「租户 + ID」→ 用户名。 */
const nameCache = new Map<string, { at: number; username: string }>();

/** 同一批 ID 的在途请求 —— 并发调用共用一次往返。 */
const inflight = new Map<string, Promise<void>>();

/** 当前身份的租户 —— 用于隔离缓存键。 */
export function currentTenantId(): string {
  try {
    const raw = getStoredIdentity();
    if (!raw) return '';
    const parsed = JSON.parse(raw) as { tenant_id?: string };
    return parsed.tenant_id ?? '';
  } catch {
    return '';
  }
}

/** 与 lookupUsers 使用同一套 ID 归一化，同时让在途请求的键与顺序无关。 */
export function normalizeUserIds(ids: readonly (string | undefined)[]): string[] {
  return [...new Set(
    ids.map((id) => id?.trim()).filter((id): id is string => Boolean(id)),
  )].sort();
}

/** 取一批 ID 的用户名（命中缓存就不发请求）。 */
async function fetchNames(tenantId: string, ids: readonly string[]): Promise<void> {
  const key = `${tenantId}\n${ids.join('\n')}`;
  const pending = inflight.get(key);
  if (pending) return pending;
  const request = lookupUsers(ids)
    .then((users) => {
      const at = Date.now();
      for (const user of users) {
        nameCache.set(`${tenantId}\n${user.id}`, { at, username: user.username });
      }
    })
    .finally(() => {
      inflight.delete(key);
    });
  inflight.set(key, request);
  return request;
}

/**
 * 解析一批 ID 的用户名。
 *
 * 查不到的 ID 不进结果（调用方回落到原始 ID）。
 * `tenantId` 省略时取当前登录身份的租户；测试可显式传入以验证租户隔离。
 */
export async function lookupUserNames(
  ids: readonly string[],
  tenantId = currentTenantId(),
): Promise<Map<string, string>> {
  const now = Date.now();
  const resolved = new Map<string, string>();
  const missing: string[] = [];
  for (const id of normalizeUserIds(ids)) {
    const cacheKey = `${tenantId}\n${id}`;
    const hit = nameCache.get(cacheKey);
    if (hit && now - hit.at < NAME_CACHE_TTL_MS) {
      resolved.set(id, hit.username);
      continue;
    }
    if (hit) nameCache.delete(cacheKey);
    missing.push(id);
  }
  if (missing.length) {
    await fetchNames(tenantId, missing);
    const refreshedAt = Date.now();
    for (const id of missing) {
      const hit = nameCache.get(`${tenantId}\n${id}`);
      if (hit && refreshedAt - hit.at < NAME_CACHE_TTL_MS) resolved.set(id, hit.username);
    }
  }
  return resolved;
}
