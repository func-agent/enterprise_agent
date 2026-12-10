/**
 * **审批后的知识库写入：不再提权**（门控契约 §3 第 4 条）。
 *
 * ## 这条缺口是什么
 *
 * 审批通过后，平台要**代申请人**执行这次知识库写入。
 * 以前那条路径用的是一个**硬编码的提权身份**：
 *
 * ```ts
 * { role: 'platform-admin', sensitivity: 'confidential', deptId: args.deptId ?? 'dept-general' }
 * ```
 *
 * ⇒ MCP 侧那道「部门 / 密级二次校验」对着一个**虚构身份**跑，
 * **永远不可能失败** → 那是**装饰品**。
 *
 * 而审批绑定本来就要求 `approval.userId === identity.userId`
 * （`packages/gateway/src/mcp/registry.ts`）→ 执行身份**必须**是**申请人本人**
 * ⇒ 以前是「只对齐了 userId，权限却是编的」。
 *
 * ## 现在的形态
 *
 * 审批单**记录申请时的身份范围**（`ApprovalIdentityScope`），
 * 执行时用它构造 identity —— **不**提权。
 * 审批**只**解除「需要人工确认」那道门，**不**抬高申请人的权限范围。
 *
 * ## 判据
 *
 * - 执行身份 = **申请人的真实** role / 部门 / 密级（**不是** platform-admin + confidential）；
 * - **非管理员**申请人：写**别的部门** → MCP 侧**拒绝**；
 * - **非管理员**申请人：写**超出其密级**的文档 → MCP 侧**拒绝**；
 * - **老审批单**（没有身份范围）→ **拒绝执行**（fail-closed），**不**提权跑一次看看；
 * - **管理员**申请人：仍然能跨部门写（管理员的能力保留 —— 正向对照）；
 * - 审批单里的身份范围**能存能取**（SQLite / PostgreSQL **两端同构**）。
 */
import { describe, expect, it, afterAll, beforeAll } from 'vitest';
import { Client as PgClient } from 'pg';
import {
  PgMetadataStore,
  SqliteMetadataStore,
  type ApprovalRequest,
  type Identity,
  type MetadataStore,
} from '@eap/platform-core';
import { executeApprovedKnowledgeWrite } from '../packages/gateway/src/routes/knowledge.js';
import { createKnowledgeTools } from '../packages/mcp-hub/src/servers/knowledge.js';
import { ctxFrom } from '../packages/mcp-hub/src/servers/knowledge.js';

/** 审批单里记录的身份范围（非管理员申请人的真实范围）。 */
const EMPLOYEE_SCOPE = {
  role: 'employee',
  deptId: 'dept-east',
  deptIds: ['dept-east'],
  sensitivity: 'internal' as const,
};

/** 造一张待审批的知识库写审批单。 */
function approval(over: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id: 'ap-1',
    tenantId: 't-1',
    userId: 'u-employee',
    sessionId: 's-1',
    traceId: 'tr-1',
    tool: 'knowledge.upsert_document',
    args: {
      id: 'doc-1',
      title: '测试文档',
      content: '正文',
      deptId: 'dept-east',
      sensitivity: 'internal',
    },
    reason: '测试',
    status: 'approved',
    createdAt: new Date().toISOString(),
    decidedAt: new Date().toISOString(),
    decidedBy: 'u-admin',
    identityScope: EMPLOYEE_SCOPE,
    authorizationEpoch: { epoch: 0, revokedAt: 0 },
    ...over,
  };
}

/** 只记录调用的假 ctx —— 我们要断言的是**传给 MCP 的那个 identity**。 */
function fakeCtx(calls: { identity: Identity; args: Record<string, unknown> }[]) {
  return {
    mcp: {
      call: async (params: { identity: Identity; args: Record<string, unknown> }) => {
        calls.push({ identity: params.identity, args: params.args });
        return { ok: true, content: 'ok' };
      },
    },
  } as never;
}

/** 把网关侧的 Identity 转成 MCP 侧的 `__ctx`（与 registry 的口径一致）。 */
function toCtx(identity: Identity): Record<string, unknown> {
  const deptIds = Array.isArray(identity.claims.dept_ids)
    ? (identity.claims.dept_ids as string[])
    : identity.deptId
      ? [identity.deptId]
      : [];
  return {
    tenant_id: identity.tenantId,
    user_id: identity.userId,
    role: identity.role,
    dept_id: identity.deptId,
    dept_ids: deptIds,
    sensitivity: identity.sensitivity,
  };
}

describe('审批后的知识库写入：执行身份不再提权（§3 第 4 条）', () => {
  it('执行身份 = **申请人的真实** role / 部门 / 密级（**不是** platform-admin + confidential）', async () => {
    const calls: { identity: Identity; args: Record<string, unknown> }[] = [];
    const out = await executeApprovedKnowledgeWrite(fakeCtx(calls), approval(), 'u-admin');

    expect(out.ok).toBe(true);
    expect(calls).toHaveLength(1);
    const identity = calls[0]!.identity;
    // —— 申请人是谁，就是谁（审批绑定本来就要求这一点）。
    expect(identity.userId).toBe('u-employee');
    // —— 权限范围是**申请人的**，不是编的。
    expect(identity.role).toBe('employee');
    expect(identity.deptId).toBe('dept-east');
    expect(identity.sensitivity).toBe('internal');
    // —— 明确断言「**没有**被提权」。
    expect(identity.role).not.toBe('platform-admin');
    expect(identity.sensitivity).not.toBe('confidential');
    // —— 审批人仍然**留痕**（审计用）。
    expect(identity.claims.approvedBy).toBe('u-admin');
  });

  it('**非管理员**申请人 → 写**别的部门**时，MCP 侧**拒绝**', async () => {
    const calls: { identity: Identity; args: Record<string, unknown> }[] = [];
    // —— 申请人只在自己部门（dept-east），但请求写入 dept-south。
    const ap = approval({
      args: {
        id: 'doc-2',
        title: '越界文档',
        content: '正文',
        deptId: 'dept-south',
        sensitivity: 'internal',
      },
    });
    await executeApprovedKnowledgeWrite(fakeCtx(calls), ap, 'u-admin');

    // —— 把执行身份喂给**真的**知识库写工具（MCP 侧的二次校验）。
    const tool = createKnowledgeTools({
      listKnowledgeDocs: async () => [],
      upsertKnowledgeDoc: async () => ({ id: 'doc-2' }),
      deleteKnowledgeDoc: async () => true,
    } as never).find((t) => t.name === 'knowledge.upsert_document');
    expect(tool).toBeDefined();

    const result = await tool!.handler({
      ...calls[0]!.args,
      __ctx: toCtx(calls[0]!.identity),
    });
    const text = result.content.map((c) => c.text).join('\n');
    expect(result.isError).toBe(true);
    expect(text).toMatch(/无权写入部门 dept-south/);
  });

  it('**非管理员**申请人 → 写**超出其密级**的文档时，MCP 侧**拒绝**', async () => {
    const calls: { identity: Identity; args: Record<string, unknown> }[] = [];
    const ap = approval({
      args: {
        id: 'doc-3',
        title: '越密文档',
        content: '正文',
        deptId: 'dept-east',
        sensitivity: 'confidential', // 申请人只有 internal
      },
    });
    await executeApprovedKnowledgeWrite(fakeCtx(calls), ap, 'u-admin');

    const tool = createKnowledgeTools({
      listKnowledgeDocs: async () => [],
      upsertKnowledgeDoc: async () => ({ id: 'doc-3' }),
      deleteKnowledgeDoc: async () => true,
    } as never).find((t) => t.name === 'knowledge.upsert_document');
    const result = await tool!.handler({
      ...calls[0]!.args,
      __ctx: toCtx(calls[0]!.identity),
    });
    const text = result.content.map((c) => c.text).join('\n');
    expect(result.isError).toBe(true);
    expect(text).toMatch(/密级高于当前用户密级/);
  });

  it('**管理员**申请人 → 仍然能跨部门写（管理员的能力保留 · 正向对照）', async () => {
    const calls: { identity: Identity; args: Record<string, unknown> }[] = [];
    const ap = approval({
      userId: 'u-admin',
      identityScope: {
        role: 'platform-admin',
        deptId: 'dept-general',
        deptIds: ['dept-general'],
        sensitivity: 'confidential',
      },
      args: {
        id: 'doc-4',
        title: '管理员文档',
        content: '正文',
        deptId: 'dept-south',
        sensitivity: 'confidential',
      },
    });
    const out = await executeApprovedKnowledgeWrite(fakeCtx(calls), ap, 'u-other-admin');
    expect(out.ok).toBe(true);
    // —— 执行身份**仍是管理员**（没有被降权）→ MCP 侧的 admin 逃逸口照旧生效。
    expect(calls[0]!.identity.role).toBe('platform-admin');

    const tool = createKnowledgeTools({
      listKnowledgeDocs: async () => [],
      upsertKnowledgeDoc: async () => ({ id: 'doc-4' }),
      deleteKnowledgeDoc: async () => true,
    } as never).find((t) => t.name === 'knowledge.upsert_document');
    const result = await tool!.handler({
      ...calls[0]!.args,
      __ctx: toCtx(calls[0]!.identity),
    });
    // —— 成功时 `isError` **不设**（是 undefined），不是 false。
    expect(result.isError).toBeFalsy();
  });

  it('**老审批单**（没有身份范围）→ **拒绝执行**（fail-closed，不提权跑一次看看）', async () => {
    const calls: { identity: Identity; args: Record<string, unknown> }[] = [];
    const ap = approval();
    delete ap.identityScope; // 旧审批单：没有这个字段

    const out = await executeApprovedKnowledgeWrite(fakeCtx(calls), ap, 'u-admin');

    expect(out.ok).toBe(false);
    expect(out.message).toMatch(/没有记录申请人的身份范围/);
    // —— **一个请求都不该发出去**。
    expect(calls).toHaveLength(0);
  });
});

describe('两个创建点都**记录**了身份范围', () => {
  it('HITL（Agent / 工作流那条路径）→ 审批单里带申请人的真实范围', async () => {
    const { HitlManager } = await import('../packages/agent-core/src/hitl.js');
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    try {
      const hitl = new HitlManager(store);
      const created = await hitl.request({
        identity: {
          tenantId: 't-1',
          userId: 'u-employee',
          role: 'employee',
          deptId: 'dept-east',
          scopes: [],
          sensitivity: 'internal',
          claims: { dept_ids: ['dept-east', 'dept-south'] },
        },
        sessionId: 's-1',
        traceId: 'tr-1',
        tool: 'knowledge.upsert_document',
        args: { id: 'doc-x', title: 't', content: 'c', deptId: 'dept-south', sensitivity: 'internal' },
        reason: '测试',
      });
      const got = await store.getApproval(created.id);
      expect(got).toBeDefined();
      expect(got!.identityScope).toEqual({
        role: 'employee',
        deptId: 'dept-east',
        deptIds: ['dept-east', 'dept-south'],
        sensitivity: 'internal',
      });
    } finally {
      await store.close();
    }
  });
});

describe('审批单里的身份范围：能存能取（两端同构）', () => {
  it('SQLite：写入 → 读回，身份范围**原样**返回（args 仍是用户原始入参）', async () => {
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    try {
      const ap = approval({ status: 'pending' });
      await store.createApproval(ap);
      const got = await store.getApproval(ap.id);
      expect(got).toBeDefined();
      expect(got!.identityScope).toEqual(EMPLOYEE_SCOPE);
      expect(got!.authorizationEpoch).toEqual(ap.authorizationEpoch);
      // —— 用户的入参**没有被塞进**平台内部字段。
      expect(got!.args).toEqual(ap.args);
      expect(Object.keys(got!.args)).not.toContain('__v');
      expect(Object.keys(got!.args)).not.toContain('identityScope');
      expect(Object.keys(got!.args)).not.toContain('authorizationEpoch');
    } finally {
      await store.close();
    }
  });

  it('**旧格式**的审批单（裸 args）→ 仍能读出来，只是**没有**身份范围', async () => {
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    try {
      const ap = approval({ status: 'pending' });
      // —— 直接写旧格式（模拟升级前的行）。
      (store as never as { db: { prepare: (s: string) => { run: (...a: unknown[]) => void } } }).db
        .prepare(
          `INSERT INTO approvals (id,tenant_id,user_id,session_id,trace_id,tool,args,reason,status,created_at,decided_at,decided_by)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          ap.id, ap.tenantId, ap.userId, ap.sessionId, ap.traceId, ap.tool,
          JSON.stringify(ap.args), ap.reason, ap.status, ap.createdAt, null, null,
        );
      const got = await store.getApproval(ap.id);
      expect(got).toBeDefined();
      expect(got!.args).toEqual(ap.args);
      expect(got!.identityScope).toBeUndefined();
    } finally {
      await store.close();
    }
  });

  it('`ctxFrom` 收到的多部门范围与执行身份一致（口径同源）', () => {
    const ctx = ctxFrom({
      __ctx: { dept_id: 'dept-east', dept_ids: ['dept-east', 'dept-south'] },
    });
    expect(ctx.dept_id).toBe('dept-east');
    expect(ctx.dept_ids).toEqual(['dept-east', 'dept-south']);
  });
});


describe('审批单身份范围：PostgreSQL 端**同构**', () => {
  // —— **独立数据库**：本仓的测试文件并行跑、共用同一个 PG 库会互相 DROP 表
  //   （`AGENTS.md` 的测试纪律）→ 必须另起一个库。
  const DB = 'eap_approval_scope_test';
  const available = Boolean(process.env.WORKFLOW_TEST_POSTGRES_URL);
  const suite = available ? describe : describe.skip;

  function withDatabase(url: string, db: string): string {
    return url.replace(/\/[^/]*$/, `/${db}`);
  }

  suite('PG 端往返', () => {
    let store: MetadataStore;

    beforeAll(async () => {
      const url = process.env.WORKFLOW_TEST_POSTGRES_URL!;
      const admin = new PgClient({ connectionString: withDatabase(url, 'postgres') });
      await admin.connect();
      try {
        await admin.query('DROP DATABASE IF EXISTS ' + DB);
        await admin.query('CREATE DATABASE ' + DB);
      } finally {
        await admin.end();
      }
      store = new PgMetadataStore(withDatabase(url, DB));
      await store.init();
    });

    afterAll(async () => {
      await store?.close();
      const url = process.env.WORKFLOW_TEST_POSTGRES_URL!;
      const admin = new PgClient({ connectionString: withDatabase(url, 'postgres') });
      await admin.connect();
      try {
        await admin.query(
          'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1',
          [DB],
        );
        await admin.query('DROP DATABASE IF EXISTS ' + DB);
      } finally {
        await admin.end();
      }
    });

    it('写入 → 读回：身份范围**原样**返回，args 仍是用户原始入参', async () => {
      const ap = approval({ status: 'pending' });
      await store.createApproval(ap);
      const got = await store.getApproval(ap.id);
      expect(got).toBeDefined();
      expect(got!.identityScope).toEqual(EMPLOYEE_SCOPE);
      expect(got!.authorizationEpoch).toEqual(ap.authorizationEpoch);
      expect(got!.args).toEqual(ap.args);
      expect(Object.keys(got!.args)).not.toContain('__v');
      expect(Object.keys(got!.args)).not.toContain('identityScope');
      expect(Object.keys(got!.args)).not.toContain('authorizationEpoch');
    });
  });
});
