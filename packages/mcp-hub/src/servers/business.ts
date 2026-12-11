/**
 * business MCP Server —— 对应 ERP/CRM/OA 等业务系统的 MCP 封装（见 5.1 接入方式 ③/④）。
 *
 * 关键约束（见 6.2 / 7.2）：
 *   - 写操作一律禁止自动执行，必须走 HITL 人工确认（见 4.1）
 *   - 工具绑定业务角色，调用时透传 user_id/role 做行级过滤
 *
 * ## 部门可见性（Batch 2 / C2 第十八批 · 门控契约 §3 第 2、3 条）
 *
 * 这一节的行级过滤以前**形同虚设**（实测暴露，不是推测）：
 *
 * - **待办**（`MOCK_TASKS`）的行**根本没有 `dept` 字段** →
 *   `visibleByScope` 的「没有部门归属就放行」那一支**恒真** →
 *   **任何部门的任何人都能看到全部待办**（跨部门读得到别人的行）。
 * - **合同**（`MOCK_CONTRACTS`）的 `dept` 用的是**中文名**（`华东` / `IT` / `华南`），
 *   而调用者上下文里的 `dept_id` 是**部门 id**（`dept-east` 之类）→
 *   两套口径**对不上** → 非管理员**一条合同都看不到**（过度过滤，与本条门控的目标相反）。
 * - **写**这一侧**根本没有部门校验** → 部门外的 manager 能审批**别的部门**的待办。
 *
 * 现在的口径（与知识库 `packages/mcp-hub/src/servers/knowledge.ts` **同源**）：
 * - 读：**没有部门归属**的记录，对非管理员**不可见**（fail-closed，不放行）；
 *   `dept === 'all'` 是全员可见；自己提的单据始终可见；
 *   其余按**部门范围并集**判定。
 * - 写：受限身份（`missing_attributes` 非空）拒绝 · 无有效部门拒绝 ·
 *   目标部门必须在调用者的部门范围内。
 */
import { z } from 'zod';
import { errorResult, textResult, type McpToolDef } from '../server-base.js';
import { ctxDepartments, ctxFrom, ctxIsAdmin, ctxRestrictionReason, type ToolCtx } from './knowledge.js';

/** 模拟业务数据（生产由 ERP/OA REST API → OpenAPI → MCP 转化封装，见 5.1 ③） */
const MOCK_TASKS = [
  { id: 'OA-2024-001', type: '报销单', title: '差旅报销 3,280 元', amount: 3280, status: 'pending', applicant: 'zhangsan', dept: 'dept-east', createdAt: '2024-11-02' },
  { id: 'OA-2024-002', type: '请假单', title: '年假 3 天', amount: 0, status: 'pending', applicant: 'lisi', dept: 'dept-north', createdAt: '2024-11-05' },
  { id: 'OA-2024-003', type: '用印申请', title: '合同用印（华东大区）', amount: 0, status: 'approved', applicant: 'zhangsan', dept: 'dept-east', createdAt: '2024-10-28' },
  { id: 'ERP-2024-077', type: '采购单', title: '服务器采购 12 台', amount: 156000, status: 'pending', applicant: 'wangwu', dept: 'dept-south', createdAt: '2024-11-06' },
  // —— **故意没有 `dept`**：代表「未归属任何部门」的记录（系统公告一类）。
  // 它让「没有部门归属 → 非管理员不可见」这条 fail-closed 规则**真被走到** ——
  // 以前 mock 数据每行都有 dept（或者压根没有这个字段），
  // 那条断言是**空断言**：分支从没被执行过，反向验证时也不会红。
  { id: 'SYS-2024-001', type: '系统公告', title: '年度合规提醒（未归属部门）', amount: 0, status: 'pending', applicant: 'system', createdAt: '2024-11-08' },
];

const MOCK_CONTRACTS = [
  // —— `dept` 是**部门 id**（与调用者上下文的 `dept_id` 同一套口径），
  //    `deptName` 只用于**展示** —— 以前这里直接放中文名，
  //    结果跟 `dept_id`（`dept-east` 之类）**对不上**，过滤等于没做。
  { no: 'HT-2024-0088', name: '华东区年度采购框架协议', party: '某某科技有限公司', amount: 12000000, startDate: '2024-01-01', endDate: '2024-12-31', dept: 'dept-east', deptName: '华东' },
  { no: 'HT-2024-0102', name: '数据中心运维服务协议', party: '某某信息技术服务有限公司', amount: 3600000, startDate: '2024-07-01', endDate: '2025-06-30', dept: 'dept-it', deptName: 'IT' },
  { no: 'HT-2023-0517', name: '渠道分销补充协议', party: '某某贸易有限公司', amount: 2400000, startDate: '2023-10-01', endDate: '2024-09-30', dept: 'dept-south', deptName: '华南' },
];

/** 行级过滤 —— 只能看到与自己部门/角色相关的记录 */
function visibleByScope<T extends { dept?: string; applicant?: string }>(
  rows: T[],
  ctx: ToolCtx,
): T[] {
  // 业务数据没有可验证的「全员公开」形态，受限身份读取直接 fail-closed。
  if (ctxRestrictionReason(ctx)) return [];
  if (ctx.role === 'admin' || ctx.role === 'platform-admin') return rows;
  // 多部门用户的可见范围是部门并集，与知识库、工作流白名单同口径。
  const depts = new Set(ctx.dept_ids?.length ? ctx.dept_ids : [ctx.dept_id]);
  // ⚠ **没有部门归属**的记录 → 非管理员**不可见**（fail-closed）。
  // 原来这一支是「`!r.dept` 就放行」—— 而 mock 的待办行**压根没有 `dept` 字段**
  // → 那一支**恒真** → 跨部门**读得到别人的行**。
  return rows.filter(
    (r) =>
      // 自己提的单据始终可见。
      r.applicant === ctx.user_id ||
      // 全员可见。
      r.dept === 'all' ||
      // 部门归属明确，且落在调用者的部门范围内。
      (!!r.dept && depts.has(r.dept)),
  );
}

/**
 * 写操作前的**部门与身份校验**（门控契约 §3 第 3 条）。
 *
 * 与知识库的写侧校验**同源**（`packages/mcp-hub/src/servers/knowledge.ts`）——
 * 两边各写一套「什么叫受限身份 / 什么叫有效部门」，迟早会漂移。
 *
 * @param targetDept 目标归属部门；`undefined` 表示**没有指定**（用调用者自己的主部门）。
 * @returns 错误文案；`null` 表示**通过**。
 */
function checkWriteScope(
  ctx: ToolCtx,
  targetDept: string | undefined,
): string | null {
  // —— 受限身份（属性未确认）→ 一律拒绝写入（C6 的口径）。
  if ((ctx.missing_attributes?.length ?? 0) > 0) {
    return `身份属性未确认（缺失或无效：${ctx.missing_attributes!.join('、')}），禁止写入业务系统。请联系管理员补齐或修正身份属性后重试。`;
  }
  const depts = ctxDepartments(ctx);
  if (!ctxIsAdmin(ctx) && depts.size === 0) {
    return '当前身份没有有效部门，禁止写入业务系统。请联系管理员补齐部门属性后重试。';
  }
  if (!targetDept) {
    return null; // 没指定 = 写入调用者自己的部门（在下面的工具里取主部门）
  }
  if (!ctxIsAdmin(ctx as never) && !depts.has(targetDept)) {
    return `无权写入部门 ${targetDept} 的业务数据，已拒绝。`;
  }
  return null;
}

export function createBusinessTools(): McpToolDef[] {
  return [
    {
      name: 'business.query_todo',
      title: '查询待办',
      description: '查询当前用户的 OA/ERP 待办事项（报销、请假、用印、采购等）。',
      inputSchema: {
        status: z.enum(['pending', 'approved', 'all']).optional().describe('状态过滤，默认 pending'),
      },
      meta: { requiresConfirmation: false, readOnly: true, sensitivity: 'internal', dataScope: 'dept', requiresConfirmedIdentity: false },
      async handler(args) {
        const ctx = ctxFrom(args);
        const status = String(args.status ?? 'pending');
        let rows = MOCK_TASKS;
        if (status !== 'all') rows = rows.filter((r) => r.status === status);
        rows = visibleByScope(rows, ctx);
        if (!rows.length) return textResult('当前没有符合条件的待办事项。', { count: 0, tasks: [] });
        return textResult(
          rows.map((r) => `${r.id} | ${r.type} | ${r.title} | 金额 ${r.amount} | 状态 ${r.status} | 申请人 ${r.applicant}`).join('\n'),
          { count: rows.length, tasks: rows },
        );
      },
    },
    {
      name: 'business.query_contract',
      title: '查询合同',
      description: '按合同编号或关键字查询合同要素。',
      inputSchema: {
        keyword: z.string().describe('合同编号或名称关键字'),
      },
      meta: { requiresConfirmation: false, readOnly: true, sensitivity: 'confidential', dataScope: 'dept', requiresConfirmedIdentity: false },
      async handler(args) {
        const ctx = ctxFrom(args);
        const kw = String(args.keyword ?? '').trim().toLowerCase();
        const rows = visibleByScope(
          MOCK_CONTRACTS.filter(
            (c) => !kw || c.no.toLowerCase().includes(kw) || c.name.toLowerCase().includes(kw),
          ),
          ctx,
        );
        if (!rows.length) return textResult('未找到匹配的合同。', { count: 0, contracts: [] });
        return textResult(
          rows
            .map(
              (c) =>
                `${c.no} | ${c.name} | 对方 ${c.party} | 金额 ${c.amount} | 期间 ${c.startDate}~${c.endDate} | 部门 ${c.deptName ?? c.dept}`,
            )
            .join('\n'),
          { count: rows.length, contracts: rows },
        );
      },
    },
    {
      name: 'business.write.submit_expense',
      title: '提交报销单',
      description: '提交报销单（写操作，必须人工确认后才会真正执行）。',
      inputSchema: {
        amount: z.number().describe('报销金额'),
        title: z.string().describe('费用事由'),
        category: z.string().optional().describe('费用类别'),
        deptId: z.string().optional().describe('归属部门（不填 = 自己的主部门；填了必须在自己的部门范围内）'),
      },
      meta: { requiresConfirmation: true, sensitivity: 'internal', dataScope: 'write', requiresConfirmedIdentity: true },
      async handler(args) {
        const ctx = ctxFrom(args);
        // —— 归属部门：没指定就用**调用者自己的主部门**（不指定 = 不越权）。
        const targetDept = args.deptId ? String(args.deptId) : ctx.dept_id;
        // —— 判的是「**归属部门**没定下来」（未指定 `deptId` 且当前身份也没有部门），
        //    不是「当前身份没有有效部门」—— 管理员指定了 `deptId` 就能写。
        if (!targetDept) return errorResult('未指定归属部门，且当前身份没有有效部门，无法写入业务系统。请指定归属部门或联系管理员补齐部门属性后重试。');
        const scopeError = checkWriteScope(ctx, args.deptId ? targetDept : undefined);
        if (scopeError) return errorResult(scopeError);
        const id = `EXP-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${Math.floor(Math.random() * 9000 + 1000)}`;
        const amount = Number(args.amount ?? 0);
        return textResult(
          `报销单 ${id} 已提交：${args.title ?? '未填写事由'}，金额 ${amount}，提交人 ${ctx.user_id}，归属部门 ${targetDept}。`,
          { id, amount, applicant: ctx.user_id, dept: targetDept },
        );
      },
    },
    {
      name: 'business.write.approve_task',
      title: '审批待办',
      description: '审批或驳回一条待办（写操作，必须人工确认后才会真正执行）。',
      inputSchema: {
        taskId: z.string().describe('待办 ID'),
        action: z.enum(['approve', 'reject']).describe('审批动作'),
        comment: z.string().optional().describe('审批意见'),
      },
      meta: { requiresConfirmation: true, sensitivity: 'internal', dataScope: 'write', requiresConfirmedIdentity: true },
      async handler(args) {
        const ctx = ctxFrom(args);
        const taskId = String(args.taskId ?? '');
        const action = String(args.action ?? 'approve');
        const found = MOCK_TASKS.find((t) => t.id === taskId);
        if (!found) return errorResult(`待办不存在：${taskId}`);
        if (ctx.role !== 'admin' && ctx.role !== 'manager') {
          return errorResult(`当前角色 ${ctx.role} 无审批权限`);
        }
        // 受限身份无论角色都不能写；非管理员还只能审批自己部门范围内的待办。
        const scopeError = checkWriteScope(ctx, ctxIsAdmin(ctx) ? undefined : found.dept);
        if (scopeError) return errorResult(scopeError);
        return textResult(
          `待办 ${taskId} 已${action === 'approve' ? '通过' : '驳回'}（审批人 ${ctx.user_id}${args.comment ? `，意见：${args.comment}` : ''}）。`,
          { taskId, action },
        );
      },
    },
  ];
}
