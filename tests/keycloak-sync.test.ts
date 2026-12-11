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
kc.ensure_profile_policy = lambda token, realm, realm_file=None: True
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
kc.ensure_profile_policy = lambda token, realm, realm_file=None: True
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


describe('Keycloak 授权属性与角色边界', () => {
  it('部署脚本锁定授权属性且保留既有用户档案配置，重复执行幂等', () => {
    const script = `
import copy
import importlib.util
import json
spec = importlib.util.spec_from_file_location('keycloak_admin', 'scripts/keycloak-admin.py')
kc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(kc)
profile = {
    'attributes': [{'name': 'email', 'permissions': {'view': ['user', 'admin'], 'edit': ['user', 'admin']}}],
    'groups': [{'name': 'profile'}],
    'unmanagedAttributePolicy': 'ENABLED',
}
def request(method, path, token, body=None, query=None):
    if method == 'GET':
        return 200, copy.deepcopy(profile), {}
    assert method == 'PUT' and path.endswith('/users/profile')
    profile.clear()
    profile.update(copy.deepcopy(body))
    return 204, '', {}
kc._request = request
assert kc.ensure_profile_policy('token', 'enterprise') is True
assert profile['unmanagedAttributePolicy'] == 'ADMIN_EDIT'
assert profile['groups'] == [{'name': 'profile'}]
attributes = {item['name']: item for item in profile['attributes']}
assert 'email' in attributes
for name in ('role', 'tenant_id', 'dept_id', 'dept_ids', 'sensitivity'):
    assert attributes[name]['permissions'] == {'view': ['admin'], 'edit': ['admin']}
assert kc.ensure_profile_policy('token', 'enterprise') is False
print(json.dumps({'managed': True, 'preserved': True, 'idempotent': True}))
`;
    const result = spawnSync('python3', ['-c', script], { cwd: process.cwd(), encoding: 'utf8' });
    expect(result.stderr, result.stdout).toBe('');
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '{}')).toEqual({
      managed: true, preserved: true, idempotent: true,
    });
  });

  it('角色同步写入 realm role、移除旧平台角色且保留 Keycloak 内置角色', () => {
    const script = `
import importlib.util
import json
spec = importlib.util.spec_from_file_location('keycloak_admin', 'scripts/keycloak-admin.py')
kc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(kc)
assigned = [
    {'id': 'employee-id', 'name': 'employee'},
    {'id': 'offline-id', 'name': 'offline_access'},
]
writes = []
def request(method, path, token, body=None, query=None):
    if path.endswith('/role-mappings/realm'):
        if method == 'GET':
            return 200, list(assigned), {}
        if method == 'POST':
            assigned.extend(body)
        if method == 'DELETE':
            removed = {item['id'] for item in body}
            assigned[:] = [item for item in assigned if item['id'] not in removed]
        writes.append(method)
        return 204, '', {}
    if method == 'GET' and path.endswith('/roles/manager'):
        return 200, {'id': 'manager-id', 'name': 'manager'}, {}
    raise AssertionError((method, path))
kc._request = request
kc.sync_platform_realm_role('token', 'enterprise', 'user-1', 'manager')
assert {item['name'] for item in assigned} == {'manager', 'offline_access'}
assert writes == ['POST', 'DELETE']
kc.sync_platform_realm_role('token', 'enterprise', 'user-1', 'manager')
assert writes == ['POST', 'DELETE']
print(json.dumps({'authoritative': True, 'preservedBuiltin': True, 'idempotent': True}))
`;
    const result = spawnSync('python3', ['-c', script], { cwd: process.cwd(), encoding: 'utf8' });
    expect(result.stderr, result.stdout).toBe('');
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '{}')).toEqual({
      authoritative: true, preservedBuiltin: true, idempotent: true,
    });
  });

  it('升级自检 check-roles：列出「有 role 属性但没有平台 realm role」的存量用户', () => {
    // 自检发现的是「正式角色映射缺失」；当前仍兼容 role 属性，不会直接降级。
    // 种子用户用 sync-users，外部用户需走平台用户管理或 set-attrs 同步。
    const script = `
import importlib.util
import json
spec = importlib.util.spec_from_file_location('keycloak_admin', 'scripts/keycloak-admin.py')
kc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(kc)
users = [
    {'id': 'u-1', 'username': 'attr-only', 'attributes': {'role': ['manager']}},
    {'id': 'u-2', 'username': 'attr-and-realm', 'attributes': {'role': ['employee']}},
    {'id': 'u-3', 'username': 'no-role-attr', 'attributes': {}},
    {'id': 'u-4', 'username': 'service-account-x', 'attributes': {'role': ['employee']}},
]
# 每个平台角色下的成员（= 角色目录分页扫描的结果）
role_members = {'employee': ['u-2'], 'manager': [], 'admin': [], 'platform-admin': []}
def request(method, path, token, body=None, query=None):
    assert method == 'GET', (method, path)
    # 角色目录：GET /roles/{role}/users（**必须先判** —— 它也以 /users 结尾）
    for role in ('platform-admin', 'admin', 'manager', 'employee'):
        if f'/roles/{role}/users' in path:
            ids = role_members.get(role, [])
            first = int((query or {}).get('first', 0))
            max_ = int((query or {}).get('max', 200))
            items = [{'id': uid, 'username': uid} for uid in ids[first:first + max_]]
            return 200, items, {}
    if path.endswith('/users'):
        return 200, list(users), {}
    raise AssertionError((method, path))
kc._request = request
# 有问题 ⇒ 退出码 1（当部署门禁用）
assert kc.check_roles('token', 'enterprise') == 1
# 全部都分配了 realm role ⇒ 退出码 0
role_members['manager'] = ['u-1']
assert kc.check_roles('token', 'enterprise') == 0
print(json.dumps({'flagged': 1, 'clean': 0}))
`;
    const result = spawnSync('python3', ['-c', script], { cwd: process.cwd(), encoding: 'utf8' });
    expect(result.stderr, result.stdout).toBe('');
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '{}')).toEqual({
      flagged: 1, clean: 0,
    });
  });

  it('多值属性 dept_ids 可用逗号分隔或重复给键（realm 已上线该 claim 映射）', () => {
    const script = `
import importlib.util
import json
spec = importlib.util.spec_from_file_location('keycloak_admin', 'scripts/keycloak-admin.py')
kc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(kc)
assert kc.parse_attrs(['dept_ids=dept-east,dept-west']) == {'dept_ids': ['dept-east', 'dept-west']}
assert kc.parse_attrs(['dept_ids=a', 'dept_ids=b']) == {'dept_ids': ['a', 'b']}
assert kc.parse_attrs(['dept_id=dept-east']) == {'dept_id': ['dept-east']}
try:
    kc.parse_attrs(['dept_id=a', 'dept_id=b'])
    raise AssertionError('单值属性重复给键必须报错')
except Exception as exc:
    assert '单值属性' in str(exc), str(exc)
print(json.dumps({'multi': True}))
`;
    const result = spawnSync('python3', ['-c', script], { cwd: process.cwd(), encoding: 'utf8' });
    expect(result.stderr, result.stdout).toBe('');
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '{}')).toEqual({ multi: true });
  });
});
