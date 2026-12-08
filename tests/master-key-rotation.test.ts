/**
 * **凭证主密钥轮换的契约测试**（Batch 2 / C3）。
 *
 * 要证明的五件事：
 *
 * 1. **启动期校验只判断、不修改** —— 合格的密钥一个字节都不改；
 *    不合格的给出**原因类别**（不是密钥、也不是密钥的长度或前缀）。
 * 2. **密钥文件必须权限受限**（0600），且**不做任何规范化** ——
 *    文件末尾多一个换行会被拒绝，而不是被悄悄 trim 掉。
 * 3. **v1 / v2 双读** —— 换密钥期间存量密文照样解得开；
 *    v2 的 kid 不在环里 → **fail closed**（不盲试）。
 * 4. **轮换的三态判定**：旧钥能解 → 换新锁；新钥能解 → 已迁过（幂等）；
 *    两边都解不开 → **不猜、不写、逐行报告**。
 * 5. **不可解的行绝不覆盖** —— 人为把某行改坏后重跑轮换，那一行必须**原样保留**。
 *
 * 判据自检：**正反成对** —— 每条判据既断言「该通过时通过」，
 * 也断言「该拒绝时拒绝」。
 */
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import {
  buildKeyring,
  ciphertextKeyId,
  ciphertextVersion,
  decryptSecret,
  decryptSecretWithRing,
  deriveKey,
  deriveKeyId,
  encryptSecret,
  encryptSecretWithRing,
  PgMetadataStore,
  readMasterKeyFile,
  renderRotationReport,
  rotateProviderCredentials,
  SqliteMetadataStore,
  validateCredentialPlaintext,
  validateMasterKey,
  type MetadataStore,
  type ProviderCredential,
} from '../packages/platform-core/src/index.js';
import { parseArgs } from '../scripts/rotate-master-key.js';

const OLD_KEY = 'old-master-key-0123456789abcdefghij';
const NEW_KEY = 'new-master-key-9876543210abcdefghij';

/**
 * 构造**旧格式** v1 密文 —— 与轮换前的实现逐字节一致。
 *
 * 必须自己构造而不是复用 `encryptSecret`：后者现在产出 v2，
 * 用它构造的样本根本测不到「存量 v1 密文还能不能读」。
 */
function encryptV1(plain: string, masterKey: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', deriveKey(masterKey), iv);
  const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), ciphertext.toString('base64')].join(':');
}

function credential(provider: string, secretCipher: string): ProviderCredential {
  return {
    provider,
    secretCipher,
    source: 'console',
    updatedAt: '2026-12-08T00:00:00.000Z',
    updatedBy: 'tester',
  };
}

// ── 1. 启动期校验 ───────────────────────────────────────────

describe('主密钥形态校验', () => {
  it('合法密钥通过', () => {
    expect(validateMasterKey(OLD_KEY).ok).toBe(true);
  });

  it('没配 → missing', () => {
    expect(validateMasterKey('').problem).toBe('missing');
    expect(validateMasterKey(undefined).problem).toBe('missing');
  });

  it('长度不足 → too_short', () => {
    expect(validateMasterKey('short').problem).toBe('too_short');
  });

  it('首尾空白 → leading_or_trailing_whitespace', () => {
    expect(validateMasterKey(` ${OLD_KEY}`).problem).toBe('leading_or_trailing_whitespace');
    expect(validateMasterKey(`${OLD_KEY} `).problem).toBe('leading_or_trailing_whitespace');
    expect(validateMasterKey(`${OLD_KEY}\n`).problem).toBe('leading_or_trailing_whitespace');
  });

  it('含控制字符 → invisible_characters', () => {
    expect(validateMasterKey(`${OLD_KEY}\u0007`).problem).toBe('invisible_characters');
  });

  it('含零宽字符 → invisible_characters（复制粘贴最常带进来的）', () => {
    expect(validateMasterKey(`${OLD_KEY}\u200b`).problem).toBe('invisible_characters');
  });

  it('含 BOM → invisible_characters', () => {
    expect(validateMasterKey(`\ufeff${OLD_KEY}`).problem).toBe('invisible_characters');
  });

  it('含不换行空格 → non_ascii_space', () => {
    expect(validateMasterKey(`${OLD_KEY}\u00a0`).problem).toBe('non_ascii_space');
  });

  it('内部普通空格不算不可见（它是可见的）', () => {
    const withSpace = 'master key with spaces 0123456789abc';
    expect(validateMasterKey(withSpace).ok).toBe(true);
  });

  it('校验不修改密钥 —— 一个字节都不改', () => {
    // 这条是「不许 trim」的根判据：改了派生出的密钥就变了，
    // 存量 v1 密文会全部报废。
    const raw = ` ${OLD_KEY} `;
    const validation = validateMasterKey(raw);
    expect(validation.ok).toBe(false);
    // 校验只返回结论，密钥原样留在调用方手里 —— 这里验证「没有被规范化」的语义：
    // 同样的输入交给派生函数，派生结果必须与原始字符串一致。
    expect(deriveKey(raw).equals(deriveKey(raw))).toBe(true);
    expect(deriveKey(raw).equals(deriveKey(raw.trim()))).toBe(false);
  });

  it('失败时不泄露密钥、长度或前缀', () => {
    const validation = validateMasterKey('abc');
    expect(validation.message).not.toContain('abc');
    expect(validation.problem).toBe('too_short');
  });
});

// ── 2. 密钥文件 ─────────────────────────────────────────────

describe('主密钥文件', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eap-masterkey-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('0600 的文件可以读', () => {
    const path = join(dir, 'key');
    writeFileSync(path, OLD_KEY, { mode: 0o600 });
    chmodSync(path, 0o600);
    const result = readMasterKeyFile(path);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.key).toBe(OLD_KEY);
  });

  it('权限过宽 → file_permissions_too_open', () => {
    const path = join(dir, 'key');
    writeFileSync(path, OLD_KEY, { mode: 0o644 });
    chmodSync(path, 0o644);
    const result = readMasterKeyFile(path);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problem).toBe('file_permissions_too_open');
  });

  it('文件不存在 → file_unreadable', () => {
    const result = readMasterKeyFile(join(dir, 'missing'));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problem).toBe('file_unreadable');
  });

  it('文件末尾多一个换行 → 拒绝（不 trim）', () => {
    // 这是「不能直接 trim 后继续」的落地：文件末尾的换行会让派生出的密钥变化，
    // 存量密文报废 —— 所以必须报错让人改文件，而不是悄悄 trim。
    const path = join(dir, 'key');
    writeFileSync(path, `${OLD_KEY}\n`, { mode: 0o600 });
    chmodSync(path, 0o600);
    const result = readMasterKeyFile(path);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problem).toBe('leading_or_trailing_whitespace');
  });
});

// ── 3. key id 与双读 ────────────────────────────────────────

describe('key id 与 v1/v2 双读', () => {
  it('同一把密钥永远得到同一个 kid', () => {
    expect(deriveKeyId(OLD_KEY)).toBe(deriveKeyId(OLD_KEY));
  });

  it('不同密钥得到不同 kid', () => {
    expect(deriveKeyId(OLD_KEY)).not.toBe(deriveKeyId(NEW_KEY));
  });

  it('kid 不是密钥本身（密文里明文出现 kid 不等于泄露）', () => {
    const kid = deriveKeyId(OLD_KEY);
    expect(kid).not.toBe(OLD_KEY);
    expect(kid.length).toBe(16);
  });

  it('新写入产出 v2 且带 kid', () => {
    const cipher = encryptSecret('sk-test-abcdefghijklmnop', NEW_KEY);
    expect(ciphertextVersion(cipher)).toBe('v2');
    expect(ciphertextKeyId(cipher)).toBe(deriveKeyId(NEW_KEY));
  });

  it('v1 密文在「当前=新钥 + 历史=旧钥」的环里照样能解', () => {
    const legacy = encryptV1('sk-legacy-abcdefghijklmnop', OLD_KEY);
    expect(ciphertextVersion(legacy)).toBe('v1');
    const ring = buildKeyring(NEW_KEY, [OLD_KEY]);
    expect(decryptSecretWithRing(legacy, ring)).toBe('sk-legacy-abcdefghijklmnop');
  });

  it('v1 密文只有旧钥、环里没有 → 解不开', () => {
    const legacy = encryptV1('sk-legacy-abcdefghijklmnop', OLD_KEY);
    const ring = buildKeyring(NEW_KEY);
    expect(decryptSecretWithRing(legacy, ring)).toBeUndefined();
  });

  it('v2 的 kid 不在环里 → fail closed（不盲试）', () => {
    const cipher = encryptSecretWithRing('sk-test-abcdefghijklmnop', buildKeyring(OLD_KEY));
    const ring = buildKeyring(NEW_KEY);
    expect(decryptSecretWithRing(cipher, ring)).toBeUndefined();
  });

  it('v2 的 kid 被篡改成未知值 → 仍然 fail closed（环里明明有能解的钥匙）', () => {
    // ⚠ 这条是「按 kid 直选」与「盲试」两种实现的**判别式**。
    //
    // kid 段**不参与 GCM 认证** —— GCM 的认证标签只覆盖 iv 之后的密文。
    // 所以「把 kid 段改成未知值」会造出一个「环里有能解它的钥匙、
    // 但按 kid 找不到」的密文：
    //   · fail closed（按 kid 直选）→ 解不开（正确）；
    //   · 盲试 → 逐把试 → 试出来了（错误，等于把 kid 机制架空）。
    //
    // 上面那条「kid 不在环里」的用例**区分不了**这两种实现
    // （盲试同样解不开），所以必须有这条才守得住。
    const cipher = encryptSecretWithRing('sk-test-abcdefghijklmnop', buildKeyring(OLD_KEY));
    const parts = cipher.split(':');
    const tampered = [parts[0], 'deadbeefdeadbeef', parts[2], parts[3], parts[4]].join(':');
    const ring = buildKeyring(OLD_KEY); // 环里有 OLD_KEY —— 盲试能解出来
    expect(decryptSecretWithRing(tampered, ring)).toBeUndefined();
  });

  it('单密钥用法仍能解开自己写的密文', () => {
    const cipher = encryptSecret('sk-test-abcdefghijklmnop', OLD_KEY);
    expect(decryptSecret(cipher, OLD_KEY)).toBe('sk-test-abcdefghijklmnop');
  });
});

// ── 4. 明文有效性 ──────────────────────────────────────────

describe('明文有效性校验', () => {
  it('像样的凭证通过', () => {
    expect(validateCredentialPlaintext('sk-test-abcdefghijklmnop').ok).toBe(true);
  });

  it('空明文不通过', () => {
    expect(validateCredentialPlaintext('').ok).toBe(false);
  });

  it('过短不通过', () => {
    expect(validateCredentialPlaintext('abc').ok).toBe(false);
  });

  it('含控制字符不通过', () => {
    expect(validateCredentialPlaintext('sk-abc\u0007defghijklm').ok).toBe(false);
  });

  it('过长不通过', () => {
    expect(validateCredentialPlaintext('x'.repeat(5000)).ok).toBe(false);
  });
});

// ── 5. 轮换三态（存储契约，两端同构）─────────────────────────

interface Backend {
  name: string;
  available: boolean;
  prepare?: () => Promise<void>;
  create: () => Promise<MetadataStore>;
  cleanup?: () => Promise<void>;
}

function withDatabase(url: string, db: string): string {
  return url.replace(/\/[^/]*$/, `/${db}`);
}

/** 轮换契约用**独立数据库**（vitest 并行跑文件，共用同一个库会互相 DROP 表）。 */
const ROTATION_DB = 'eap_rotation_test';

const backends: Backend[] = [
  {
    name: 'SQLite',
    available: true,
    create: async () => {
      const dir = mkdtempSync(join(tmpdir(), 'eap-rotation-'));
      const store = new SqliteMetadataStore(join(dir, 'platform.db'));
      await store.init();
      return store;
    },
    cleanup: async () => {
      for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    },
  },
  {
    name: 'PostgreSQL',
    available: Boolean(process.env.WORKFLOW_TEST_POSTGRES_URL),
    prepare: async () => {
      const url = process.env.WORKFLOW_TEST_POSTGRES_URL!;
      const admin = new Client({ connectionString: withDatabase(url, 'postgres') });
      await admin.connect();
      try {
        await admin.query('DROP DATABASE IF EXISTS ' + ROTATION_DB);
        await admin.query('CREATE DATABASE ' + ROTATION_DB);
      } finally {
        await admin.end();
      }
    },
    create: async () => {
      const url = withDatabase(process.env.WORKFLOW_TEST_POSTGRES_URL!, ROTATION_DB);
      const store = new PgMetadataStore(url);
      await store.init();
      const cleaner = new Client({ connectionString: url });
      await cleaner.connect();
      try {
        await cleaner.query('TRUNCATE provider_credentials');
      } finally {
        await cleaner.end();
      }
      return store;
    },
    cleanup: async () => {
      const url = process.env.WORKFLOW_TEST_POSTGRES_URL!;
      const admin = new Client({ connectionString: withDatabase(url, 'postgres') });
      await admin.connect();
      try {
        await admin.query(
          'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1',
          [ROTATION_DB],
        );
        await admin.query('DROP DATABASE IF EXISTS ' + ROTATION_DB);
      } finally {
        await admin.end();
      }
    },
  },
];

const tempDirs: string[] = [];

describe('主密钥轮换（三态判定）', () => {
  for (const backend of backends) {
    // ⚠ 不能把 `it` 包进箭头函数再调用 —— vitest 里那样注册不到用例。
    const suite = backend.available ? describe : describe.skip;
    suite(`${backend.name} 轮换契约`, () => {
      let store: MetadataStore;

      beforeAll(async () => {
        // 独立库必须先建出来 —— 否则第一次 create() 就会在 connect 阶段炸。
        await backend.prepare?.();
      });

      beforeEach(async () => {
        if (!backend.available) return;
        store = await backend.create();
      });

      afterEach(async () => {
        if (!backend.available) return;
        await store.close();
      });

      afterAll(async () => {
        if (!backend.available) return;
        await backend.cleanup?.();
      });

      it('旧钥能解 → 换新锁', async () => {
        await store.upsertProviderCredential(credential('minimax', encryptV1('sk-legacy-abcdefghijklmnop', OLD_KEY)));
        const report = await rotateProviderCredentials({
          store,
          fromRing: buildKeyring(OLD_KEY),
          toRing: buildKeyring(NEW_KEY),
        });
        expect(report.migrated).toBe(1);
        expect(report.failed).toBe(0);
        const row = await store.getProviderCredential('minimax');
        expect(ciphertextVersion(row!.secretCipher)).toBe('v2');
        expect(decryptSecret(row!.secretCipher, NEW_KEY)).toBe('sk-legacy-abcdefghijklmnop');
      });

      it('新钥能解 → 已迁过，跳过（幂等）', async () => {
        await store.upsertProviderCredential(credential('minimax', encryptSecret('sk-new-abcdefghijklmnop', NEW_KEY)));
        const report = await rotateProviderCredentials({
          store,
          fromRing: buildKeyring(OLD_KEY),
          toRing: buildKeyring(NEW_KEY),
        });
        expect(report.alreadyMigrated).toBe(1);
        expect(report.migrated).toBe(0);
        expect(report.failed).toBe(0);
      });

      it('两边都解不开 → 不猜、不写、逐行报告', async () => {
        const broken = 'v1:AAAAAAAAAAAAAAAAAAAAAA==:AAAAAAAAAAAAAAAAAAAAAA==:AAAA';
        await store.upsertProviderCredential(credential('minimax', broken));
        const report = await rotateProviderCredentials({
          store,
          fromRing: buildKeyring(OLD_KEY),
          toRing: buildKeyring(NEW_KEY),
        });
        expect(report.failed).toBe(1);
        expect(report.results[0]!.outcome).toBe('undecryptable');
        // **绝不覆盖** —— 那一行必须原样保留
        const row = await store.getProviderCredential('minimax');
        expect(row!.secretCipher).toBe(broken);
      });

      it('明文不合格 → 不写回去', async () => {
        await store.upsertProviderCredential(credential('minimax', encryptV1('ab', OLD_KEY)));
        const report = await rotateProviderCredentials({
          store,
          fromRing: buildKeyring(OLD_KEY),
          toRing: buildKeyring(NEW_KEY),
        });
        expect(report.failed).toBe(1);
        expect(report.results[0]!.outcome).toBe('invalid_plaintext');
        const row = await store.getProviderCredential('minimax');
        // 仍然能用旧钥解开 —— 说明没有被改成解不开的东西
        expect(decryptSecret(row!.secretCipher, OLD_KEY)).toBe('ab');
      });

      it('轮换后全量回读都能用新密钥解开', async () => {
        await store.upsertProviderCredential(credential('minimax', encryptV1('sk-a-abcdefghijklmnop', OLD_KEY)));
        await store.upsertProviderCredential(credential('openai', encryptV1('sk-b-abcdefghijklmnop', OLD_KEY)));
        await rotateProviderCredentials({
          store,
          fromRing: buildKeyring(OLD_KEY),
          toRing: buildKeyring(NEW_KEY),
        });
        const rows = await store.listProviderCredentials();
        expect(rows).toHaveLength(2);
        for (const row of rows) {
          expect(decryptSecret(row.secretCipher, NEW_KEY)).toBeTruthy();
          expect(ciphertextVersion(row.secretCipher)).toBe('v2');
        }
      });

      it('试运行不写库', async () => {
        const before = encryptV1('sk-a-abcdefghijklmnop', OLD_KEY);
        await store.upsertProviderCredential(credential('minimax', before));
        const report = await rotateProviderCredentials({
          store,
          fromRing: buildKeyring(OLD_KEY),
          toRing: buildKeyring(NEW_KEY),
          dryRun: true,
        });
        expect(report.migrated).toBe(1);
        const row = await store.getProviderCredential('minimax');
        expect(row!.secretCipher).toBe(before);
      });

      it('轮换不改写凭证的来源与更新人（只换编码）', async () => {
        await store.upsertProviderCredential(credential('minimax', encryptV1('sk-a-abcdefghijklmnop', OLD_KEY)));
        await rotateProviderCredentials({
          store,
          fromRing: buildKeyring(OLD_KEY),
          toRing: buildKeyring(NEW_KEY),
        });
        const row = await store.getProviderCredential('minimax');
        expect(row!.source).toBe('console');
        expect(row!.updatedBy).toBe('tester');
        expect(row!.updatedAt).toBe('2026-12-08T00:00:00.000Z');
      });
    });
  }
});

// ── 6. 命令行参数 ───────────────────────────────────────────

describe('轮换命令的参数纪律', () => {
  it('接受 --to-file / --from-file / --dry-run', () => {
    const args = parseArgs(['--to-file', '/tmp/new.key', '--from-file', '/tmp/old.key', '--dry-run']);
    expect(args.toFiles).toEqual(['/tmp/new.key']);
    expect(args.fromFiles).toEqual(['/tmp/old.key']);
    expect(args.dryRun).toBe(true);
  });

  it('拒绝明文密钥参数 --to', () => {
    expect(() => parseArgs(['--to', 'plain-secret'])).toThrow(/拒绝 --to/);
  });

  it('拒绝明文密钥参数 --from', () => {
    expect(() => parseArgs(['--from', 'plain-secret'])).toThrow(/拒绝 --from/);
  });

  it('拒绝明文密钥参数 --new-key / --old-key', () => {
    expect(() => parseArgs(['--new-key', 'x'])).toThrow(/拒绝/);
    expect(() => parseArgs(['--old-key', 'x'])).toThrow(/拒绝/);
  });

  it('拒绝未知参数（不静默忽略）', () => {
    expect(() => parseArgs(['--migrate'])).toThrow(/未知参数/);
  });
});

// ── 7. 报告渲染 ─────────────────────────────────────────────

describe('轮换报告渲染', () => {
  it('失败行在报告里被点名，且不含密钥或明文', () => {
    const text = renderRotationReport({
      results: [
        { provider: 'minimax', outcome: 'migrated' },
        { provider: 'openai', outcome: 'undecryptable', reason: '新旧密钥都无法解密该行' },
      ],
      migrated: 1,
      alreadyMigrated: 0,
      failed: 1,
      dryRun: false,
    });
    expect(text).toContain('minimax');
    expect(text).toContain('openai');
    expect(text).toContain('已跳过，未改动');
    expect(text).not.toContain(OLD_KEY);
    expect(text).not.toContain(NEW_KEY);
  });
});
