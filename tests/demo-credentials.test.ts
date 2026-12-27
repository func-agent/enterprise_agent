import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  parseEnvFile,
  passwordVarName,
  requiredPassword,
  requiredPasswordFor,
} from '../scripts/demo-credentials.mjs';

/**
 * 演示账号口令读取契约。
 *
 * 仓库不再保存固定明文口令，口令统一从环境变量 / env 文件取；
 * 取不到必须**当场报错**，不能静默继续 —— 否则验收脚本会拿着空口令跑，
 * 报出一堆和真实原因无关的失败。
 */
describe('演示账号口令读取', () => {
  it('env 文件解析：忽略注释与空行，去掉引号与行尾注释', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eap-demo-cred-'));
    const file = join(dir, '.env');
    try {
      writeFileSync(file, [
        '# 这是整行注释',
        '',
        'EAP_ADMIN_PASSWORD=明文口令',
        'EAP_DEMO_PASSWORD="带引号的口令"',
        "EAP_OPS_PASSWORD='单引号口令'",
        'EAP_MANAGER_PASSWORD=口令 # 行尾注释',
        'NOT_A_KEY_VALUE_LINE',
      ].join('\n'), 'utf8');
      const parsed = parseEnvFile(file);
      expect(parsed.EAP_ADMIN_PASSWORD).toBe('明文口令');
      expect(parsed.EAP_DEMO_PASSWORD).toBe('带引号的口令');
      expect(parsed.EAP_OPS_PASSWORD).toBe('单引号口令');
      expect(parsed.EAP_MANAGER_PASSWORD).toBe('口令');
      expect(parsed.NOT_A_KEY_VALUE_LINE).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('口令变量名按账号推导，与 keycloak-admin.py 的口径一致', () => {
    expect(passwordVarName('eap-demo')).toBe('EAP_DEMO_PASSWORD');
    expect(passwordVarName('eap-admin')).toBe('EAP_ADMIN_PASSWORD');
    expect(passwordVarName('eap-manager')).toBe('EAP_MANAGER_PASSWORD');
    expect(passwordVarName('eap-ops')).toBe('EAP_OPS_PASSWORD');
  });

  it('进程环境变量优先，取不到时明确报错', () => {
    const name = 'EAP_TEST_ONLY_PASSWORD';
    delete process.env[name];
    expect(() => requiredPassword(name)).toThrow(name);
    process.env[name] = '来自环境';
    try {
      expect(requiredPassword(name)).toBe('来自环境');
      expect(requiredPasswordFor('eap-test-only')).toBe('来自环境');
    } finally {
      delete process.env[name];
    }
  });
  it('进程、Compose、根 env 严格按声明顺序取值，Shell 入口保持一致', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eap-demo-precedence-'));
    const scripts = join(dir, 'scripts');
    const compose = join(dir, 'deploy/compose');
    mkdirSync(scripts, { recursive: true });
    mkdirSync(compose, { recursive: true });
    const moduleFile = join(scripts, 'demo-credentials.mjs');
    const shellFile = join(scripts, 'demo-credentials.sh');
    copyFileSync('scripts/demo-credentials.mjs', moduleFile);
    copyFileSync('scripts/demo-credentials.sh', shellFile);
    writeFileSync(join(compose, '.env'), [
      'EAP_DEMO_PASSWORD=compose-demo',
      'EAP_OPS_PASSWORD=compose-ops',
      'EAP_MANAGER_PASSWORD=',
    ].join('\n'));
    writeFileSync(join(dir, '.env'), [
      'EAP_DEMO_PASSWORD=root-demo',
      'EAP_OPS_PASSWORD=root-ops',
      'EAP_MANAGER_PASSWORD=root-manager',
    ].join('\n'));
    const names = ['EAP_DEMO_PASSWORD', 'EAP_OPS_PASSWORD', 'EAP_MANAGER_PASSWORD'];
    const previous = new Map(names.map((name) => [name, process.env[name]]));
    try {
      process.env.EAP_DEMO_PASSWORD = 'process-demo';
      delete process.env.EAP_OPS_PASSWORD;
      delete process.env.EAP_MANAGER_PASSWORD;
      const credentials = await import(pathToFileURL(moduleFile).href);
      expect(credentials.requiredPasswordFor('eap-demo')).toBe('process-demo');
      expect(credentials.requiredPasswordFor('eap-ops')).toBe('compose-ops');
      expect(credentials.requiredPasswordFor('eap-manager')).toBe('root-manager');

      const shell = spawnSync('bash', ['-c', 'source "$1"; demo_password_for eap-ops', 'bash', shellFile], {
        encoding: 'utf8',
        env: { ...process.env, EAP_OPS_PASSWORD: '' },
      });
      expect(shell.status).toBe(0);
      expect(shell.stderr).toBe('');
      expect(shell.stdout).toBe('compose-ops');
    } finally {
      for (const name of names) {
        const value = previous.get(name);
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('旧变量 KC_PWD 的归属主账号全局统一：KC_USER 指定，未指定统一 eap-admin', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eap-legacy-kc-pwd-'));
    const scripts = join(dir, 'scripts');
    const compose = join(dir, 'deploy/compose');
    mkdirSync(scripts, { recursive: true });
    mkdirSync(compose, { recursive: true });
    const moduleFile = join(scripts, 'demo-credentials.mjs');
    const shellFile = join(scripts, 'demo-credentials.sh');
    copyFileSync('scripts/demo-credentials.mjs', moduleFile);
    copyFileSync('scripts/demo-credentials.sh', shellFile);
    writeFileSync(join(compose, '.env'), [
      'KC_PWD=legacy-global',
      'KC_PWD_EAP_DEMO=kc-demo',
    ].join('\n'));
    const names = [
      'KC_PWD', 'KC_PWD_EAP_DEMO', 'KC_PWD_EAP_ADMIN', 'KC_USER',
      'EAP_DEMO_PASSWORD', 'EAP_ADMIN_PASSWORD', 'EAP_OPS_PASSWORD',
    ];
    const previous = new Map(names.map((name) => [name, process.env[name]]));
    try {
      for (const name of names) delete process.env[name];
      const credentials = await import(pathToFileURL(moduleFile).href);

      // 未指定 KC_USER：归属主账号统一为 eap-admin
      expect(credentials.legacyPrimaryAccount()).toBe('eap-admin');
      expect(credentials.requiredPasswordFor('eap-admin')).toBe('legacy-global');
      // 非归属主账号不认领旧变量，改用账号级变量（同一来源内账号级覆盖优先）
      expect(credentials.requiredPasswordFor('eap-demo')).toBe('kc-demo');
      // 取不到时给出迁移提示，指明旧变量归属哪个账号
      expect(() => credentials.requiredPasswordFor('eap-ops')).toThrow(/KC_PWD 按主账号 eap-admin 解释/);

      // 指定 KC_USER：归属主账号随之切换，旧变量跟着走
      process.env.KC_USER = 'eap-ops';
      expect(credentials.legacyPrimaryAccount()).toBe('eap-ops');
      expect(credentials.requiredPasswordFor('eap-ops')).toBe('legacy-global');
      expect(() => credentials.requiredPasswordFor('eap-admin')).toThrow(/KC_PWD 按主账号 eap-ops 解释/);

      // 显式指定归属主账号是允许的例外路径
      delete process.env.KC_USER;
      expect(() => credentials.requiredPasswordFor('eap-admin', 'eap-demo')).toThrow(/KC_PWD/);

      // Shell 入口与 JS 同一口径
      const shell = spawnSync(
        'bash',
        ['-c', 'source "$1"; demo_password_for eap-admin', 'bash', shellFile],
        { encoding: 'utf8' },
      );
      expect(shell.status).toBe(0);
      expect(shell.stdout).toBe('legacy-global');
    } finally {
      for (const name of names) {
        const value = previous.get(name);
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('RAGFlow 账号口令回落', () => {
  it('sso 账号可以直接用 Keycloak 账号的口令变量，不必设两遍', () => {
    const script = `
import importlib.util
import json
spec = importlib.util.spec_from_file_location('cfg', 'scripts/config-ragflow-models.py')
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
acct = {'email': 'eap-admin@example.com', 'kind': 'sso', 'kc_user': 'eap-admin', 'slug': 'EAP_ADMIN', 'pwd': ''}
# 只有 EAP_ADMIN_PASSWORD 一份值：sso 账号应当能直接用它
mod.setting = lambda name: 'Keycloak口令' if name == 'EAP_ADMIN_PASSWORD' else ''
value = mod.pwd_for(acct)
assert value == 'Keycloak口令', value
# 非 sso 账号没有 kc_user，不能回落
local = {'email': 'eap-admin@eap.local', 'kind': 'local', 'slug': 'EAP_ADMIN_LOCAL', 'pwd': ''}
try:
    mod.pwd_for(local)
    raise AssertionError('本地账号不应回落')
except RuntimeError as err:
    assert 'RAGFLOW_PWD_EAP_ADMIN_LOCAL' in str(err), str(err)
print(json.dumps({'sso': value}))
`;
    const result = spawnSync('python3', ['-c', script], { cwd: process.cwd(), encoding: 'utf8' });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '{}').sso).toBe('Keycloak口令');
  });

  it('真实 RAGFlow 配置读取 Compose 优先、根 env 兜底，并能按自定义用户名解析', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eap-ragflow-env-'));
    const scripts = join(dir, 'scripts');
    const compose = join(dir, 'deploy/compose');
    mkdirSync(scripts, { recursive: true });
    mkdirSync(compose, { recursive: true });
    copyFileSync('scripts/ragflow-sso.py', join(scripts, 'ragflow-sso.py'));
    copyFileSync('scripts/config-ragflow-models.py', join(scripts, 'config-ragflow-models.py'));
    writeFileSync(join(compose, '.env'), 'EAP_DEMO_PASSWORD=compose-ragflow\nEAP_MANAGER_PASSWORD=\n');
    writeFileSync(join(dir, '.env'), 'EAP_DEMO_PASSWORD=root-ragflow\nEAP_MANAGER_PASSWORD=root-manager\n');
    const script = `
import importlib.util
import json
spec = importlib.util.spec_from_file_location('cfg', ${JSON.stringify(join(scripts, 'config-ragflow-models.py'))})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
demo = next(acct for acct in mod.ACCOUNTS if acct['kc_user'] == 'eap-demo')
manager = next(acct for acct in mod.ACCOUNTS if acct['kc_user'] == 'eap-manager')
sso = mod.load_sso_module()
captured = {}
def login(args):
    captured['user'] = args.user
    captured['password'] = args.password
    return 0
sso.cmd_login = login
assert sso.main(['login', '--user', 'eap-manager']) == 0
assert captured == {'user': 'eap-manager', 'password': 'root-manager'}
print(json.dumps({'demo': mod.pwd_for(demo), 'manager': mod.pwd_for(manager), 'custom': captured}))
`;
    try {
      const result = spawnSync('python3', ['-c', script], {
        encoding: 'utf8',
        env: {
          ...process.env,
          EAP_DEMO_PASSWORD: '', EAP_MANAGER_PASSWORD: '',
          RAGFLOW_PWD_EAP_DEMO: '', RAGFLOW_PWD_EAP_MANAGER: '',
          KC_ADMIN_USER: '', KC_ADMIN_PWD: '', KC_PWD: '',
        },
      });
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '{}')).toEqual({
        demo: 'compose-ragflow', manager: 'root-manager',
        custom: { user: 'eap-manager', password: 'root-manager' },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Python 侧归属主账号与 JS 同口径：KC_USER 指定，未指定统一 eap-admin', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eap-kc-owner-'));
    const scripts = join(dir, 'scripts');
    const compose = join(dir, 'deploy/compose');
    mkdirSync(scripts, { recursive: true });
    mkdirSync(compose, { recursive: true });
    copyFileSync('scripts/ragflow-sso.py', join(scripts, 'ragflow-sso.py'));
    writeFileSync(join(compose, '.env'), 'KC_PWD=legacy-global\nKC_PWD_EAP_DEMO=kc-demo\n');
    const script = `
import importlib.util
import json
spec = importlib.util.spec_from_file_location('sso', ${JSON.stringify(join(scripts, 'ragflow-sso.py'))})
sso = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sso)
out = {
  'owner_default': sso.legacy_primary_account(),
  'owner_with_kc_user': None,
  'admin_pwd': sso.password_for('eap-admin'),
  'demo_pwd': sso.password_for('eap-demo'),
  'ops_pwd': sso.password_for('eap-ops'),
  'hint': sso.legacy_migration_hint('eap-ops'),
}
import os
os.environ['KC_USER'] = 'eap-ops'
out['owner_with_kc_user'] = sso.legacy_primary_account()
out['ops_pwd_after_kc_user'] = sso.password_for('eap-ops')
print(json.dumps(out, ensure_ascii=False))
`;
    try {
      const result = spawnSync('python3', ['-c', script], {
        encoding: 'utf8',
        env: {
          ...process.env,
          KC_USER: '', KC_PWD: '', KC_PWD_EAP_DEMO: '',
          EAP_ADMIN_PASSWORD: '', EAP_DEMO_PASSWORD: '', EAP_OPS_PASSWORD: '',
          KC_ADMIN_USER: '', KC_ADMIN_PWD: '',
        },
      });
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      const out = JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '{}');
      // 未指定 KC_USER：归属主账号统一 eap-admin
      expect(out.owner_default).toBe('eap-admin');
      expect(out.admin_pwd).toBe('legacy-global');
      // 非归属主账号不认领旧变量，改用账号级变量
      expect(out.demo_pwd).toBe('kc-demo');
      expect(out.ops_pwd).toBe('');
      expect(out.hint).toContain('KC_PWD 按主账号 eap-admin 解释');
      // 指定 KC_USER 后归属主账号随之切换
      expect(out.owner_with_kc_user).toBe('eap-ops');
      expect(out.ops_pwd_after_kc_user).toBe('legacy-global');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('判据自检（G-7）', () => {
  it('缺失口令或未知账号必须报错，不会静默回落到其它账号的口令', () => {
    const name = 'EAP_G7_SELFCHECK_PASSWORD';
    delete process.env[name];
    expect(passwordVarName('eap-g7-selfcheck')).toBe(name);
    expect(() => requiredPassword(name)).toThrow(name);
    expect(() => requiredPasswordFor('eap-g7-selfcheck')).toThrow(name);
    process.env[name] = 'self-only';
    try {
      expect(requiredPasswordFor('eap-g7-selfcheck')).toBe('self-only');
      // 另一个没有配置的账号不得借用上述口令
      expect(() => requiredPasswordFor('eap-g7-unknown')).toThrow('EAP_G7_UNKNOWN_PASSWORD');
    } finally {
      delete process.env[name];
    }
  });
});
