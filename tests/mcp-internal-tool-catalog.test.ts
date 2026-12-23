/**
 * 内部流程工具（internalOnly）不得下发给 Agent / 控制台工具目录，
 * 但仍留在 registry.catalog 里供审批回放调用（网关 /v1/mcp/tools 路由过滤）。
 */
import { describe, expect, it } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Identity } from '@eap/platform-core';
import { mcpRoutes } from '../packages/gateway/src/routes/mcp.js';

const ADMIN: Identity = {
  tenantId: 't-1', userId: 'u-admin', role: 'platform-admin', deptId: 'dept-general',
  scopes: [], sensitivity: 'confidential', claims: {},
};

describe('MCP 工具目录隐藏内部工具', () => {
  it('/v1/mcp/tools 过滤 internalOnly 工具，普通工具保留', async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as unknown as { identity: Identity }).identity = ADMIN;
      next();
    });
    app.use(mcpRoutes({
      mcp: {
        catalog: async () => [
          { name: 'knowledge.search', description: '检索', inputSchema: { type: 'object' }, serverId: 'knowledge', requiresConfirmation: false, sensitivity: 'internal' },
          { name: 'knowledge.upsert_pdf_document', description: 'PDF 回放', inputSchema: { type: 'object' }, serverId: 'knowledge', requiresConfirmation: true, sensitivity: 'internal', internalOnly: true },
        ],
      },
    } as never));
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((r) => server.once('listening', () => r()));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const res = await fetch(`${url}/v1/mcp/tools`);
      const body = (await res.json()) as { data: Array<{ name: string }> };
      expect(res.status).toBe(200);
      expect(body.data.map((t) => t.name)).toEqual(['knowledge.search']);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
