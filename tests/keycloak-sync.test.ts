import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

/**
 * Keycloak 用户同步的口令契约。
 *
 * 四条口径：
 *   · 已有账号且口令还在 → 不写 credentials，保留现有凭据；
 *   · 已有账号但**根本没有口令**（realm 不含凭据时首次导入就是这个状态）→ 补一次性口令；
 *   · 新账号 → 生成一次性口令并只打印一次；
 *   · realm 文件里的 ${VAR} 占位符必须先解析 —— 绝不能把字面量当口令写进去。
 */
describe('Keycloak 用户同步口令契约', () => {
  it('新用户生成随机口令，已有用户不显式覆盖时保留凭据，无口令的账号补发一次性口令', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eap-keycloak-sync-'));
    const file = join(dir, 'realm.json');
    writeFileSync(file, JSON.stringify({
      users: [{
        username: 'eap-demo', email: 'eap-demo@example.com', firstName: '演示', lastName: '用户',
        enabled: true, emailVerified: true, attributes: {}, credentials: [],
      }],
    }));
    const script = `
import importlib.util
import json
spec = importlib.util.spec_from_file_location('keycloak_admin', 'scripts/keycloak-admin.py')
kc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(kc)
kc.get_token = lambda: 'mock-token'
kc.ensure_profile_policy = lambda token, realm: True
state = {'has_password': True}
kc.user_has_password = lambda token, realm, uid: state['has_password']
created = {}
updated = {}
kc.user_by_username = lambda token, realm, username: None
def create(token, realm, username, body):
    created.update(body)
    return 'uid-1'
kc.create_user = create
kc.put_user = lambda token, realm, uid, body: updated.update(body)

# ① 新账号 → 生成随机口令
assert kc.main(['sync-users', 'enterprise', '', ${JSON.stringify(file)}]) == 0
password = created['credentials'][0]['value']
assert len(password) >= 20, '随机口令长度不足'

# ② 已有账号且口令还在 → 不写 credentials，保留现有凭据
kc.user_by_username = lambda token, realm, username: {'id': 'uid-1'}
state['has_password'] = True
assert kc.main(['sync-users', 'enterprise', '', ${JSON.stringify(file)}]) == 0
assert 'credentials' not in updated, '已有口令的账号不应被改写凭据'

# ③ 已有账号但没有口令 → 补一次性口令
state['has_password'] = False
assert kc.main(['sync-users', 'enterprise', '', ${JSON.stringify(file)}]) == 0
assert 'credentials' in updated, '没有口令的账号应补发口令'
assert len(updated['credentials'][0]['value']) >= 20

# ④ realm 文件带占位符、Compose 里也有值，也不能覆盖用户后来改过的口令。
with open(${JSON.stringify(file)}, encoding='utf8') as fh:
    doc = json.load(fh)
doc['users'][0]['credentials'] = [{'type': 'password', 'value': '\${EAP_DEMO_PASSWORD}', 'temporary': False}]
with open(${JSON.stringify(file)}, 'w', encoding='utf8') as fh:
    json.dump(doc, fh)
updated.clear()
state['has_password'] = True
assert kc.main(['sync-users', 'enterprise', '', ${JSON.stringify(file)}]) == 0
assert 'credentials' not in updated, '已有口令不应被 realm 占位符的 Compose 值覆盖'

print(json.dumps({'generated': True, 'preserved': True, 'repaired': True, 'preservedWithPlaceholder': True}))
`;
    try {
      const result = spawnSync('python3', ['-c', script], {
        cwd: process.cwd(), encoding: 'utf8',
        env: { ...process.env, EAP_DEMO_PASSWORD: '' },
      });
      expect(result.stderr, result.stdout).toBe('');
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '{}'))
        .toEqual({ generated: true, preserved: true, repaired: true, preservedWithPlaceholder: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('realm 里的 ${VAR} 占位符必须解析成真值，不能把字面量当口令写进去', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eap-keycloak-sync-'));
    const file = join(dir, 'realm.json');
    writeFileSync(file, JSON.stringify({
      users: [{
        username: 'eap-demo', email: 'eap-demo@example.com', firstName: '演示', lastName: '用户',
        enabled: true, emailVerified: true, attributes: {},
        credentials: [{ type: 'password', value: '${EAP_DEMO_PASSWORD}', temporary: false }],
      }],
    }));
    const script = `
import importlib.util
import json
spec = importlib.util.spec_from_file_location('keycloak_admin', 'scripts/keycloak-admin.py')
kc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(kc)
kc.get_token = lambda: 'mock-token'
kc.ensure_profile_policy = lambda token, realm: True
kc.user_has_password = lambda token, realm, uid: True
created = {}
kc.user_by_username = lambda token, realm, username: None
kc.create_user = lambda token, realm, username, body: created.update(body) or 'uid-1'
updated = {}
kc.put_user = lambda token, realm, uid, body: updated.update(body)
assert kc.main(['sync-users', 'enterprise', '', ${JSON.stringify(file)}]) == 0
value = created['credentials'][0]['value']
assert value == '真实口令-abc', '占位符未解析：' + value
# 已有账号只有显式环境变量才允许覆盖，且必须传真实解析值。
kc.user_by_username = lambda token, realm, username: {'id': 'uid-1'}
assert kc.main(['sync-users', 'enterprise', '', ${JSON.stringify(file)}]) == 0
assert updated['credentials'][0]['value'] == '真实口令-abc'
print(json.dumps({'resolved': value, 'explicitOverride': True}))
`;
    try {
      const result = spawnSync('python3', ['-c', script], {
        cwd: process.cwd(), encoding: 'utf8',
        env: { ...process.env, EAP_DEMO_PASSWORD: '真实口令-abc' },
      });
      expect(result.stderr, result.stdout).toBe('');
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '{}')).toEqual({
        resolved: '真实口令-abc', explicitOverride: true,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
