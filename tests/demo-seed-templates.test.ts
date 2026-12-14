/**
 * 演示数据播种脚本的**模板计划**守卫。
 *
 * ## 要守什么
 *
 * 模板是从**已发布工作流**派生的：`TEMPLATE_PLANS[].source` 指向的工作流名，
 * 必须和 `WORKFLOWS` 计划里的名字对得上。
 *
 * 对不上时的失败模式很安静：播种脚本找不到源工作流 → 记一条「缺少可作为模板来源的
 * 已发布工作流」→ **跳过**，模板就不会被创建，界面上模板市场还是老样子。
 * 没人会把它当成 bug —— 所以用判据把它挡住。
 *
 * 另外守两条：
 * - 模板名与安装副本名不能撞车（撞了会让「已安装」统计与实际副本对不上）；
 * - 模板计划不能只剩一条 —— 模板市场的价值在于「复杂流程可以带着走」，
 *   只留一条纯流程模板就退化成了「把一个工作流复制一份」。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), 'utf8');

/** 取出源文件里某个数组字面量的正文。 */
function blockOf(rel: string, constName: string): string {
  const source = read(rel);
  const start = source.indexOf(`const ${constName}`);
  if (start < 0) throw new Error(`${rel} 里找不到 ${constName}`);
  const end = source.indexOf('\n];', start);
  if (end < 0) throw new Error(`${rel} 里 ${constName} 没有正常结束`);
  return source.slice(start, end);
}

/** 工作流计划里的名字。 */
function workflowPlanNames(): string[] {
  return [...blockOf('scripts/seed-demo-data.ts', 'WORKFLOWS').matchAll(/name:\s*'([^']+)'/g)].map((m) => m[1]);
}

/** 模板计划：源工作流 / 模板名 / 安装副本名。 */
function templatePlans(): { source: string; template: string; installed: string }[] {
  const block = blockOf('scripts/seed-demo-data.ts', 'TEMPLATE_PLANS');
  const plans: { source: string; template: string; installed: string }[] = [];
  for (const match of block.matchAll(
    /source:\s*'([^']+)',\s*\n\s*template:\s*'([^']+)',[\s\S]*?installed:\s*'([^']+)'/g,
  )) {
    plans.push({ source: match[1], template: match[2], installed: match[3] });
  }
  return plans;
}

describe('演示数据：模板计划', () => {
  it('模板的源工作流必须来自同一脚本的工作流计划', () => {
    const workflowNames = new Set(workflowPlanNames());
    expect(workflowNames.size).toBeGreaterThan(5);
    for (const plan of templatePlans()) {
      expect(
        workflowNames.has(plan.source),
        `模板「${plan.template}」的源工作流「${plan.source}」不在 WORKFLOWS 计划里 —— 播种时会静默跳过`,
      ).toBe(true);
    }
  });

  it('模板名与安装副本名各自唯一，且互不撞车', () => {
    const plans = templatePlans();
    const templates = plans.map((plan) => plan.template);
    const installed = plans.map((plan) => plan.installed);
    expect(new Set(templates).size).toBe(templates.length);
    expect(new Set(installed).size).toBe(installed.length);
    for (const plan of plans) {
      expect(plan.template).not.toBe(plan.installed);
      expect(plan.template).not.toContain(plan.installed);
      expect(plan.installed).not.toContain(plan.template);
    }
  });

  it('模板市场要有足够多的模板（模板的意义是复杂流程可以带着走）', () => {
    expect(templatePlans().length).toBeGreaterThanOrEqual(6);
  });
});
