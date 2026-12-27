#!/usr/bin/env node
/**
 * 知识库 PDF 检索评测（黄金集，非 CI）：
 *   - 检索层指标：Hit@K / Recall@K（按 docTitle 匹配）/ 页码命中率（Page Accuracy）
 *   - 用法：
 *       node scripts/eval-knowledge-pdf.mjs [--golden tests/fixtures/knowledge/golden.sample.json]
 *         [--user eap-demo] [--top-k 5] [--gateway http://127.0.0.1:8080] [--keycloak http://127.0.0.1:8082]
 *       node scripts/eval-knowledge-pdf.mjs --offline [--golden tests/fixtures/knowledge/golden.offline.json]
 *   - `--offline` 模式：不需要在线栈/Keycloak —— 直接解析本地 PDF 夹具、在内存 SQLite 建本地 BM25 索引
 *     跑同一份指标（依赖 `npm run build:backend` 产物）；换 embedding / reranker 前可先测离线基线。
 *   - 基线对比：`--baseline <json>` 打印各指标相对基线的变化；`--write-baseline <json>` 把当前指标写成基线文件；
 *     `--json` 只输出指标 JSON；`--fail-on-regression` 在任一项低于基线时以非 0 退出（默认**不设通过阈值**）。
 *   - 黄金集 JSON 结构：{ "cases": [{ "query": "...", "expect": [{ "docTitle": "...", "page": 2 }] }] }
 *     每条 case 只要有任一 expect 项被命中（标题相等，且给了 page 时页码相等）即算命中。
 *  - 换 embedding/reranker 模型时用同一份黄金集对比 recall@k 与页码命中率，再决定是否切换。
 */
import { readFile, writeFile } from 'node:fs/promises';
import { relative } from 'node:path';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requiredPasswordFor } from './demo-credentials.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
function arg(name, fallback) {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}
const OFFLINE = process.argv.includes('--offline');
const GOLDEN = resolve(ROOT, arg(
  'golden',
  OFFLINE ? 'tests/fixtures/knowledge/golden.offline.json' : 'tests/fixtures/knowledge/golden.sample.json',
));
const USER = arg('user', 'eap-demo');
const TOP_K = Number(arg('top-k', '5'));
const GATEWAY_URL = arg('gateway', process.env.EAP_GATEWAY_URL ?? 'http://127.0.0.1:8080');
const KEYCLOAK_URL = arg('keycloak', process.env.EAP_KEYCLOAK_URL ?? 'http://127.0.0.1:8082');
const JSON_ONLY = process.argv.includes('--json');
const BASELINE = arg('baseline', '');
const WRITE_BASELINE = arg('write-baseline', '');
const FAIL_ON_REGRESSION = process.argv.includes('--fail-on-regression');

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

/** 离线模式：解析夹具 → 内存 SQLite 块级索引 → 本地 BM25 检索（与在线接口同构的 hit 字段） */
async function offlineSearch(golden) {
  const { pathToFileURL } = await import('node:url');
  const load = (rel) => import(pathToFileURL(resolve(ROOT, rel)).href);
  const { SqliteMetadataStore } = await load('packages/platform-core/dist/index.js');
  const { parsePdf } = await load('packages/gateway/dist/knowledge/pdf.js');
  const { chunkParsedDocument, materializeChunks } = await load('packages/gateway/dist/knowledge/chunk.js');
  const { createKnowledgeTools } = await load('packages/mcp-hub/dist/servers/knowledge.js');
  const limits = { maxBytes: 20 * 1024 * 1024, maxPages: 500, maxChars: 2_000_000, maxChunks: 5000 };
  // 失败夹具断言：加密/异常 PDF 必须归到预期错误码（而不是被当成空文档入库或报笼统错误）
  const parseErrors = Array.isArray(golden.parseErrors) ? golden.parseErrors : [];
  for (const entry of parseErrors) {
    const buf = await readFile(resolve(ROOT, String(entry.fixture)));
    let caught;
    try {
      await parsePdf(buf, limits);
    } catch (err) {
      caught = err;
    }
    if (!caught) throw new Error(`失败夹具未按预期报错：${entry.fixture}（期望 ${entry.code ?? '任何解析错误'}）`);
    if (entry.code && caught.code !== entry.code) {
      throw new Error(`失败夹具错误码不符：${entry.fixture} 期望 ${entry.code} 实际 ${caught.code ?? caught.message}`);
    }
  }
  if (parseErrors.length) console.log(`离线失败夹具断言通过：${parseErrors.length} 项（${parseErrors.map((e) => e.code ?? 'error').join(' / ')}）`);
  const store = new SqliteMetadataStore(':memory:');
  await store.init();
  const documents = Array.isArray(golden.documents) ? golden.documents : [];
  if (!documents.length) throw new Error('离线黄金集缺少 documents');
  for (const doc of documents) {
    if (doc.fixture && doc.expectedTitle) {
      // 离线夹具可自带期望标题（来自测试的契约），未给定时用 fixture 文件名
    }
    const buf = await readFile(resolve(ROOT, String(doc.fixture)));
    const parsed = await parsePdf(buf, limits);
    const drafts = chunkParsedDocument(parsed, { docTitle: doc.docTitle ?? parsed.elements[0]?.text ?? '文档' });
    const withIds = materializeChunks(drafts, () => `${doc.id}-${Math.random().toString(36).slice(2, 10)}`);
    const chunks = withIds.map((chunk) => ({
      id: chunk.id,
      tenantId: 't-eval',
      docId: doc.id,
      level: chunk.level,
      parentId: chunk.parentId,
      chunkIndex: chunk.chunkIndex,
      chunkType: chunk.chunkType,
      sectionPath: chunk.sectionPath,
      pageNo: chunk.pageNo,
      pageEnd: chunk.pageEnd,
      content: chunk.content,
      contentHash: chunk.contentHash,
      tokenCount: chunk.tokenCount,
      createdAt: '2026-01-01T00:00:00.000Z',
    }));
    await store.upsertKnowledgeDocWithChunks(
      {
        id: doc.id,
        tenantId: 't-eval',
        deptId: 'dept-general',
        title: doc.docTitle ?? doc.id,
        content: parsed.markdown,
        sensitivity: 'internal',
        ownerId: 'u-eval',
        updatedAt: '2026-01-01T00:00:00.000Z',
        sourceType: 'pdf',
        pageCount: parsed.pageCount,
        chunkCount: chunks.filter((c) => c.level === 'child').length,
        ...(doc.effectiveDate ? { effectiveDate: doc.effectiveDate } : {}),
        ...(doc.docVersion ? { docVersion: doc.docVersion } : {}),
      },
      chunks,
    );
  }
  const search = createKnowledgeTools(store).find((tool) => tool.name === 'knowledge.search');
  const evalCtx = {
    tenant_id: 't-eval', user_id: 'u-eval', role: 'platform-admin',
    dept_id: 'dept-general', sensitivity: 'internal',
  };
  return {
    async query(query, topK) {
      const out = await search.handler({ __ctx: evalCtx, query, topK });
      const structured = out.structuredContent ?? {};
      return { hits: Array.isArray(structured.hits) ? structured.hits : [], engine: structured.engine ?? 'local-bm25' };
    },
    async close() {
      await store.close();
    },
  };
}

function round4(value) {
  return Math.round(value * 10_000) / 10_000;
}

function formatPercent(value) {
  return value === null || value === undefined ? 'n/a' : `${(value * 100).toFixed(1)}%`;
}

function formatDelta(current, baseline) {
  if (current === null || current === undefined || baseline === null || baseline === undefined) return 'n/a';
  const delta = (current - baseline) * 100;
  const sign = delta > 0 ? '+' : '';
  return `${sign}${delta.toFixed(1)} pt`;
}

async function main() {
  const golden = JSON.parse(await readFile(GOLDEN, 'utf8'));
  const cases = Array.isArray(golden.cases) ? golden.cases : [];
  if (!cases.length) throw new Error('黄金集为空');
  const offline = OFFLINE ? await offlineSearch(golden) : null;
  const accessToken = offline ? '' : await token();
  let hit = 0;
  let pageOk = 0;
  let pageTotal = 0;
  let recallSum = 0;
  const engines = new Set();
  const caseLines = [];
  for (const item of cases) {
    let hits;
    let engine;
    if (offline) {
      const result = await offline.query(item.query, TOP_K);
      hits = result.hits;
      engine = result.engine;
    } else {
      const res = await fetch(`${GATEWAY_URL}/v1/knowledge/search`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: item.query, topK: TOP_K }),
      });
      const payload = await res.json().catch(() => ({}));
      hits = Array.isArray(payload?.data?.hits) ? payload.data.hits : [];
      engine = payload?.data?.engine ?? '?';
    }
    engines.add(String(engine));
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
    caseLines.push(`${caseHit ? '✅' : '❌'} ${item.query}（命中 ${hits.length} 条，引擎 ${engine}）`);
  }
  if (offline) await offline.close();
  const metrics = {
    golden: GOLDEN.startsWith(ROOT) ? relative(ROOT, GOLDEN) : GOLDEN,
    mode: OFFLINE ? 'offline' : 'online',
    engine: [...engines].sort().join('+') || '?',
    topK: TOP_K,
    cases: cases.length,
    hits: hit,
    hitAtK: round4(hit / cases.length),
    recallAtK: round4(recallSum / cases.length),
    pageHits: pageOk,
    pageTotal,
    pageAccuracy: pageTotal > 0 ? round4(pageOk / pageTotal) : null,
  };

  let baseline = null;
  if (BASELINE) {
    baseline = JSON.parse(await readFile(resolve(ROOT, BASELINE), 'utf8'));
  }
  const comparison = baseline ? [
    { label: 'Hit@K', current: metrics.hitAtK, base: baseline.hitAtK },
    { label: 'Recall@K', current: metrics.recallAtK, base: baseline.recallAtK },
    { label: '页码命中率', current: metrics.pageAccuracy, base: baseline.pageAccuracy },
  ] : [];
  if (WRITE_BASELINE) {
    const outPath = resolve(ROOT, WRITE_BASELINE);
    await writeFile(outPath, `${JSON.stringify(metrics, null, 2)}\n`, 'utf8');
  }

  if (JSON_ONLY) {
    console.log(JSON.stringify(metrics, null, 2));
  } else {
    for (const line of caseLines) console.log(line);
    console.log(`\n用例数 ${cases.length} | topK=${TOP_K} | Hit@K=${hit}/${cases.length}（${(metrics.hitAtK * 100).toFixed(1)}%）`);
    console.log(`Recall@K（按期望项平均）=${(metrics.recallAtK * 100).toFixed(1)}% | 页码命中 ${pageOk}/${pageTotal}`);
    if (baseline) {
      console.log(`\n基线对比（${BASELINE}，基线用例 ${baseline.cases ?? '?'} / topK=${baseline.topK ?? '?'}）：`);
      for (const row of comparison) {
        console.log(`  ${row.label}: ${formatPercent(row.base)} → ${formatPercent(row.current)}（${formatDelta(row.current, row.base)}）`);
      }
    }
    if (WRITE_BASELINE) console.log(`\n已写入基线：${WRITE_BASELINE}`);
  }

  if (baseline && FAIL_ON_REGRESSION) {
    const regressed = comparison.some(
      (row) => row.current !== null && row.base !== null && row.base !== undefined && row.current + 1e-9 < row.base,
    );
    if (regressed) process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
