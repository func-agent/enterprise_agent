/**
 * skill MCP 工具 —— 让模型按需取**做法卡正文**。
 *
 * 与官方 AgentScope 的内置 `Skill` 工具同构：目录（`<skills-system>`）只给
 * name/description/location，模型看到「有哪些技能」；要拿到**具体口径**必须
 * 显式调这个工具取 SKILL.md 全文。
 *
 * ⚠ **默认不注册**：只有 `AGENT_SKILL_AUTO_INVOKE=true` 时才挂上 ——
 *   默认态保持「只做显示」（目录进系统提示、正文取不到），
 *   打开开关才允许模型自行决定取哪张做法卡。
 *
 * 可见性口径与网关运行面一致：**已发布** 且（**平台级** 或 **本租户**）。
 */
import { z } from 'zod';
import {
  createLogger,
  type MetadataStore,
} from '@eap/platform-core';
import { errorResult, textResult, type McpToolDef } from '../server-base.js';
import { ctxFrom, type ToolCtx } from './knowledge.js';

const log = createLogger('mcp:skills');

/** 平台级或本租户可见 —— 与网关 `routes/skills.ts` 的运行面口径一致。 */
function visibleTo(record: { scope: string; tenantId: string }, ctx: ToolCtx): boolean {
  return record.scope === 'platform' || record.tenantId === ctx.tenant_id;
}

export function createSkillTools(store: MetadataStore): McpToolDef[] {
  return [
    {
      name: 'skill.read',
      title: '读取做法卡正文',
      description:
        '读取指定做法卡（SKILL.md）的正文与口径。当技能目录里有一个技能正好覆盖当前问题时，先取它的正文再作答；只取已发布且当前租户可见的技能。',
      inputSchema: {
        name: z.string().describe('技能名（目录里的 name）或技能 id'),
      },
      meta: {
        requiresConfirmation: false,
        readOnly: true,
        sensitivity: 'internal',
        dataScope: 'tenant+platform',
        requiresConfirmedIdentity: false,
      },
      async handler(args) {
        const ctx = ctxFrom(args);
        const key = String(args.name ?? '').trim();
        if (!key) return errorResult('必须给出技能名或技能 id');
        try {
          // 先按 id 精确取；取不到再按「平台级 + 本租户」的清单按名字找。
          let record = await store.getSkill(key);
          if (!record) {
            const candidates = await store.listSkills({
              visibility: 'tenant',
              tenantId: ctx.tenant_id,
              status: 'published',
              limit: 200,
            });
            record = candidates.find((item) => item.name === key || item.skillId === key);
          }
          if (!record || record.status !== 'published' || !visibleTo(record, ctx)) {
            return errorResult(`技能 ${key} 不存在、未发布或当前身份不可见`);
          }
          log.info('读取技能正文', { skillId: record.id, name: record.name, user: ctx.user_id });
          return textResult(
            [
              `# 技能：${record.name}（v${record.version}）`,
              '',
              record.description,
              '',
              '---',
              '',
              record.bodyMd,
            ].join('\n'),
          );
        } catch (err) {
          log.error('技能正文读取失败', { error: String(err) });
          return errorResult('技能正文读取失败');
        }
      },
    },
  ];
}
