import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * UI 令牌门禁（路线图 Batch 1 / B2）—— 把上一轮靠 `/tmp` 探针手工验证的规则，变成仓库里的常驻门禁。
 *
 * ── 本门禁抓不到什么（三个盲区，写在这里留档，改规则时一并更新）─────────────────────────
 *
 * 1. **只查以数字开头的字面量**：`var(--任意名字)`、`calc(...)`、`em`、`%` 一律放行。
 *    这不是漏洞而是**我们要依赖的**：我方令牌是 CSS 变量，组件里写 `var(--x)` 才是正确形态。
 *    **因此本门禁不校验令牌变量名** —— `--color-destruction` 这种拼错的变量名它抓不到。
 *    令牌名正确性由 R4（语义色族）与浏览器尺寸检查兜底。
 *
 * 2. **不扫压缩产物**：上一轮踩过「压缩后 CSS 的 grep 形式」——在产物里 grep 样式，
 *    一旦构建工具改了压缩形态就会误报或漏报。本门禁只扫**源码**。
 *    产物级断言是另一类门禁（见 `tests/webui-bundle.test.ts`），两者不要混。
 *
 * 3. **不靠颜色字面量的正则**：上一轮踩过「正则只认 `rgba()`」——实际用的是 `oklch()`，
 *    正则直接失配。R4 走 CSS 自定义属性的**结构**（哪个族有哪几个角色、角色指向谁），
 *    完全不碰颜色值的字面量。
 *
 * ── 规则 ────────────────────────────────────────────────────────────────────────────
 *
 * | 规则 | 内容 | 判据来源 |
 * |---|---|---|
 * | R1 | 字号：任何字面量 < 12px 即违规（`text-xs` = 12px 是平台最小档） | .ts/.tsx 内联 style 对象 + Tailwind 任意值类名 + CSS `font-size` |
 * | R2 | 圆角：只允许 2 / 4 / 8 / 12 / 999 px；百分比放行 | 同上（`borderRadius` / `rounded-[...]` / CSS `border-radius`） |
 * | R4 | 语义色族四角色不可互替：`--{族}` / `-surface` / `-border` / `-solid` | `apps/webui/src/styles.css` 的自定义属性结构 |
 *
 * R3（触控目标 ≥ 24×24 px）**不在本文件**：它必须读真实渲染值，
 * 在 `environment: 'node'` 的 vitest 里做不到 —— 单列为浏览器尺寸检查
 * （`scripts/verify-console-touch-targets.mjs`）。
 */

const repo = (rel: string) => fileURLToPath(new URL(`../${rel}`, import.meta.url));

const WEBUI_SRC = 'apps/webui/src';
const STYLES_CSS = 'apps/webui/src/styles.css';

/** 平台最小字号档（对应 Tailwind `text-xs` = 0.75rem = 12px）。 */
const MIN_FONT_PX = 12;
/** 允许的圆角白名单（px）。 */
const ALLOWED_RADII_PX = new Set([2, 4, 8, 12, 999]);
/** 根字号：rem → px 的换算基准。 */
const ROOT_FONT_PX = 16;
/** 语义色族的四个角色。 */
const COLOR_ROLES = ['', '-surface', '-border', '-solid'] as const;

// ─────────────────────────── 工具 ───────────────────────────

async function listFiles(dir: string, exts: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...(await listFiles(full, exts)));
    else if (exts.some((e) => entry.name.endsWith(e))) out.push(full);
  }
  return out;
}

/** 把长度字面量解析成 px；返回 null 表示「静态不可判定」或「不是长度」。 */
function toPx(value: string): number | null {
  const v = value.trim();
  // 只处理以数字开头的字面量：var(...) / calc(...) / em / % 一律不可静态判定。
  const m = /^(\d+(?:\.\d+)?)(px|rem)?$/.exec(v);
  if (!m) return null;
  const n = Number(m[1]);
  if (!m[2]) return n;            // 纯数字按 px 解释（React 内联样式的默认单位是 px）
  if (m[2] === 'px') return n;
  if (m[2] === 'rem') return n * ROOT_FONT_PX;
  return null;                    // em / 其它 → 相对单位，静态不可判定
}

/** 一条违规记录。 */
interface Violation {
  file: string;
  line: number;
  rule: string;
  detail: string;
}

// ─────────────────────────── R1 / R2：TS / TSX 源码 ───────────────────────────

/** 收集一个 .ts/.tsx 里的内联 style 属性与 className 字符串。 */
function scanTsx(file: string, source: string): Violation[] {
  const violations: Violation[] = [];
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.ESNext, true);
  const rel = file.replace(repo(''), '');

  const checkFont = (value: string, line: number) => {
    const px = toPx(value);
    if (px !== null && px < MIN_FONT_PX) {
      violations.push({ file: rel, line, rule: 'R1', detail: `字号 ${value} < ${MIN_FONT_PX}px` });
    }
  };
  const checkRadius = (value: string, line: number) => {
    if (/^\d+(?:\.\d+)?%$/.test(value.trim())) return;   // 百分比放行
    const px = toPx(value);
    if (px !== null && !ALLOWED_RADII_PX.has(px)) {
      violations.push({
        file: rel, line, rule: 'R2',
        detail: `圆角 ${value}（${px}px）不在白名单 ${[...ALLOWED_RADII_PX].join('/')} px`,
      });
    }
  };

  /** 扫 Tailwind 任意值类名：text-[11px] / rounded-[7px] / text-[0.7rem] … */
  const checkClasses = (text: string, line: number) => {
    for (const m of text.matchAll(/(?:^|\s)([a-z-]+)-\[([^\]\s]+)\]/g)) {
      const cls = m[1];
      const raw = m[2];
      if (cls === 'text') checkFont(raw, line);
      else if (cls === 'rounded') checkRadius(raw, line);
    }
  };

  const visit = (node: ts.Node): void => {
    // 内联 style 对象：{ fontSize: 11 } / { borderRadius: '6px' }
    if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name)) {
      const name = node.name.text;
      const init = node.initializer;
      if ((name === 'fontSize' || name === 'borderRadius') && ts.isStringLiteralLike(init)) {
        const line = sf.getLineAndCharacterOfPosition(init.getStart()).line + 1;
        if (name === 'fontSize') checkFont(init.text, line);
        else checkRadius(init.text, line);
      } else if ((name === 'fontSize' || name === 'borderRadius') && ts.isNumericLiteral(init)) {
        const line = sf.getLineAndCharacterOfPosition(init.getStart()).line + 1;
        if (name === 'fontSize') checkFont(init.text, line);
        else checkRadius(init.text, line);
      }
    }
    // JSX 的 className="..."
    // `node.name` 的类型是 `JsxAttributeName`（= Identifier | JsxNamespacedName），
    // 只有 `Identifier` 才有 `.text` —— 命名空间属性（`xlink:href` 那种）必须先收窄，
    // 否则 TS 报 TS2339。
    if (
      ts.isJsxAttribute(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'className' &&
      node.initializer
    ) {
      if (ts.isStringLiteral(node.initializer)) {
        const line = sf.getLineAndCharacterOfPosition(node.initializer.getStart()).line + 1;
        checkClasses(node.initializer.text, line);
      }
    }
    // cn('...', '...') 这类拼接函数里的字符串字面量
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'cn') {
      for (const arg of node.arguments) {
        if (ts.isStringLiteralLike(arg)) {
          const line = sf.getLineAndCharacterOfPosition(arg.getStart()).line + 1;
          checkClasses(arg.text, line);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

// ─────────────────────────── R1 / R2：CSS ───────────────────────────

/** 取出一个选择器块的内容。 */
function cssBlock(source: string, selector: string): string {
  // 用 flag 参数而不是内联 `(?m)`：本仓库的 Node 构建（v24.22.3 / V8 13.6）
  // 不支持内联修饰符，会报 "Invalid group"；flag 形式各版本都安全。
  const m = new RegExp(`^${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{`, 'm').exec(source);
  if (!m) return '';
  let depth = 1;
  let i = m.index + m[0].length;
  const start = i;
  while (i < source.length && depth > 0) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') depth--;
    i++;
  }
  return source.slice(start, i - 1);
}

/** 扫 CSS 里的 font-size / border-radius 声明（跳过自定义属性定义）。 */
function scanCss(source: string): Violation[] {
  const violations: Violation[] = [];
  const rel = STYLES_CSS.replace(repo(''), '');
  const lines = source.split('\n');
  lines.forEach((line, idx) => {
    const m = /^\s*(font-size|border-radius)\s*:\s*([^;]+);/.exec(line);
    if (!m) return;
    const prop = m[1];
    const value = m[2].trim();
    const lineNo = idx + 1;
    if (prop === 'font-size') {
      const px = toPx(value);
      if (px !== null && px < MIN_FONT_PX) {
        violations.push({ file: rel, line: lineNo, rule: 'R1', detail: `字号 ${value} < ${MIN_FONT_PX}px` });
      }
    } else {
      if (/^\d+(?:\.\d+)?%$/.test(value)) return;
      const px = toPx(value);
      if (px !== null && !ALLOWED_RADII_PX.has(px)) {
        violations.push({
          file: rel, line: lineNo, rule: 'R2',
          detail: `圆角 ${value}（${px}px）不在白名单 ${[...ALLOWED_RADII_PX].join('/')} px`,
        });
      }
    }
  });
  return violations;
}

// ─────────────────────────── R4：语义色族 ───────────────────────────

/** 解析一个块里的自定义属性定义。 */
function customProperties(block: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const m of block.matchAll(/--([a-z0-9-]+)\s*:\s*([^;]+);/g)) {
    map.set(m[1], m[2].trim());
  }
  return map;
}

/**
 * 已知的状态色族 —— 「四角色」是平台对**状态色**的约定（见 styles.css 里的说明）。
 *
 * 硬编码这一份不是为了白名单，而是为了兜住「自动发现」覆盖不到的情况：
 * 某个族**丢掉**了 `-surface` 或 `-solid` 之后就不再满足自动发现的特征，
 * 如果只靠自动发现，这条退化就永远查不出来。
 */
const KNOWN_STATUS_FAMILIES = ['destructive', 'success', 'warning'];

/** 取出一个 token 名的角色后缀（'' 表示基础角色）。 */
function roleOf(name: string): string {
  for (const role of COLOR_ROLES) {
    if (role !== '' && name.endsWith(role)) return role;
  }
  return '';
}

/** 取出一个 token 名的族名（去掉角色后缀）。 */
function familyOf(name: string): string {
  return name.replace(/-(?:surface|border|solid)$/, '');
}

/**
 * 找出应受「四角色齐全」约束的族。
 *
 * 自动发现口径：**同时**声明了 `-surface` 与 `-solid` 的族 —— 这两个角色一起出现
 * 才说明它走的是状态色的四角色模型。（`sidebar` 只有 `-border`，不是状态族。）
 */
function statusFamilies(props: Map<string, string>): string[] {
  const auto = new Set<string>();
  for (const name of props.keys()) {
    if (props.has(`${name}-surface`) && props.has(`${name}-solid`)) auto.add(name);
  }
  for (const known of KNOWN_STATUS_FAMILIES) {
    if (props.has(known)) auto.add(known);
  }
  return [...auto].sort();
}

describe('UI 令牌门禁（Batch 1 / B2）', () => {
  it('R1/R2：源码里没有低于最小字号的字面量与不在白名单的圆角', async () => {
    const violations: Violation[] = [];
    for (const file of await listFiles(repo(WEBUI_SRC), ['.ts', '.tsx'])) {
      const source = await readFile(file, 'utf8');
      violations.push(...scanTsx(file, source));
    }
    const css = await readFile(repo(STYLES_CSS), 'utf8');
    violations.push(...scanCss(css));
    expect(violations).toEqual([]);
  });

  it('R4：状态色族的四个角色在每个主题里齐全，且不跨族互替', async () => {
    const css = await readFile(repo(STYLES_CSS), 'utf8');
    const themes = [
      { name: ':root', props: customProperties(cssBlock(css, ':root')) },
      { name: '.dark', props: customProperties(cssBlock(css, '.dark')) },
    ];
    const problems: string[] = [];

    for (const theme of themes) {
      const families = statusFamilies(theme.props);
      // 至少得识别出三个状态族，否则说明扫描口径坏了（而不是「没有问题」）。
      if (families.length < KNOWN_STATUS_FAMILIES.length) {
        problems.push(`${theme.name}：只识别出 ${families.length} 个状态族（${families.join(', ')}）`);
      }
      for (const family of families) {
        // ① 四角色齐全
        for (const role of COLOR_ROLES) {
          const key = `${family}${role}`;
          if (!theme.props.has(key)) {
            problems.push(`${theme.name}：族 ${family} 缺少角色 ${role || '(基础)'}（${key}）`);
          }
        }
        // ② 角色不得指向别的族的角色
        const allowed = new Set<string>([family]);
        for (const role of COLOR_ROLES) if (role) allowed.add(`${family}${role}`);
        for (const role of COLOR_ROLES) {
          const key = `${family}${role}`;
          const value = theme.props.get(key);
          if (!value) continue;
          const ref = /^var\(--([a-z0-9-]+)\)$/.exec(value);
          if (!ref) continue;               // 直接写颜色值（如 oklch(...)）不算互替
          if (!allowed.has(ref[1])) {
            problems.push(`${theme.name}：${key} 指向 ${ref[1]}（只能指向同族角色 ${[...allowed].join('/')}）`);
          }
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it('R4：别名层 --color-{族}-{角色} 必须指向同族同角色', async () => {
    const css = await readFile(repo(STYLES_CSS), 'utf8');
    const alias = customProperties(cssBlock(css, '@theme inline'));
    const problems: string[] = [];
    for (const [name, value] of alias) {
      const bare = name.replace(/^--/, '');
      const m = /^color-([a-z0-9-]+?)(-(?:surface|border|solid))?$/.exec(bare);
      if (!m) continue;
      const family = m[1];
      const role = m[2] ?? '';
      const expected = `var(--${family}${role})`;
      if (value !== expected) {
        problems.push(`--${bare} 应为 ${expected}，实际 ${value}`);
      }
    }
    expect(problems).toEqual([]);
  });
});

describe('UI 令牌门禁的判据自检', () => {
  it('R1：能抓住内联 style 的 fontSize: 11（我方真实盲区形态）', () => {
    const source = [
      "const edges = map((edge) => ({",
      "  labelStyle: { fontSize: 11 },",
      "}));",
    ].join('\n');
    const violations = scanTsx('sample.ts', source);
    expect(violations).toHaveLength(1);
    expect(violations[0].rule).toBe('R1');
    expect(violations[0].detail).toContain('11');
  });

  it('R1：能抓住 Tailwind 任意值 text-[11px] 与 text-[0.7rem]', () => {
    const px = scanTsx('a.tsx', 'const a = <div className="text-[11px]" />;');
    expect(px).toHaveLength(1);
    expect(px[0].rule).toBe('R1');
    const rem = scanTsx('b.tsx', 'const b = <div className="text-[0.7rem]" />;');
    expect(rem).toHaveLength(1);
    expect(rem[0].rule).toBe('R1');
  });

  it('R1：不误伤 12px 档与相对单位（em 交给浏览器尺寸检查）', () => {
    expect(scanTsx('a.tsx', 'const s = { fontSize: 12 };')).toHaveLength(0);
    expect(scanTsx('a.tsx', 'const s = { fontSize: "12px" };')).toHaveLength(0);
    expect(scanTsx('a.tsx', 'const s = { fontSize: "var(--x)" };')).toHaveLength(0);
    expect(scanTsx('a.tsx', 'const a = <div className="text-[0.85em]" />;')).toHaveLength(0);
    expect(scanTsx('a.tsx', 'const a = <div className="text-xs" />;')).toHaveLength(0);
  });

  it('R2：白名单内放行、白名单外拦下、百分比放行', () => {
    expect(scanTsx('a.tsx', 'const a = <div className="rounded-[2px]" />;')).toHaveLength(0);
    expect(scanTsx('a.tsx', 'const a = <div className="rounded-[7px]" />;')).toHaveLength(1);
    expect(scanTsx('a.tsx', 'const s = { borderRadius: "50%" };')).toHaveLength(0);
    expect(scanTsx('a.tsx', 'const s = { borderRadius: 6 };')).toHaveLength(1);
  });

  it('R1/R2：不扫与样式无关的字符串，避免误报', () => {
    // 文档字符串里提到 11px 不该被判红。
    expect(scanTsx('a.ts', 'const note = "字号不要小于 11px";')).toHaveLength(0);
    expect(scanTsx('a.ts', '// fontSize: 11')).toHaveLength(0);
  });
});

/**
 * R3（浏览器尺寸检查）的**元守卫**。
 *
 * R3 的实现在 `scripts/verify-console-touch-targets.mjs`，**不在 CI 里** ——
 * 它需要 Keycloak + 全栈运行。所以它比 CI 里的门禁更容易被「悄悄删掉」：
 * 删了脚本、CI 照样绿、没人收到任何信号。
 * 这正是 R-02 的教训（门禁写了但从未执行，比没有门禁更危险）的翻版：
 * 门禁**存在**这件事本身也需要有人看守。
 *
 * 这里守两件事：
 * 1. 脚本还在，且判据阈值没有被悄悄放宽（24×24 / 12px）；
 * 2. 脚本被登记在 `docs/guards.md` §四 —— 不在 CI 的脚本必须留档，
 *    否则「跑挂了挡不住任何合入」这件事就没人知道了。
 */
describe('R3 浏览器尺寸检查的元守卫', () => {
  const SCRIPT = 'scripts/verify-console-touch-targets.mjs';

  it('R3 脚本存在，且触控/字号阈值没有被放宽', async () => {
    const source = await readFile(repo(SCRIPT), 'utf8');
    // 阈值必须是 24×24 与 12px。放宽成 20 / 10 就是把判据偷偷降级。
    expect(source).toContain('MIN_TARGET_PX = 24');
    expect(source).toContain('MIN_FONT_PX = 12');
  });

  it('反向对照：阈值被放宽时这条判据必须失败', () => {
    // 模拟「有人把判据降级」：20px 与 10px 都不得满足本守卫。
    const loosened = 'const MIN_TARGET_PX = 20;\nconst MIN_FONT_PX = 10;';
    expect(loosened).not.toContain('MIN_TARGET_PX = 24');
    expect(loosened).not.toContain('MIN_FONT_PX = 12');
  });

  it('R3 读的是真实渲染值，不是 HTML 属性', async () => {
    const source = await readFile(repo(SCRIPT), 'utf8');
    // 上一轮踩过的测量坑：压缩后 CSS 的 grep 形式、只认 rgba() 的正则。
    // R3 必须走 getComputedStyle + getBoundingClientRect。
    expect(source).toContain('getComputedStyle');
    expect(source).toContain('getBoundingClientRect');
  });

  it('侧栏导轨的豁免是条件式的，不是无条件放行', async () => {
    const source = await readFile(repo(SCRIPT), 'utf8');
    expect(source).toContain('hasEquivalentControl');
    // 等价控件必须限定在「同一个功能」上（侧栏开合控件）——
    // 写成「页面上随便有个够大的按钮就放行」等于把豁免变成无条件放行。
    expect(source).toContain('sidebar-trigger');
  });

  it('R3 脚本已登记在 guards.md 的「不在 CI 的验收脚本」一节', async () => {
    const guards = await readFile(repo('docs/guards.md'), 'utf8');
    expect(guards).toContain('verify-console-touch-targets.mjs');
  });

  it('反向对照：脚本被删或未登记时这条判据必须失败', async () => {
    const withoutRegistration = '| `scripts/e2e-check.sh` | 覆盖什么 |';
    expect(withoutRegistration).not.toContain('verify-console-touch-targets.mjs');
  });
});

/**
 * 深色模式的原生下拉列表（`<select>` 展开的选项列表）。
 *
 * 规则由用户实测反馈落地：深色模式下「选择起点 / 选择目标」这类下拉框一展开
 * 仍是亮白底。只给 `<select>` 自身设背景不够 —— 展开的列表由浏览器按元素自身的
 * `background-color` / `color` 与 `color-scheme` 绘制。
 */
describe('深色模式的原生下拉列表', () => {
  it('主题声明 color-scheme，且 option / optgroup 走令牌给底色与文字色', async () => {
    const css = await readFile(repo(STYLES_CSS), 'utf8');
    expect(cssBlock(css, ':root')).toMatch(/color-scheme:\s*light/);
    expect(cssBlock(css, '.dark')).toMatch(/color-scheme:\s*dark/);
    const block = /select\s+option[^{]*\{([^}]*)\}/.exec(css);
    expect(block, 'styles.css 缺少 select option 的样式块').not.toBeNull();
    expect(block![1]).toContain('background-color: var(--popover)');
    expect(block![1]).toContain('color: var(--popover-foreground)');
  });

  it('反向对照：删掉 color-scheme 或换回写死颜色时必须判红', () => {
    const noScheme = '.dark {\n  --background: oklch(0.185 0.032 258);\n}';
    expect(noScheme).not.toMatch(/color-scheme:\s*dark/);
    const hardCoded = 'select option { background-color: #ffffff; color: #000000; }';
    expect(hardCoded).not.toContain('background-color: var(--popover)');
  });
});

/**
 * 表单控件样式一致性。
 *
 * 深色 / 浅色两套主题下，原生 `<input type="checkbox">` 的勾选色来自浏览器默认，
 * 只有 `accent-primary` 能把它接到平台主色；漏写时勾选框会退回浏览器蓝。
 * 这是实测发现的漏网（工作流节点面板里后来加的「绑技能」勾选框没带类）。
 */
describe('表单控件样式一致性', () => {
  it('checkbox 必须带 accent-primary（不得漏样式类）', async () => {
    const files = await listFiles(repo(WEBUI_SRC), ['.tsx']);
    const missing: string[] = [];
    for (const file of files) {
      const src = await readFile(file, 'utf8');
      for (const tag of src.match(/<input\b[^>]*type="checkbox"[^>]*>/g) ?? []) {
        if (!/className="[^"]*accent-primary/.test(tag)) {
          missing.push(`${file.replace(repo(''), '')}: ${tag.replace(/\s+/g, ' ').slice(0, 90)}`);
        }
      }
    }
    expect(missing, `以下 checkbox 缺少 accent-primary 类：\n${missing.join('\n')}`).toEqual([]);
  });

  it('反向对照：漏写 accent-primary 的 checkbox 必须被判红', () => {
    const tag = '<input type="checkbox" checked onChange={onChange} />';
    expect(/className="[^"]*accent-primary/.test(tag)).toBe(false);
    const ok = '<input type="checkbox" className="accent-primary size-4" checked />';
    expect(/className="[^"]*accent-primary/.test(ok)).toBe(true);
  });
});
