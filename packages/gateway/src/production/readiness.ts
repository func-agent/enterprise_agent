/**
 * 生产配置准入与 readiness 报告（Batch 1 / B7）。
 *
 * ── 为什么要有这个 ─────────────────────────────────────────────────────────────
 *
 * 现在平台有一堆**局部**的 fail-closed 规则：出网代理缺失拒绝启动、
 * `STORE_KIND=postgres` 却没给连接串拒绝启动、开发模式在生产必须关……
 * 但它们各管各的，运维要回答「这台机器现在能不能上生产」时，
 * 只能把规则挨个翻一遍，而且**翻不出来的是沉默的**——
 * 没配的东西不会报错，只会「不生效」。
 *
 * readiness 报告要解决的就是这件事：**把准入规则汇总成一张可检查、可审计的表**，
 * 每条都有明确结论（ok / blocker / warning / not_applicable）和原因，
 * 缺配置时必须显式说「这条不适用」或「这是 blocker」，
 * **不能因为「没配」就当作「没问题」**。
 *
 * ── 三条硬规矩 ────────────────────────────────────────────────────────────────
 *
 * 1. **不打印密钥**。报告里只出现「是否配置」「是否可达」，
 *    绝不出现主密钥、代理口令、Provider 凭证的任何片段。
 * 2. **每条都有理由**。没有理由的结论无法审计，等于没结论。
 * 3. **未启用的可选依赖不误报 blocker**。没装 Infinity、没配 MinIO，
 *    在没用它们的部署形态里就是 `not_applicable`，
 *    只有「配了但坏了」才是 blocker。
 *
 * ── 与启动守卫的分工 ──────────────────────────────────────────────────────────
 *
 * 启动守卫是**硬拦截**（不满足就不许起）；readiness 是**报告**（告诉你差在哪）。
 * 两者不重复：启动守卫已经拦住的项，readiness 仍然要报出来，
 * 因为「为什么起不来」需要一份可读的清单，而不是一个启动异常。
 */
import { partitionExampleSecretItems, type ExampleSecretItemId } from '@eap/platform-core';

/** 准入结论。 */
export type ReadinessStatus = 'ok' | 'blocker' | 'warning' | 'not_applicable';

/** 准入维度 —— 与「readiness 分项反映身份、数据库、检索、对象存储和模型」对齐。 */
export type ReadinessCategory =
  | 'identity'
  | 'database'
  | 'retrieval'
  | 'object_storage'
  | 'models'
  | 'network'
  | 'credentials'
  | 'operations';

/** 单条准入结论。 */
export interface ReadinessItem {
  /** 稳定标识，便于脚本与测试引用。 */
  id: string;
  category: ReadinessCategory;
  title: string;
  status: ReadinessStatus;
  /** 为什么是这个结论 —— **必须能审计**，不能只写结论。 */
  reason: string;
}

/** 报告本体。 */
export interface ReadinessReport {
  /** 部署环境（local / prod / production / staging …） */
  environment: string;
  /** 是否按生产口径判定。 */
  production: boolean;
  /** 整体是否可进生产：没有 blocker 才算。 */
  ready: boolean;
  blockers: number;
  warnings: number;
  items: ReadinessItem[];
}

/** 判定生产口径的环境名。 */
export function isProductionEnvironment(env: string): boolean {
  return /^(prod|production|staging)$/i.test(env);
}

/** 构造一条结论。 */
function item(
  id: string,
  category: ReadinessCategory,
  title: string,
  status: ReadinessStatus,
  reason: string,
): ReadinessItem {
  return { id, category, title, status, reason };
}

/**
 * 计算「可解析的 provider 名集合」。
 *
 * **必须与路由器的解析口径一致**（见 `packages/gateway/src/llm/router.ts`）：
 * - 普通 provider 走 `providers.get(name)` —— 只有注册进 `adapters` 的才算；
 * - `'tei'` 走**专门分支**（嵌入模型），只要 TEI 适配器存在就算可解析。
 *
 * 少算 `'tei'` 会把「嵌入模型指向 TEI」误报成悬空引用 ——
 * 这正是 B7 明令禁止的「未启用的可选依赖误报 blocker」。
 *
 * @param adapters 已注册的 provider 名
 * @param hasTei TEI 适配器是否存在
 */
export function resolvableProviders(adapters: string[], hasTei: boolean): Set<string> {
  const set = new Set(adapters);
  if (hasTei) set.add('tei');
  return set;
}

/**
 * 汇总报告。
 *
 * @param items 各条结论
 * @param environment 部署环境
 */
export function summarizeReadiness(items: ReadinessItem[], environment: string): ReadinessReport {
  const blockers = items.filter((i) => i.status === 'blocker').length;
  const warnings = items.filter((i) => i.status === 'warning').length;
  return {
    environment,
    production: isProductionEnvironment(environment),
    ready: blockers === 0,
    blockers,
    warnings,
    items,
  };
}

/** 检查项依赖的外部事实 —— 由调用方注入，便于测试与「离线判定」两种用法。 */
export interface ReadinessFacts {
  environment: string;
  /** 生产必须关闭开发登录。 */
  devMode: boolean;
  /** OIDC issuer / JWKS 地址（空 = 没配 OIDC）。 */
  jwksUri: string;
  /** JWKS 是否可达（由调用方实际探测得出）。 */
  jwksReachable: boolean | null;
  /** 存储档位（运维写的）：metadata / postgres。 */
  storeConfigured: string;
  /** 实际引擎：sqlite / postgres。 */
  storeBackend: string;
  /** 存储是否可用（调用方实际探测得出）。 */
  storeReachable: boolean;
  /** 缓存档位与实际状态。 */
  cacheConfigured: string;
  cacheActive: string;
  cacheStatus: string;
  /** 对象存储档位：fs / minio；minio 时给出可达性。 */
  objectStoreKind: string;
  objectStoreReachable: boolean | null;
  /** 凭证主密钥是否可用（**只传布尔值，不传密钥本身**）。 */
  masterKeyConfigured: boolean;
  /**
   * 主密钥不合格时的**原因类别**（`too_short` / `invisible_characters` …）。
   *
   * **只有类别，没有密钥、也没有密钥的长度或前缀** ——
   * 就绪报告本身不能成为密钥的侧信道。
   */
  masterKeyProblem?: string;
  /**
   * 仍是**示例值 / 占位符**的凭证**项名**（例如 `credentials.master-key`）。
   *
   * **只给项名，不给密钥本身、长度或前缀** ——
   * 就绪报告本身不能成为密钥的侧信道。
   *
   * Batch 1 / B7 遗留项「示例密钥不得使用」此前**没有判据**：
   * 主密钥只判「是否配置」，不判「配的是不是示例值」。
   */
  exampleSecretItems: ExampleSecretItemId[];
  /** 控制台凭证写入能力是否可用。 */
  credentialWriteEnabled: boolean;
  /** 出网代理是否配置。 */
  egressProxyConfigured: boolean;
  /** 已启用的虚拟模型名 → 它的目标是否都指向已存在的 provider。 */
  enabledModels: Array<{ name: string; danglingTargets: string[] }>;
  /** 检索后端档位：bm25 / infinity / ragflow。 */
  retrievalKind: string;
  /** 检索后端是否可达（未启用时为 null）。 */
  retrievalReachable: boolean | null;
  /** 本进程累计的未处理 rejection 次数。 */
  unhandledRejections: number;
}

/**
 * 逐条判定准入。
 *
 * 纯函数：只读传入的事实，不碰 IO —— 探测由调用方做，判定由这里做。
 * 这样同一套判据既能用于「启动前自检」，也能用于「运行中报告」。
 */
export function evaluateReadiness(facts: ReadinessFacts): ReadinessReport {
  const production = isProductionEnvironment(facts.environment);
  const items: ReadinessItem[] = [];

  // ── 身份 ───────────────────────────────────────────────────────────────────
  if (production) {
    items.push(
      facts.devMode
        ? item(
            'identity.dev-mode',
            'identity',
            '生产关闭开发登录',
            'blocker',
            'AUTH_DEV_MODE 仍为 true：开发令牌可绕过 Keycloak，真实凭证不受身份体系约束，必须关闭。',
          )
        : item(
            'identity.dev-mode',
            'identity',
            '生产关闭开发登录',
            'ok',
            'AUTH_DEV_MODE=false，令牌一律经 Keycloak 校验。',
          ),
    );
  } else {
    items.push(
      item(
        'identity.dev-mode',
        'identity',
        '生产关闭开发登录',
        'not_applicable',
        `当前环境 ${facts.environment} 非生产口径，开发登录不影响生产准入。`,
      ),
    );
  }

  if (facts.jwksUri) {
    if (facts.jwksReachable === true) {
      items.push(
        item('identity.jwks', 'identity', 'Keycloak / JWKS 可达', 'ok', 'JWKS 地址可正常获取。'),
      );
    } else if (facts.jwksReachable === false) {
      items.push(
        item(
          'identity.jwks',
          'identity',
          'Keycloak / JWKS 可达',
          production ? 'blocker' : 'warning',
          production
            ? '配置的 JWKS 地址不可达：令牌校验必然失败，平台无法完成身份认证。'
            : 'JWKS 地址不可达（非生产口径，按 warning 记录，不阻断启动）。',
        ),
      );
    } else {
      items.push(
        item(
          'identity.jwks',
          'identity',
          'Keycloak / JWKS 可达',
          'warning',
          '未探测 JWKS 可达性：结论不完整，不能据此断言身份链路健康。',
        ),
      );
    }
  } else {
    items.push(
      item(
        'identity.jwks',
        'identity',
        'Keycloak / JWKS 可达',
        production ? 'blocker' : 'not_applicable',
        production
          ? '未配置 JWKS 地址：生产环境必须对接 Keycloak。'
          : '未配置 JWKS 地址（非生产口径，走开发令牌）。',
      ),
    );
  }

  // ── 数据库 ─────────────────────────────────────────────────────────────────
  if (facts.storeConfigured !== facts.storeBackend) {
    items.push(
      item(
        'database.backend-match',
        'database',
        '存储档位与实际引擎一致',
        'blocker',
        `配置档位 ${facts.storeConfigured} 与实际引擎 ${facts.storeBackend} 不一致：多副本会各写各的本地库。`,
      ),
    );
  } else {
    items.push(
      item(
        'database.backend-match',
        'database',
        '存储档位与实际引擎一致',
        'ok',
        `配置档位与实际引擎一致（${facts.storeBackend}）。`,
      ),
    );
  }

  items.push(
    facts.storeReachable
      ? item('database.reachable', 'database', '存储可达', 'ok', '存储读写探测通过。')
      : item(
          'database.reachable',
          'database',
          '存储可达',
          'blocker',
          '存储不可达：平台无法持久化会话、审计与工作流状态。',
        ),
  );

  items.push(
    facts.cacheConfigured === 'redis' && facts.cacheActive !== 'redis'
      ? item(
          'database.cache-degraded',
          'database',
          '缓存能力',
          'warning',
          `缓存档位 ${facts.cacheConfigured} 但实际为 ${facts.cacheActive}（${facts.cacheStatus}）：功能降级但不影响正确性。`,
        )
      : item(
          'database.cache-degraded',
          'database',
          '缓存能力',
          facts.cacheConfigured === 'redis' ? 'ok' : 'not_applicable',
          facts.cacheConfigured === 'redis'
            ? '缓存按配置运行。'
            : `缓存档位为 ${facts.cacheConfigured}（进程内），未依赖外部缓存服务。`,
        ),
  );

  // ── 检索 ───────────────────────────────────────────────────────────────────
  if (facts.retrievalKind === 'bm25' || !facts.retrievalKind) {
    items.push(
      item(
        'retrieval.backend',
        'retrieval',
        '知识检索后端',
        'not_applicable',
        facts.retrievalKind === 'bm25'
          ? '当前使用本地 BM25 检索，未依赖外部检索服务。'
          : '未配置检索后端，走内置降级实现。',
      ),
    );
  } else if (facts.retrievalReachable === true) {
    items.push(
      item('retrieval.backend', 'retrieval', '知识检索后端', 'ok', `检索后端 ${facts.retrievalKind} 可达。`),
    );
  } else {
    items.push(
      item(
        'retrieval.backend',
        'retrieval',
        '知识检索后端',
        'blocker',
        `已配置检索后端 ${facts.retrievalKind} 但不可达：知识检索将失败。`,
      ),
    );
  }

  // ── 对象存储 ───────────────────────────────────────────────────────────────
  if (facts.objectStoreKind === 'minio') {
    items.push(
      facts.objectStoreReachable === true
        ? item(
            'object_storage.backend',
            'object_storage',
            '对象存储',
            'ok',
            'MinIO 可达。',
          )
        : item(
            'object_storage.backend',
            'object_storage',
            '对象存储',
            'blocker',
            '已配置 MinIO 但不可达：知识文档与附件无法落库。',
          ),
    );
  } else {
    items.push(
      item(
        'object_storage.backend',
        'object_storage',
        '对象存储',
        'not_applicable',
        `对象存储档位为 ${facts.objectStoreKind}（本地文件系统），未依赖外部对象存储服务。`,
      ),
    );
  }

  // ── 凭证 ───────────────────────────────────────────────────────────────────
  // 主密钥状态与「控制台能否写入凭证」**分开报告** ——
  // 两者不是一回事：主密钥配好了不代表写入链路没问题，
  // 反之亦然。合成一条会让运维看不出到底缺哪个。
  items.push(
    facts.masterKeyConfigured
      ? item(
          'credentials.master-key',
          'credentials',
          '凭证主密钥已配置',
          'ok',
          '已配置凭证主密钥（仅记录是否配置，不记录密钥内容）。',
        )
      : item(
          'credentials.master-key',
          'credentials',
          '凭证主密钥已配置',
          production ? 'blocker' : 'warning',
          production
            ? `凭证主密钥不可用（原因类别：${facts.masterKeyProblem ?? 'unknown'}）：控制台无法加密保存厂商凭证。`
            : `凭证主密钥不可用（原因类别：${facts.masterKeyProblem ?? 'unknown'}）（非生产口径，按 warning 记录）。`,
        ),
  );

  items.push(
    facts.credentialWriteEnabled
      ? item(
          'credentials.console-write',
          'credentials',
          '控制台凭证写入',
          'ok',
          '控制台可写入并加密保存厂商凭证。',
        )
      : item(
          'credentials.console-write',
          'credentials',
          '控制台凭证写入',
          'not_applicable',
          '控制台凭证写入未启用（厂商凭证由环境变量管理）。',
        ),
  );

  // —— 「示例密钥不得使用」（Batch 1 / B7 遗留项，此前**没有判据**）。
  //
  // 为什么单列一条而不并进 `credentials.master-key`：
  // 「配没配」与「配的是不是公开值」是两个问题 ——
  // 主密钥配好了但用的是 `.env.example` 里的占位符，
  // 加密链路是通的，**但门是公开的**。
  // 并进一条会让运维看不出到底缺哪个。
  //
  // ⚠ 生产口径下是 **blocker**：准入脚本 `scripts/check-production-readiness.mjs`
  // 见到 blocker 就非 0 退出 —— 这条判据因此有**实际约束力**，
  // 而不只是报告里的一行字。
  //
  // ⚠ **只回显词表里的项名**（`partitionExampleSecretItems`）——
  // 报告里出现的每一个字符串都必须来自受控词表，
  // 否则「采集层误把密钥值塞进 facts」就会变成一条**回显通道**：
  // 报告会被打印、贴工单、存 CI 日志。
  // 不认识的项名只给**个数**，一个字符都不回显。
  const exampleSecrets = partitionExampleSecretItems(facts.exampleSecretItems);
  if (production) {
    const reasons: string[] = [];
    if (exampleSecrets.known.length > 0) {
      reasons.push(
        `以下凭证仍是示例值 / 占位符：${exampleSecrets.known.join('、')}。` +
          '生产环境必须替换为真实随机值 —— 占位符一旦上线就是公开的。',
      );
    }
    if (exampleSecrets.unknownCount > 0) {
      reasons.push(
        `另有 ${exampleSecrets.unknownCount} 项凭证项名不在判据词表内` +
          '（采集层与判据口径不一致，请核对）：这些项名不会被回显，以免报告变成密钥的侧信道。',
      );
    }
    items.push(
      reasons.length > 0
        ? item(
            'credentials.example-secret',
            'credentials',
            '示例密钥不得使用',
            'blocker',
            reasons.join(' '),
          )
        : item(
            'credentials.example-secret',
            'credentials',
            '示例密钥不得使用',
            'ok',
            '已配置的凭证都不是示例值 / 占位符。',
          ),
    );
  } else {
    items.push(
      item(
        'credentials.example-secret',
        'credentials',
        '示例密钥不得使用',
        'not_applicable',
        `当前环境 ${facts.environment} 非生产口径，示例密钥不阻断准入。`,
      ),
    );
  }

  // ── 网络 ───────────────────────────────────────────────────────────────────
  items.push(
    production && !facts.egressProxyConfigured
      ? item(
          'network.egress-proxy',
          'network',
          '出网代理',
          'blocker',
          '生产环境未配置出网代理：商业 API 出网将绕过唯一出口。',
        )
      : item(
          'network.egress-proxy',
          'network',
          '出网代理',
          production ? 'ok' : 'not_applicable',
          production
            ? '出网代理已配置。'
            : `当前环境 ${facts.environment} 非生产口径，未强制出网代理。`,
        ),
  );

  // ── 模型 ───────────────────────────────────────────────────────────────────
  const dangling = facts.enabledModels.filter((m) => m.danglingTargets.length > 0);
  if (facts.enabledModels.length === 0) {
    items.push(
      item(
        'models.activation',
        'models',
        '激活模型引用完整',
        'blocker',
        '没有启用任何虚拟模型：请求会以「模型不存在」失败。',
      ),
    );
  } else if (dangling.length > 0) {
    items.push(
      item(
        'models.activation',
        'models',
        '激活模型引用完整',
        'blocker',
        `启用模型的 target 指向不存在的 provider：${dangling
          .map((m) => `${m.name}→${m.danglingTargets.join('/')}`)
          .join('，')}。`,
      ),
    );
  } else {
    items.push(
      item(
        'models.activation',
        'models',
        '激活模型引用完整',
        'ok',
        `${facts.enabledModels.length} 个启用模型的 target 全部指向已存在的 provider。`,
      ),
    );
  }

  // ── 运行状况 ───────────────────────────────────────────────────────────────
  items.push(
    facts.unhandledRejections > 0
      ? item(
          'operations.unhandled-rejections',
          'operations',
          '未处理 rejection',
          'warning',
          `本进程累计 ${facts.unhandledRejections} 次未处理 rejection：请求可能已经在失败但未走正常错误路径，需结合日志排查。`,
        )
      : item(
          'operations.unhandled-rejections',
          'operations',
          '未处理 rejection',
          'ok',
          '本进程未出现未处理 rejection。',
        ),
  );

  return summarizeReadiness(items, facts.environment);
}
