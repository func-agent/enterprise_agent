/**
 * 策略引擎 —— 租户级 allow/deny 模型与工具（见 4.3「Cedar/CEL 策略」）。
 *
 * 语义对齐 Cedar：显式 deny 优先于 allow；无任何策略命中时按 defaultDecision 处理。
 * 匹配采用「主体 + 动作 + 资源」三元组，condition 为 CEL 表达式。
 */
import { readFileSync, existsSync, writeFileSync, renameSync } from 'node:fs';
import { config, createLogger } from '@eap/platform-core';
import {
  identityIsRestricted,
  identityMissingAttributes,
  type Identity,
  type ObjectStore,
} from '@eap/platform-core';
import { CelEngine } from './cel.js';

const log = createLogger('gateway:policy');

export interface Policy {
  id: string;
  effect: 'allow' | 'deny';
  description?: string;
  principal?: {
    tenant?: string;
    role?: string;
    dept?: string;
    user?: string;
    /** 匹配任意角色列表 */
    roles?: string[];
  };
  action?: {
    /** llm | tool | admin */
    service?: string;
    /** chat | completions | call | list ... */
    operation?: string;
  };
  resource?: {
    model?: string;
    tool?: string;
    server?: string;
  };
  /** CEL 表达式 */
  condition?: string;
  enabled: boolean;
}

export interface PolicyContext {
  identity: Identity;
  service: string;
  operation: string;
  model?: string;
  tool?: string;
  server?: string;
  /**
   * 出网级别（见 8.1）：
   *   - `local`    —— 推理在内网/本机完成，数据不出域
   *   - `external` —— 推理在商业 API 完成，数据出网
   * 不传时按 `external` 处理（保守默认）。
   */
  egress?: 'local' | 'external';
}

export interface PolicyDecision {
  allowed: boolean;
  effect: 'allow' | 'deny' | 'default';
  matched: string[];
  reason: string;
}

export const DEFAULT_POLICIES: Policy[] = [
  {
    id: 'deny-confidential-egress',
    effect: 'deny',
    description: '涉密数据禁止通过商业模型出网（见 8.1 数据分级与路由）；本地推理（数据不出域）不受此限',
    action: { service: 'llm' },
    condition: "principal.sensitivity == 'confidential' && request.egress == 'external'",
    enabled: true,
  },
  {
    // Batch 2 / C4：外部 MCP 属**跨信任域**，工具调用到它 = 数据出域。
    //
    // 为什么单列一条而不是复用上面那条：
    // 上面那条的 action.service 限死为 'llm'，工具调用永远命中不了；
    // 而 `allow-default-tool` 是**无条件的 allow** ——
    // 没有这条 deny，涉密数据调外部 MCP 会被直接放行。
    //
    // 内部 MCP（knowledge / chatbi / business）走 egress='local'，不受本条影响。
    id: 'deny-confidential-tool-egress',
    effect: 'deny',
    description: '涉密数据禁止通过外部 MCP 出网（Batch 2 / C4）；域内 MCP 不受此限',
    action: { service: 'tool' },
    condition: "principal.sensitivity == 'confidential' && request.egress == 'external'",
    enabled: true,
  },
  {
    // Batch 2 / C6：外部 IdP 映射缺失的用户（身份属性未确认）**不得出网**。
    //
    // 为什么不能靠 `deny-confidential-egress`：那条只认 `confidential`，
    // 而未映射用户的密级兜底是 `internal` —— 恰好**不**触发它，
    // 于是「属性没配」的用户反而拿到了商业模型路由（这正是 C6 要修的 P0-1）。
    //
    // 这条判据独立于密级：只要属性没确认，就不准出网。
    id: 'deny-unconfirmed-identity-egress',
    effect: 'deny',
    description: '身份属性未确认（外部 IdP 映射缺失）的用户禁止出网（Batch 2 / C6）；本地推理目标不受此限',
    action: { service: 'llm' },
    condition: "principal.attributesConfirmed == false && request.egress == 'external'",
    enabled: true,
  },
  {
    id: 'deny-unconfirmed-identity-tool-egress',
    effect: 'deny',
    description: '身份属性未确认的用户禁止调用外部 MCP（含只读工具）',
    action: { service: 'tool' },
    condition: "principal.attributesConfirmed == false && request.egress == 'external'",
    enabled: true,
  },
  {
    id: 'deny-write-tools-without-approval',
    effect: 'deny',
    description: '写类工具必须走 HITL 人工确认，不得自动执行',
    action: { service: 'tool' },
    condition: "request.tool != null && request.tool.startsWith('business.write')",
    enabled: false,
  },
  {
    id: 'allow-default-llm',
    effect: 'allow',
    description: '默认允许内部普通数据调用虚拟模型；涉密数据仅允许本地推理目标',
    action: { service: 'llm' },
    condition: "principal.sensitivity != 'confidential' || request.egress == 'local'",
    enabled: true,
  },
  {
    id: 'allow-default-tool',
    effect: 'allow',
    description: '默认允许调用白名单内工具',
    action: { service: 'tool' },
    enabled: true,
  },
  {
    id: 'allow-default-admin',
    effect: 'allow',
    description: '管理员操作默认放行（管理操作仍全量审计）',
    action: { service: 'admin' },
    condition: "principal.role == 'admin' || principal.role == 'platform-admin'",
    enabled: true,
  },
];

/** 稳定序列化（键排序），用于比较策略内容是否等价 */
const canonical = (value: unknown): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
};

/**
 * 策略是否与同名内置默认等价。
 *
 * 等价的内置策略不必写进策略文件 —— 内置默认属于代码的一部分，
 * 升级代码时应当跟着变；只有「被改过的」才需要持久化。
 */
const sameAsDefault = (p: Policy, d: Policy): boolean =>
  p.effect === d.effect &&
  p.enabled === d.enabled &&
  (p.description ?? '') === (d.description ?? '') &&
  (p.condition ?? '') === (d.condition ?? '') &&
  canonical(p.principal ?? null) === canonical(d.principal ?? null) &&
  canonical(p.action ?? null) === canonical(d.action ?? null) &&
  canonical(p.resource ?? null) === canonical(d.resource ?? null);

/** 策略文档在对象存储里的 key（跨网关副本共享的唯一事实来源）。 */
export const POLICY_OBJECT_KEY = 'policy/active.json';

export class PolicyEngine {
  private policies: Policy[] = [];
  private deletedBuiltinIds: string[] = [];
  /** 当前生效文档的稳定摘要 —— 用于跨副本同步时判断「有没有变化」。 */
  private signature = '';
  private readonly cel = new CelEngine();

  constructor() {
    this.policies = [...DEFAULT_POLICIES];
    this.loadFromFile();
    this.signature = this.buildSignature(this.policies, this.deletedBuiltinIds);
  }

  private buildSignature(policies: Policy[], deletedBuiltinIds: string[]): string {
    return canonical({ policies, deletedBuiltinIds: [...deletedBuiltinIds].sort() });
  }

  /**
   * 把一份持久化文档（策略列表 + 显式删除的内置策略）合并到当前策略：
   * 被文档改过的用文档版本；显式删除的内置策略不再由默认值复活；其余用内置默认。
   */
  private applyDocument(fromDoc: Policy[], deletedBuiltinIds: unknown): void {
    const overrides = new Map(fromDoc.map((p) => [p.id, p]));
    const deleted = new Set(Array.isArray(deletedBuiltinIds) ? deletedBuiltinIds.map(String) : []);
    const merged = DEFAULT_POLICIES
      .filter((d) => !deleted.has(d.id) || overrides.has(d.id))
      .map((d) => overrides.get(d.id) ?? d);
    const custom = fromDoc.filter((p) => !DEFAULT_POLICIES.some((d) => d.id === p.id));
    this.policies = [...merged, ...custom];
    this.deletedBuiltinIds = DEFAULT_POLICIES
      .filter((d) => deleted.has(d.id) && !overrides.has(d.id))
      .map((d) => d.id);
    this.signature = this.buildSignature(this.policies, this.deletedBuiltinIds);
  }

  private loadFromFile() {
    const file = config.policy.policyFile;
    if (!file) return;
    if (!existsSync(file)) {
      log.warn('策略文件不存在，使用内置默认策略', { file });
      return;
    }
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as {
        policies?: Policy[];
        deletedBuiltinIds?: string[];
      };
      this.applyDocument(raw.policies ?? [], raw.deletedBuiltinIds);
      log.info('策略已加载', { file, count: this.policies.length });
    } catch (err) {
      log.error('策略文件解析失败，使用内置默认策略', { file, error: String(err) });
    }
  }

  /**
   * 从对象存储加载策略（启动时调用）—— 跨网关副本共享、重启不丢。
   *
   * 之前策略只写本机 `POLICY_FILE`（且 Helm/Compose 都没配），结果是：
   * 改策略只影响接到请求的那一个副本，重启后回到内置默认。
   * 对象存储（Compose/Helm 都配了 MinIO）是天然的共享落点。
   */
  async loadFromStore(objects: ObjectStore): Promise<void> {
    try {
      if (!(await objects.exists(POLICY_OBJECT_KEY))) {
        log.info('对象存储中尚无策略文档，沿用当前策略', { count: this.policies.length });
        return;
      }
      const raw = JSON.parse((await objects.get(POLICY_OBJECT_KEY)).toString('utf8')) as {
        policies?: Policy[];
        deletedBuiltinIds?: string[];
      };
      this.applyDocument(raw.policies ?? [], raw.deletedBuiltinIds);
      log.info('策略已从对象存储加载', { count: this.policies.length });
    } catch (err) {
      // 对象存储不可用/文档解析失败都不阻断启动（沿用当前策略：文件或内置默认），但必须留日志
      log.error('策略未能从对象存储加载，沿用当前策略', { error: String(err) });
    }
  }

  /**
   * 周期同步：其它副本提交了新策略时，把本副本内存里的策略换成最新（返回是否发生变化）。
   * 读失败只记日志，不改变当前生效策略。
   */
  async syncFromStore(objects: ObjectStore): Promise<boolean> {
    try {
      if (!(await objects.exists(POLICY_OBJECT_KEY))) return false;
      const raw = JSON.parse((await objects.get(POLICY_OBJECT_KEY)).toString('utf8')) as {
        policies?: Policy[];
        deletedBuiltinIds?: string[];
      };
      const next = raw.policies ?? [];
      const nextDeleted = Array.isArray(raw.deletedBuiltinIds) ? raw.deletedBuiltinIds.map(String) : [];
      // 先算合并后的签名，不改变当前状态 —— 没变化就什么都不做
      const overrides = new Map(next.map((p) => [p.id, p]));
      const deletedSet = new Set(nextDeleted);
      const merged = DEFAULT_POLICIES
        .filter((d) => !deletedSet.has(d.id) || overrides.has(d.id))
        .map((d) => overrides.get(d.id) ?? d);
      const custom = next.filter((p) => !DEFAULT_POLICIES.some((d) => d.id === p.id));
      const nextPolicies = [...merged, ...custom];
      const nextDeletedList = DEFAULT_POLICIES
        .filter((d) => deletedSet.has(d.id) && !overrides.has(d.id))
        .map((d) => d.id);
      if (this.buildSignature(nextPolicies, nextDeletedList) === this.signature) return false;
      this.policies = nextPolicies;
      this.deletedBuiltinIds = nextDeletedList;
      this.signature = this.buildSignature(nextPolicies, nextDeletedList);
      log.info('策略已同步（来自其它副本）', { count: this.policies.length });
      return true;
    } catch (err) {
      log.warn('策略同步失败（沿用当前策略）', { error: String(err) });
      return false;
    }
  }

  list(): Policy[] {
    return this.policies;
  }

  /** 当前显式删除的内置策略（供写回文档时保留声明）。 */
  deletedBuiltins(): string[] {
    return [...this.deletedBuiltinIds];
  }

  /**
   * 整体替换策略，并**写回策略文件**。
   *
   * 之前这里只改内存数组，控制台改完看着生效、网关一重启就回到文件内容 ——
   * 运维以为已经收紧，实际没有，这是最容易出安全事件的配置漂移。
   * 写回文件（原子替换）让策略文件成为唯一事实来源，重启后加载的就是最新策略。
   *
   * 写文件失败**不吞**：调用方要如实知道「运行时已生效但没持久化」，
   * 否则重启后仍然会丢。
   *
   * `deletedBuiltinIds` 是**显式删除声明**：内置策略被移除时写进策略文件，
   * 重启后不会复活（否则「删了又回来」等于没删）。
   * 不传时按「提交集合里缺失的内置策略」推导；HTTP 层会强制要求调用方显式声明，
   * 避免「只提交自定义策略」这种调用方式静默删掉涉密出网拦截这类护栏。
   */
  replaceAll(policies: Policy[], deletedBuiltinIds?: string[]) {
    const ids = new Set(policies.map((p) => p.id));
    const deleted = deletedBuiltinIds
      ? [...deletedBuiltinIds]
      : DEFAULT_POLICIES.filter((d) => !ids.has(d.id)).map((d) => d.id);
    // 先持久化再切换运行时：写盘失败时，当前进程继续使用旧策略。
    this.persistToFile(policies, deleted);
    this.policies = policies;
    this.deletedBuiltinIds = deleted;
    this.signature = this.buildSignature(policies, deleted);
  }

  /**
   * 写入控制台提交的策略：**先落对象存储**（跨副本共享、重启不丢），再切内存，
   * 配置了 `POLICY_FILE` 时再顺带写文件镜像。
   *
   * 对象存储写失败**直接抛错**（API 返回 5xx，不切内存），
   * 不再出现「运行时生效但没持久化、提交返回 200」的静默丢失。
   */
  async replaceAndPersist(
    policies: Policy[],
    deletedBuiltinIds: string[] | undefined,
    objects: ObjectStore,
  ): Promise<{ persistence: 'object-store' | 'object-store+file' }> {
    const ids = new Set(policies.map((p) => p.id));
    const deleted = deletedBuiltinIds
      ? [...deletedBuiltinIds]
      : DEFAULT_POLICIES.filter((d) => !ids.has(d.id)).map((d) => d.id);
    const document = JSON.stringify({ policies, deletedBuiltinIds: deleted }, null, 2);
    await objects.put(POLICY_OBJECT_KEY, document, 'application/json');
    let persistence: 'object-store' | 'object-store+file' = 'object-store';
    if (config.policy.policyFile) {
      try {
        this.persistToFile(policies, deleted);
        persistence = 'object-store+file';
      } catch (err) {
        // 对象存储已是权威落点；文件只是镜像，写失败记 warn 不阻断
        log.warn('策略文件镜像写入失败（对象存储已保存）', { error: String(err) });
      }
    }
    this.policies = policies;
    this.deletedBuiltinIds = deleted;
    this.signature = this.buildSignature(policies, deleted);
    return { persistence };
  }

  /** 把当前策略原子写回策略文件；没有配置策略文件时静默跳过。 */
  private persistToFile(policies: Policy[], deletedBuiltinIds: string[] = []): void {
    const file = config.policy.policyFile;
    if (!file) return;
    // 持久化「相对内置默认有改动」的策略 + 自定义策略：
    // 与内置默认等价的内置策略不写（升级代码时应当跟着代码走），
    // 被改过的必须写（否则控制台改完重启就丢，等于没改）。
    const persisted = policies.filter((p) => {
      const d = DEFAULT_POLICIES.find((x) => x.id === p.id);
      return !d || !sameAsDefault(p, d);
    });
    try {
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, JSON.stringify({ policies: persisted, deletedBuiltinIds }, null, 2), 'utf8');
      renameSync(tmp, file);
      log.info('策略已写回策略文件', { file, count: persisted.length, deletedBuiltinIds });
    } catch (err) {
      log.error('策略写回文件失败（重启后将回退到旧策略）', { file, error: String(err) });
      throw new Error(`策略持久化失败：${String(err)}`);
    }
  }

  /**
   * 校验一条策略条件表达式能否编译 —— 策略写入前调用，编译失败直接拒收。
   *
   * 不校验就落盘的话，一条写错语法的 deny 规则会**静默永不命中**
   * （以前求值失败按「不命中」处理），管理员在预览里也看不出规则是坏的。
   *
   * @returns 错误信息；能编译则返回 undefined
   */
  validate(policies: Policy[]): { id: string; error: string }[] {
    const issues: { id: string; error: string }[] = [];
    for (const p of policies) {
      if (!p.condition) continue;
      try {
        this.cel.compile(p.condition);
      } catch (err) {
        issues.push({ id: p.id, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return issues;
  }

  /**
   * 判断某条策略的主体/动作/资源是否匹配。
   *
   * 返回 `'error'` 表示主体/动作/资源都匹配、但条件表达式求值抛错 ——
   * 由 `evaluate` 按 effect 决定口径（deny 必须 fail-closed 按命中处理）。
   */
  private matches(p: Policy, ctx: PolicyContext): boolean | 'error' {
    const { identity } = ctx;
    if (p.principal) {
      if (p.principal.tenant && p.principal.tenant !== identity.tenantId) return false;
      if (p.principal.role && p.principal.role !== identity.role) return false;
      if (p.principal.roles && !p.principal.roles.includes(identity.role)) return false;
      if (p.principal.dept && p.principal.dept !== identity.deptId) return false;
      if (p.principal.user && p.principal.user !== identity.userId) return false;
    }
    if (p.action) {
      if (p.action.service && p.action.service !== ctx.service) return false;
      if (p.action.operation && p.action.operation !== ctx.operation) return false;
    }
    if (p.resource) {
      if (p.resource.model && p.resource.model !== ctx.model) return false;
      if (p.resource.tool && p.resource.tool !== ctx.tool) return false;
      if (p.resource.server && p.resource.server !== ctx.server) return false;
    }
    if (p.condition) {
      const egress = ctx.egress ?? 'external';
      try {
        const ok = this.cel.evalBool(p.condition, {
          principal: {
            tenant: identity.tenantId,
            tenantId: identity.tenantId,
            user: identity.userId,
            userId: identity.userId,
            role: identity.role,
            dept: identity.deptId,
            deptId: identity.deptId,
            sensitivity: identity.sensitivity,
            scopes: identity.scopes,
            // Batch 2 / C6：受限状态（身份属性未确认）暴露给策略，
            // 让「未确认身份不得出网」可以写成一条**可见、可审计**的策略，
            // 而不是散落在各处if 里。
            attributesConfirmed: !identityIsRestricted(identity),
            missingAttributes: identityMissingAttributes(identity),
          },
          request: {
            service: ctx.service,
            operation: ctx.operation,
            model: ctx.model ?? null,
            tool: ctx.tool ?? null,
            server: ctx.server ?? null,
            egress,
          },
          resource: {
            model: ctx.model ?? null,
            tool: ctx.tool ?? null,
            server: ctx.server ?? null,
            egress,
          },
        });
        if (!ok) return false;
      } catch (err) {
        // 条件求值失败：**不能统一按「不命中」处理** ——
        // 对 allow 策略，不命中是保守的（enforce 模式下默认拒绝）；
        // 对 deny 策略恰恰相反，不命中等于这条 deny 永远失效（fail-open）。
        // 这里只上报，由 evaluate 依据 effect 分别定性。
        log.error('策略条件求值失败', { policy: p.id, effect: p.effect, error: String(err) });
        return 'error';
      }
    }
    return true;
  }

  /**
   * 策略求值。
   *
   * `policies` 可传候选策略集（不传则用当前生效的），用于：
   *   - 替换前预演：「按这套新策略，你自己还能不能操作？」
   *   - 写回前预演：避免把系统改成谁也进不去。
   */
  evaluate(ctx: PolicyContext, policies: Policy[] = this.policies): PolicyDecision {
    const matchedAllow: string[] = [];
    const matchedDeny: string[] = [];
    const matchedAllowDesc: string[] = [];
    const matchedDenyDesc: string[] = [];

    for (const p of policies) {
      if (!p.enabled) continue;
      const m = this.matches(p, ctx);
      // allow 策略求值失败按不命中（enforce 模式下等于拒绝，仍然保守）；
      // deny 策略求值失败必须按**命中**（fail-closed）—— 安全策略宁可误拦，不能静默放行。
      if (m === false) continue;
      if (m === 'error' && p.effect !== 'deny') continue;
      if (p.effect === 'deny') {
        matchedDeny.push(p.id);
        if (m === 'error') {
          matchedDenyDesc.push(p.description ? `${p.description}（条件求值失败，按命中处理）` : '条件求值失败，按命中处理');
        } else if (p.description) {
          matchedDenyDesc.push(p.description);
        }
      } else {
        matchedAllow.push(p.id);
        if (p.description) matchedAllowDesc.push(p.description);
      }
    }

    if (matchedDeny.length > 0) {
      return {
        allowed: false,
        effect: 'deny',
        matched: matchedDeny,
        reason: `命中 deny 策略：${matchedDeny.join(', ')}${
          matchedDenyDesc.length ? ` —— ${matchedDenyDesc.join('；')}` : ''
        }`,
      };
    }
    if (matchedAllow.length > 0) {
      return {
        allowed: true,
        effect: 'allow',
        matched: matchedAllow,
        reason: `命中 allow 策略：${matchedAllow.join(', ')}${
          matchedAllowDesc.length ? ` —— ${matchedAllowDesc.join('；')}` : ''
        }`,
      };
    }
    const allowed = config.policy.defaultDecision === 'permissive';
    return {
      allowed,
      effect: 'default',
      matched: [],
      reason: allowed
        ? '无策略命中，permissive 模式放行'
        : '无策略命中，enforce 模式默认拒绝',
    };
  }
}
