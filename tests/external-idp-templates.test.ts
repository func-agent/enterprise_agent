/**
 * 外部 IdP（Keycloak Identity Broker）非凭据准备契约：
 *   - 飞书/钉钉/企业微信模板结构有效、只含占位符不落入真实凭据；
 *   - `keycloak-admin.py configure-idp ... --dry-run` 正确展开环境变量、保留 Keycloak CLAIM 表达式；
 *   - 缺失必填变量时明确报错并列出变量名（避免半配置上线）。
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(__dirname, '..');
const TEMPLATES = [
  { file: 'deploy/compose/keycloak/idp-templates/feishu.json', alias: 'feishu', prefix: 'FEISHU' },
  { file: 'deploy/compose/keycloak/idp-templates/dingtalk.json', alias: 'dingtalk', prefix: 'DINGTALK' },
  { file: 'deploy/compose/keycloak/idp-templates/wecom.json', alias: 'wecom', prefix: 'WECOM' },
] as const;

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
        'platform-role',
        'platform-sensitivity',
      ]);
      const username = raw.mappers[0]!;
      expect(username.identityProviderMapper).toBe('oidc-username-idp-mapper');
      expect(username.config.template).toBe('${CLAIM.preferred_username}');
      expect(raw.mappers.slice(1).map((mapper) => mapper.config['user.attribute'])).toEqual([
        'tenant_id', 'dept_id', 'role', 'sensitivity',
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
        mappers: Array<{ config: Record<string, string> }>;
      };
      expect(rendered.alias).toBe(alias);
      expect(rendered.providerId).toBe('oidc');
      expect(rendered.config.clientSecret).toBe('test-client-secret');
      expect(rendered.config.authorizationUrl).toContain(`/${prefix}/authorize`);
      expect(rendered.config.defaultScope).toBe('openid profile email');
      expect(rendered.mappers[0]!.config.template).toBe('${CLAIM.preferred_username}');
      expect(rendered.mappers[1]!.config.claim).toBe('tenant_id');
    }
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
});
