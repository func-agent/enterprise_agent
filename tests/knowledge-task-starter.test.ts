/**
 * 聊天首页示例提问（task starter）的**判据守卫**。
 *
 * ## 要守什么
 *
 * 示例提问是用户进站后看到的第一批可点的东西，**点一下就等于替用户发了一句话**。
 * 所以它的写法有两个硬要求：
 *
 * 1. **不得把题目写死成只有部分身份能命中的东西。**
 *    知识检索的可见范围按**部门 + 密级**过滤（见 `platform-core` 的
 *    `knowledgeDocScope`：可见 = 文档 deptId ∈ 我的部门 ∪ {all}，且密级 ≤ 本人 clearance）。
 *    同一句提问在不同身份下能检索到的文档**根本不是同一批**：
 *    - `eap-ops`（dept-general / internal）看得到《员工年假管理制度》；
 *    - `eap-demo`（dept-finance / internal）看不到它 —— 它只看得到费用报销类制度。
 *    一旦写死《员工年假管理制度》，对看不到那篇文档的身份就变成死路：
 *    助手检索不到 → 只能空转或改口，示例引导反而演示了「查不到」。
 *
 * 2. **卡面承诺什么，提示词就得覆盖什么。**
 *    「起草工作内容」卡面写的是「生成总结、说明或分析初稿」，提示词却只干一件事
 *    （写周报）—— 交付物被写死成单一场景，点一次只能拿到周报，
 *    用户想写说明或分析还得重打一遍。
 *
 * ## 反向验证
 *
 * 判据本身自检：把旧版写死的提示词喂给同一个判据函数，**必须判红**。
 * 没有这一条，判据写错了也会一直绿灯。
 */
import { existsSync, readFileSync } from 'node:fs';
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

/** 已播种的知识文档标题（网关默认演示文档；演示数据播种脚本在 demo-seed 分支上，存在才算）。 */
const SEEDED_TITLES = [
  ...titlesInBlock('packages/gateway/src/main.ts', 'DEMO_DOCS'),
  ...(existsSync(repo('scripts/seed-demo-data.ts'))
    ? titlesInBlock('scripts/seed-demo-data.ts', 'KNOWLEDGE_DOCS')
    : []),
];

type Starter = { title: string; description: string; prompt: string };

/** 取出全部示例提问卡片（标题 / 卡面说明 / 提示词）。 */
function starters(): Starter[] {
  const source = read('apps/webui/src/components/assistant-ui/thread.tsx');
  const start = source.indexOf('const TASK_STARTERS');
  if (start < 0) throw new Error('thread.tsx 里找不到 TASK_STARTERS');
  const end = source.indexOf('\n];', start);
  const block = source.slice(start, end < 0 ? undefined : end);
  const items: Starter[] = [];
  for (const match of block.matchAll(/title:\s*'([^']+)',\s*\n\s*description:\s*'([^']+)',\s*\n([\s\S]*?)icon:/g)) {
    const promptMatch = match[3].match(/prompt:\s*([\s\S]*?),\s*\n/);
    if (!promptMatch) throw new Error(`「${match[1]}」卡片没有 prompt`);
    items.push({
      title: match[1],
      description: match[2],
      prompt: promptMatch[1]
        .replace(/\s*\/\/.*$/gm, '')
        .replace(/'/g, '')
        .replace(/\s+/g, ' ')
        .trim(),
    });
  }
  return items;
}

/** 「查找企业知识」这张卡发出的提示词。 */
function starterPrompt(): string {
  const found = starters().find((starter) => starter.title === '查找企业知识');
  if (!found) throw new Error('找不到「查找企业知识」示例卡片');
  return found.prompt;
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

/** 卡面承诺的体裁（总结 / 说明 / 分析）—— 卡面写了，提示词就得覆盖。 */
const GENRES = ['总结', '说明', '分析'];

/** 判据：提示词是否把交付物写死成单一场景（周报 / 本周 / 上月 …）。 */
function singleScenarioViolations(prompt: string): string[] {
  const problems: string[] = [];
  for (const word of ['周报', '本周', '上周', '月度', '日报']) {
    if (prompt.includes(word)) problems.push(`把交付物写死成单一场景「${word}」`);
  }
  return problems;
}

/** 判据：卡面承诺了哪些体裁，提示词却没覆盖哪些。 */
function genreViolations(description: string, prompt: string): string[] {
  return GENRES.filter((genre) => description.includes(genre) && !prompt.includes(genre)).map(
    (genre) => `卡面承诺了「${genre}」，提示词没覆盖`,
  );
}

describe('聊天示例提问：查找企业知识', () => {
  it('已播种的知识文档标题都读到了（判据本身要能工作）', () => {
    // 本分支网关 DEMO_DOCS 是 4 篇（demo-seed 分支另有 7 篇播种脚本）——
    // 这里只要求「确实读到了种子标题」，防止解析坏掉却静默通过。
    expect(SEEDED_TITLES.length).toBeGreaterThanOrEqual(4);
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

describe('聊天示例提问：卡面承诺的体裁必须都被覆盖', () => {
  it('示例卡片都读到了（判据本身要能工作）', () => {
    const titles = starters().map((starter) => starter.title);
    expect(titles).toEqual(['查找企业知识', '了解业务工具', '起草工作内容']);
  });

  it('卡面写了哪些体裁，提示词就得覆盖哪些', () => {
    for (const starter of starters()) {
      expect(
        genreViolations(starter.description, starter.prompt),
        `「${starter.title}」卡面承诺了体裁，提示词却没覆盖：${starter.prompt}`,
      ).toEqual([]);
    }
  });

  it('起草类提示词不得把交付物写死成单一场景', () => {
    for (const starter of starters()) {
      expect(singleScenarioViolations(starter.prompt)).toEqual([]);
    }
  });

  it('反向验证：只写周报的旧提示词必须被判红', () => {
    const oldPrompt = '请起草一份本周工作总结模板，包含重点工作、问题与下周计划。';
    expect(singleScenarioViolations(oldPrompt)).toContain('把交付物写死成单一场景「本周」');
    // 卡面承诺「总结、说明或分析」，旧提示词只覆盖了「总结」——
    // 「说明」「分析」两个体裁掉在地上，同样判红。
    expect(genreViolations('生成总结、说明或分析初稿', oldPrompt)).toEqual([
      '卡面承诺了「说明」，提示词没覆盖',
      '卡面承诺了「分析」，提示词没覆盖',
    ]);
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
