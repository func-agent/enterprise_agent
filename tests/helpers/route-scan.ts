/**
 * **路由注册的源码扫描** —— 供「异步路由」的两道守卫共用。
 *
 * ## 为什么单独成文件
 *
 * `tests/gateway-async-routes.test.ts`（形态守卫）与
 * `tests/gateway-async-routes-runtime.test.ts`（运行时守卫）**都要**用它
 * —— 而**测试文件不能互相 import**：那会让被 import 的文件的用例
 * **在两个文件里各跑一遍**（测试数被灌水，且同一段代码被执行两次）。
 * ⇒ 抽到这里（`tests/helpers/` 是本仓既有的共享辅助目录）。
 *
 * ## 形态守卫的**已知盲区**
 *
 * `findUnwrappedAsyncRoutes` 只看**路由注册那一行**里有没有 `async` 关键字 ⇒
 * handler 写成**具名函数引用**（`router.get('/x', handleX)`）时**抓不到**。
 * 运行时守卫（`tests/gateway-async-routes-runtime.test.ts`）用**真实注册的 handler**
 * 来判 ⇒ **那个盲区由它兜住**。
 */
/** 一条路由注册。 */
interface RouteRegistration {
  /** 源码里的行号（1 起）。 */
  line: number;
  method: string;
  /** 路径字面量。 */
  path: string;
  /** handler 参数原文。 */
  handler: string;
}

/**
 * 找到与 `openIndex` 处左括号配对的右括号。
 *
 * 跳过字符串字面量（单引号 / 双引号 / 模板串）与转义，
 * 否则路径里的括号会让配对错位。
 */
function findMatchingParen(source: string, openIndex: number): number {
  let depth = 0;
  let i = openIndex;
  let quote: string | null = null;
  while (i < source.length) {
    const ch = source[i]!;
    if (quote) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

/** 按顶层逗号切分参数（括号 / 字符串内部���逗号不算）。 */
function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let current = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      current += ch;
      if (ch === '\\') {
        current += text[i + 1] ?? '';
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    if (ch === ',' && depth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

/** 扫出一份源码里的所有路由注册。 */
export function scanRouteRegistrations(source: string): RouteRegistration[] {
  const found: RouteRegistration[] = [];
  const re = /router\.(get|post|put|delete|patch)\(/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(source)) !== null) {
    const openIndex = match.index + match[0].length - 1;
    const closeIndex = findMatchingParen(source, openIndex);
    if (closeIndex < 0) continue;
    const call = source.slice(openIndex + 1, closeIndex);
    const parts = splitTopLevel(call);
    const handler = (parts[parts.length - 1] ?? '').trim();
    const path = (parts[0] ?? '').trim().replace(/^['"`]|['"`]$/g, '');
    found.push({
      line: source.slice(0, match.index).split('\n').length,
      method: match[1]!,
      path,
      handler,
    });
  }
  return found;
}

/**
 * 找出「async handler 但没包 `asyncHandler`」的路由。
 *
 * **盲区**：handler 是**具名函数引用**时判不出来
 * （源码里没有 `async` 关键字，也看不出它是不是异步的）。
 * 本仓目前没有这种写法，但将来有人写 `router.get('/x', handleX)` 就可能漏。
 */
export function findUnwrappedAsyncRoutes(source: string): string[] {
  const problems: string[] = [];
  for (const route of scanRouteRegistrations(source)) {
    const isAsync = /\basync\b/.test(route.handler);
    if (!isAsync) continue;
    if (route.handler.includes('asyncHandler(')) continue;
    problems.push(`第 ${route.line} 行 ${route.method.toUpperCase()} ${route.path}`);
  }
  return problems;
}

