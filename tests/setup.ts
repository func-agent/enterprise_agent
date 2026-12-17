/**
 * 测试进程的统一环境。
 *
 * ## 1) 开发模式
 *
 * 生产代码里 `AUTH_DEV_MODE` 的默认值已改为 **false**（漏配变量时不再静默打开
 * 本地 HS256 开发登录口）。但绝大多数单测/集成测试构造的身份与令牌交换都依赖
 * 开发模式（不连 Keycloak），所以这里在模块加载前显式打开 —— 只影响 vitest 进程。
 *
 * ## 2) 真实 PostgreSQL / Redis 契约**不再静默跳过**（R-03 / R-05）
 *
 * 此前：PG / Redis 契约用例靠 `WORKFLOW_TEST_POSTGRES_URL` / `WORKFLOW_TEST_REDIS_URL`
 * 两个环境变量门控，缺变量就 `describe.skip` —— 本机默认跑**看不见地少跑**一百多项
 * 真实契约（台账 R-03），其中 3 项更隐蔽：用例体内的提前 `return` 让 vitest 记成
 * **passed**，断言一条都没跑（台账 R-05）。
 *
 * 现在：
 *  · 变量没给时，先**探测本机**是否有可用的 PG / Redis（带超时，不阻塞）；
 *    探测到就直接把 URL 注入环境变量 ⇒ 默认路径也会真实执行这些契约；
 *  · 探测不到时，打印**醒目告警**（说明哪些契约被显式跳过），不再是静默；
 *  · `EAP_REQUIRE_EXTERNAL_DEPS=true`（`npm run test:full`）时，探测不到直接失败 ——
 *    「这个命令本该跑真实契约」的场景不允许它悄悄变成绿灯。
 */
import { Client } from 'pg';
import { createClient } from 'redis';

if (process.env.AUTH_DEV_MODE === undefined) {
  process.env.AUTH_DEV_MODE = 'true';
}

/** 本机候选连接串：优先环境变量，其次常见本地默认（compose 起的那套）。 */
const PG_CANDIDATES = [
  process.env.WORKFLOW_TEST_POSTGRES_URL,
  'postgres://eap:eap-local-password@127.0.0.1:5432/eap_workflow_test',
  'postgres://postgres:postgres@127.0.0.1:5432/eap_workflow_test',
].filter((value): value is string => Boolean(value));

const REDIS_CANDIDATES = [
  process.env.WORKFLOW_TEST_REDIS_URL,
  'redis://127.0.0.1:6379',
].filter((value): value is string => Boolean(value));

async function pgReachable(url: string): Promise<boolean> {
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 1500 });
  try {
    await client.connect();
    await client.query('SELECT 1');
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function redisReachable(url: string): Promise<boolean> {
  const client = createClient({
    url,
    socket: { connectTimeout: 1500, reconnectStrategy: false },
  }) as ReturnType<typeof createClient>;
  client.on('error', () => undefined);
  try {
    await client.connect();
    await client.ping();
    return true;
  } catch {
    return false;
  } finally {
    await client.quit().catch(() => undefined);
  }
}

async function resolveExternal(): Promise<{ pg?: string; redis?: string }> {
  const result: { pg?: string; redis?: string } = {};
  // —— 环境变量**已给**时：依赖可用，直接采用（不要再探测、更不要报「未探测到」的告警）
  if (process.env.WORKFLOW_TEST_POSTGRES_URL) {
    result.pg = process.env.WORKFLOW_TEST_POSTGRES_URL;
  } else {
    for (const url of PG_CANDIDATES) {
      if (await pgReachable(url)) {
        process.env.WORKFLOW_TEST_POSTGRES_URL = url;
        result.pg = url;
        break;
      }
    }
  }
  if (process.env.WORKFLOW_TEST_REDIS_URL) {
    result.redis = process.env.WORKFLOW_TEST_REDIS_URL;
  } else {
    for (const url of REDIS_CANDIDATES) {
      if (await redisReachable(url)) {
        process.env.WORKFLOW_TEST_REDIS_URL = url;
        result.redis = url;
        break;
      }
    }
  }
  return result;
}

const resolved = await resolveExternal();
const required = process.env.EAP_REQUIRE_EXTERNAL_DEPS === 'true';

if (resolved.pg) {
  console.log(`[tests] 已自动启用真实 PostgreSQL 契约：${resolved.pg}`);
} else if (required) {
  console.error(
    '[tests] EAP_REQUIRE_EXTERNAL_DEPS=true，但没有可用的 PostgreSQL —— '
    + '请先起 PG（scripts/start-infra.sh）或设置 WORKFLOW_TEST_POSTGRES_URL。',
  );
  process.exit(1);
} else {
  console.warn(
    '[tests] ⚠ 未探测到可用的 PostgreSQL ⇒ PG 契约用例会被**显式跳过**'
    + '（不再静默跳过，但覆盖范围确实变小；设 WORKFLOW_TEST_POSTGRES_URL 或 EAP_REQUIRE_EXTERNAL_DEPS=true 可强制）。',
  );
}

if (resolved.redis) {
  console.log(`[tests] 已自动启用真实 Redis 契约：${resolved.redis}`);
} else if (required) {
  console.error(
    '[tests] EAP_REQUIRE_EXTERNAL_DEPS=true，但没有可用的 Redis —— '
    + '请先起 Redis（scripts/start-infra.sh）或设置 WORKFLOW_TEST_REDIS_URL。',
  );
  process.exit(1);
} else {
  console.warn(
    '[tests] ⚠ 未探测到可用的 Redis ⇒ Redis 并发契约用例会被**显式跳过**'
    + '（设 WORKFLOW_TEST_REDIS_URL 或 EAP_REQUIRE_EXTERNAL_DEPS=true 可强制）。',
  );
}
