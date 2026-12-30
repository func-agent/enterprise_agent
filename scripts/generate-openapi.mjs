/**
 * 从网关路由源码生成 docs/openapi.json（契约骨架，不依赖运行中的网关）。
 *
 * 覆盖：全部 `/v1` HTTP 路由（method + path 模板 + 路径参数 + 统一错误响应 + Bearer 安全方案）。
 * 详细请求/响应字段仍以 docs/api.md 与路由实现为准；本文件由 CI `--check` 守卫防止路由与契约漂移。
 */
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const routesDir = resolve(ROOT, 'packages/gateway/src/routes');
const outputPath = resolve(ROOT, 'docs/openapi.json');
const METHOD_ORDER = ['get', 'post', 'put', 'patch', 'delete'];

const routeEntries = [];
for (const file of readdirSync(routesDir).filter((name) => name.endsWith('.ts')).sort()) {
  const source = readFileSync(resolve(routesDir, file), 'utf8');
  for (const match of source.matchAll(/router\.(get|post|put|patch|delete)\(\s*'(\/v1\/[^']+)'/g)) {
    routeEntries.push({ method: match[1], path: match[2], file });
  }
}
routeEntries.sort((a, b) =>
  a.path.localeCompare(b.path) || METHOD_ORDER.indexOf(a.method) - METHOD_ORDER.indexOf(b.method));

const toOpenApiPath = (raw) => raw.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
const pathParams = (raw) => [...raw.matchAll(/:([A-Za-z0-9_]+)/g)].map((m) => m[1]);
const operationId = (method, raw) =>
  `${method}_${raw.replace(/^\/+/, '').replace(/[^A-Za-z0-9]+/g, '_').replace(/_+$/g, '')}`;

const paths = {};
const operationIds = new Set();
for (const entry of routeEntries) {
  const oaPath = toOpenApiPath(entry.path);
  const id = operationId(entry.method, entry.path);
  if (operationIds.has(id)) throw new Error(`operationId 冲突：${id}`);
  operationIds.add(id);
  const operation = {
    tags: [entry.file.replace(/\.ts$/, '')],
    operationId: id,
    summary: `${entry.method.toUpperCase()} ${entry.path}`,
    'x-route-file': `packages/gateway/src/routes/${entry.file}`,
    ...(paramsArray(entry.path).length
      ? {
        parameters: paramsArray(entry.path).map((name) => ({
          name,
          in: 'path',
          required: true,
          schema: { type: 'string' },
        })),
      }
      : {}),
    responses: {
      '200': { description: '成功（请求/响应字段见 docs/api.md 与对应路由实现）' },
      default: { $ref: '#/components/responses/Error' },
    },
  };
  if (entry.path === '/v1/auth/config' || entry.path === '/v1/auth/dev-token') {
    operation.security = [];
  }
  paths[oaPath] ??= {};
  paths[oaPath][entry.method] = operation;
}

function paramsArray(raw) {
  return pathParams(raw);
}

const document = {
  openapi: '3.0.3',
  info: {
    title: 'EAP Agent Gateway API',
    version: '1.0.0',
    description: '由 scripts/generate-openapi.mjs 从网关路由源码生成的契约骨架；字段级契约见 docs/api.md。',
  },
  servers: [{ url: 'http://127.0.0.1:8080', description: '本地默认网关地址' }],
  security: [{ bearerAuth: [] }],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    },
    schemas: {
      ErrorResponse: {
        type: 'object',
        required: ['error'],
        properties: {
          error: { type: 'string', description: '机器可读错误码' },
          message: { type: 'string', description: '用户可读说明' },
        },
      },
    },
    responses: {
      Error: {
        description: '错误响应（400/401/403/404/413/429/500 等）',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/ErrorResponse' },
          },
        },
      },
    },
  },
  paths,
};

const serialized = `${JSON.stringify(document, null, 2)}\n`;

if (process.argv.includes('--check')) {
  if (!existsSync(outputPath)) {
    console.error('docs/openapi.json 不存在，请运行 node scripts/generate-openapi.mjs');
    process.exit(1);
  }
  const current = readFileSync(outputPath, 'utf8');
  if (current !== serialized) {
    console.error('docs/openapi.json 与网关路由不一致，请运行 node scripts/generate-openapi.mjs 并提交变更');
    process.exit(1);
  }
  console.log(`docs/openapi.json 与网关路由一致（${routeEntries.length} 条路由）`);
} else {
  writeFileSync(outputPath, serialized);
  console.log(`已生成 docs/openapi.json：${routeEntries.length} 条路由`);
}
