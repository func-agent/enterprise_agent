/**
 * **技能库语料的规范校验**（`skills/` 目录）。
 *
 * 这些技能是平台与官方 AgentScope 共享的事实来源 ⇒ 格式漂移会同时污染两边。
 * 判据：
 *  · `name` 与目录名一致、且符合小写字母/数字/连字符约定；
 *  · `description` 非空且 ≤ 200 字（它会进模型提示）；
 *  · 正文非空，且含「适用场景 / 步骤 / 输出格式 / 禁止事项」四段；
 *  · `allowed-tools` 里的工具名都是平台**真实存在**的工具（拼错 = 技能看起来绑了工具其实没绑）。
 *
 * 纯离线校验（不连网关）：真实工具名从 MCP Server 的源码里取 —— 工具定义是静态的。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseAllowedTools, parseSkillDocument } from '@eap/platform-core';

const ROOT = new URL('..', import.meta.url).pathname;
const SKILLS_DIR = join(ROOT, 'skills');
const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const REQUIRED_SECTIONS = ['适用场景', '步骤', '输出格式', '禁止事项'];

/** 平台真实存在的 MCP 工具名（从 MCP Server 源码里静态提取）。 */
function realToolNames(): Set<string> {
  const dir = join(ROOT, 'packages/mcp-hub/src/servers');
  const names = new Set<string>();
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.ts')) continue;
    const source = readFileSync(join(dir, file), 'utf8');
    for (const match of source.matchAll(/name:\s*'([a-z][a-z0-9_.]+)'/g)) names.add(match[1]!);
  }
  return names;
}

interface Skill {
  dir: string;
  name: string;
  description: string;
  bodyMd: string;
  allowedTools: string[];
}

function loadSkills(): Skill[] {
  return readdirSync(SKILLS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const raw = readFileSync(join(SKILLS_DIR, entry.name, 'SKILL.md'), 'utf8');
      const { frontmatter, bodyMd } = parseSkillDocument(raw);
      return {
        dir: entry.name,
        name: String(frontmatter.name ?? '').trim(),
        description: String(frontmatter.description ?? '').trim(),
        bodyMd,
        allowedTools: parseAllowedTools(frontmatter['allowed-tools']),
      };
    });
}

describe('技能库语料规范', () => {
  const skills = loadSkills();
  const tools = realToolNames();

  it('目录里有技能（避免扫描器空转）', () => {
    expect(skills.length).toBeGreaterThanOrEqual(10);
  });

  it('name 与目录名一致、且符合官方命名约定', () => {
    for (const skill of skills) {
      expect(skill.name, `${skill.dir} 的 name`).toBe(skill.dir);
      expect(skill.name, `${skill.dir} 的命名`).toMatch(NAME_PATTERN);
    }
  });

  it('name 唯一', () => {
    const names = skills.map((skill) => skill.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('description 非空且 ≤ 200 字', () => {
    for (const skill of skills) {
      expect(skill.description.length, `${skill.dir} 的 description`).toBeGreaterThan(0);
      expect(skill.description.length, `${skill.dir} 的 description 长度`).toBeLessThanOrEqual(200);
    }
  });

  it('正文非空且含四段固定结构', () => {
    for (const skill of skills) {
      expect(skill.bodyMd.trim().length, `${skill.dir} 的正文`).toBeGreaterThan(100);
      for (const section of REQUIRED_SECTIONS) {
        expect(skill.bodyMd, `${skill.dir} 缺少「${section}」`).toContain(section);
      }
    }
  });

  it('allowed-tools 里的工具都真实存在', () => {
    expect(tools.size).toBeGreaterThan(5);
    for (const skill of skills) {
      for (const tool of skill.allowedTools) {
        expect(tools.has(tool), `${skill.dir} 引用了不存在的工具「${tool}」`).toBe(true);
      }
    }
  });

  it('每个技能都至少声明了工具白名单（只收窄、不扩权）', () => {
    for (const skill of skills) {
      expect(skill.allowedTools.length, `${skill.dir} 缺少 allowed-tools`).toBeGreaterThan(0);
    }
  });
});
