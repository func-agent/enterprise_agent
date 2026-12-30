/**
 * 文档逐文件用例数机检：读取 vitest JSON 报告（快测试）与 docs/guards.md 表格，
 * 对报告中出现的每个 tests/*.test.ts 比较文档声明的「N 用例」与实际用例数。
 * 强制要求所有快测试行都声明用例数（未声明视为不一致）；
 * 支持 --write 按实际用例数回写文档（仅用于本地基线同步），
 * --docs <path> 可指定待检查的文档（测试/反向验证用）。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const writeMode = process.argv.includes('--write');
const docsFlag = process.argv.indexOf('--docs');
const docsArg = docsFlag >= 0 ? process.argv[docsFlag + 1] : undefined;
const reportPaths = process.argv.filter((arg) => arg.endsWith('.json') && arg !== docsArg);
if (reportPaths.length === 0) reportPaths.push('test-results-fast.json');
const actual = new Map();
for (const reportPath of reportPaths) {
  const report = JSON.parse(readFileSync(resolve(ROOT, reportPath), 'utf8'));
  for (const file of report.testResults ?? []) {
    const rel = String(file.name).replace(`${ROOT}/`, '').replace(/\\/g, '/');
    const count = Array.isArray(file.assertionResults) ? file.assertionResults.length : 0;
    // 慢测分片同一文件会各自上报（含 skipped 的完整用例清单），取最大值即文件全量用例数。
    actual.set(rel, Math.max(actual.get(rel) ?? 0, count));
  }
}
const docsPath = resolve(ROOT, docsArg ?? 'docs/guards.md');
let docs = readFileSync(docsPath, 'utf8');
const lines = docs.split('\n');
const checkedFiles = new Set();
let updated = 0;
const mismatches = [];
const missingDeclarations = [];
const rowPrefix = /^\| `(tests\/[\w.-]+\.test\.ts)` \|/;
const cellPattern = /^(\| `tests\/[\w.-]+\.test\.ts` \| )([^|]*)(\|.*)$/;
for (let i = 0; i < lines.length; i += 1) {
  const row = lines[i];
  const fileMatch = rowPrefix.exec(row);
  if (!fileMatch) continue;
  const file = fileMatch[1];
  if (!actual.has(file)) continue; // 慢测试不在快测试报告里，由重型 job 单独验证
  checkedFiles.add(file);
  const count = actual.get(file);
  const declaredMatch = /(\d+)\s*(?:个)?用例/.exec(row);
  if (!declaredMatch) {
    // 未声明用例数视为不一致（强制所有快测试行声明），--write 在描述列末尾补「（N 用例）」。
    missingDeclarations.push({ file, actual: count, line: i + 1 });
    if (writeMode) {
      const cellMatch = cellPattern.exec(row);
      if (cellMatch) {
        lines[i] = `${cellMatch[1]}${cellMatch[2].trimEnd()}（${count} 用例） ${cellMatch[3]}`;
        updated += 1;
      }
    }
    continue;
  }
  const declared = Number(declaredMatch[1]);
  if (declared !== count) {
    mismatches.push({ file, declared, actual: count, line: i + 1 });
    if (writeMode) {
      // 保持「N 用例」原有文案格式：只替换数字部分。
      lines[i] = row.replace(declaredMatch[0], declaredMatch[0].replace(String(declared), String(count)));
      updated += 1;
    }
  }
}
if (writeMode && updated > 0) {
  docs = lines.join('\n');
  writeFileSync(docsPath, docs);
  console.log(`已同步 ${updated} 处用例数声明（共检查 ${checkedFiles.size} 个快测试文件，补齐未声明 ${missingDeclarations.length} 处）`);
} else if (mismatches.length === 0 && missingDeclarations.length === 0) {
  console.log(`文档用例数一致：已检查 ${checkedFiles.size} 个快测试文件`);
} else {
  if (missingDeclarations.length > 0) {
    console.error(`文档缺少用例数声明（${missingDeclarations.length} 处，运行 node scripts/check-doc-test-counts.mjs --write 补齐）：`);
    for (const item of missingDeclarations) {
      console.error(`  docs/guards.md:${item.line} ${item.file} 未声明用例数，实际 ${item.actual}`);
    }
  }
  if (mismatches.length > 0) {
    console.error(`文档用例数不一致（${mismatches.length} 处）：`);
    for (const item of mismatches) {
      console.error(`  docs/guards.md:${item.line} ${item.file} 声明 ${item.declared}，实际 ${item.actual}`);
    }
  }
  process.exit(1);
}
