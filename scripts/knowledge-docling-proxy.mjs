#!/usr/bin/env node
/**
 * Docling Serve ↔ 知识库解析契约的薄代理（P1 外部解析器 Docling）。
 *
 * 网关的外部解析器统一契约是：`POST <KNOWLEDGE_PDF_DOCLING_URL>/parse`，请求体为 PDF 二进制，
 * 响应为 ParsedDocument JSON。Docling Serve 自身是 `POST /v1/convert/source`（JSON + base64），
 * 本脚本把两边接起来，并把 Docling 的 `document.md_content` / `json_content` 归一化成
 * `{ pageCount, markdown, elements, quality, parserVersion }`（保留每段的页码 `prov[0].page_no`）。
 *
 * 用法：
 *   node scripts/knowledge-docling-proxy.mjs            # 默认监听 127.0.0.1:5002 → DOCLING_URL=http://127.0.0.1:5001
 *   DOCLING_URL=http://127.0.0.1:5001 DOCLING_PROXY_PORT=5002 node scripts/knowledge-docling-proxy.mjs
 */
import http from 'node:http';

const DOCLING_URL = (process.env.DOCLING_URL ?? 'http://127.0.0.1:5001').replace(/\/+$/, '');
const PORT = Number(process.env.DOCLING_PROXY_PORT ?? 5002);
const HOST = process.env.DOCLING_PROXY_HOST ?? '127.0.0.1';
const TIMEOUT_MS = Number(process.env.DOCLING_TIMEOUT_MS ?? 120_000);

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(payload) });
  res.end(payload);
}

function toParsedDocument(data) {
  const doc = data?.document ?? data ?? {};
  const markdown = String(doc.md_content ?? doc.markdown ?? '');
  const jsonDoc = doc.json_content ?? doc.json ?? null;
  const elements = [];
  let pageCount = 0;
  const texts = Array.isArray(jsonDoc?.texts) ? jsonDoc.texts : [];
  for (const item of texts) {
    const text = String(item?.text ?? '').trim();
    if (!text) continue;
    const prov = Array.isArray(item.prov) ? item.prov[0] : undefined;
    const pageRaw = Number(prov?.page_no ?? prov?.page ?? 1);
    const page = Number.isFinite(pageRaw) && pageRaw >= 1 ? Math.trunc(pageRaw) : 1;
    const label = String(item.label ?? 'text');
    let type = 'paragraph';
    if (label === 'section_header' || label === 'title' || label === 'page_header') type = 'heading';
    else if (label === 'table') type = 'table';
    else if (label === 'caption' || label === 'footnote') type = 'caption';
    const el = { type, page, text };
    if (type === 'heading') el.level = Number(item.level ?? (label === 'title' ? 1 : 2)) || 2;
    elements.push(el);
    pageCount = Math.max(pageCount, page);
  }
  if (!elements.length && markdown.trim()) {
    elements.push({ type: 'paragraph', page: 1, text: markdown.trim().slice(0, 50_000) });
    pageCount = Math.max(pageCount, Number(jsonDoc?.pages ? Object.keys(jsonDoc.pages).length : 1) || 1);
  }
  if (!elements.length) {
    return { pageCount: 1, markdown: '', elements: [], quality: 'low', parserVersion: 'docling-serve-proxy@1' };
  }
  const md = markdown.trim()
    ? markdown
    : elements.map((el) => (el.type === 'heading' ? `${'#'.repeat(el.level ?? 2)} ${el.text}` : el.text)).join('\n\n');
  return {
    pageCount: pageCount || 1,
    markdown: md,
    elements,
    quality: 'ok',
    parserVersion: `docling-serve-proxy@1`,
  };
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && (req.url === '/healthz' || req.url === '/health')) {
      json(res, 200, { ok: true, target: DOCLING_URL });
      return;
    }
    if (req.method !== 'POST' || !req.url?.startsWith('/parse')) {
      json(res, 404, { error: 'not_found', message: 'POST /parse only' });
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const pdf = Buffer.concat(chunks);
    if (!pdf.length) {
      json(res, 400, { error: 'bad_request', message: 'empty body' });
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    let doclingRes;
    try {
      doclingRes = await fetch(`${DOCLING_URL}/v1/convert/source`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sources: [{ kind: 'file', base64_string: pdf.toString('base64'), filename: 'upload.pdf' }],
          options: { to_formats: ['md', 'json'], do_ocr: true, do_table_structure: true },
        }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    const text = await doclingRes.text();
    if (!doclingRes.ok) {
      json(res, 502, { error: 'pdf_parse_failed', message: `Docling Serve HTTP ${doclingRes.status}: ${text.slice(0, 200)}` });
      return;
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      json(res, 502, { error: 'pdf_parse_failed', message: 'Docling Serve 返回非 JSON' });
      return;
    }
    const parsed = toParsedDocument(data);
    if (!parsed.markdown.trim() && !parsed.elements.length) {
      json(res, 422, { error: 'pdf_no_text_layer', message: 'Docling 未提取到文本' });
      return;
    }
    json(res, 200, parsed);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    json(res, 502, { error: 'pdf_parse_failed', message: `Docling 代理失败：${message.slice(0, 200)}` });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Docling 解析代理已启动：http://${HOST}:${PORT}/parse → ${DOCLING_URL}/v1/convert/source`);
});
