/**
 * 把 `skills/` 目录里的 SKILL.md **播种**到平台（创建 → 发布）。
 *
 * ## 为什么要有这个脚本
 *
 * 技能正文的事实来源是**仓库里的 SKILL.md 文件**（对齐官方 AgentScope 的目录约定），
 * 平台的技能库只是它的**运行时投影**。这样：
 *  · 技能可以走代码评审（diff、门禁），而不是只能在控制台里改；
 *  · 同一份目录可以直接喂给官方 AgentScope（`Toolkit` 读文件系统），
 *    **不需要改一行格式**；
 *  · 播种脚本是幂等的：已存在同名技能就更新（发布新版本），不存在就新建。
 *
 * ## 用法
 *
 *   npx tsx scripts/seed-skills.ts              # 校验 + 播种 + 发布
 *   npx tsx scripts/seed-skills.ts --dry-run    # 只校验（不写库）
 *
 * ## 校验（任何一条不过就**直接失败**，不写库）
 *
 *  1. `name` 与目录名一致，且是小写字母/数字/连字符（官方 Agent Skills 的命名约定）；
 *  2. `description` 非空且 ≤ 200 字（它会进模型提示，必须有界）；
 *  3. `allowed-tools` 里的每个工具名**都真实存在**（拼错工具名会让技能「看起来绑了工具其实没绑」）；
 *  4. 正文非空，且含「适用场景 / 步骤 / 输出格式 / 禁止事项」四段。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseAllowedTools, parseSkillDocument } from '@eap/platform-core';
import { requiredPasswordFor } from './demo-credentials.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const SKILLS_DIR = join(ROOT, 'skills');
const GATEWAY = process.env.GATEWAY_URL ?? 'http://127.0.0.1:8080';
const KEYCLOAK = process.env.KEYCLOAK_URL ?? 'http://127.0.0.1:8082';
const REALM = process.env.KEYCLOAK_REALM ?? 'enterprise';
const ADMIN_USER = process.env.EAP_ADMIN_USER ?? 'eap-admin';
const DRY_RUN = process.argv.includes('--dry-run');

const REQUIRED_SECTIONS = ['适用场景', '步骤', '输出格式', '禁止事项'];
const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

interface SkillFile {
  dir: string;
  name: string;
  description: string;
  bodyMd: string;
  allowedTools: string[];
  path: string;
}

function readSkillFiles(): SkillFile[] {
  const out: SkillFile[] = [];
  for (const dir of readdirSync(SKILLS_DIR, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const path = join(SKILLS_DIR, dir.name, 'SKILL.md');
    let raw: string;
    try {
      raw = readFileSync(path, 'utf8');
    } catch {
      continue;
    }
    const { frontmatter, bodyMd } = parseSkillDocument(raw);
    out.push({
      dir: dir.name,
      name: String(frontmatter.name ?? '').trim(),
      description: String(frontmatter.description ?? '').trim(),
      bodyMd,
      allowedTools: parseAllowedTools(frontmatter['allowed-tools']),
      path,
    });
  }
  return out;
}

function validate(skills: SkillFile[], knownTools: Set<string>): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const skill of skills) {
    const at = skill.path;
    if (!skill.name) problems.push(`${at}: frontmatter 缺少 name`);
    else if (skill.name !== skill.dir) problems.push(`${at}: name(${skill.name}) 与目录名(${skill.dir}) 不一致`);
    else if (!NAME_PATTERN.test(skill.name)) problems.push(`${at}: name 不符合小写字母/数字/连字符约定`);
    if (seen.has(skill.name)) problems.push(`${at}: name 重复（${skill.name}）`);
    seen.add(skill.name);
    if (!skill.description) problems.push(`${at}: frontmatter 缺少 description`);
    else if (skill.description.length > 200) problems.push(`${at}: description 超过 200 字（${skill.description.length}）`);
    if (!skill.bodyMd.trim()) problems.push(`${at}: 正文为空`);
    for (const section of REQUIRED_SECTIONS) {
      if (!skill.bodyMd.includes(section)) problems.push(`${at}: 正文缺少「${section}」段`);
    }
    for (const tool of skill.allowedTools) {
      if (!knownTools.has(tool)) problems.push(`${at}: allowed-tools 引用了不存在的工具「${tool}」`);
    }
  }
  return problems;
}

async function adminToken(): Promise<string> {
  const res = await fetch(`${KEYCLOAK}/realms/${REALM}/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: 'eap-webui',
      username: ADMIN_USER,
      password: requiredPasswordFor(ADMIN_USER),
    }),
  });
  const payload = (await res.json()) as { access_token?: string };
  if (!payload.access_token) throw new Error(`取 ${ADMIN_USER} 令牌失败：${JSON.stringify(payload).slice(0, 200)}`);
  return payload.access_token;
}

async function main(): Promise<void> {
  const skills = readSkillFiles();
  if (!skills.length) {
    throw new Error(`${SKILLS_DIR} 下没有找到任何 SKILL.md`);
  }
  const token = await adminToken();

  // 真实工具目录（用于校验 allowed-tools）
  const catalogRes = await fetch(`${GATEWAY}/v1/mcp/tools`, { headers: { authorization: `Bearer ${token}` } });
  const catalog = (await catalogRes.json()) as { data?: { name: string }[] };
  const knownTools = new Set((catalog.data ?? []).map((tool) => tool.name));

  const problems = validate(skills, knownTools);
  if (problems.length) {
    console.error('技能校验未通过（不写库）：');
    for (const problem of problems) console.error(`  · ${problem}`);
    process.exit(1);
  }
  console.log(`校验通过：${skills.length} 个技能，工具目录 ${knownTools.size} 个`);

  if (DRY_RUN) {
    console.log('--dry-run：不写库');
    return;
  }

  const existingRes = await fetch(`${GATEWAY}/v1/skills?pageSize=200`, { headers: { authorization: `Bearer ${token}` } });
  const existing = (await existingRes.json()) as { data?: { id: string; name: string }[] };
  const byName = new Map((existing.data ?? []).map((item) => [item.name, item.id]));

  for (const skill of skills) {
    const currentId = byName.get(skill.name);
    let id = currentId;
    if (currentId) {
      const updateRes = await fetch(`${GATEWAY}/v1/skills/${encodeURIComponent(currentId)}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({
          name: skill.name,
          description: skill.description,
          bodyMd: skill.bodyMd,
          allowedTools: skill.allowedTools,
        }),
      });
      if (!updateRes.ok) throw new Error(`更新技能 ${skill.name} 失败：${await updateRes.text()}`);
      const payload = (await updateRes.json()) as { data?: { id: string } };
      id = payload.data?.id ?? currentId;
      console.log(`更新：${skill.name}`);
    } else {
      const createRes = await fetch(`${GATEWAY}/v1/skills`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({
          name: skill.name,
          description: skill.description,
          bodyMd: skill.bodyMd,
          allowedTools: skill.allowedTools,
        }),
      });
      if (!createRes.ok) throw new Error(`创建技能 ${skill.name} 失败：${await createRes.text()}`);
      const payload = (await createRes.json()) as { data?: { id: string } };
      id = payload.data?.id;
      console.log(`新建：${skill.name}`);
    }
    if (!id) throw new Error(`技能 ${skill.name} 缺少 id`);
    const publishRes = await fetch(`${GATEWAY}/v1/skills/${encodeURIComponent(id)}/publish`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });
    if (!publishRes.ok) throw new Error(`发布技能 ${skill.name} 失败：${await publishRes.text()}`);
  }
  console.log(`播种完成：${skills.length} 个技能已发布`);
}

main().catch((err) => {
  console.error(String(err?.stack ?? err));
  process.exit(1);
});
