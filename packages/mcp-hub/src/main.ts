/**
 * MCP Hub 入口 —— 启动三个 MCP Server（文档检索 / ChatBI / 业务系统）。
 *
 * 生产形态由 RAGFlow / DB-GPT / 业务 MCP 容器承担（见 deploy/compose）；
 * 本实现提供功能等价、接口一致的本地服务，用于 POC 与端到端联调。
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import {
  assertInternalMcpAssertionConfigured,
  config,
  createLogger,
  MemoryCache,
  RedisCache,
  resolveInternalAssertionSecret,
  storeReplayGuard,
  type Cache,
  type McpAssertionReplayGuard,
} from '@eap/platform-core';
import { startMcpHttpServer } from './server-base.js';
import { chunkSearchText, createKnowledgeTools } from './servers/knowledge.js';
import { createSkillTools } from './servers/skills.js';
import { createChatbiTools } from './servers/chatbi.js';
import { createBusinessTools } from './servers/business.js';
import { InfinityClient } from './retrieval/infinity.js';
import { TeiReranker } from './retrieval/rerank.js';
import { HttpVisualClient } from './retrieval/visual.js';
import { TeiClient } from './retrieval/tei.js';

const log = createLogger('mcp-hub');

const DATA_DIR = process.env.EAP_DATA_DIR ?? './data';
const CHATBI_DB = process.env.CHATBI_DB_PATH ?? `${DATA_DIR}/chatbi.db`;

const REGIONS = ['华东', '华北', '华南', '西南'];
const DEPTS = ['直销部', '渠道部', '大客户部'];
const CUSTOMERS = ['星海科技', '云图信息', '天工制造', '恒信物流', '锦程贸易', '锐思医疗'];
const STATUSES = ['paid', 'paid', 'paid', 'paid', 'pending', 'refunded'];

/** 构造 ChatBI 演示数据集 */
export function seedChatbiDatabase(dbPath: string): void {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  const hasOrders = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='orders'").get();
  if (hasOrders && process.env.CHATBI_RESET_DEMO !== 'true') {
    db.close();
    log.info('ChatBI 数据库已存在，保留现有数据', { dbPath });
    return;
  }
  db.exec(`
    DROP TABLE IF EXISTS orders;
    DROP TABLE IF EXISTS invoices;
    DROP TABLE IF EXISTS payments;
    CREATE TABLE orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_date TEXT NOT NULL,
      region TEXT NOT NULL,
      dept TEXT NOT NULL,
      customer TEXT NOT NULL,
      amount REAL NOT NULL,
      status TEXT NOT NULL
    );
    CREATE TABLE invoices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_date TEXT NOT NULL,
      order_id INTEGER NOT NULL,
      amount REAL NOT NULL,
      status TEXT NOT NULL
    );
    CREATE TABLE payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      payment_date TEXT NOT NULL,
      invoice_id INTEGER NOT NULL,
      amount REAL NOT NULL
    );
  `);

  const insertOrder = db.prepare(
    'INSERT INTO orders (order_date, region, dept, customer, amount, status) VALUES (?,?,?,?,?,?)',
  );
  const insertInvoice = db.prepare(
    'INSERT INTO invoices (invoice_date, order_id, amount, status) VALUES (?,?,?,?)',
  );
  const insertPayment = db.prepare(
    'INSERT INTO payments (payment_date, invoice_id, amount) VALUES (?,?,?)',
  );

  // 确定性伪随机，保证结果可复现
  let seed = 20241118;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };

  const tx = db.transaction(() => {
    for (let m = 0; m < 12; m++) {
      const month = String(m + 1).padStart(2, '0');
      for (let i = 0; i < 22; i++) {
        const day = String(1 + Math.floor(rnd() * 28)).padStart(2, '0');
        const date = `2024-${month}-${day}`;
        const region = REGIONS[Math.floor(rnd() * REGIONS.length)];
        const dept = DEPTS[Math.floor(rnd() * DEPTS.length)];
        const customer = CUSTOMERS[Math.floor(rnd() * CUSTOMERS.length)];
        const amount = Math.round((8000 + rnd() * 240000) * 100) / 100;
        const status = STATUSES[Math.floor(rnd() * STATUSES.length)];
        const info = insertOrder.run(date, region, dept, customer, amount, status);
        const orderId = Number(info.lastInsertRowid);

        if (status !== 'refunded' && rnd() > 0.25) {
          const invDate = `2024-${month}-${String(Math.min(28, Number(day) + 3)).padStart(2, '0')}`;
          const inv = insertInvoice.run(invDate, orderId, Math.round(amount * 1.13 * 100) / 100, 'issued');
          if (rnd() > 0.3) {
            const payDate = `2024-${month}-${String(Math.min(28, Number(day) + 8)).padStart(2, '0')}`;
            insertPayment.run(payDate, Number(inv.lastInsertRowid), Math.round(amount * 1.13 * 100) / 100);
          }
        }
      }
    }
  });
  tx();
  db.close();
  log.info('ChatBI 演示数据集已生成', { dbPath });
}

/**
 * 读内部 MCP 的断言密钥（门控契约 §3 第 10 条）。
 *
 * 与外部 MCP 的差别：**一把密钥、一个 audience**（内部是同一个信任域）。
 *
 * 判读逻辑在**平台层**（`resolveInternalAssertionSecret`）——
 * 网关与 MCP Hub 共用一份，不各写一套。
 *
 * @returns 给 `startMcpHttpServer` 的 `assertion` 选项；没配则返回 `undefined`
 *   （= 保持明文 `__ctx` 的现状）。
 * @throws 配了却读不了 / 缺条目时抛错 —— **不静默回落到明文**。
 */
export function resolveInternalAssertion(
  replayGuard: McpAssertionReplayGuard,
  configuredPath: string = config.mcp.internalAssertionKeysFile,
): {
  secret?: string;
  secrets: string[];
  publicKey?: string;
  publicKeys?: string[];
  audience: string;
  replayGuard: McpAssertionReplayGuard;
} | undefined {
  // —— 生产环境**必须**有断言密钥，否则拒绝启动（fail closed）。
  assertInternalMcpAssertionConfigured();

  const path = configuredPath.trim();
  if (!path) {
    log.warn('内部 MCP 未配身份断言密钥 —— 明文 `__ctx` 可被同网络容器伪造', {
      env: process.env.EAP_ENVIRONMENT ?? 'local',
    });
    return undefined;
  }
  const resolved = resolveInternalAssertionSecret(path);
  if (!resolved.ok) {
    // 配了却读不了 → **拒绝启动**（不静默回落到明文）。
    throw new Error(resolved.message);
  }
  // —— HS256：全部共享密钥（第一把签发、其余轮换验签）；ES256：只用派生公钥验签。
  return {
    ...(resolved.secrets.length > 0 ? { secret: resolved.secrets[0]!, secrets: resolved.secrets } : { secrets: [] }),
    ...(resolved.publicKeys.length > 0
      ? { publicKey: resolved.publicKeys[0], publicKeys: resolved.publicKeys }
      : {}),
    audience: resolved.audience,
    replayGuard,
  };
}

async function main() {
  const dataDir = process.env.EAP_DATA_DIR ?? './data';
  mkdirSync(dataDir, { recursive: true });

  // ChatBI 演示库
  const chatbiDb = process.env.CHATBI_DB_PATH ?? `${dataDir}/chatbi.db`;
  // 播种**必须显式开关**：生产启动自动落一份演示销售数据 = 数据污染 + 合规噪音。
  // 本地演示用 CHATBI_SEED_DEMO=true 打开。
  if ((process.env.CHATBI_SEED_DEMO ?? 'false').toLowerCase() === 'true') {
    seedChatbiDatabase(chatbiDb);
  } else {
    log.info('未开启 CHATBI_SEED_DEMO，跳过 ChatBI 演示数据播种', { dbPath: chatbiDb });
  }

  // 知识库元数据存储 —— 必须与网关用同一份（STORE_KIND 切换 PG / SQLite），
  // 否则 MCP 侧看到的知识库与网关侧不一致。
  // 走平台统一的工厂：配了 PG 却没给连接串时**启动直接失败**，不静默回落 SQLite。
  const { createMetadataStore } = await import('@eap/platform-core');
  type KnowledgeDoc = import('@eap/platform-core').KnowledgeDoc;
  const store = createMetadataStore({
    sqlitePath: process.env.STORE_SQLITE_PATH ?? `${dataDir}/platform.db`,
  });
  await store.init();

  // —— Infinity 检索引擎 + TEI 本地嵌入（可选，见 4.2）
  //     未配置或不可用时，knowledge 自动回退本地 BM25，不影响可用性
  const infinityUrl = process.env.INFINITY_BASE_URL ?? '';
  type SyncResult = { synced: number; embedded: number; total: number; tenants: number };
  /** 全量同步函数 —— init() 之前声明，供 InfinityClient 重建回调复用 */
  let syncRef: (() => Promise<SyncResult>) | undefined;
  let rebuiltResult: SyncResult | undefined;
  const infinity = infinityUrl
    ? new InfinityClient({
        baseUrl: infinityUrl,
        database: process.env.INFINITY_DATABASE ?? 'eap_kb',
        table: process.env.INFINITY_TABLE ?? 'eap_knowledge_chunks',
        dimensions: Number(process.env.TEI_EMBED_DIMENSIONS ?? 0),
        timeoutMs: Number(process.env.INFINITY_TIMEOUT_MS ?? 30_000),
        // 表被重建（DELETE + CREATE）会清空全部数据；回灌不完整时必须让重建失败，
        // 由 InfinityClient 将引擎标记为不可用，检索随后回退到实时主库。
        onRebuild: async () => {
          const result = await syncRef?.();
          if (!result) throw new Error('知识库同步函数尚未初始化');
          if (result.synced !== result.total) {
            throw new Error(`知识库重建后回灌不完整：${result.synced}/${result.total}`);
          }
          rebuiltResult = result;
        },
      })
    : undefined;
  const teiBase = process.env.TEI_BASE_URL ?? '';
  const tei = teiBase
    ? new TeiClient({
        baseUrl: teiBase,
        queryPrefix: process.env.TEI_QUERY_PREFIX ?? '',
        passagePrefix: process.env.TEI_PASSAGE_PREFIX ?? '',
      })
    : undefined;

  // —— P1 Reranker（TEI /rerank）与 P2/P3 视觉检索（多模态 embedding 服务）：默认关闭 ——
  const reranker =
    process.env.KNOWLEDGE_RERANK_ENABLED === 'true' && process.env.KNOWLEDGE_RERANK_URL
      ? new TeiReranker({
          baseUrl: process.env.KNOWLEDGE_RERANK_URL,
          timeoutMs: Number(process.env.KNOWLEDGE_RERANK_TIMEOUT_MS ?? 10_000),
        })
      : undefined;
  const visual = 
    process.env.KNOWLEDGE_VISUAL_ENABLED === 'true' && process.env.KNOWLEDGE_VISUAL_URL
      ? new HttpVisualClient({
          baseUrl: process.env.KNOWLEDGE_VISUAL_URL,
          timeoutMs: Number(process.env.KNOWLEDGE_VISUAL_TIMEOUT_MS ?? 20_000),
        })
      : undefined;
  if (reranker) log.info('知识检索重排已启用', { url: process.env.KNOWLEDGE_RERANK_URL });
  if (visual) log.info('知识库视觉检索已启用', { url: process.env.KNOWLEDGE_VISUAL_URL });

  if (infinity) {
    const syncOnce = async (): Promise<SyncResult> => {
      // 重建可能发生在运行期，必须读取当前主库，不能复用启动时的快照。
      const tenants = await store.listTenants();
      const docs: KnowledgeDoc[] = [];
      for (const t of tenants) {
        docs.push(...(await store.listKnowledgeDocs(t.id)));
      }
      for (const t of tenants) {
        await infinity.deleteByFilter(`tenant_id = '${t.id.replace(/'/g, "''")}'`);
      }
      let synced = 0;
      let embedded = 0;
      const passagePrefix = process.env.TEI_PASSAGE_PREFIX ?? '';
      const embed = async (text: string): Promise<number[] | undefined> => {
        if (!(tei && infinity.capabilities.vector)) return undefined;
        try {
          const vector = (await tei.embed([`${passagePrefix}${text}`]))[0];
          if (vector?.length) embedded++;
          return vector;
        } catch {
          return undefined;
        }
      };
      for (const d of docs) {
        // 块级回灌：PDF 文档按 child 分块写行；纯文本文档（无分块）合成一行兼容。
        const chunks = await store.listKnowledgeChunks(d.tenantId, d.id, 'child').catch(() => []);
        let done = false;
        if (chunks.length) {
          const rows = [];
          for (const chunk of chunks) {
            rows.push({
              docId: d.id,
              tenantId: d.tenantId,
              deptId: d.deptId,
              sensitivity: d.sensitivity,
              title: d.title,
              content: chunk.content,
              updatedAt: d.updatedAt,
              chunkId: chunk.id,
              parentId: chunk.parentId ?? null,
              chunkIndex: chunk.chunkIndex,
              sectionPath: chunk.sectionPath ?? null,
              pageNo: chunk.pageNo ?? null,
              pageEnd: chunk.pageEnd ?? null,
              chunkType: chunk.chunkType,
              embedding: await embed(chunkSearchText(d.title, chunk.sectionPath, chunk.pageNo, chunk.content)),
            });
          }
          done = await infinity.replaceDocument(
            {
              docId: d.id,
              tenantId: d.tenantId,
              deptId: d.deptId,
              sensitivity: d.sensitivity,
              title: d.title,
              updatedAt: d.updatedAt,
            },
            rows,
          );
        } else {
          done = await infinity.upsert({
            docId: d.id,
            tenantId: d.tenantId,
            deptId: d.deptId,
            sensitivity: d.sensitivity,
            title: d.title,
            content: d.content,
            updatedAt: d.updatedAt,
            embedding: await embed(`${d.title}\n${d.content}`),
          });
        }
        if (done) synced++;
      }
      return { synced, embedded, total: docs.length, tenants: tenants.length };
    };
    syncRef = syncOnce;

    // init 放在 syncOnce 之后 —— init 内部若因维度不符重建表，
    // 重建回调会立刻调用 syncOnce 把当前主库数据灌回来。
    const ok = await infinity.init();
    if (ok) {
      let result = rebuiltResult ?? (await syncOnce());
      if (result.synced < result.total) {
        log.warn('知识库同步不完整，重建检索表后重试', { synced: result.synced, total: result.total });
        rebuiltResult = undefined;
        if (await infinity.recreateTable()) {
          result = rebuiltResult ?? (await syncOnce());
        }
      }

      log.info('知识库已同步至 Infinity', {
        tenants: result.tenants,
        total: result.total,
        synced: result.synced,
        embedded: result.embedded,
        available: infinity.isAvailable,
        ...infinity.capabilities,
      });
    }
  }

  // —— **内部 MCP 的身份断言**（门控契约 §3 第 10 条）。
  //
  //    内部 MCP Server 监听 `0.0.0.0`（容器内必须如此，同网络容器按服务名互访）
  //    → **同网络其它容器**都能连上它 → 以前它**直接信任明文 `__ctx`** →
  //    伪造方只要不写 `missing_attributes` 就能冒充「已确认身份」，
  //    把部门、密级、写入限制一起绕开。
  //
  //    配了密钥文件 → 内部 MCP 也**要求**签名断言（收不到就 401），
  //    并用断言里的身份**覆盖**请求体里的明文 `__ctx`。
  //    没配 → 保持现状（明文），但**生产环境拒绝启动**（见 `resolveInternalAssertion`）。
  const internalAssertion = resolveInternalAssertion(storeReplayGuard(store));

  const chatbiEnabled = (process.env.CHATBI_ENABLED ?? 'false').toLowerCase() === 'true';
  // 技能正文工具：**只在开关打开时注册（默认开）** —— 关着就是只有目录、取不到正文
  // （目录进系统提示，正文取不到）；打开后模型可以自行取技能正文
  // （对齐官方 AgentScope 的内置 Skill 工具）。
  // 开关走 platform-core 的 config（单一来源，别在各处各读一遍 env）。
  const skillAutoInvoke = config.agent.skillAutoInvoke;
  // 知识库检索结果共享缓存（生产 Redis，多副本共享；不可用时降级进程内）。
  let searchCache: Cache =
    config.cache.kind === 'redis' ? new RedisCache(config.cache.redisUrl) : new MemoryCache();
  try {
    await searchCache.init();
  } catch (err) {
    log.warn('MCP Hub 检索缓存初始化失败，降级为进程内缓存', { error: String(err) });
    searchCache = new MemoryCache('Redis 初始化失败，当前使用进程内缓存');
    await searchCache.init();
  }
  const servers = [
    await startMcpHttpServer({
      name: 'eap-knowledge',
      version: '1.0.0',
      port: Number(process.env.MCP_KNOWLEDGE_PORT ?? 8091),
      tools: [
        ...createKnowledgeTools(store, {
          infinity,
          tei,
          rerank: reranker,
          visual,
          rerankMaxCandidates: Number(process.env.KNOWLEDGE_RERANK_MAX_CANDIDATES ?? 20) || 20,
          cache: searchCache,
        }),
        ...(skillAutoInvoke ? createSkillTools(store) : []),
      ],
      assertion: internalAssertion,
    }),
    // ChatBI 查数工具操作的是**一份共享库**（无租户/部门维度）⇒ 默认不注册，
    // 需要时用 CHATBI_ENABLED=true 显式打开（本地演示栈在 compose 里显式打开）。
    ...(chatbiEnabled
      ? [await startMcpHttpServer({
        name: 'eap-chatbi',
        version: '1.0.0',
        port: Number(process.env.MCP_CHATBI_PORT ?? 8092),
        tools: createChatbiTools(chatbiDb),
        assertion: internalAssertion,
      })]
      : []),
    await startMcpHttpServer({
      name: 'eap-business',
      version: '1.0.0',
      port: Number(process.env.MCP_BUSINESS_PORT ?? 8093),
      tools: createBusinessTools(),
      assertion: internalAssertion,
    }),
  ];

  // 报**实际**引擎（store.kind），与网关的启动日志口径一致 ——
  // 三者共用同一份元数据，日志里出现不同引擎就说明配错了。
  log.info('MCP Hub 全部就绪', { dataDir, store: store.kind });

  // —— 优雅关停：滚动更新时先把在途工具调用排空，再关存储连接。
  //    之前没有信号处理 ⇒ SIGTERM 直接硬切，在途调用与 PG 连接都不收尾。
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    log.info('正在关闭 MCP Hub');
    try {
      await Promise.all(servers.map((srv) => new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 10_000);
        timer.unref?.();
        srv.close(() => {
          clearTimeout(timer);
          resolve();
        });
        srv.closeIdleConnections?.();
      })));
      await searchCache.close();
      await store.close();
    } catch (err) {
      log.error('关停过程出错，强制退出', { error: String(err) });
    } finally {
      process.exit(0);
    }
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  // 进程级兜底：漏网 rejection 记日志后继续服务，避免一次偶发异常让三个 server 同时下线
  process.on('unhandledRejection', (reason) => {
    log.error('未处理的 Promise rejection', { error: String(reason), stack: reason instanceof Error ? reason.stack : undefined });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    log.error('MCP Hub 启动失败', { error: String(err?.stack ?? err) });
    process.exit(1);
  });
}
