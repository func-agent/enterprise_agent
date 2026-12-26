/**
 * MCP 客户端 —— 所有 MCP 工具调用的唯一通道（见 2.1 网关层职责：MCP 治理、工具白名单、租户隔离）。
 *
 * AgentScope 的 Toolkit 只拿网关下发的工具目录；工具实际调用全部经网关 → MCP Server。
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  createLogger,
  MCP_ASSERTION_PARAM,
  assertExternalMcpTargetAllowed,
  normalizeIdentityClaim,
  parseSensitivityLevel,
  signMcpAssertion,
  type Cache,
  type JsonSchema,
  MCP_INTERNAL_ASSERTION_AUDIENCE,
  type McpAssertionIdentity,
  type ToolSpec,
} from '@eap/platform-core';

const log = createLogger('mcp-hub:client');

export interface McpServerConfig {
  id: string;
  url: string;
  /**
   * 信任级别（Batch 2 / C4）。
   *
   * - `internal`（默认）：同信任域，走**明文 `__ctx`**（保持现状）；
   * - `external`：**收不到明文 `__ctx`**，只收**签名断言**。
   */
  trust?: 'internal' | 'external';
  /** `external` 时的受众（每个外部 MCP 独立）。 */
  audience?: string;
  /**
   * `external` / `internal` 时的 HS256 共享密钥（**一把或多把**）。
   *
   * **第一把是当前签发用的**；其余是**密钥轮换窗口**内仍可验签的旧把 ——
   * 多网关副本共用同一把外部密钥时，轮换瞬间新旧副本各签各的，
   * 对方**必须**还能验过旧的那把（否则是**随机失败**）。
   */
  assertionSecrets?: string[];
  /** 断言算法（默认 HS256；ES256 需要 `assertionPrivateKey`）。 */
  assertionAlgorithm?: 'HS256' | 'ES256';
  /** ES256 签发私钥（PKCS8 PEM，P-256）；给了时默认按 ES256 签发。 */
  assertionPrivateKey?: string;
  /** ES256 可选 `kid`（写进 JWT header）。 */
  assertionKid?: string;
  /** `external` 时的断言时效（秒）。 */
  assertionTtlSeconds?: number;
  /**
   * `external` 时允许的主机白名单。
   *
   * **空 = 拒绝一切外部 MCP**（fail closed）。
   * 装配层与连接层各查一次 —— 只在启动时查的话，
   * 运行期被改掉配置的实例仍能连出去。
   */
  allowedHosts?: string[];
}

/**
 * 按信任级别决定「发什么身份」，返回**实际发出去的工具参数**。
 *
 * - **内部 MCP**：原样返回（明文 `__ctx`，保持现状，不回归）；
 * - **外部 MCP**：**删掉明文 `__ctx`**，改发**每次调用新签的断言**。
 *
 * 断言必须**每次调用新签**（`jti` 一次性）—— 复用同一个断言等于把防重放作废。
 *
 * 提成导出函数是为了**能直接单测「客户端到底发了什么」**：
 * 只测端到端的话，服务端会覆盖 `__ctx`，
 * 于是「客户端有没有发明文身份」这件事根本测不出来（判据恒绿）。
 */
export async function buildMcpCallArguments(
  cfg: McpServerConfig,
  args: Record<string, unknown>,
  identity?: McpCallIdentity,
): Promise<Record<string, unknown>> {
  const isExternal = (cfg.trust ?? 'internal') === 'external';
  const out: Record<string, unknown> = { ...args };

  // —— 内部 MCP **没有**配断言密钥 → 保持现状（明文 `__ctx`），零影响。
  //    ⚠ 生产环境**不允许**走到这一支（见 `assertInternalMcpAssertionConfigured`）。
  const secrets = cfg.assertionSecrets ?? [];
  const algorithm = cfg.assertionAlgorithm ?? (cfg.assertionPrivateKey ? 'ES256' : 'HS256');
  const hasAssertionKey = algorithm === 'ES256'
    ? typeof cfg.assertionPrivateKey === 'string' && cfg.assertionPrivateKey.length > 0
    : secrets.length > 0;
  if (!isExternal && !hasAssertionKey) return out;

  // —— 外部 MCP：**删掉明文身份** —— 这正是 C4 要堵的口子。
  //    对方可能是第三方实现（不保证会覆盖 `__ctx`），所以**这一层不能省**。
  if (isExternal) delete out.__ctx;

  const caller = identity ?? identityFromCtx(out.__ctx);
  if (!caller) {
    // 区分「**没有租户归属**」与「上下文字段缺失」——
    // 前者是用户侧可自助的问题（去管理员那里补租户），
    // 笼统说「缺少调用者身份」会让人以为是平台坏了。
    const rawTenant = (out.__ctx as Record<string, unknown> | undefined)?.['tenant_id'];
    if (rawTenant !== undefined && !normalizeIdentityClaim(rawTenant)) {
      throw new Error(
        `调用${isExternal ? '外部' : '内部'} MCP ${cfg.id} 的调用者没有租户归属，拒绝发送。` +
          '请联系管理员补齐租户属性后重试。',
      );
    }
    throw new Error(`调用${isExternal ? '外部' : '内部'} MCP ${cfg.id} 缺少调用者身份，拒绝发送`);
  }
  if (!hasAssertionKey) {
    // fail closed：配了外部 MCP 却没密钥时**拒绝调用**，绝不回落到明文 __ctx。
    throw new Error(`${isExternal ? '外部' : '内部'} MCP ${cfg.id} 没有配断言密钥，拒绝调用`);
  }

  // —— **内部** MCP 也签（门控契约 §3 第 10 条）：
  //    内部 MCP Server 监听 0.0.0.0 → 同网络其它容器都能连上它 →
  //    以前它**直接信任明文 `__ctx`** → 伪造方只要不写 `missing_attributes`
  //    就能冒充「已确认身份」，把部门、密级、写入限制一起绕开。
  //
  //    ⚠ 内部这条**保留**明文 `__ctx`（外部那条删掉）：
  //    内部两端是**同一个部署**（同一个密钥、同一个开关）→ 服务端会用断言里的
  //    身份**覆盖**它；万一服务端没启用断言，它仍然是个**能用的**明文身份，
  //    而不是「被剥掉后 ctxFrom() 退化成硬编码默认值 → 过滤看起来生效、实际按
  //    固定身份过滤」的那种**静默降级**。
  out[MCP_ASSERTION_PARAM] = await signMcpAssertion(caller, {
    audience: cfg.audience ?? (isExternal ? cfg.id : MCP_INTERNAL_ASSERTION_AUDIENCE),
    // —— HS256 签发用第一把（当前密钥）；验签在服务端用全部；ES256 用私钥 + kid。
    ...(algorithm === 'ES256'
      ? { privateKey: cfg.assertionPrivateKey!, kid: cfg.assertionKid }
      : { secret: secrets[0]! }),
    ttlSeconds: cfg.assertionTtlSeconds,
  });
  return out;
}

/**
 * 外部 MCP 的一次工具调用时用来签发断言的身份。
 */
export type McpCallIdentity = McpAssertionIdentity;

/**
 * 从工具参数里的 `__ctx` 推导断言身份。
 *
 * 只在**外部 MCP** 上用作兜底（网关正常会显式传 identity）。
 * `__ctx` 缺失或字段不全 → 返回 undefined（调用方据此拒绝，不做宽松兜底）。
 */
export function identityFromCtx(ctx: unknown): McpCallIdentity | undefined {
  if (!ctx || typeof ctx !== 'object') return undefined;
  const c = ctx as Record<string, unknown>;
  const tenantId = normalizeIdentityClaim(c.tenant_id) ?? '';
  const userId = normalizeIdentityClaim(c.user_id);
  const role = normalizeIdentityClaim(c.role);
  const rawDeptId = c.dept_id;
  const sensitivity = parseSensitivityLevel(c.sensitivity);
  if (!userId || !role || typeof rawDeptId !== 'string' || !sensitivity) return undefined;
  const raw = c.dept_ids;
  const deptIds = Array.isArray(raw)
    ? raw.map(normalizeIdentityClaim).filter((value): value is string => !!value)
    : [];
  const rawMissing = c.missing_attributes;
  if (rawMissing !== undefined && !Array.isArray(rawMissing)) return undefined;
  const missingAttributes = (rawMissing ?? []) as unknown[];
  if (missingAttributes.some((value) => typeof value !== 'string' || value.length === 0)) return undefined;
  const normalizedMissing = [...new Set(missingAttributes as string[])];
  const deptId = normalizeIdentityClaim(rawDeptId) ?? '';
  if (!deptId && !normalizedMissing.includes('dept_id')) return undefined;
  // ⚠ 空租户与空部门同款：**必须**带 `tenant_id` 受限标记才认。
  // 「没有租户归属」是受限状态（读不到任何租户数据、写入被拦），不是「上下文坏了」。
  if (!tenantId && !normalizedMissing.includes('tenant_id')) return undefined;
  return {
    tenantId,
    userId,
    role,
    deptId,
    deptIds: [...new Set([...(deptId ? [deptId] : []), ...deptIds])],
    sensitivity,
    missingAttributes: normalizedMissing,
  };
}

interface Connection {
  client: Client;
  transport: StreamableHTTPClientTransport;
  connectedAt: number;
}

export class McpClientManager {
  private connections = new Map<string, Connection>();
  private toolsCache = new Map<string, { at: number; tools: ToolSpec[] }>();

  constructor(
    private readonly servers: McpServerConfig[],
    /** 可选的共享缓存（生产用 Redis，多网关副本共享工具目录） */
    private readonly cache?: Cache,
  ) {}

  /** 从 MCP_SERVERS 环境变量格式解析：serverId=url[,url2] */
  static parseServers(spec: string[]): McpServerConfig[] {
    const out: McpServerConfig[] = [];
    for (const item of spec) {
      const idx = item.indexOf('=');
      if (idx <= 0) continue;
      const id = item.slice(0, idx).trim();
      const url = item.slice(idx + 1).trim();
      if (id && url) out.push({ id, url });
    }
    return out;
  }

  /**
   * 解析**外部** MCP 配置：serverId=url[,url2]，并补上信任级别。
   *
   * 外部 MCP 的 audience 默认取 serverId —— 每个外部 MCP 一个独立 audience。
   */
  static parseExternalServers(
    spec: string[],
    opts: {
      assertionSecret?: string;
      assertionAlgorithm?: 'HS256' | 'ES256';
      assertionPrivateKey?: string;
      assertionKid?: string;
      assertionTtlSeconds?: number;
    } = {},
  ): McpServerConfig[] {
    const out: McpServerConfig[] = [];
    for (const item of spec) {
      const idx = item.indexOf('=');
      if (idx <= 0) continue;
      const id = item.slice(0, idx).trim();
      const url = item.slice(idx + 1).trim();
      if (!id || !url) continue;
      out.push({
        id,
        url,
        trust: 'external',
        audience: id,
        assertionSecrets: opts.assertionSecret ? [opts.assertionSecret] : undefined,
        assertionAlgorithm: opts.assertionAlgorithm,
        assertionPrivateKey: opts.assertionPrivateKey,
        assertionKid: opts.assertionKid,
        assertionTtlSeconds: opts.assertionTtlSeconds,
      });
    }
    return out;
  }

  listServers(): McpServerConfig[] {
    return this.servers;
  }

  private async connect(serverId: string): Promise<Connection> {
    const existing = this.connections.get(serverId);
    if (existing) return existing;

    const cfg = this.servers.find((s) => s.id === serverId);
    if (!cfg) throw new Error(`未注册的 MCP Server: ${serverId}`);

    // 外部 MCP 的目标校验（Batch 2 / C4）：**连接前**再查一次白名单与 https。
    // 装配层已经查过 —— 这里再查一次是为了防「运行期配置被改」。
    if ((cfg.trust ?? 'internal') === 'external') {
      assertExternalMcpTargetAllowed(cfg.url, cfg.allowedHosts ?? [], {
        allowLoopbackHttp: true,
        serverId: cfg.id,
      });
    }

    const client = new Client({ name: 'eap-gateway', version: '1.0.0' }, { capabilities: {} });
    const transport = new StreamableHTTPClientTransport(new URL(cfg.url), {
      requestInit: {
        headers: { 'x-mcp-server': serverId },
      },
      // —— **重定向策略：显式声明「只跟随同源重定向」**（门控契约 §3 第 11 条）。
      //
      //    外部 MCP 的白名单（`assertExternalMcpTargetAllowed`）只查了**初始 URL**；
      //    如果外部 MCP 回一个 **302** 把客户端引到**白名单之外**的主机，
      //    那道白名单就形同虚设。
      //
      //    SDK 的默认值**已经是**「不跨源跟随」，但**依赖默认值 = 依赖上游实现细节**：
      //    SDK 一改默认、或有人图省事传 `redirectPolicy: 'follow'`，
      //    这道门控就会**静默失效**。
      //
      //    显式写出来 = 这条门控由**本仓**负责，不寄托在 SDK 的默认值上。
      //    「同源」= protocol + host + port 三者全同 → 重定向目标必然**同一个主机**
      //    → 仍在白名单内。
      redirectPolicy: 'same-origin',
    });
    await client.connect(transport);
    const conn: Connection = { client, transport, connectedAt: Date.now() };
    this.connections.set(serverId, conn);
    log.info('MCP Server 已连接', { serverId, url: cfg.url, trust: cfg.trust ?? 'internal' });
    return conn;
  }

  /** 关闭并丢弃某个 server 的缓存连接（用于会话失效后强制重连） */
  private async dropConnection(serverId: string): Promise<void> {
    const conn = this.connections.get(serverId);
    if (!conn) return;
    this.connections.delete(serverId);
    this.toolsCache.delete(serverId);
    try {
      await conn.transport.close();
    } catch {
      /* ignore */
    }
  }

  /**
   * 判断错误是否是「MCP 会话已失效」，需要丢弃缓存连接后重连。
   *
   * MCP Server 重启后，旧 session id 立即失效，服务端会返回
   * `{"code":-32600,"message":"Session not found"}`。
   * 客户端若继续复用缓存的 transport，后续所有调用都会持续失败 ——
   * 必须丢弃连接重连一次。
   */
  private isSessionInvalid(err: unknown): boolean {
    const text = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
    return /session not found|session terminated|invalid session/i.test(text);
  }

  /**
   * 带缓存的工具目录
   */
  async listToolsCached(serverId: string, ttlMs = 30_000): Promise<ToolSpec[]> {
    // 优先读共享缓存（跨副本命中）
    if (this.cache) {
      const shared = await this.cache.get<ToolSpec[]>(`eap:mcp:catalog:${serverId}`);
      if (shared && shared.length) return shared;
    }
    const cached = this.toolsCache.get(serverId);
    if (cached && Date.now() - cached.at < ttlMs) return cached.tools;
    const tools = await this.listTools(serverId);
    if (this.cache) {
      await this.cache.set(`eap:mcp:catalog:${serverId}`, tools, Math.ceil(ttlMs / 1000));
    }
    return tools;
  }

  /** 拉取工具目录并转换为平台 ToolSpec（会话失效时自动重连一次） */
  async listTools(serverId: string): Promise<ToolSpec[]> {
    let tools: ToolSpec[];
    try {
      tools = await this.fetchTools(serverId);
    } catch (err) {
      if (!this.isSessionInvalid(err)) throw err;
      log.warn('MCP 会话已失效，丢弃连接后重连', { serverId });
      await this.dropConnection(serverId);
      tools = await this.fetchTools(serverId);
    }
    this.toolsCache.set(serverId, { at: Date.now(), tools });
    return tools;
  }

  private async fetchTools(serverId: string): Promise<ToolSpec[]> {
    const conn = await this.connect(serverId);
    const res = await conn.client.listTools();
    const tools: ToolSpec[] = (res.tools ?? []).map((t: any) => {
      const meta = (t._meta ?? {}) as Record<string, any>;
      return {
        name: t.name,
        description: t.description ?? '',
        inputSchema: (t.inputSchema ?? { type: 'object', properties: {} }) as JsonSchema,
        serverId,
        requiresConfirmation: meta.requiresConfirmation === true,
        readOnly: meta.readOnly === true,
        sensitivity: (meta.sensitivity ?? 'internal') as ToolSpec['sensitivity'],
        dataScope: meta.dataScope as string | undefined,
        requiresConfirmedIdentity: typeof meta.requiresConfirmedIdentity === 'boolean'
          ? meta.requiresConfirmedIdentity
          : undefined,
        internalOnly: meta.internalOnly === true,
      };
    });
    return tools;
  }

  /**
   * 调用工具（会话失效时丢弃连接重连一次）
   *
   * @param identity 外部 MCP 用来签发断言的调用者身份；
   *                  缺省时从 `args.__ctx` 推导（两者都缺 → **拒绝调用**）。
   */
  async callTool(
    serverId: string,
    toolName: string,
    args: Record<string, unknown>,
    identity?: McpCallIdentity,
  ): Promise<{ content: string; isError: boolean; structured?: unknown }> {
    try {
      return await this.invokeTool(serverId, toolName, args, identity);
    } catch (err) {
      if (!this.isSessionInvalid(err)) throw err;
      log.warn('MCP 会话已失效，丢弃连接后重试', { serverId, toolName });
      await this.dropConnection(serverId);
      return this.invokeTool(serverId, toolName, args, identity);
    }
  }

  /**
   * 按信任级别决定「发什么身份」：
   *
   * - **内部 MCP**：原样发 `__ctx`（保持现状，不回归）；
   * - **外部 MCP**：**删掉明文 `__ctx`**，改发**每次调用新签的断言**。
   *
   * 断言必须**每次调用新签**（`jti` 一次性）—— 复用同一个断言等于把防重放作废。
   */
  private async buildArguments(
    cfg: McpServerConfig,
    args: Record<string, unknown>,
    identity?: McpCallIdentity,
  ): Promise<Record<string, unknown>> {
    return buildMcpCallArguments(cfg, args, identity);
  }

  private async invokeTool(
    serverId: string,
    toolName: string,
    args: Record<string, unknown>,
    identity?: McpCallIdentity,
  ): Promise<{ content: string; isError: boolean; structured?: unknown }> {
    const conn = await this.connect(serverId);
    const cfg = this.servers.find((s) => s.id === serverId);
    if (!cfg) throw new Error(`未注册的 MCP Server: ${serverId}`);
    const payload = await this.buildArguments(cfg, args, identity);
    const res: any = await conn.client.callTool({ name: toolName, arguments: payload });
    const blocks: any[] = res.content ?? [];
    const text = blocks
      .map((b) => (typeof b.text === 'string' ? b.text : JSON.stringify(b)))
      .join('\n');
    return {
      content: text,
      isError: res.isError === true,
      structured: res.structuredContent,
    };
  }

  async health(): Promise<{ serverId: string; ok: boolean; tools: number; error?: string }[]> {
    const out: { serverId: string; ok: boolean; tools: number; error?: string }[] = [];
    for (const s of this.servers) {
      try {
        const tools = await this.listToolsCached(s.id);
        out.push({ serverId: s.id, ok: true, tools: tools.length });
      } catch (err) {
        out.push({ serverId: s.id, ok: false, tools: 0, error: String(err) });
      }
    }
    return out;
  }

  async closeAll(): Promise<void> {
    for (const [id, conn] of this.connections) {
      try {
        await conn.transport.close();
      } catch {
        /* ignore */
      }
      this.connections.delete(id);
    }
  }
}
