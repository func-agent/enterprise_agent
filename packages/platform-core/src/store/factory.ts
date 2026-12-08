/**
 * 元数据存储工厂 —— 网关 / Agent Core / MCP Hub 三个服务共用同一份元数据，
 * 因此**必须**走同一个工厂创建。
 *
 * 历史上三处各写了一遍选择逻辑：
 *   `config.store.kind === 'postgres' && config.store.postgresUrl ? Pg : Sqlite`
 * 后果是「配了 PG 但连接串缺失 → 静默回落到 SQLite」这条路径没有任何地方拦得住：
 * 启动不报错、健康检查正常、多副本各写各的本地文件，问题要到数据对不上时才暴露。
 * 收敛到工厂后，这个守卫只写一次。
 */
import { config } from '../config.js';
import { SqliteMetadataStore, type MetadataStore } from './metadata.js';
import { PgMetadataStore } from './pg.js';

export interface MetadataStoreOptions {
  /**
   * SQLite 文件路径覆盖。
   *
   * MCP Hub 的数据目录由 `EAP_DATA_DIR` 决定，与网关用的相对路径默认值不同，
   * 因此允许调用方覆盖；不传就用 `STORE_SQLITE_PATH`（缺省 `./data/platform.db`）。
   */
  sqlitePath?: string;
}

/**
 * 按 `STORE_KIND` 创建元数据存储。
 *
 * @throws 当 `STORE_KIND=postgres` 但 `POSTGRES_URL` 为空 —— 宁可启动失败，
 *   也不能静默换成 SQLite：多副本下那等于数据分裂，且没有任何外部信号。
 */
export function createMetadataStore(options: MetadataStoreOptions = {}): MetadataStore {
  const { kind, postgresUrl } = config.store;
  if (kind === 'postgres') {
    if (!postgresUrl) {
      throw new Error(
        'STORE_KIND=postgres 但 POSTGRES_URL 为空：拒绝回落到 SQLite'
        + '（多副本会各写各的本地库，且健康检查不会报错）。'
        + '请配置 POSTGRES_URL，或把 STORE_KIND 改回 metadata。',
      );
    }
    return new PgMetadataStore(postgresUrl);
  }
  return new SqliteMetadataStore(options.sqlitePath ?? config.store.sqlitePath);
}
