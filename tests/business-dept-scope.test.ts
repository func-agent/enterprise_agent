/**
 * **business MCP 的部门可见性与写范围**（门控契约 §3 第 2、3 条）。
 *
 * ## 这两条缺口是什么
 *
 * 矩阵里「工具调用读 / 写 × 部门可见性」那两格标着「缺断言」——
 * 但**写断言的过程本身暴露了实现是坏的**（实测，不是推测）：
 *
 * - **读**：mock 的待办行**压根没有 `dept` 字段** → 过滤里「没有部门归属就放行」
 *   那一支**恒真** → **跨部门读得到别人的行**；
 *   合同的 `dept` 用**中文名**（`华东`），而上下文里是**部门 id**（`dept-east`）
 *   → 两套口径对不上 → 非管理员**一条合同都看不到**（过度过滤）。
 * - **写**：写工具**根本没有部门校验** → 部门外的 manager 能审批**别的部门**的待办。
 *
 * ## 现在的口径
 *
 * 与知识库（`packages/mcp-hub/src/servers/knowledge.ts`）**同源**：
 * 读 —— 没有部门归属的记录对非管理员**不可见**（fail-closed）· `dept === 'all'` 全员可见 ·
 * 自己提的单据始终可见 · 其余按部门范围并集；
 * 写 —— 受限身份拒绝 · 无有效部门拒绝 · 目标部门必须在调用者的部门范围内。
 *
 * ## 判据
 *
 * 读侧：跨部门读不到别人的行 · 自己提的可见 · 多部门用户可见并集 · admin 全见 ·
 * **无部门归属的记录对非 admin 不可见**；
 * 写侧：受限身份拒绝 · 无有效部门拒绝 · 指定别的部门拒绝 · 审批别的部门的待办拒绝 ·
 * 本部门的待办放行。
 */
import { describe, expect, it } from 'vitest';
import { createBusinessTools } from '../packages/mcp-hub/src/servers/business.js';

/** 调用者上下文（工具靠 `args.__ctx` 拿身份）。 */
function ctx(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenant_id: 't-1',
    user_id: 'u-1',
    role: 'employee',
    dept_id: 'dept-east',
    dept_ids: ['dept-east'],
    sensitivity: 'internal',
    ...over,
  };
}

/** 找到某个工具。 */
function tool(name: string) {
  const found = createBusinessTools().find((t) => t.name === name);
  if (!found) throw new Error(`工具不存在：${name}`);
  return found;
}

/** 调一次工具，返回结构化结果。 */
async function call(name: string, args: Record<string, unknown>) {
  const result = await tool(name).handler(args);
  const text = result.content.map((c) => c.text).join('\n');
  return { text, structured: result.structuredContent as Record<string, unknown> | undefined, isError: result.isError === true };
}

/** 待办 id → 归属部门（用来断言「读不到别人的行」）。 */
const TASK_DEPTS: Record<string, string> = {
  'OA-2024-001': 'dept-east',
  'OA-2024-002': 'dept-north',
  'OA-2024-003': 'dept-east',
  'ERP-2024-077': 'dept-south',
  // —— 未归属部门的系统公告：非管理员**看不见**它。
  'SYS-2024-001': '',
};

describe('business 的读侧部门可见性（§3 第 2 条）', () => {
  it('**跨部门读不到别人的待办**', async () => {
    const out = await call('business.query_todo', { status: 'all', __ctx: ctx() });
    const tasks = (out.structured?.tasks ?? []) as { id: string }[];
    // —— 华东的人**只**看得到东区的待办（+ 自己提的）。
    for (const t of tasks) {
      expect(TASK_DEPTS[t.id]).toBe('dept-east');
    }
    // —— 明确断言那两条别人的单子**不在**结果里。
    const ids = tasks.map((t) => t.id);
    expect(ids).not.toContain('OA-2024-002'); // dept-north
    expect(ids).not.toContain('ERP-2024-077'); // dept-south
    expect(ids).toContain('OA-2024-001'); // dept-east
  });

  it('**跨部门读不到别人的合同**（且**不是**「什么都看不到」）', async () => {
    const out = await call('business.query_contract', { keyword: '', __ctx: ctx() });
    const contracts = (out.structured?.contracts ?? []) as { no: string; dept: string }[];
    // —— 华东的合同**看得见**（口径修好之后）。
    expect(contracts.map((c) => c.no)).toContain('HT-2024-0088');
    // —— 别人的**看不见**。
    expect(contracts.map((c) => c.no)).not.toContain('HT-2023-0517'); // dept-south
    expect(contracts.map((c) => c.no)).not.toContain('HT-2024-0102'); // dept-it
  });

  it('**自己提的单据**始终可见（哪怕不在自己的部门）', async () => {
    // —— u-1 自己在 dept-north 提了一单（对应 OA-2024-002 的申请人 lisi，这里用同样的 user_id 口径）。
    const out = await call('business.query_todo', {
      status: 'all',
      __ctx: ctx({ user_id: 'lisi', dept_id: 'dept-east', dept_ids: ['dept-east'] }),
    });
    const ids = ((out.structured?.tasks ?? []) as { id: string }[]).map((t) => t.id);
    expect(ids).toContain('OA-2024-002');
  });

  it('**多部门用户**看到的是**部门并集**', async () => {
    const out = await call('business.query_todo', {
      status: 'all',
      __ctx: ctx({ dept_id: 'dept-east', dept_ids: ['dept-east', 'dept-south'] }),
    });
    const ids = ((out.structured?.tasks ?? []) as { id: string }[]).map((t) => t.id);
    expect(ids).toContain('OA-2024-001'); // dept-east
    expect(ids).toContain('ERP-2024-077'); // dept-south
    expect(ids).not.toContain('OA-2024-002'); // dept-north
  });

  it('admin **全都能看到**（正向对照：不是「一律看不见」）', async () => {
    const out = await call('business.query_todo', {
      status: 'all',
      __ctx: ctx({ role: 'admin', dept_id: 'dept-east', dept_ids: ['dept-east'] }),
    });
    const ids = ((out.structured?.tasks ?? []) as { id: string }[]).map((t) => t.id);
    expect(ids).toContain('OA-2024-002'); // dept-north
    expect(ids).toContain('ERP-2024-077'); // dept-south
  });

  it('**没有部门归属**的记录 → 非 admin **看不见**（fail-closed，不放行）', async () => {
    // —— 调用者**有**有效部门，但那条记录**没有部门归属**。
    // ⚠ 这一条必须有**真实存在的无部门记录**才不是空断言 ——
    //   mock 数据里为此专门留了 `SYS-2024-001`（系统公告，未归属部门）。
    const out = await call('business.query_todo', {
      status: 'all',
      __ctx: ctx(),
    });
    const ids = ((out.structured?.tasks ?? []) as { id: string }[]).map((t) => t.id);
    expect(ids).not.toContain('SYS-2024-001');
  });

  it('**无部门归属**的记录 → admin **看得见**（正向对照：不是「谁都看不见」）', async () => {
    const out = await call('business.query_todo', {
      status: 'all',
      __ctx: ctx({ role: 'admin' }),
    });
    const ids = ((out.structured?.tasks ?? []) as { id: string }[]).map((t) => t.id);
    expect(ids).toContain('SYS-2024-001');
  });

  it('调用者**自己也没有有效部门** → 什么都**看不到**（而不是「没有部门归属的都放行」）', async () => {
    const out = await call('business.query_todo', {
      status: 'all',
      __ctx: ctx({ dept_id: '', dept_ids: [] }),
    });
    const ids = ((out.structured?.tasks ?? []) as { id: string }[]).map((t) => t.id);
    expect(ids).toEqual([]);
  });
});

describe('business 的写侧部门范围（§3 第 3 条）', () => {
  it('提交报销单：指定**别的部门** → 拒绝', async () => {
    const out = await call('business.write.submit_expense', {
      amount: 100,
      title: '跨部门报销',
      deptId: 'dept-south',
      __ctx: ctx(),
    });
    expect(out.isError).toBe(true);
    expect(out.text).toMatch(/无权写入部门 dept-south/);
  });

  it('提交报销单：不指定部门 → 落**调用者自己的部门**', async () => {
    const out = await call('business.write.submit_expense', {
      amount: 100,
      title: '正常报销',
      __ctx: ctx(),
    });
    expect(out.isError).toBe(false);
    expect(out.structured?.dept).toBe('dept-east');
  });

  it('提交报销单：指定**自己范围内的另一个部门** → 放行（多部门用户）', async () => {
    const out = await call('business.write.submit_expense', {
      amount: 100,
      title: '多部门报销',
      deptId: 'dept-south',
      __ctx: ctx({ dept_id: 'dept-east', dept_ids: ['dept-east', 'dept-south'] }),
    });
    expect(out.isError).toBe(false);
    expect(out.structured?.dept).toBe('dept-south');
  });

  it('提交报销单：**受限身份**（属性未确认）→ 拒绝', async () => {
    const out = await call('business.write.submit_expense', {
      amount: 100,
      title: '受限身份报销',
      __ctx: ctx({ missing_attributes: ['dept_id'] }),
    });
    expect(out.isError).toBe(true);
    expect(out.text).toMatch(/身份属性未确认/);
  });

  it('提交报销单：**没有有效部门** → 拒绝', async () => {
    const out = await call('business.write.submit_expense', {
      amount: 100,
      title: '无部门报销',
      __ctx: ctx({ dept_id: '', dept_ids: [] }),
    });
    expect(out.isError).toBe(true);
    expect(out.text).toMatch(/没有有效部门/);
  });

  it('审批待办：**审批别的部门的待办** → 拒绝（跨部门写不进别人的数据）', async () => {
    const out = await call('business.write.approve_task', {
      taskId: 'ERP-2024-077', // dept-south
      action: 'approve',
      __ctx: ctx({ role: 'manager' }),
    });
    expect(out.isError).toBe(true);
    expect(out.text).toMatch(/无权写入部门 dept-south/);
  });

  it('审批待办：**审批本部门的待办** → 放行（正向对照）', async () => {
    const out = await call('business.write.approve_task', {
      taskId: 'OA-2024-001', // dept-east
      action: 'approve',
      __ctx: ctx({ role: 'manager' }),
    });
    expect(out.isError).toBe(false);
    expect(out.text).toMatch(/OA-2024-001/);
  });

  it('审批待办：**角色不够** → 拒绝（角色这道门没被部门这道门顶掉）', async () => {
    const out = await call('business.write.approve_task', {
      taskId: 'OA-2024-001',
      action: 'approve',
      __ctx: ctx({ role: 'employee' }),
    });
    expect(out.isError).toBe(true);
    expect(out.text).toMatch(/无审批权限/);
  });
});


describe('business 的受限身份边界（含管理员）', () => {
  it('属性缺失但有部门声明时，读取待办仍然返回空集', async () => {
    const out = await call('business.query_todo', {
      status: 'all',
      __ctx: ctx({ missing_attributes: ['sensitivity'] }),
    });
    expect(out.structured?.count).toBe(0);
    expect(out.structured?.tasks).toEqual([]);
  });

  it('属性缺失的管理员读取合同也不能靠角色绕过', async () => {
    const out = await call('business.query_contract', {
      keyword: '',
      __ctx: ctx({ role: 'admin', missing_attributes: ['dept_id'] }),
    });
    expect(out.structured?.count).toBe(0);
    expect(out.structured?.contracts).toEqual([]);
  });

  it('属性缺失的管理员审批待办仍被拒绝', async () => {
    const out = await call('business.write.approve_task', {
      taskId: 'OA-2024-001',
      action: 'approve',
      __ctx: ctx({ role: 'admin', missing_attributes: ['dept_id'] }),
    });
    expect(out.isError).toBe(true);
    expect(out.text).toMatch(/身份属性未确认/);
  });
});
