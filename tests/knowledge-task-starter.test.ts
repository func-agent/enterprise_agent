/**
 * 聊天首页「查找企业知识」示例提问的**判据守卫**。
 *
 * ## 要守什么
 *
 * 知识检索的**可见范围按部门 + 密级过滤**（见 `platform-core` 的
 * `knowledgeDocScope`：可见 = 文档 deptId ∈ 我的部门 ∪ {all}，且密级 ≤ 本人 clearance）。
 * 所以「同一句提问」在不同身份下能检索到的文档**根本不是同一批**：
 *
 * - `eap-ops`（dept-general / internal）看得到《员工年假管理制度》；
 * - `eap-demo`（dept-finance / internal）看不到它 —— 它只看得到费用报销类制度。
 *
 * 示例提问一旦把题目写死成某一篇文档，对**看不到那篇文档的身份**就变成死路：
 * 助手检索不到 → 只能空转或改口，示例引导反而演示了「查不到」。
 *
 * 因此这里守两条：
 *
 * 1. 示例提问**不得出现任何一篇已播种知识文档的标题**（题目与具体文档解耦）；
 * 2. 示例提问必须**先让助手列出自己看得见的文档**再检索
 *    （命中哪几篇由当前身份的知识库决定）。
 *
 * ## 反向验证
 *
 * 判据本身自检：把旧版写死的提示词喂给同一个判据函数，**必须判红**。
 * 没有这一条，判据写错了也会一直绿灯。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repo = (rel: string) => fileURLToPath(new URL(`../${rel}`, import.meta.url));
const read = (rel: string) => readFileSync(repo(rel), 'utf8');

/** 取出某个源文件里某个数组字面量中的全部 `title: '...'`。 */
function titlesInBlock(rel: string, constName: string): string[] {
  const source = read(rel);
  const start = source.indexOf(`const ${constName}`);
  if (start < 0) throw new Error(`${rel} 里找不到 ${constName}`);
  const end = source.indexOf('\n];', start);
  const block = source.slice(start, end < 0 ? undefined : end);
  return [...block.matchAll(/title:\s*'([^']+)'/g)].map((match) => match[1]);
}

/** 已播种的知识文档标题（网关默认演示文档 + 演示数据播种脚本）。 */
const SEEDED_TITLES = [
  ...titlesInBlock('packages/gateway/src/main.ts', 'DEMO_DOCS'),
  ...titlesInBlock('scripts/seed-demo-data.ts', 'KNOWLEDGE_DOCS'),
];

/** 取出「查找企业知识」这张示例提问卡片发出的提示词。 */
function starterPrompt(): string {
  const source = read('apps/webui/src/components/assistant-ui/thread.tsx');
  const start = source.indexOf("title: '查找企业知识'");
  if (start < 0) throw new Error('thread.tsx 里找不到「查找企业知识」示例卡片');
  const block = source.slice(start, source.indexOf('},', start));
  const match = block.match(/prompt:\s*([\s\S]*?),\s*\n/);
  if (!match) throw new Error('「查找企业知识」卡片没有 prompt');
  return match[1]
    .replace(/\s*\/\/.*$/gm, '')
    .replace(/'/g, '')
    .trim();
}

/** 判据：提示词是否绑死了具体文档 / 是否要求先列可见文档。 */
function violations(prompt: string): string[] {
  const problems: string[] = [];
  for (const title of SEEDED_TITLES) {
    if (prompt.includes(title)) problems.push(`写死了文档标题「${title}」`);
  }
  // 文档标题里的核心词也要挡：把标题改写一下（「员工年假管理制度」→「年假管理制度」）同样会绑死。
  if (prompt.includes('年假')) problems.push('出现了具体制度主题词「年假」');
  if (!prompt.includes('列出')) problems.push('没有要求助手先列出可见文档');
  if (!/权限|可见/.test(prompt)) problems.push('没有把范围与调用者的权限绑定');
  return problems;
}

/**
 * 界面上给用户的**示例文案**是否指向了「只有部分身份能看到」的文档。
 *
 * 同一类毛病在三个地方都出现过（示例提问、检索问题占位、标题占位）：
 * 拿《员工年假管理制度》举例，而它挂在 dept-general ——
 * dept-finance 的普通员工按部门过滤根本看不到，一试就空。
 */
function placeholderViolations(text: string): string[] {
  const problems: string[] = [];
  for (const title of SEEDED_TITLES) {
    if (text.includes(title)) problems.push(`示例文案写死了文档标题「${title}」`);
  }
  if (text.includes('年假')) problems.push('示例文案出现了只有部分身份能看到的主题词「年假」');
  return problems;
}

/** 取出知识库页的所有 placeholder 文案。 */
function knowledgePlaceholders(): string[] {
  const source = read('apps/webui/src/pages/KnowledgePage.tsx');
  return [...source.matchAll(/placeholder="([^"]+)"/g)].map((match) => match[1]);
}

describe('聊天示例提问：查找企业知识', () => {
  it('已播种的知识文档标题都读到了（判据本身要能工作）', () => {
    expect(SEEDED_TITLES.length).toBeGreaterThan(5);
    expect(SEEDED_TITLES).toContain('员工年假管理制度');
  });

  it('示例提问不绑死具体文档，且要求先列可见文档', () => {
    expect(violations(starterPrompt())).toEqual([]);
  });

  it('反向验证：写死文档标题的旧提示词必须被判红', () => {
    const oldPrompt = '请检索企业知识库，总结员工年假管理制度的重点。';
    expect(violations(oldPrompt)).toContain('写死了文档标题「员工年假管理制度」');
    expect(violations(oldPrompt)).toContain('出现了具体制度主题词「年假」');
    expect(violations(oldPrompt).length).toBeGreaterThanOrEqual(2);
  });
});

describe('知识库页的示例文案', () => {
  it('占位文案不得指向只有部分身份能看到的文档', () => {
    const placeholders = knowledgePlaceholders();
    expect(placeholders.length).toBeGreaterThan(3);
    for (const placeholder of placeholders) {
      expect(placeholderViolations(placeholder)).toEqual([]);
    }
  });

  it('反向验证：旧占位文案（年假）必须被判红', () => {
    expect(placeholderViolations('例如：年假怎么计算')).toContain(
      '示例文案出现了只有部分身份能看到的主题词「年假」',
    );
    expect(placeholderViolations('例如：员工年假管理制度')).toContain(
      '示例文案写死了文档标题「员工年假管理制度」',
    );
  });
});
