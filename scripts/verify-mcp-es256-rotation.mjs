#!/usr/bin/env node
/**
 * **外部 MCP ES256 公钥轮换 / 滚动重启演练**（C4#3 验证脚本；非 CI）。
 *
 * 覆盖：
 *   ① 两把 P-256 密钥（old/new）通过密钥文件对象条目装配（resolveExternalMcpServers）；
 *   ② 参考 MCP 服务端在轮换窗口内配 `publicKeys: [old, new]`，old/new 两个「网关副本」
 *      分别签发并调用真实 HTTP 服务端 —— 两者都通过且 __ctx 被断言身份覆盖；
 *   ③ JWKS（buildAssertionJwks）轮换：先 old+new 验过两把；模拟收档后只发 new 公钥，
 *      old token 被拒、new token 通过；
 *   ④ 滚动重启收尾：服务端只配 [new] 后，old 副本调用被拒、new 副本调用成功；
 *   ⑤ 第三方 JS（docs/examples/mcp-verify-js.mjs）与 Python（docs/examples/mcp_verify.py）
 *      验签示例：new token 通过、旧 token 对新公钥失败（本机无 python3/PyJWT 时跳过该步）。
 *
 * 用法：node scripts/verify-mcp-es256-rotation.mjs
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildAssertionJwks,
  MCP_ASSERTION_PARAM,
  publicKeyFromPrivateKey,
  readExternalAssertionKeys,
  resolveExternalMcpServers,
  verifyMcpAssertion,
} from '@eap/platform-core';
import { McpClientManager, startMcpHttpServer } from '@eap/mcp-hub';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function generateKeys() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  return { privateKeyPem, publicKeyPem };
}

function check(condition, label, detail = '') {
  if (!condition) throw new Error(`FAIL ${label}${detail ? ` —— ${detail}` : ''}`);
  console.log(`✅ ${label}${detail ? ` —— ${detail}` : ''}`);
}

const IDENTITY = {
  tenantId: 't-default',
  userId: 'u-rotation-drill',
  role: 'employee',
  deptId: 'dept-general',
  deptIds: ['dept-general'],
  sensitivity: 'internal',
  missingAttributes: [],
};

async function main() {
  const oldKeys = generateKeys();
  const newKeys = generateKeys();
  const dir = mkdtempSync(join(tmpdir(), 'eap-es256-rotation-'));
  try {
    // ① 密钥文件对象条目 → resolveExternalMcpServers
    const oldKeyFile = join(dir, 'keys-old.json');
    const newKeyFile = join(dir, 'keys-new.json');
    writeFileSync(oldKeyFile, JSON.stringify({
      'partner-es': { alg: 'ES256', privateKey: oldKeys.privateKeyPem, kid: 'p256-old' },
    }));
    writeFileSync(newKeyFile, JSON.stringify({
      'partner-es': { alg: 'ES256', privateKey: newKeys.privateKeyPem, kid: 'p256-new' },
    }));
    chmodSync(oldKeyFile, 0o600);
    chmodSync(newKeyFile, 0o600);
    const oldRead = readExternalAssertionKeys(oldKeyFile);
    const newRead = readExternalAssertionKeys(newKeyFile);
    if (!oldRead.ok || !newRead.ok) throw new Error('密钥文件解析失败');
    const oldResolved = resolveExternalMcpServers({
      specs: ['partner-es=https://mcp.example.com/mcp'],
      internalIds: [],
      keys: oldRead.keys,
      entries: oldRead.entries,
      allowedHosts: ['example.com'],
    });
    const newResolved = resolveExternalMcpServers({
      specs: ['partner-es=https://mcp.example.com/mcp'],
      internalIds: [],
      keys: newRead.keys,
      entries: newRead.entries,
      allowedHosts: ['example.com'],
    });
    if (!oldResolved.ok || !newResolved.ok) throw new Error('外部 MCP 装配失败');
    check(
      oldResolved.servers[0].algorithm === 'ES256' && oldResolved.servers[0].kid === 'p256-old'
        && newResolved.servers[0].kid === 'p256-new',
      '① 密钥文件 ES256 对象条目装配（old/new kid 与算法正确）',
    );
    check(
      publicKeyFromPrivateKey(oldKeys.privateKeyPem).trim() === oldKeys.publicKeyPem.trim(),
      '① 私钥派生公钥与 SPKI PEM 一致',
    );

    // ② 轮换窗口内：服务端配 [old, new]，两个网关副本分别调用真实 HTTP 参考 MCP 服务端
    const received = [];
    const makeServer = async (publicKeys) => startMcpHttpServer({
      name: 'es256-rotation-drill',
      version: '1.0.0',
      port: 0,
      host: '127.0.0.1',
      tools: [{
        name: 'echo',
        description: '回显参数',
        handler: (args) => {
          received.push(args);
          return { content: [{ type: 'text', text: JSON.stringify(args) }] };
        },
      }],
      assertion: { publicKeys, audience: 'partner-es' },
    });
    const serverWindow = await makeServer([oldKeys.publicKeyPem, newKeys.publicKeyPem]);
    let serverNewOnly;
    const managerFor = (url, privateKeyPem, kid) => new McpClientManager([{
      id: 'partner-es',
      url,
      trust: 'external',
      audience: 'partner-es',
      assertionAlgorithm: 'ES256',
      assertionPrivateKey: privateKeyPem,
      assertionKid: kid,
      allowedHosts: ['127.0.0.1'],
    }]);
    try {
      const windowUrl = `http://127.0.0.1:${serverWindow.address().port}/mcp`;
      const oldManager = managerFor(windowUrl, oldKeys.privateKeyPem, 'p256-old');
      const newManager = managerFor(windowUrl, newKeys.privateKeyPem, 'p256-new');
      await oldManager.callTool('partner-es', 'echo', { query: 'from-old-replica', __ctx: { tenant_id: 'evil' } }, IDENTITY);
      await newManager.callTool('partner-es', 'echo', { query: 'from-new-replica', __ctx: { tenant_id: 'evil' } }, IDENTITY);
      check(
        received.length === 2
          && received.every((entry) => entry.__ctx?.tenant_id === 't-default' && entry.__ctx?.user_id === 'u-rotation-drill')
          && received.every((entry) => !(MCP_ASSERTION_PARAM in entry)),
        '② 轮换窗口：old/new 网关副本都能调通参考服务端，且明文 __ctx 被断言身份覆盖',
      );

      // ③ JWKS：窗口期 old+new 都能验；simulate 收档后只发布 new 公钥 → old 被拒
      const jwksWindow = await buildAssertionJwks([
        { id: 'partner-es-old', entry: oldRead.entries.get('partner-es') },
        { id: 'partner-es-new', entry: newRead.entries.get('partner-es') },
      ]);
      const toClientConfig = (server, url) => ({
        id: server.id,
        url,
        trust: 'external',
        audience: server.audience,
        assertionAlgorithm: server.algorithm,
        assertionSecrets: server.secrets,
        ...(server.privateKey ? { assertionPrivateKey: server.privateKey } : {}),
        ...(server.kid ? { assertionKid: server.kid } : {}),
        allowedHosts: ['127.0.0.1'],
      });
      const { buildMcpCallArguments } = await import('@eap/mcp-hub');
      const oldToken = (await buildMcpCallArguments(
        toClientConfig(oldResolved.servers[0], windowUrl),
        { query: 'jwks-old' }, IDENTITY,
      ))[MCP_ASSERTION_PARAM];
      const newToken = (await buildMcpCallArguments(
        toClientConfig(newResolved.servers[0], windowUrl),
        { query: 'jwks-new' }, IDENTITY,
      ))[MCP_ASSERTION_PARAM];
      await verifyMcpAssertion(oldToken, { audience: 'partner-es', jwks: jwksWindow });
      await verifyMcpAssertion(newToken, { audience: 'partner-es', jwks: jwksWindow });
      const jwksNewOnly = await buildAssertionJwks([
        { id: 'partner-es-new', entry: newRead.entries.get('partner-es') },
      ]);
      let oldRejectedByJwks = false;
      try {
        await verifyMcpAssertion(oldToken, { audience: 'partner-es', jwks: jwksNewOnly });
      } catch {
        oldRejectedByJwks = true;
      }
      await verifyMcpAssertion(newToken, { audience: 'partner-es', jwks: jwksNewOnly });
      check(oldRejectedByJwks, '③ JWKS 收档：窗口期 old+new 均通过；只发布 new 后 old token 被拒、new 通过');

      // ④ 滚动重启收尾：旧副本下线，服务端只配 [new] → old 调用被拒、new 调用成功
      serverNewOnly = await makeServer([newKeys.publicKeyPem]);
      const newOnlyUrl = `http://127.0.0.1:${serverNewOnly.address().port}/mcp`;
      const oldAfter = managerFor(newOnlyUrl, oldKeys.privateKeyPem, 'p256-old');
      const newAfter = managerFor(newOnlyUrl, newKeys.privateKeyPem, 'p256-new');
      let oldRejectedByServer = false;
      try {
        await oldAfter.callTool('partner-es', 'echo', { query: 'old-after-rotation' }, IDENTITY);
      } catch {
        oldRejectedByServer = true;
      }
      await newAfter.callTool('partner-es', 'echo', { query: 'new-after-rotation' }, IDENTITY);
      check(oldRejectedByServer, '④ 滚动重启收尾：服务端仅信任 new 公钥后 old 副本被拒、new 副本成功');

      // ⑤ 第三方 JS / Python 验签示例
      const pubFile = join(dir, 'public-new.pem');
      writeFileSync(pubFile, newKeys.publicKeyPem);
      const jsOk = spawnSync(process.execPath, [
        join(ROOT, 'docs/examples/mcp-verify-js.mjs'), newToken, pubFile, 'partner-es',
      ], { encoding: 'utf8' });
      check(jsOk.status === 0, '⑤ JS 验签示例（jose）通过 new token', jsOk.stdout.trim() || jsOk.stderr.trim());
      const jsOldWithNew = spawnSync(process.execPath, [
        join(ROOT, 'docs/examples/mcp-verify-js.mjs'), oldToken, pubFile, 'partner-es',
      ], { encoding: 'utf8' });
      check(jsOldWithNew.status !== 0, '⑤ JS 验签示例拒绝已退役 old token');

      const py = spawnSync('python3', [
        join(ROOT, 'docs/examples/mcp_verify.py'), newToken, pubFile, 'partner-es',
      ], { encoding: 'utf8' });
      if (py.error || py.status === undefined) {
        console.log('⚠️ 跳过 Python 验签示例（本机无 python3）');
      } else if (/No module named/i.test(py.stderr ?? '')) {
        console.log('⚠️ 跳过 Python 验签示例（未安装 PyJWT / cryptography）');
      } else {
        check(py.status === 0, '⑤ Python 验签示例（PyJWT）通过 new token', (py.stdout ?? '').trim());
        const pyOld = spawnSync('python3', [
          join(ROOT, 'docs/examples/mcp_verify.py'), oldToken, pubFile, 'partner-es',
        ], { encoding: 'utf8' });
        check(pyOld.status !== 0, '⑤ Python 验签示例拒绝已退役 old token');
      }
    } finally {
      await new Promise((resolveClose) => serverWindow.close(() => resolveClose()));
      if (serverNewOnly) await new Promise((resolveClose) => serverNewOnly.close(() => resolveClose()));
    }
    console.log('\nES256 公钥轮换 / 滚动重启演练通过。');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
