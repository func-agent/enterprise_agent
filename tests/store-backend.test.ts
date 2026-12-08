/**
 * 存储后端选择的契约。
 *
 * 历史实现是三处各写一遍
 *   `config.store.kind === 'postgres' && config.store.postgresUrl ? Pg : Sqlite`
 * 于是「配了 PG 却没有连接串 → 静默回落到 SQLite」这条路径没有任何地方拦得住：
 * 启动不报错、健康检查正常，多副本各写各的本地文件，问题要到数据对不上时才暴露。
 *
 * 现在收敛到平台工厂，守卫只写一次，并且：
 *   1. 错配必须**启动失败**；
 *   2. 实例必须能报出**实际**引擎（不报配置里的请求值）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import {
  config,
  createMetadataStore,
  PgMetadataStore,
  SqliteMetadataStore,
} from '../packages/platform-core/src/index.js';
import { mutableConfig } from './helpers/mutable-config.js';

/** 可变视图：运行时仍是同一个 config 对象，只放开类型层的 readonly。 */
const cfg = mutableConfig(config);

const originalKind = config.store.kind;
const originalUrl = config.store.postgresUrl;

afterEach(() => {
  cfg.store.kind = originalKind;
  cfg.store.postgresUrl = originalUrl;
});

describe('元数据存储后端选择', () => {
  it('档位 metadata 落地为 SQLite', async () => {
    cfg.store.kind = 'metadata';
    cfg.store.postgresUrl = '';
    const store = createMetadataStore({ sqlitePath: ':memory:' });
    try {
      expect(store).toBeInstanceOf(SqliteMetadataStore);
      expect(store.kind).toBe('sqlite');
    } finally {
      await store.close();
    }
  });

  it('档位 postgres 且给了连接串时落地为 PostgreSQL', async () => {
    cfg.store.kind = 'postgres';
    cfg.store.postgresUrl = 'postgres://eap:eap@127.0.0.1:5432/eap';
    const store = createMetadataStore();
    try {
      expect(store).toBeInstanceOf(PgMetadataStore);
      expect(store.kind).toBe('postgres');
    } finally {
      // 只是建连池，不建连；close 保证不留悬挂句柄。
      await store.close();
    }
  });

  it('档位 postgres 但连接串为空时直接报错，不静默回落到 SQLite', () => {
    cfg.store.kind = 'postgres';
    cfg.store.postgresUrl = '';
    expect(() => createMetadataStore()).toThrow(/POSTGRES_URL/);
    // 报错信息要说明为什么不能回落 —— 否则运维只会看到一句"连接失败"。
    expect(() => createMetadataStore()).toThrow(/拒绝回落到 SQLite/);
  });

  it('档位 postgres 时调用方给的 SQLite 路径不会把后端偷换成 SQLite', () => {
    cfg.store.kind = 'postgres';
    cfg.store.postgresUrl = 'postgres://eap:eap@127.0.0.1:5432/eap';
    const store = createMetadataStore({ sqlitePath: ':memory:' });
    expect(store.kind).toBe('postgres');
    void store.close();
  });
});

describe('三个服务入口都走统一工厂', () => {
  /** 网关 / Agent Core / MCP Hub —— 三者共用同一份元数据，必须走同一个工厂。 */
  const ENTRIES = [
    '../packages/gateway/src/context.ts',
    '../packages/agent-core/src/main.ts',
    '../packages/mcp-hub/src/main.ts',
  ];

  it('服务入口调用 createMetadataStore，不再各自内联选后端', async () => {
    for (const entry of ENTRIES) {
      const source = await readFile(new URL(entry, import.meta.url), 'utf8');
      expect(source, entry).toContain('createMetadataStore(');
      // 旧的内联写法是「静默回落」的源头，不能再出现在任何服务入口里。
      expect(source, entry).not.toMatch(/kind\s*===\s*'postgres'\s*&&/);
    }
  });

  it('反向对照：判据能抓住旧的内联写法', () => {
    // 把工厂换成旧写法，这条守卫必须变红 —— 否则它就是「以为有检查」。
    const legacy = "config.store.kind === 'postgres' && config.store.postgresUrl\n    ? new PgMetadataStore(...)";
    expect(legacy).toMatch(/kind\s*===\s*'postgres'\s*&&/);
    expect(legacy).not.toContain('createMetadataStore(');
  });
});
