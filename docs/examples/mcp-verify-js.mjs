#!/usr/bin/env node
/**
 * 第三方 JS 验签示例（可选 ES256 断言，C4#3）：
 *   node docs/examples/mcp-verify-js.mjs <jwt> <publicKeyPemFile> <audience>
 *
 * 依赖 `jose`（仓库内可直接跑；集成到外部 MCP 时 `npm i jose` 即可）。
 * 强制 `algorithms: ['ES256']`，只认网关 issuer `eap-gateway`，并校验 audience。
 */
import { readFile } from 'node:fs/promises';
import { importSPKI, jwtVerify } from 'jose';

const [token, publicKeyFile, audience] = process.argv.slice(2);
if (!token || !publicKeyFile || !audience) {
  console.error('用法: node docs/examples/mcp-verify-js.mjs <jwt> <publicKeyPemFile> <audience>');
  process.exit(2);
}
try {
  const pem = await readFile(publicKeyFile, 'utf8');
  const key = await importSPKI(pem, 'ES256');
  const { payload } = await jwtVerify(token, key, {
    algorithms: ['ES256'],
    issuer: 'eap-gateway',
    audience,
  });
  console.log(JSON.stringify({ ok: true, sub: payload.sub, tenant_id: payload.tenant_id, role: payload.role }));
} catch (error) {
  console.error(`验签失败：${error?.code ?? error?.message ?? String(error)}`);
  process.exit(1);
}
