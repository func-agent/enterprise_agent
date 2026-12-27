/**
 * 外部 IdP（Keycloak Identity Broker）非凭据准备契约：
 *   - 飞书/钉钉/企业微信模板结构有效、只含占位符不落入真实凭据；
 *   - `keycloak-admin.py configure-idp ... --dry-run` 正确展开环境变量、保留 Keycloak CLAIM 表达式；
 *   - 缺失必填变量时明确报错并列出变量名（避免半配置上线）。
 */
import { describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';

const ROOT = resolve(__dirname, '..');
const TEMPLATES = [
  { file: 'deploy/compose/keycloak/idp-templates/feishu.json', alias: 'feishu', prefix: 'FEISHU' },
  { file: 'deploy/compose/keycloak/idp-templates/dingtalk.json', alias: 'dingtalk', prefix: 'DINGTALK' },
  { file: 'deploy/compose/keycloak/idp-templates/wecom.json', alias: 'wecom', prefix: 'WECOM' },
] as const;

interface MockMapper {
  id?: string;
  name?: string;
  identityProviderMapper?: string;
  identityProviderAlias?: string;
  config?: Record<string, string>;
}

interface MockInstance {
  alias?: string;
  providerId?: string;
  config?: Record<string, string>;
  mappers: MockMapper[];
  [key: string]: unknown;
}

interface RecordedRequest {
  method: string;
  path: string;
  authorization: string;
  body: unknown;
}

/** 异步子进程：同进程里的 mock HTTP 服务器在等待期间仍能响应请求。 */
function runScript(args: string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('python3', args, { cwd: ROOT, env: { ...process.env, ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (status) => resolvePromise({ status, stdout, stderr }));
  });
}

function templateEnv(prefix: string, overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const base: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    [`${prefix}_AUTHORIZATION_URL`]: `https://idp.example.com/${prefix}/authorize`,
    [`${prefix}_TOKEN_URL`]: `https://idp.example.com/${prefix}/token`,
    [`${prefix}_USERINFO_URL`]: `https://idp.example.com/${prefix}/userinfo`,
    [`${prefix}_ISSUER`]: `https://idp.example.com/${prefix}`,
    [`${prefix}_CLIENT_ID`]: 'test-client-id',
    [`${prefix}_CLIENT_SECRET`]: 'test-client-secret',
  };
  return { ...base, ...overrides };
}

describe('外部 IdP 模板与 keycloak-admin configure-idp', () => {
  it('三份模板结构有效，只使用占位符，不包含真实凭据', () => {
    for (const { file, alias, prefix } of TEMPLATES) {
      const rawText = readFileSync(resolve(ROOT, file), 'utf8');
      const raw = JSON.parse(rawText) as {
        alias: string;
        providerId: string;
        config: Record<string, string>;
        mappers: Array<{ name: string; identityProviderMapper: string; config: Record<string, string> }>;
        privilegedMappers: Array<{ name: string; identityProviderMapper: string; config: Record<string, string> }>;
      };
      expect(raw.alias).toBe(alias);
      expect(raw.providerId).toContain(`\${${prefix}_PROVIDER_ID:-`);
      expect(raw.config.clientId).toBe(`\${${prefix}_CLIENT_ID}`);
      expect(raw.config.clientSecret).toBe(`\${${prefix}_CLIENT_SECRET}`);
      expect(raw.config.pkceEnabled).toBe('true');
      expect(raw.config.pkceMethod).toBe('S256');
      expect(rawText).not.toMatch(/Bearer\s+[A-Za-z0-9._-]{10,}/);
      expect(raw.mappers.map((mapper) => mapper.name)).toEqual([
        'platform-username',
        'platform-tenant',
        'platform-dept',
      ]);
      expect(raw.privilegedMappers.map((mapper) => mapper.name)).toEqual([
        'platform-role',
        'platform-sensitivity',
      ]);
      const username = raw.mappers[0]!;
      expect(username.identityProviderMapper).toBe('oidc-username-idp-mapper');
      expect(username.config.template).toBe('${CLAIM.preferred_username}');
      expect(raw.mappers.slice(1).map((mapper) => mapper.config['user.attribute'])).toEqual([
        'tenant_id', 'dept_id',
      ]);
      expect(raw.privilegedMappers.map((mapper) => mapper.config['user.attribute'])).toEqual([
        'role', 'sensitivity',
      ]);
    }
  });

  it('--dry-run 展开环境变量并保留 Keycloak CLAIM 表达式，不连接 Keycloak', () => {
    for (const { file, alias, prefix } of TEMPLATES) {
      const result = spawnSync(
        'python3',
        ['scripts/keycloak-admin.py', 'configure-idp', 'enterprise', file, '--dry-run'],
        { cwd: ROOT, env: templateEnv(prefix), encoding: 'utf8' },
      );
      expect(result.status, result.stderr).toBe(0);
      const rendered = JSON.parse(result.stdout) as {
        alias: string;
        providerId: string;
        config: Record<string, string>;
        mappers: Array<{ name: string; config: Record<string, string> }>;
      };
      expect(rendered.alias).toBe(alias);
      expect(rendered.providerId).toBe('oidc');
      expect(rendered.config.clientSecret).toBe('test-client-secret');
      expect(rendered.config.authorizationUrl).toContain(`/${prefix}/authorize`);
      expect(rendered.config.defaultScope).toBe('openid profile email');
      expect(rendered.mappers.map((mapper) => mapper.name)).toEqual([
        'platform-username', 'platform-tenant', 'platform-dept',
      ]);
      expect(rendered.mappers[0]!.config.template).toBe('${CLAIM.preferred_username}');
      expect(rendered.mappers[1]!.config.claim).toBe('tenant_id');
      expect('privilegedMappers' in rendered).toBe(false);
    }
  });

  it('默认不写 role/sensitivity 高权限 Mapper；显式 --with-privileged-mappers 才加入', () => {
    const prefix = 'FEISHU';
    const args = ['scripts/keycloak-admin.py', 'configure-idp', 'enterprise', TEMPLATES[0].file, '--dry-run'];
    const without = spawnSync('python3', args, { cwd: ROOT, env: templateEnv(prefix), encoding: 'utf8' });
    expect(without.status, without.stderr).toBe(0);
    const plain = JSON.parse(without.stdout) as { mappers: Array<{ name: string }> };
    expect(plain.mappers.map((mapper) => mapper.name)).not.toContain('platform-role');
    expect(plain.mappers.map((mapper) => mapper.name)).not.toContain('platform-sensitivity');

    const withPriv = spawnSync('python3', [...args, '--with-privileged-mappers'], {
      cwd: ROOT, env: templateEnv(prefix), encoding: 'utf8',
    });
    expect(withPriv.status, withPriv.stderr).toBe(0);
    const privileged = JSON.parse(withPriv.stdout) as { mappers: Array<{ name: string; config: Record<string, string> }> };
    expect(privileged.mappers.map((mapper) => mapper.name)).toEqual([
      'platform-username', 'platform-tenant', 'platform-dept', 'platform-role', 'platform-sensitivity',
    ]);
    expect(privileged.mappers[3]!.config.claim).toBe('role');
  });

  it('缺失必填环境变量时非零退出并列出变量名', () => {
    const result = spawnSync(
      'python3',
      ['scripts/keycloak-admin.py', 'configure-idp', 'enterprise', TEMPLATES[0].file, '--dry-run'],
      { cwd: ROOT, env: templateEnv('FEISHU', { FEISHU_CLIENT_SECRET: '' }), encoding: 'utf8' },
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('FEISHU_CLIENT_SECRET');
  });

  it('真实 Admin API 路径：首次创建、二次更新幂等、--with-privileged-mappers 追加高权限 Mapper', async () => {
    const instances = new Map<string, MockInstance>();
    const requests: RecordedRequest[] = [];
    let mapperSeq = 0;

    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        const contentType = String(req.headers['content-type'] ?? '');
        let parsedBody: unknown = null;
        if (rawBody && contentType.includes('json')) parsedBody = JSON.parse(rawBody);
        else if (rawBody && contentType.includes('application/x-www-form-urlencoded')) {
          parsedBody = Object.fromEntries(new URLSearchParams(rawBody));
        }
        const method = req.method ?? 'GET';
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
        const authorization = String(req.headers.authorization ?? '');
        requests.push({ method, path: pathname, authorization, body: parsedBody });
        const send = (status: number, payload?: unknown) => {
          res.statusCode = status;
          if (payload !== undefined) {
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify(payload));
          } else {
            res.end();
          }
        };

        if (method === 'POST' && pathname === '/realms/master/protocol/openid-connect/token') {
          const form = (parsedBody ?? {}) as Record<string, string>;
          if (form.username !== 'mock-admin' || form.password !== 'mock-password-not-real') {
            send(401, { error: 'invalid_grant' });
            return;
          }
          send(200, { access_token: 'mock-access-token', token_type: 'Bearer' });
          return;
        }

        const mapperMatch = /^\/admin\/realms\/[^/]+\/identity-provider\/instances\/([^/]+)\/mappers(?:\/([^/]+))?$/.exec(pathname);
        if (mapperMatch) {
          const alias = decodeURIComponent(mapperMatch[1]!);
          const mapperId = mapperMatch[2] ? decodeURIComponent(mapperMatch[2]) : undefined;
          const instance = instances.get(alias);
          if (!instance) {
            send(404, { error: 'Identity provider not found' });
            return;
          }
          if (method === 'GET' && !mapperId) {
            send(200, instance.mappers);
            return;
          }
          if (method === 'POST' && !mapperId) {
            const created: MockMapper = { ...(parsedBody as MockMapper), id: `mapper-${++mapperSeq}` };
            instance.mappers.push(created);
            send(201, created);
            return;
          }
          if (method === 'PUT' && mapperId) {
            const index = instance.mappers.findIndex((mapper) => mapper.id === mapperId);
            if (index < 0) {
              send(404, { error: 'Mapper not found' });
              return;
            }
            instance.mappers[index] = { ...instance.mappers[index], ...(parsedBody as MockMapper), id: mapperId };
            send(204);
            return;
          }
          send(405, { error: 'method not allowed' });
          return;
        }

        const instanceMatch = /^\/admin\/realms\/[^/]+\/identity-provider\/instances(?:\/([^/]+))?$/.exec(pathname);
        if (instanceMatch) {
          const alias = instanceMatch[1] ? decodeURIComponent(instanceMatch[1]) : undefined;
          if (!alias) {
            if (method === 'POST') {
              const body = parsedBody as MockInstance;
              const created: MockInstance = { ...body, mappers: [] };
              instances.set(String(created.alias ?? ''), created);
              send(201, created);
              return;
            }
            send(405, { error: 'method not allowed' });
            return;
          }
          const existing = instances.get(alias);
          if (method === 'GET') {
            if (!existing) {
              send(404, { error: 'Identity provider not found' });
              return;
            }
            const { mappers: _mappers, ...rest } = existing;
            send(200, rest);
            return;
          }
          if (method === 'PUT') {
            if (!existing) {
              send(404, { error: 'Identity provider not found' });
              return;
            }
            const next = parsedBody as MockInstance;
            Object.assign(existing, next, { mappers: existing.mappers });
            send(204);
            return;
          }
          send(405, { error: 'method not allowed' });
          return;
        }

        send(404, { error: 'unexpected path' });
      });
    });

    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const port = (server.address() as AddressInfo).port;
    const env: NodeJS.ProcessEnv = {
      ...templateEnv('FEISHU'),
      KC_BASE_URL: `http://127.0.0.1:${port}`,
      KC_ADMIN_USER: 'mock-admin',
      KC_ADMIN_PASSWORD: 'mock-password-not-real',
    };
    const baseArgs = ['scripts/keycloak-admin.py', 'configure-idp', 'enterprise', TEMPLATES[0].file];
    const expectAuthed = (recorded: RecordedRequest[]) => {
      for (const entry of recorded.filter((row) => row.path.startsWith('/admin/'))) {
        expect(entry.authorization, `${entry.method} ${entry.path} 应携带管理令牌`).toBe('Bearer mock-access-token');
      }
    };

    try {
      // 第一次：创建 IdP + 默认 3 个基础 Mapper（不含 role/sensitivity）
      const first = await runScript(baseArgs, env);
      expect(first.status, first.stderr).toBe(0);
      expect(first.stdout).toContain('已created');
      expect(first.stdout).toContain('mappers=3');
      expect(first.stdout).toContain('默认不含高权限');
      expectAuthed(requests);
      const tokenReq = requests.find((row) => row.path === '/realms/master/protocol/openid-connect/token');
      expect((tokenReq?.body as Record<string, string>)?.grant_type).toBe('password');
      expect((tokenReq?.body as Record<string, string>)?.client_id).toBe('admin-cli');
      expect(requests.some((row) => row.method === 'GET' && row.path.endsWith('/instances/feishu'))).toBe(true);

      const createdInstance = requests.find((row) => row.method === 'POST' && row.path.endsWith('/identity-provider/instances'))?.body as MockInstance;
      expect(createdInstance.alias).toBe('feishu');
      expect(createdInstance.providerId).toBe('oidc');
      expect(createdInstance.config?.clientId).toBe('test-client-id');
      expect(createdInstance.config?.clientSecret).toBe('test-client-secret');
      expect(createdInstance.config?.authorizationUrl).toContain('/FEISHU/authorize');
      const firstMappers = requests
        .filter((row) => row.method === 'POST' && row.path.endsWith('/instances/feishu/mappers'))
        .map((row) => row.body as MockMapper);
      expect(firstMappers.map((mapper) => mapper.name)).toEqual(['platform-username', 'platform-tenant', 'platform-dept']);
      expect(firstMappers.every((mapper) => mapper.identityProviderAlias === 'feishu')).toBe(true);
      expect(instances.get('feishu')?.mappers).toHaveLength(3);

      // 第二次：幂等更新 IdP 与已有 Mapper（PUT），不产生重复 Mapper，并保留未知配置键
      instances.get('feishu')!.config = { ...(instances.get('feishu')!.config ?? {}), existingCustom: 'keep-me' };
      requests.length = 0;
      const second = await runScript(baseArgs, env);
      expect(second.status, second.stderr).toBe(0);
      expect(second.stdout).toContain('已updated');
      expect(second.stdout).toContain('mappers=3');
      expectAuthed(requests);
      const updatedInstance = requests.find((row) => row.method === 'PUT' && row.path.endsWith('/instances/feishu'))?.body as MockInstance;
      expect(updatedInstance.config?.existingCustom).toBe('keep-me');
      expect(requests.filter((row) => row.method === 'POST' && row.path.endsWith('/instances/feishu/mappers'))).toHaveLength(0);
      expect(requests.filter((row) => row.method === 'PUT' && row.path.includes('/instances/feishu/mappers/'))).toHaveLength(3);
      expect(instances.get('feishu')?.mappers.map((mapper) => mapper.name)).toEqual([
        'platform-username', 'platform-tenant', 'platform-dept',
      ]);

      // 第三次：显式 --with-privileged-mappers 追加 role/sensitivity 两个 Mapper，已有 3 个仍走 PUT
      requests.length = 0;
      const third = await runScript([...baseArgs, '--with-privileged-mappers'], env);
      expect(third.status, third.stderr).toBe(0);
      expect(third.stdout).toContain('已updated');
      expect(third.stdout).toContain('mappers=5');
      expect(third.stdout).toContain('含高权限 role/sensitivity');
      expectAuthed(requests);
      const addedMappers = requests
        .filter((row) => row.method === 'POST' && row.path.endsWith('/instances/feishu/mappers'))
        .map((row) => row.body as MockMapper);
      expect(addedMappers.map((mapper) => mapper.name)).toEqual(['platform-role', 'platform-sensitivity']);
      expect(addedMappers.every((mapper) => mapper.identityProviderAlias === 'feishu')).toBe(true);
      expect(instances.get('feishu')?.mappers.map((mapper) => mapper.name)).toEqual([
        'platform-username', 'platform-tenant', 'platform-dept', 'platform-role', 'platform-sensitivity',
      ]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });
});
