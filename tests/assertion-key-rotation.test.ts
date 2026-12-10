/**
 * **外部 MCP 密钥的轮换窗口**（C4 台账待办「不覆盖多网关副本共用同一把外部密钥时的密钥轮换」）。
 *
 * ## 这条待办是什么
 *
 * 外部 MCP 的断言密钥此前**每个 serverId 只有一把**（文件 `{ serverId: 密钥 }`）。
 * 多网关副本**共用同一把**密钥时，轮换会出现：
 *
 * - 副本 A 用**旧钥**签，副本 B 用**新钥**签 ⇒ 对方**只有一把** ⇒ **随机验签失败**；
 * - 即使所有副本都重启了，旧钥签的断言（TTL 未到）**仍然验不过**。
 *
 * ## 现在的形态
 *
 * 密钥文件的值可以是**一把**（字符串）或**多把**（数组）：
 * **第一把是当前签发用的**，其余是**轮换窗口内仍可验签**的旧把。
 * 验签时**任一把**通过即可。
 *
 * ## 判据
 *
 * - **向后兼容**：老格式（字符串）**逐字不变**；
 * - **签发用第一把**（轮换后新断言用新钥）；
 * - **验签任一把即可**（旧断言在轮换窗口内**仍能验过**）；
 * - **一把都不对** → 拒绝；
 * - **端到端**：旧副本用旧钥签的断言 → 持有新旧两把的验证方**验得过**；
 * - 密钥文件里出现**非字符串元素** / **空数组** → 明确失败。
 *
 * ## 盲区
 *
 * - **不覆盖**真实多副本部署 —— 用**两个进程内的「副本」**模拟（一个持旧钥、一个持新钥）；
 * - **不覆盖**第三方自己实现的验签方 —— 只有用**本仓实现**（`verifyMcpAssertion` /
 *   `startMcpHttpServer({ assertion })`）的外部 MCP 才受益；
 * - **不覆盖**密钥文件的**热更新** —— 网关在**启动时**读一次，轮换要靠**滚动重启**；
 * - **不覆盖**「轮换窗口该留多久」的策略 —— 由断言 TTL（默认 60 秒）决定。
 */
import { describe, expect, it } from 'vitest';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MCP_INTERNAL_ASSERTION_AUDIENCE,
  readAssertionKeys,
  signMcpAssertion,
  verifyMcpAssertion,
  type McpAssertionIdentity,
} from '@eap/platform-core';
import { buildMcpCallArguments } from '../packages/mcp-hub/src/client.js';

const OLD_KEY = 'o'.repeat(48);
const NEW_KEY = 'n'.repeat(48);
const SECRET = 's'.repeat(48);

const identity: McpAssertionIdentity = {
  tenantId: 't-1',
  userId: 'u-1',
  role: 'employee',
  deptId: 'dept-east',
  deptIds: ['dept-east'],
  sensitivity: 'internal',
};

/** 写一个密钥文件（0600）。 */
function writeKeysFile(content: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'eap-assertion-rotation-'));
  const path = join(dir, 'keys.json');
  writeFileSync(path, JSON.stringify(content), 'utf8');
  chmodSync(path, 0o600);
  return path;
}

describe('密钥文件：一把或多把', () => {
  it('**老格式**（字符串）→ 逐字兼容（变成单元素数组）', () => {
    const path = writeKeysFile({ 'partner-a': SECRET });
    try {
      const result = readAssertionKeys(path, '外部 MCP');
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('应当成功');
      expect(result.keys.get('partner-a')).toEqual([SECRET]);
    } finally {
      rmSync(path, { force: true });
    }
  });

  it('**新格式**（数组）→ 保留顺序（**第一把是当前签发用的**）', () => {
    const path = writeKeysFile({ 'partner-a': [NEW_KEY, OLD_KEY] });
    try {
      const result = readAssertionKeys(path, '外部 MCP');
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('应当成功');
      expect(result.keys.get('partner-a')).toEqual([NEW_KEY, OLD_KEY]);
    } finally {
      rmSync(path, { force: true });
    }
  });

  it('空数组 / 非字符串元素 / 形态不合格 → **明确失败**', () => {
    const bad: unknown[] = [
      { 'partner-a': [] },
      { 'partner-a': [NEW_KEY, 123] },
      { 'partner-a': [NEW_KEY, 'too-short'] },
      { 'partner-a': 42 },
    ];
    for (const content of bad) {
      const path = writeKeysFile(content);
      try {
        const result = readAssertionKeys(path, '外部 MCP');
        expect(result.ok, JSON.stringify(content)).toBe(false);
      } finally {
        rmSync(path, { force: true });
      }
    }
  });
});

describe('验签：任一把即可（轮换窗口）', () => {
  it('旧钥签的断言 → 持**新旧两把**的验证方**验得过**', async () => {
    // —— 副本 A（还没重启）用**旧钥**签。
    const token = await signMcpAssertion(identity, {
      audience: 'partner-a',
      secret: OLD_KEY,
      ttlSeconds: 60,
    });

    // —— 副本 B / 外部 MCP 侧：持有**新旧两把**（轮换窗口内）。
    const verified = await verifyMcpAssertion(token, {
      audience: 'partner-a',
      secrets: [NEW_KEY, OLD_KEY],
    });

    expect(verified.userId).toBe('u-1');
    expect(verified.tenantId).toBe('t-1');
  });

  it('新钥签的断言 → 同一组密钥也**验得过**（新副本不受影响）', async () => {
    const token = await signMcpAssertion(identity, {
      audience: 'partner-a',
      secret: NEW_KEY,
      ttlSeconds: 60,
    });
    const verified = await verifyMcpAssertion(token, {
      audience: 'partner-a',
      secrets: [NEW_KEY, OLD_KEY],
    });
    expect(verified.userId).toBe('u-1');
  });

  it('**签发用第一把**（当前密钥）—— 只有第一把能单独验过', async () => {
    // —— 轮换后「当前密钥」是数组里的**第一把** ⇒ 新断言只能用第一把验过。
    const token = await signMcpAssertion(identity, {
      audience: 'partner-a',
      secret: NEW_KEY,
      ttlSeconds: 60,
    });
    // —— 第一把（当前）→ 验得过。
    await expect(verifyMcpAssertion(token, { audience: 'partner-a', secret: NEW_KEY })).resolves.toBeDefined();
    // —— 第二把（旧）→ **验不过**（它不是当前签发用的那把）。
    await expect(verifyMcpAssertion(token, { audience: 'partner-a', secret: OLD_KEY })).rejects.toThrow();
  });

  it('**一把都不对** → 拒绝', async () => {
    const token = await signMcpAssertion(identity, {
      audience: 'partner-a',
      secret: OLD_KEY,
      ttlSeconds: 60,
    });
    await expect(
      verifyMcpAssertion(token, { audience: 'partner-a', secrets: [NEW_KEY, 'x'.repeat(48)] }),
    ).rejects.toThrow();
  });

  it('`secret` 与 `secrets` **并存** → 两把都有效（不存在「哪个为准」）', async () => {
    const token = await signMcpAssertion(identity, {
      audience: 'partner-a',
      secret: OLD_KEY,
      ttlSeconds: 60,
    });
    // —— `secrets` 里是旧钥，`secret` 是新钥 ⇒ 两把都在 ⇒ 旧钥签的**照样**验过。
    const verified = await verifyMcpAssertion(token, {
      audience: 'partner-a',
      secret: NEW_KEY,
      secrets: [OLD_KEY],
    });
    expect(verified.userId).toBe('u-1');
  });

  it('一把都没配 → 拒绝（fail closed）', async () => {
    await expect(verifyMcpAssertion('x.y.z', { audience: 'partner-a' })).rejects.toThrow(/未配置共享密钥/);
  });
});

describe('**真实签发路径**：客户端用第一把签', () => {
  it('`buildMcpCallArguments` 配 `[新钥, 旧钥]` → 发出的断言**只有新钥**能单独验过', async () => {
    // —— 走**真实**的客户端路径（不是直接调 signMcpAssertion）——
    //    「签发用第一把」是**客户端**的责任，直接调签发函数测不到。
    const args = await buildMcpCallArguments(
      {
        id: 'partner-a',
        url: 'https://mcp.example.com/mcp',
        trust: 'external',
        audience: 'partner-a',
        assertionSecrets: [NEW_KEY, OLD_KEY],
      },
      { query: 'hi' },
      identity,
    );
    const token = args.__assertion as string;
    expect(typeof token).toBe('string');

    // —— **第一把**（当前密钥）→ 验得过。
    await expect(verifyMcpAssertion(token, { audience: 'partner-a', secret: NEW_KEY })).resolves.toBeDefined();
    // —— **第二把**（旧钥）→ **验不过**（它不是当前签发用的那把）。
    await expect(verifyMcpAssertion(token, { audience: 'partner-a', secret: OLD_KEY })).rejects.toThrow();
  });

  it('`secret` 与 `secrets` 并存时，**只用 `secret` 签的**断言也验得过（证明 `secret` 真的参与了）', async () => {
    // —— 用**只有 `secret` 里才有**的那把签 ⇒ 若实现把 `secret` 丢掉，就验不过。
    const token = await signMcpAssertion(identity, {
      audience: 'partner-a',
      secret: OLD_KEY,
      ttlSeconds: 60,
    });
    // —— `secrets` 里**没有** OLD_KEY，`secret` 里**有** ⇒ 只有 `secret` 参与才验得过。
    await expect(
      verifyMcpAssertion(token, { audience: 'partner-a', secret: OLD_KEY, secrets: [NEW_KEY] }),
    ).resolves.toBeDefined();
  });
});

describe('内部 MCP 的密钥也是多把（同一套机制）', () => {
  it('内部 audience 的密钥同样支持多把 ⇒ 轮换窗口内旧断言可验', async () => {
    const token = await signMcpAssertion(identity, {
      audience: MCP_INTERNAL_ASSERTION_AUDIENCE,
      secret: OLD_KEY,
      ttlSeconds: 60,
    });
    const verified = await verifyMcpAssertion(token, {
      audience: MCP_INTERNAL_ASSERTION_AUDIENCE,
      secrets: [NEW_KEY, OLD_KEY],
    });
    expect(verified.userId).toBe('u-1');
  });
});
