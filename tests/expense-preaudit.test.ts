import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { validateDefinition } from '../packages/workflow-core/src/validate';
import { getEffectiveOutputSchema } from '../packages/workflow-core/src/validate';
import { validateValue } from '../packages/workflow-core/src/schema';
import { buildGroundingChecks, clauseInPolicy } from '../demo/expense-preaudit/grounding.mjs';

const definition = JSON.parse(readFileSync('demo/expense-preaudit/workflow.definition.json', 'utf8'));
const preaudit = definition.nodes.find((node: { id: string }) => node.id === 'preaudit');
const validOutput = {
  compliant: true,
  riskLevel: 'low',
  reason: '依据财行〔2026〕7号 第六条，限额400元',
  citedClauses: ['财行〔2026〕7号 第六条'],
  policyLimits: [{ clause: '财行〔2026〕7号 第六条', amount: 400, unit: '元/晚' }],
  excessAmount: 0,
};
const sources = [{
  title: '企业费用报销管理办法（财行〔2026〕7号）第六条：住宿费限额',
  snippet: '第六条 住宿费实行限额报销，其他职级每人每晚不超过400元。',
}];

describe('报销预审示例定义', () => {
  it('结构合法，不合规直接到输出，提交结果进入汇总', () => {
    expect(validateDefinition(definition, {
      resources: { models: ['fast-model'], tools: ['business/business.write.submit_expense'], knowledgeScopes: [] },
    }).ok).toBe(true);
    const eligible = definition.edges.find((edge: { id: string }) => edge.id === 'e-eligible-finish');
    expect(eligible).toMatchObject({ source: 'eligible', target: 'finish', branch: 'false' });
    const fields = definition.nodes.find((node: { id: string }) => node.id === 'finish').config.fields;
    expect(Object.keys(fields)).toEqual(expect.arrayContaining(['预审通过', '主管审批通过', '提交成功', '提交结果']));
  });

  it('拒绝负数、空文本、缺失类别和非法风险等级', () => {
    expect(validateValue({ amount: -1, title: '', category: '', detail: '', jobLevel: '' }, definition.inputSchema).length)
      .toBeGreaterThan(0);
    expect(validateValue({ amount: 100, title: 'x', detail: 'x', jobLevel: 'x' }, definition.inputSchema).length)
      .toBeGreaterThan(0);
    expect(validateValue({ ...validOutput, riskLevel: 'unknown' }, getEffectiveOutputSchema(preaudit, definition)).length)
      .toBeGreaterThan(0);
    expect(validateValue(validOutput, getEffectiveOutputSchema(preaudit, definition))).toEqual([]);
  });
});

describe('制度依据断言', () => {
  it('接受同一份来源文档里的真实条款与限额', () => {
    expect(clauseInPolicy(sources, '财行〔2026〕7号 第六条').found).toBe(true);
    expect(buildGroundingChecks(validOutput, sources, { excessAmount: 0 }).every((check) => check.pass)).toBe(true);
  });

  it('拒绝跨文档拼接条款和虚构限额', () => {
    const mixed = [
      { title: '财行〔2026〕8号 第四条', snippet: '第四条 限额300元' },
      { title: '财行〔2026〕7号 第九条', snippet: '第九条 单据要求' },
    ];
    expect(clauseInPolicy(mixed, '财行〔2026〕8号 第九条').found).toBe(false);
    const fake = {
      ...validOutput,
      policyLimits: [{ clause: '财行〔2026〕7号 第六条', amount: 999999, unit: '元/晚' }],
    };
    expect(buildGroundingChecks(fake, sources, { excessAmount: 0 }).some((check) => !check.pass)).toBe(true);
  });

  it('限额必须落在被引用条款内，不能借用同文档其他条款的金额', () => {
    const shared = [{
      title: '财行〔2026〕7号 第七条与第八条',
      snippet: '第七条 伙食补助每人每天100元。第八条 市内交通费每人每天80元。',
    }];
    expect(buildGroundingChecks({
      ...validOutput,
      citedClauses: ['财行〔2026〕7号 第七条'],
      policyLimits: [{ clause: '财行〔2026〕7号 第七条', amount: 80, unit: '元/天' }],
    }, shared, { excessAmount: 0 }).some((check) => !check.pass)).toBe(true);
    expect(buildGroundingChecks({
      ...validOutput,
      citedClauses: ['财行〔2026〕7号 第七条'],
      policyLimits: [{ clause: '财行〔2026〕7号 第七条', amount: 100, unit: '元/天' }],
    }, shared, { excessAmount: 0 }).every((check) => check.pass)).toBe(true);
  });
});

describe('示例脚本可复现性', () => {
  function runModule(source: string, env: NodeJS.ProcessEnv = {}) {
    return spawnSync(process.execPath, ['--input-type=module', '-e', source], {
      cwd: process.cwd(), encoding: 'utf8', env: {
        ...process.env,
        EAP_ADMIN_PASSWORD: 'test-admin-password',
        EAP_OPS_PASSWORD: 'test-ops-password',
        EAP_DEMO_PASSWORD: 'test-demo-password',
        EAP_MANAGER_PASSWORD: 'test-manager-password',
        ...env,
      },
    });
  }

  it('种库全部失败时返回非零，全部成功时返回零', () => {
    const failure = runModule(`
      globalThis.fetch=async(input)=>{const url=String(input);
        if(url.includes('/protocol/openid-connect/token')) return new Response(JSON.stringify({access_token:'mock'}),{status:200});
        if(url.includes('/v1/knowledge/docs')) return new Response(JSON.stringify({error:'failed'}),{status:500});
        throw new Error('unexpected '+url)};
      await import('./demo/expense-preaudit/seed-policy-docs.mjs');
    `, { EAP_DEMO_ALLOW_WRITE: '1' });
    expect(failure.status).toBe(1);
    expect(failure.stdout).toContain('0/11');

    const success = runModule(`
      globalThis.fetch=async(input)=>{const url=String(input);
        if(url.includes('/protocol/openid-connect/token')) return new Response(JSON.stringify({access_token:'mock'}),{status:200});
        if(url.includes('/v1/admin/approvals/')) return new Response(JSON.stringify({executed:{ok:true,message:'ok'}}),{status:200});
        if(url.includes('/v1/knowledge/docs')) return new Response(JSON.stringify({data:{approvalId:'a-1'}}),{status:202});
        throw new Error('unexpected '+url)};
      await import('./demo/expense-preaudit/seed-policy-docs.mjs');
    `, { EAP_DEMO_ALLOW_WRITE: '1' });
    expect(success.status).toBe(0);
    expect(success.stdout).toContain('11/11');
  });

  it('setup 创建并发布工作流，stdout 可直接用于 EAP_WORKFLOW_ID', () => {
    const result = runModule(`
      globalThis.fetch=async(input,init)=>{const url=String(input);
        if(url.includes('/protocol/openid-connect/token')) return new Response(JSON.stringify({access_token:'mock'}),{status:200});
        if(url.endsWith('/api/workflows') && init?.method==='POST') {
          return new Response(JSON.stringify({data:{id:'wf-demo'}}),{status:201});
        }
        return new Response(JSON.stringify({data:{id:'wf-demo',status:'published'}}),{status:200});
      };
      await import('./demo/expense-preaudit/setup-workflow.mjs');
    `, { EAP_WORKFLOW_ID: '' });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe('wf-demo');
  });

  it('未提供工作流 ID 时验证脚本先给出 setup 指引，而不是请求不存在的历史 ID', () => {
    const result = spawnSync(process.execPath, ['demo/expense-preaudit/verify-policy-grounding.mjs', 'caseA'], {
      cwd: process.cwd(), encoding: 'utf8', env: {
        ...process.env,
        EAP_WORKFLOW_ID: '',
        EAP_DEMO_PASSWORD: 'test-demo-password',
        EAP_MANAGER_PASSWORD: 'test-manager-password',
      },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('setup-workflow.mjs');
  });
});
