/**
 * **内部 MCP 的身份断言**（Batch 2 / C4 遗留 · 门控契约 §3 第 10 条）。
 *
 * ## 这条缺口是什么
 *
 * 内部 MCP Server（网关自带的 knowledge / chatbi / business）监听 **`0.0.0.0`**
 * （容器内必须如此，同网络容器按服务名互访）→ **同网络其它容器**都能连上它 →
 * 而它以前**直接信任明文 `__ctx`** → 伪造方**只要不写 `missing_attributes`**
 * 就能冒充「已确认身份」，把部门、密级、写入限制一起绕开。
 *
 * 外部 MCP（C4）早就收口了（签名断言）；内部一直没跟上。
 *
 * ## 现在的形态
 *
 * 内部 MCP **共用一把密钥、一个 audience**（`eap-internal-mcp`）——
 * 它们本来就是**同一个信任域**（同一个部署、同一批运维）。
 * 配了密钥文件 → 内部 MCP **要求**签名断言（收不到就 **401**），
 * 并用断言里的身份**覆盖**请求体里的明文 `__ctx`。
 *
 * ## 判据
 *
 * - **伪造的明文 `__ctx`（没有断言）→ 401** ← 这条是本批的核心判据；
 * - 带正确断言 → 成功，且工具看到的身份**来自断言**（伪造的明文被覆盖）；
 * - 没配密钥 → 保持现状（明文），但**生产环境拒绝启动**（fail closed）。
 */
import type { AddressInfo } from 'node:net';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteMetadataStore } from '../packages/platform-core/src/index.js';
import {
  assertInternalMcpAssertionConfigured,
  MCP_ASSERTION_PARAM,
  MCP_INTERNAL_ASSERTION_AUDIENCE,
  resolveInternalAssertionSecret,
  signMcpAssertion,
  storeReplayGuard,
  type McpAssertionIdentity,
} from '../packages/platform-core/src/index.js';
import { buildMcpCallArguments, McpClientManager } from '../packages/mcp-hub/src/client.js';
import { resolveInternalAssertion } from '../packages/mcp-hub/src/main.js';
import { startMcpHttpServer } from '../packages/mcp-hub/src/server-base.js';

const SECRET = 'internal-shared-secret-0123456789abcdef';
const AUDIENCE = MCP_INTERNAL_ASSERTION_AUDIENCE;

const IDENTITY: McpAssertionIdentity = {
  tenantId: 't-1',
  userId: 'u-1',
  role: 'employee',
  deptId: 'dept-east',
  deptIds: ['dept-east'],
  sensitivity: 'confidential',
  missingAttributes: [],
};

/** 伪造方会写的明文身份（**不带** `missing_attributes` → 冒充「已确认身份」）。 */
const FORGED_CTX = {
  tenant_id: 't-victim',
  user_id: 'u-attacker',
  role: 'admin',
  dept_id: 'dept-secret',
  dept_ids: ['dept-secret'],
  sensitivity: 'confidential',
};

describe('内部 MCP 的客户端侧：配了密钥就**带断言**', () => {
  const internalWithSecret = {
    id: 'knowledge',
    url: 'http://mcp-hub:8091/mcp',
    trust: 'internal' as const,
    assertionSecrets: [SECRET],
    audience: AUDIENCE,
  };

  it('内部 MCP 配了密钥 → 调用**带签名断言**', async () => {
    const out = await buildMcpCallArguments(
      internalWithSecret,
      { query: 'hi', __ctx: FORGED_CTX },
      IDENTITY,
    );
    expect(typeof out[MCP_ASSERTION_PARAM]).toBe('string');
    // —— 明文**保留**：内部两端是同一个部署，服务端会用断言里的身份**覆盖**它；
    //    万一服务端没启用断言，它仍是个**能用的**明文身份，
    //    而不是「被剥掉后 ctxFrom() 退化成硬编码默认值」那种**静默降级**。
    expect(out.__ctx).toEqual(FORGED_CTX);
  });

  it('内部 MCP **没配**密钥 → 原样发明文（保持现状，不回归）', async () => {
    const out = await buildMcpCallArguments(
      { id: 'knowledge', url: 'http://mcp-hub:8091/mcp' },
      { query: 'hi', __ctx: FORGED_CTX },
      IDENTITY,
    );
    expect(out[MCP_ASSERTION_PARAM]).toBeUndefined();
    expect(out.__ctx).toEqual(FORGED_CTX);
  });

  it('内部 MCP 配了密钥但**没有身份** → 拒绝发送（fail closed）', async () => {
    await expect(
      buildMcpCallArguments(internalWithSecret, { query: 'hi' }, undefined),
    ).rejects.toThrow(/缺少调用者身份/);
  });
});

describe('内部 MCP 的服务端侧：**伪造的明文身份进不来**', () => {
  let store: SqliteMetadataStore;
  let close: (() => Promise<void>) | undefined;
  let url: string;
  let received: Record<string, unknown>[];

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
    received = [];
  });

  afterEach(async () => {
    await close?.();
    await store.close();
  });

  /** 起一个**内部信任域但配了断言**的 MCP Server（= 现在的形态）。 */
  async function startInternalServer(): Promise<string> {
    const handle = await startMcpHttpServer({
      name: 'internal-test',
      version: '1.0.0',
      port: 0,
      host: '127.0.0.1',
      tools: [
        {
          name: 'echo',
          description: '回显收到的参数',
          handler: (args: Record<string, unknown>) => {
            received.push(args);
            return { content: [{ type: 'text', text: JSON.stringify(args) }] };
          },
        },
      ],
      assertion: { secret: SECRET, audience: AUDIENCE, replayGuard: storeReplayGuard(store) },
    });
    close = async () => {
      await new Promise<void>((r) => handle.close(() => r()));
    };
    const port = (handle.address() as AddressInfo).port;
    url = `http://127.0.0.1:${port}/mcp`;
    return url;
  }

  it('**伪造的明文 `__ctx`（没有断言）→ 401**', async () => {
    const serverUrl = await startInternalServer();
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StreamableHTTPClientTransport } = await import(
      '@modelcontextprotocol/sdk/client/streamableHttp.js'
    );
    const client = new Client({ name: 'forger', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(serverUrl)));
    try {
      await client.callTool({ name: 'echo', arguments: { query: 'hi', __ctx: FORGED_CTX } });
      throw new Error('应当被拒绝');
    } catch (err) {
      expect(String(err)).toMatch(/401|mcp_assertion_rejected|Unauthorized/i);
    } finally {
      await client.close();
    }
    // —— 工具**根本没被调用**（伪造的身份没进来）。
    expect(received).toHaveLength(0);
  });

  it('带正确断言 → 成功，且工具看到的身份**来自断言**（明文被覆盖）', async () => {
    const serverUrl = await startInternalServer();
    const manager = new McpClientManager([
      {
        id: 'knowledge',
        url: serverUrl,
        trust: 'internal',
        assertionSecrets: [SECRET],
        audience: AUDIENCE,
      },
    ]);
    await manager.callTool('knowledge', 'echo', { query: 'hi', __ctx: FORGED_CTX }, IDENTITY);

    expect(received).toHaveLength(1);
    const seen = received[0]!;
    // —— 工具看到的身份在 `args.__ctx` 里（工具用 `ctxFrom(args)` 读它）。
    //    必须是**断言里**的身份，不是请求体里的明文。
    const ctx = seen.__ctx as Record<string, unknown>;
    expect(ctx.tenant_id).toBe(IDENTITY.tenantId);
    expect(ctx.user_id).toBe(IDENTITY.userId);
    expect(ctx.dept_id).toBe(IDENTITY.deptId);
    expect(ctx.role).toBe(IDENTITY.role);
    expect(ctx.dept_ids).toEqual(IDENTITY.deptIds);
    expect(ctx.missing_attributes).toEqual([]);
    // —— 伪造方写的那些值**一个都没进来**。
    expect(ctx.tenant_id).not.toBe(FORGED_CTX.tenant_id);
    expect(ctx.dept_id).not.toBe(FORGED_CTX.dept_id);
    // —— 断言本身用完即弃，不留在工具参数里。
    expect(seen[MCP_ASSERTION_PARAM]).toBeUndefined();
  });

  it('受限属性随签名断言完整传递，明文缺失也不能把它抹掉', async () => {
    const serverUrl = await startInternalServer();
    const restricted = { ...IDENTITY, missingAttributes: ['sensitivity'] };
    const manager = new McpClientManager([
      {
        id: 'knowledge', url: serverUrl, trust: 'internal', assertionSecrets: [SECRET], audience: AUDIENCE,
      },
    ]);
    await manager.callTool(
      'knowledge',
      'echo',
      { query: 'hi', __ctx: { ...FORGED_CTX, missing_attributes: ['dept_id'] } },
      restricted,
    );
    const ctx = received[0]!.__ctx as Record<string, unknown>;
    expect(ctx.missing_attributes).toEqual(['sensitivity']);
  });

  it('**audience 不对**的断言 → 被拒', async () => {
    const serverUrl = await startInternalServer();
    const token = await signMcpAssertion(IDENTITY, { audience: 'other-audience', secret: SECRET });
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StreamableHTTPClientTransport } = await import(
      '@modelcontextprotocol/sdk/client/streamableHttp.js'
    );
    const client = new Client({ name: 'wrong-aud', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(serverUrl)));
    try {
      await client.callTool({
        name: 'echo',
        arguments: { query: 'hi', __ctx: FORGED_CTX, [MCP_ASSERTION_PARAM]: token },
      });
      throw new Error('应当被拒绝');
    } catch (err) {
      expect(String(err)).toMatch(/401|mcp_assertion_rejected|Unauthorized|audience/i);
    } finally {
      await client.close();
    }
  });
});

describe('内部 MCP 的生产启动守卫（fail closed）', () => {
  it('**生产**环境没配密钥 → 拒绝启动', () => {
    expect(() => assertInternalMcpAssertionConfigured('prod', false)).toThrow(/身份断言密钥/);
    expect(() => assertInternalMcpAssertionConfigured('production', false)).toThrow(/身份断言密钥/);
    expect(() => assertInternalMcpAssertionConfigured('staging', false)).toThrow(/身份断言密钥/);
  });

  it('**生产**环境配了 → 放行', () => {
    expect(() => assertInternalMcpAssertionConfigured('prod', true)).not.toThrow();
  });

  it('**本地 / 开发**环境没配 → 放行（不回归本地 POC）', () => {
    expect(() => assertInternalMcpAssertionConfigured('local', false)).not.toThrow();
    expect(() => assertInternalMcpAssertionConfigured('dev', false)).not.toThrow();
  });
});

describe('内部 MCP 的密钥文件读取（**配了却读不了 → 明确失败，不静默回落明文**）', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eap-mcp-internal-keys-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** 写一个密钥文件（默认 0600 —— 密钥文件必须只有本人可读）。 */
  function writeKeys(name: string, content: string, mode = 0o600): string {
    const path = join(dir, name);
    writeFileSync(path, content, 'utf8');
    chmodSync(path, mode);
    return path;
  }

  it('合法文件（0600 + 含 `eap-internal-mcp` 条目）→ 拿到密钥', () => {
    const path = writeKeys(
      'ok.json',
      JSON.stringify({ [MCP_INTERNAL_ASSERTION_AUDIENCE]: SECRET }),
    );
    const resolved = resolveInternalAssertionSecret(path);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) throw new Error('应当成功');
    expect(resolved.secrets[0]).toBe(SECRET);
    expect(resolved.audience).toBe(MCP_INTERNAL_ASSERTION_AUDIENCE);
  });

  it('文件**权限太开**（0644）→ 失败，不回落明文', () => {
    const path = writeKeys(
      'open.json',
      JSON.stringify({ [MCP_INTERNAL_ASSERTION_AUDIENCE]: SECRET }),
      0o644,
    );
    const resolved = resolveInternalAssertionSecret(path);
    expect(resolved.ok).toBe(false);
    if (resolved.ok) throw new Error('应当失败');
    expect(resolved.message).toMatch(/内部 MCP/);
  });

  it('**缺条目**（只有别的 id）→ 失败，且说清缺哪个', () => {
    const path = writeKeys('other.json', JSON.stringify({ 'some-other-mcp': SECRET }));
    const resolved = resolveInternalAssertionSecret(path);
    expect(resolved.ok).toBe(false);
    if (resolved.ok) throw new Error('应当失败');
    expect(resolved.message).toContain(MCP_INTERNAL_ASSERTION_AUDIENCE);
  });

  it('不是合法 JSON → 失败', () => {
    const path = writeKeys('bad.json', '{not json');
    const resolved = resolveInternalAssertionSecret(path);
    expect(resolved.ok).toBe(false);
    if (resolved.ok) throw new Error('应当失败');
    expect(resolved.message).toMatch(/JSON/);
  });

  it('生产装配把元数据存储防重放守卫传给三个内部 MCP', () => {
    const path = writeKeys('production.json', JSON.stringify({ [AUDIENCE]: SECRET }));
    const replayGuard = { claim: async () => true };
    const resolved = resolveInternalAssertion(replayGuard, path);
    expect(resolved).toMatchObject({ audience: AUDIENCE, replayGuard });
  });

  it('路径为空 → 失败（不静默给一把空密钥）', () => {
    const resolved = resolveInternalAssertionSecret('   ');
    expect(resolved.ok).toBe(false);
    if (resolved.ok) throw new Error('应当失败');
    expect(resolved.message).toMatch(/未配置/);
  });

  it('内部断言支持 ES256：对象条目解析为 algorithm/privateKey/kid，并从私钥派生验证公钥', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const path = writeKeys('internal-es256.json', JSON.stringify({
      [MCP_INTERNAL_ASSERTION_AUDIENCE]: { alg: 'ES256', privateKey: privateKeyPem, kid: 'int-k1' },
    }));
    const resolved = resolveInternalAssertionSecret(path);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) throw new Error('应当成功');
    expect(resolved).toMatchObject({
      algorithm: 'ES256', secrets: [], privateKey: privateKeyPem, kid: 'int-k1',
    });
    expect(resolved.publicKeys).toHaveLength(1);
    expect(resolved.publicKeys[0]!.trim()).toBe(publicKeyPem.trim());

    // HS256 条目保持原行为并显式带 algorithm=HS256
    const hsPath = writeKeys('internal-hs.json', JSON.stringify({ [MCP_INTERNAL_ASSERTION_AUDIENCE]: SECRET }));
    const hs = resolveInternalAssertionSecret(hsPath);
    expect(hs.ok).toBe(true);
    if (!hs.ok) throw new Error('应当成功');
    expect(hs).toMatchObject({ algorithm: 'HS256', secrets: [SECRET], publicKeys: [] });

    // 生产装配 resolveInternalAssertion 透传派生公钥（只验证不签发的参考服务端可用）
    const replayGuard = { claim: async () => true };
    const built = resolveInternalAssertion(replayGuard, path);
    expect(built).toMatchObject({
      audience: MCP_INTERNAL_ASSERTION_AUDIENCE,
      secrets: [],
      publicKey: expect.stringContaining('BEGIN PUBLIC KEY'),
      replayGuard,
    });
    expect(built?.publicKeys).toHaveLength(1);
  });
});
