#!/usr/bin/env node
/**
 * 知识库 PDF 检索评测（黄金集，非 CI）：
 *   - 检索层指标：Hit@K / Recall@K（按 docTitle 匹配）/ 页码命中率（Page Accuracy）
 *   - 用法：
 *       node scripts/eval-knowledge-pdf.mjs [--golden tests/fixtures/knowledge/golden.sample.json]
 *         [--user eap-demo] [--top-k 5] [--gateway http://127.0.0.1:8080] [--keycloak http://127.0.0.1:8082]
 *   - 黄金集 JSON 结构：{ "cases": [{ "query": "...", "expect": [{ "docTitle": "...", "page": 2 }] }] }
 *     每条 case 只要有任一 expect 项被命中（标题相等，且给了 page 时页码相等）即算命中。
 *  - 换 embedding/reranker 模型时用同一份黄金集对比 recall@k 与页码命中率，再决定是否切换。
 */
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requiredPasswordFor } from './demo-credentials.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
function arg(name, fallback) {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}
const GOLDEN = resolve(ROOT, arg('golden', 'tests/fixtures/knowledge/golden.sample.json'));
const USER = arg('user', 'eap-demo');
const TOP_K = Number(arg('top-k', '5'));
const GATEWAY_URL = arg('gateway', process.env.EAP_GATEWAY_URL ?? 'http://127.0.0.1:8080');
const KEYCLOAK_URL = arg('keycloak', process.env.EAP_KEYCLOAK_URL ?? 'http://127.0.0.1:8082');

async function token() {
  const body = new URLSearchParams({
    grant_type: 'password',
    client_id: 'eap-webui',
    username: USER,
    password: requiredPasswordFor(USER),
    scope: 'openid',
  });
  const res = await fetch(`${KEYCLOAK_URL}/realms/enterprise/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  if (!res.ok) throw new Error(`取令牌失败：HTTP ${res.status}`);
  return (await res.json()).access_token;
}

async function main() {
  const golden = JSON.parse(await readFile(GOLDEN, 'utf8'));
  const cases = Array.isArray(golden.cases) ? golden.cases : [];
  if (!cases.length) throw new Error('黄金集为空');
  const accessToken = await token();
  let hit = 0;
  let pageOk = 0;
  let pageTotal = 0;
  let recallSum = 0;
  for (const item of cases) {
    const res = await fetch(`${GATEWAY_URL}/v1/knowledge/search`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: item.query, topK: TOP_K }),
    });
    const payload = await res.json().catch(() => ({}));
    const hits = Array.isArray(payload?.data?.hits) ? payload.data.hits : [];
    const expects = Array.isArray(item.expect) ? item.expect : [];
    let caseHit = false;
    let matched = 0;
    for (const exp of expects) {
      const found = hits.find(
        (h) =>
          String(h.title ?? '').trim() === String(exp.docTitle ?? '').trim() &&
          (exp.page === undefined || exp.page === null || Number(h.pageNo) === Number(exp.page)),
      );
      if (found) {
        caseHit = true;
        matched += 1;
      }
      if (exp.page !== undefined && exp.page !== null) {
        pageTotal += 1;
        if (found) pageOk += 1;
      }
    }
    if (caseHit) hit += 1;
    if (expects.length) recallSum += matched / expects.length;
    console.log(`${caseHit ? '✅' : '❌'} ${item.query}（命中 ${hits.length} 条，引擎 ${payload?.data?.engine ?? '?'}）`);
  }
  const recall = hit / cases.length;
  const recallSoft = recallSum / cases.length;
  console.log(`\n用例数 ${cases.length} | topK=${TOP_K} | Hit@K=${hit}/${cases.length}（${(recall * 100).toFixed(1)}%）`);
  console.log(`Recall@K（按期望项平均）=${(recallSoft * 100).toFixed(1)}% | 页码命中 ${pageOk}/${pageTotal}`);
  if (hit < cases.length) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
