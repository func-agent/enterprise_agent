/**
 * MCP HTTP Server 基座 —— 基于官方 @modelcontextprotocol/sdk 的 Streamable HTTP 传输。
 * 无状态模式：每个请求新建 transport，兼容真实 MCP 客户端。
 */
import http from 'node:http';
import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z, type ZodRawShape, type ZodTypeAny } from 'zod';
import {
  createLogger,
  ctxFromAssertionIdentity,
  MCP_ASSERTION_PARAM,
  McpAssertionError,
  verifyMcpAssertion,
  type McpAssertionReplayGuard,
} from '@eap/platform-core';
import { renderSearchCacheMetrics } from './search-cache-metrics.js';

const log = createLogger('mcp-hub:server');

export interface McpToolDef {
  name: string;
  title?: string;
  description: string;
  /** zod raw shape；也可直接给 ZodObject（会自动补 passthrough） */
  inputSchema?: ZodRawShape | ZodTypeAny;
  /** 平台元数据 —— 经 _meta 下发给网关，用于治理与审计 */
  meta?: {
    requiresConfirmation?: boolean;
    /** 明确只读；未声明时工作流一律按可能有写副作用处理。 */
    readOnly?: boolean;
    sensitivity?: 'confidential' | 'internal' | 'public';
    dataScope?: string;
    /** true=必须已确认；false=显式支持受限读取；缺省=未声明，受限调用失败关闭。 */
    requiresConfirmedIdentity?: boolean;
    /** 仅内部流程（如审批回放）使用：不出现在 /v1/mcp/tools 目录，不暴露给 Agent。 */
    internalOnly?: boolean;
  };
  handler: (args: Record<string, any>) => Promise<McpToolResult> | McpToolResult;
}

export interface McpToolResult {
  content: { type: 'text'; text: string }[];
  isError?: boolean;
  structuredContent?: unknown;
}

export function textResult(text: string, structured?: unknown): McpToolResult {
  const res: McpToolResult = { content: [{ type: 'text', text }] };
  if (structured !== undefined) res.structuredContent = structured;
  return res;
}

export function errorResult(text: string): McpToolResult {
  return { content: [{ type: 'text', text }], isError: true };
}

/**
 * 把工具的入参 schema 统一处理成 **passthrough** 的 ZodObject。
 *
 * ⚠ 为什么必须 passthrough：
 * MCP SDK 在调用工具前会按 inputSchema 做一次 zod 校验，而 zod 对未声明的键
 * 默认是 **strip（直接删掉）**。网关会在参数里注入 `__ctx`（调用者身份：
 * 租户 / 部门 / 密级 / 角色），MCP 层靠它做「召回前过滤」（见 5.2 最高优先级）。
 * 一旦被 strip，`__ctx` 就丢失，`ctxFrom()` 只能退化成硬编码默认值
 * （t-default / dept-general / internal / anonymous）——
 * 表现是「过滤看起来生效、实际按固定身份过滤」，越权与漏召回都会出现。
 *
 * zod 的 passthrough 保留未声明的键，正好满足需求。
 */
function toPassthroughSchema(inputSchema: ZodRawShape | ZodTypeAny | undefined): ZodTypeAny {
  if (!inputSchema) return z.object({}).passthrough();
  // 已经是 ZodObject —— 直接补 passthrough
  if (inputSchema instanceof z.ZodObject) return inputSchema.passthrough();
  // raw shape —— 包一层 object 再 passthrough
  return z.object(inputSchema as ZodRawShape).passthrough();
}

/** 注册工具到 McpServer */
export function registerTools(server: McpServer, tools: McpToolDef[]): void {
  for (const t of tools) {
    server.registerTool(
      t.name,
      {
        title: t.title ?? t.name,
        description: t.description,
        inputSchema: toPassthroughSchema(t.inputSchema) as any,
        ...(t.meta ? { _meta: t.meta as any } : {}),
      },
      async (args: any) => {
        try {
          const out = await t.handler(args ?? {});
          return out as any;
        } catch (err: any) {
          log.error('工具执行失败', { tool: t.name, error: String(err?.stack ?? err) });
          return errorResult(`工具 ${t.name} 执行失败：${err?.message ?? err}`) as any;
        }
      },
    );
  }
}

/**
 * 启动无状态 MCP HTTP Server。
 */
export function startMcpHttpServer(opts: {
  name: string;
  version: string;
  port: number;
  path?: string;
  tools: McpToolDef[];
  /**
   * 监听地址。
   *
   * 默认 0.0.0.0（容器内需要被同网络的其它容器按服务名访问；
   * compose 的 mcp-hub 服务也显式声明 MCP_HUB_HOST=0.0.0.0）；
   * 以宿主进程方式运行时必须设 MCP_HUB_HOST=127.0.0.1 收口到回环，
   * 避免 MCP 工具目录直接暴露在局域网/公网上。
   */
  host?: string;
  /**
   * **外部 MCP 的身份断言校验**（Batch 2 / C4）。
   *
   * 配了它 = 本 Server 处于**外部信任域**：
   * - 每个请求必须带 `__assertion`（签名断言），否则 **401**；
   * - 断言校验通过后，**覆盖**请求体里的 `__ctx` ——
   *   客户端自带的 `__ctx`（哪怕是伪造的）一律作废；
   * - 断言过期 / audience 不对 / 验签失败 / **重放** → **401**，并给出原因类别。
   *
   * 不配它 = 内部信任域，行为与 C4 之前完全一致（明文 `__ctx`）。
   */
  assertion?: {
    /** HS256 共享密钥（单把的便捷写法）。 */
    secret?: string;
    /**
     * HS256 共享密钥（**多把**）—— **任一把**验过即可。
     *
     * ⚠ 与 `secret` **并存**时两把都有效 ⇒ 不存在「哪个为准」的两套真相。
     */
    secrets?: string[];
    /** ES256 验证公钥（PEM SPKI，单把便捷写法）。 */
    publicKey?: string;
    /** ES256 验证公钥（**多把**）—— 轮换窗口内任一把验过即可。 */
    publicKeys?: string[];
    /** 期望的 audience。 */
    audience: string;
    /** 防重放守卫（不给就不防重放）。 */
    replayGuard?: McpAssertionReplayGuard;
  };
}): Promise<http.Server> {
  const path = opts.path ?? '/mcp';
  const host = opts.host ?? process.env.MCP_HUB_HOST ?? '0.0.0.0';
  const assertionSecrets = opts.assertion?.secrets
    ?? (opts.assertion?.secret ? [opts.assertion.secret] : []);
  const assertionPublicKeys = opts.assertion?.publicKeys
    ?? (opts.assertion?.publicKey ? [opts.assertion.publicKey] : []);
  if (opts.assertion && assertionSecrets.length === 0 && assertionPublicKeys.length === 0) {
    throw new Error('MCP 服务端断言配置缺少 secret/secrets 或 publicKey/publicKeys');
  }

  const app = express();
  app.use(express.json({ limit: '8mb' }));

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true, server: opts.name, tools: opts.tools.length });
  });

  // 内部指标（Prometheus 文本）：知识库检索共享缓存命中/失效/降级计数；仅内部网络端口暴露，无凭据。
  app.get('/metrics', (_req, res) => {
    res.type('text/plain; version=0.0.4; charset=utf-8').send(`${renderSearchCacheMetrics().join('\n')}\n`);
  });

  app.post(path, async (req, res) => {
    // —— 外部信任域：先校验身份断言，再进 MCP 协议。
    //
    // 断言随**这一次工具调用**走，放在 JSON-RPC 信封的
    // `params.arguments.__assertion` 里（不是 HTTP 头）——
    // 这样每次调用都能带**全新**的 jti（防重放的前提）。
    //
    // **只有 `tools/call` 需要断言**：
    // `initialize` / `tools/list` 这类请求不带用户数据（工具目录是公开形状），
    // 要求它们带断言只会让协议握手失败。
    // 而工具**只能**通过 `tools/call` 被调用 —— 其它 method 到不了工具处理器。
    if (opts.assertion) {
      // JSON-RPC 批量请求（body 是数组）**同样**要逐条校验：
      // 只认单个信封时，`envelope.method` 对数组恒为 undefined ⇒ 整批 `tools/call`
      // 绕过断言、直接带着请求方伪造的 `__ctx` 进工具处理器（SDK 支持批量分发）。
      const rawBody: unknown = req.body ?? {};
      const batch = Array.isArray(rawBody);
      const envelopes = (batch ? rawBody : [rawBody]) as unknown[];
      for (const item of envelopes) {
        const envelope = (item ?? {}) as Record<string, unknown>;
        if (envelope.method !== 'tools/call') continue;
        const params = (envelope.params ?? {}) as Record<string, unknown>;
        const args = (params.arguments ?? {}) as Record<string, unknown>;
        try {
          const identity = await verifyMcpAssertion(
            typeof args[MCP_ASSERTION_PARAM] === 'string'
              ? (args[MCP_ASSERTION_PARAM] as string)
              : undefined,
            {
              audience: opts.assertion.audience,
              // —— **全部**密钥逐把试（任一把验过即可）——
              //    密钥轮换窗口内，旧的断言仍要能验过；ES256 用公钥按 header alg 分支。
              secrets: assertionSecrets,
              publicKeys: assertionPublicKeys,
              replayGuard: opts.assertion.replayGuard,
            },
          );
          // **覆盖** `__ctx` —— 客户端自带的明文身份（哪怕伪造的）一律作废。
          args.__ctx = ctxFromAssertionIdentity(identity);
          // 断言本身用完即弃：不让它继续躺在工具参数里被工具读到。
          delete args[MCP_ASSERTION_PARAM];
          params.arguments = args;
          envelope.params = params;
        } catch (err) {
          const problem = err instanceof McpAssertionError ? err.problem : 'malformed';
          log.warn('MCP 身份断言校验失败', { server: opts.name, problem });
          if (!res.headersSent) {
            res.status(401).json({
              error: 'mcp_assertion_rejected',
              problem,
              message: err instanceof Error ? err.message : String(err),
            });
          }
          return;
        }
      }
      // 校验全部通过后回写（逐条对象已被就地修改；批量时数组本身也改了）。
      req.body = batch ? envelopes : envelopes[0];
    }

    const server = new McpServer({ name: opts.name, version: opts.version });
    registerTools(server, opts.tools);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      log.error('MCP 请求处理失败', { error: String(err) });
      if (!res.headersSent) res.status(500).json({ error: String(err) });
    }
  });

  return new Promise((resolve) => {
    const httpServer = app.listen(opts.port, host, () => {
      log.info('MCP Server 已启动', {
        name: opts.name,
        port: opts.port,
        host,
        path,
        tools: opts.tools.length,
        // 外部信任域必须**可见** —— 否则没人知道它在校验断言。
        assertion: opts.assertion ? 'required' : 'off',
      });
      resolve(httpServer);
    });
  });
}

/** 常用 zod schema 片段 */
export const zod = {
  string: (desc: string) => z.string().describe(desc),
  number: (desc: string) => z.number().describe(desc),
  boolean: (desc: string) => z.boolean().describe(desc),
  enumOf: (values: string[], desc: string) => z.enum(values as [string, ...string[]]).describe(desc),
  optional: <T extends z.ZodTypeAny>(s: T) => s.optional(),
};
