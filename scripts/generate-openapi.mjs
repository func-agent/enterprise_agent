/**
 * 从网关路由源码 + Agent Core 会话路由生成 docs/openapi.json（本地契约，不依赖运行中的服务）。
 *
 * 覆盖：
 * - 网关全部 `/v1` HTTP 路由（method + path 模板 + 路径参数 + 统一错误响应 + Bearer 安全方案）；
 * - Agent Core 的 `/api/sessions` 会话/消息/技能路由；
 * - 关键接口（知识库检索/列表/创建、审批列表/决定/导出、Trace/审计、会话消息）的请求/响应 schema 与 query 参数。
 * 字段级其余细节仍以 docs/api.md 与路由实现为准；CI `--check` 守卫防止路由与契约漂移。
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
    routeEntries.push({ method: match[1], path: match[2], file, tag: file.replace(/\.ts$/, '') });
  }
}
// Agent Core 会话路由（main.ts 挂载在 /api/sessions；不在网关 /v1 路由扫描范围内）。
const SESSION_ROUTE_FILE = 'packages/agent-core/src/session-routes.ts';
const sessionSource = readFileSync(resolve(ROOT, SESSION_ROUTE_FILE), 'utf8');
for (const match of sessionSource.matchAll(/router\.(get|post|put|patch|delete)\(\s*'([^']+)'/g)) {
  const suffix = match[2] === '/' ? '' : match[2];
  routeEntries.push({
    method: match[1],
    path: `/api/sessions${suffix}`,
    file: 'session-routes.ts',
    tag: 'sessions',
    routeFile: SESSION_ROUTE_FILE,
    server: 'agent-core',
  });
}
routeEntries.sort((a, b) =>
  a.path.localeCompare(b.path) || METHOD_ORDER.indexOf(a.method) - METHOD_ORDER.indexOf(b.method));

const toOpenApiPath = (raw) => raw.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
const pathParams = (raw) => [...raw.matchAll(/:([A-Za-z0-9_]+)/g)].map((m) => m[1]);
const operationId = (method, raw) =>
  `${method}_${raw.replace(/^\/+/, '').replace(/[^A-Za-z0-9]+/g, '_').replace(/_+$/g, '')}`;

const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const str = (extra = {}) => ({ type: 'string', ...extra });
const num = (extra = {}) => ({ type: 'number', ...extra });
const int = (extra = {}) => ({ type: 'integer', ...extra });
const bool = (extra = {}) => ({ type: 'boolean', ...extra });
const enumOf = (values, extra = {}) => ({ type: 'string', enum: values, ...extra });
const arr = (items, extra = {}) => ({ type: 'array', items, ...extra });
const obj = (properties, required = []) => ({
  type: 'object',
  ...(required.length ? { required } : {}),
  properties,
});
const nullable = (schema) => ({ ...schema, nullable: true });

const schemas = {
  ErrorResponse: obj({
    error: str({ description: '机器可读错误码' }),
    message: str({ description: '用户可读说明' }),
  }, ['error']),
  KnowledgeSummary: obj({
    id: str(), title: str(), deptId: str(), sensitivity: enumOf(['public', 'internal', 'confidential']),
    ownerId: str(), updatedAt: str({ format: 'date-time' }), contentLength: int({ minimum: 0 }),
    snippet: str(), sourceType: enumOf(['text', 'pdf', 'docx', 'xlsx', 'pptx']),
    pageCount: nullable(int()), parseQuality: nullable(enumOf(['ok', 'low'])),
    docVersion: nullable(str()), effectiveDate: nullable(str({ format: 'date' })),
    contextualStatus: enumOf(['none', 'running', 'ok', 'failed', 'blocked']),
  }, ['id', 'title', 'deptId', 'sensitivity', 'ownerId', 'updatedAt', 'contentLength', 'snippet']),
  KnowledgeDoc: obj({
    id: str(), tenantId: str(), deptId: str(), title: str(), content: str(),
    sensitivity: enumOf(['public', 'internal', 'confidential']), ownerId: str(),
    updatedAt: str({ format: 'date-time' }), sourceType: enumOf(['text', 'pdf', 'docx', 'xlsx', 'pptx']),
    pageCount: nullable(int()), parseQuality: nullable(enumOf(['ok', 'low'])),
    docVersion: nullable(str()), effectiveDate: nullable(str({ format: 'date' })),
  }, ['id', 'tenantId', 'deptId', 'title', 'content', 'sensitivity', 'ownerId', 'updatedAt']),
  KnowledgeDocCreateRequest: obj({
    id: str({ description: '可选；缺省由服务端生成' }),
    title: str(), content: str(), deptId: str({ description: '缺省取当前用户部门' }),
    sensitivity: enumOf(['public', 'internal', 'confidential'], { default: 'internal' }),
  }, ['title', 'content']),
  KnowledgeSearchRequest: obj({
    query: str({ minLength: 1 }),
    topK: int({ minimum: 1, maximum: 20, default: 5 }),
    effectiveAfter: str({ format: 'date', description: 'YYYY-MM-DD' }),
    effectiveBefore: str({ format: 'date', description: 'YYYY-MM-DD' }),
  }, ['query']),
  KnowledgeSearchHit: obj({
    docId: str(), chunkId: str(), title: str(), page: nullable(int()),
    pageEnd: nullable(int()), sectionPath: nullable(str()), snippet: str(),
    score: num(), sourceType: str(),
  }, ['docId', 'snippet']),
  KnowledgeSearchResponse: obj({
    data: obj({
      query: str(), topK: int(), engine: str(), count: int({ minimum: 0 }),
      hits: arr(ref('KnowledgeSearchHit')), content: str(),
      effectiveAfter: str({ format: 'date' }), effectiveBefore: str({ format: 'date' }),
    }, ['query', 'topK', 'engine', 'count', 'hits']),
  }, ['data']),
  KnowledgeDocListResponse: obj({
    data: arr(ref('KnowledgeSummary')),
    pagination: obj({
      page: int({ minimum: 1 }), pageSize: int({ minimum: 1, maximum: 200 }),
      total: int({ minimum: 0 }), totalPages: int({ minimum: 0 }),
    }, ['page', 'pageSize', 'total', 'totalPages']),
  }, ['data', 'pagination']),
  KnowledgeDocResponse: obj({ data: ref('KnowledgeDoc') }, ['data']),
  ApprovalVote: obj({
    userId: str(), decision: enumOf(['approved', 'rejected']), comment: str(), at: str({ format: 'date-time' }),
  }, ['userId', 'decision', 'at']),
  ApprovalRequest: obj({
    id: str(), tenantId: str(), userId: str(), sessionId: str(), traceId: str(), tool: str(),
    args: { type: 'object', additionalProperties: true }, reason: str(),
    status: enumOf(['pending', 'approved', 'rejected', 'expired', 'executed', 'cancelled']),
    createdAt: str({ format: 'date-time' }), decidedAt: str({ format: 'date-time' }),
    decidedBy: str(), identityScope: { type: 'object', additionalProperties: true },
    votes: arr(ref('ApprovalVote')),
  }, ['id', 'tenantId', 'userId', 'sessionId', 'traceId', 'tool', 'args', 'reason', 'status', 'createdAt']),
  ApprovalListResponse: obj({
    data: arr(ref('ApprovalRequest')), hasNext: bool(),
    nextCursor: nullable(str()),
  }, ['data']),
  ApprovalDecisionRequest: obj({
    decision: enumOf(['approved', 'rejected']), comment: str({ maxLength: 2000 }),
  }, ['decision']),
  ApprovalBatchDecisionRequest: obj({
    ids: arr(str(), { minItems: 1, maxItems: 100 }),
    decision: enumOf(['approved', 'rejected']), comment: str({ maxLength: 2000 }),
  }, ['ids', 'decision']),
  ApprovalCreatedResponse: obj({
    data: obj({
      approvalId: str(), status: enumOf(['pending']), tool: str(), reason: str(),
      createdAt: str({ format: 'date-time' }), message: str(),
    }, ['approvalId', 'status', 'tool', 'reason', 'createdAt', 'message']),
  }, ['data']),
  ApprovalDecisionResponse: obj({
    data: ref('ApprovalRequest'),
    executed: obj({ ok: bool(), message: str() }, ['ok', 'message']),
  }, ['data']),
  AuditEvent: obj({
    id: str(), ts: str({ format: 'date-time' }),
    kind: enumOf(['llm', 'tool', 'admin', 'auth', 'library']),
    tenantId: str(), userId: str(), role: str(), deptId: str(), appId: str(), sessionId: str(),
    traceId: str(), model: str(), provider: str(), tool: str(), serverId: str(),
    promptTokens: int(), completionTokens: int(), costUsd: num(),
    status: enumOf(['ok', 'error', 'blocked']), reason: str(),
    detail: { type: 'object', additionalProperties: true },
  }, ['id', 'ts', 'kind', 'tenantId', 'userId', 'traceId', 'status']),
  AuditListResponse: obj({ data: arr(ref('AuditEvent')), nextCursor: nullable(str()) }, ['data']),
  TraceRecord: obj({
    traceId: str(), sessionId: str(), tenantId: str(), userId: str(), name: str(),
    ts: str({ format: 'date-time' }), input: {}, output: {},
    promptTokens: int({ minimum: 0 }), completionTokens: int({ minimum: 0 }),
    costUsd: num({ minimum: 0 }), model: str(), metadata: { type: 'object', additionalProperties: true },
  }, ['traceId', 'tenantId', 'userId', 'name', 'ts', 'promptTokens', 'completionTokens', 'costUsd', 'metadata']),
  TraceListResponse: obj({ data: arr(ref('TraceRecord')), nextCursor: nullable(str()) }, ['data']),
  SessionSummary: obj({
    id: str(), tenantId: str(), userId: str(), title: str(),
    createdAt: str({ format: 'date-time' }), updatedAt: str({ format: 'date-time' }),
  }, ['id', 'tenantId', 'userId', 'title', 'createdAt', 'updatedAt']),
  AgentMessage: obj({
    id: str(), sessionId: str(), role: enumOf(['system', 'user', 'assistant', 'tool']),
    content: str(), createdAt: str({ format: 'date-time' }), toolCalls: {}, traceId: str(),
  }, ['id', 'sessionId', 'role', 'content', 'createdAt']),
  SessionListResponse: obj({ data: arr(ref('SessionSummary')) }, ['data']),
  SessionResponse: obj({ data: ref('SessionSummary') }, ['data']),
  AgentMessageListResponse: obj({ data: arr(ref('AgentMessage')) }, ['data']),
  SessionSkillsResponse: obj({ data: obj({ skillIds: arr(str()) }, ['skillIds']) }, ['data']),
  SessionSkillsUpdateRequest: obj({ skillIds: arr(str(), { maxItems: 5 }) }, ['skillIds']),
};

const query = (name, schema, description) => ({
  name, in: 'query', required: false, schema, ...(description ? { description } : {}),
});
const standardErrors = { default: { $ref: '#/components/responses/Error' } };
const jsonOperation = (schemaRef, status = '200', description = '成功') => ({
  [status]: {
    description,
    content: { 'application/json': { schema: schemaRef } },
  },
  ...standardErrors,
});
const csvOperation = () => ({
  '200': { $ref: '#/components/responses/Csv' },
  ...standardErrors,
});

const approvalStatusEnum = ['pending', 'approved', 'executed', 'rejected', 'expired', 'cancelled'];
const auditQuery = [
  query('tenant_id', str(), '仅平台管理员可跨租户'),
  query('kind', enumOf(['llm', 'tool', 'admin', 'auth', 'library'])),
  query('status', enumOf(['ok', 'error', 'blocked'])),
  query('user_id', str()),
  query('tool', str()),
  query('model', str()),
  query('app_id', str()),
  query('reason', str()),
  query('trace_id', str()),
  query('from', str({ format: 'date-time' })),
  query('to', str({ format: 'date-time' })),
  query('limit', int({ minimum: 0, maximum: 1000, default: 200 })),
  query('cursor', str(), 'base64url 游标，来自上一页 nextCursor'),
];
const traceQuery = (defaultLimit, withCursor = false) => [
  query('tenant_id', str(), '仅平台管理员可跨租户'),
  query('trace_id', str()),
  query('limit', int({ minimum: 1, maximum: 1000, default: defaultLimit })),
  ...(withCursor ? [query('cursor', str(), 'base64url 游标，来自上一页 nextCursor')] : []),
];

/**
 * 关键接口契约补充：key = `${METHOD} ${path}`。
 * query 补充查询参数，request 补充 JSON 请求体，response 补充成功响应（status/schema 或 CSV）。
 */
const ENDPOINT_META = {
  'GET /v1/knowledge/docs': {
    query: [
      query('q', str(), '标题+正文关键字过滤'),
      query('dept_id', str()),
      query('sensitivity', enumOf(['public', 'internal', 'confidential'])),
      query('effectiveAfter', str({ format: 'date' }), 'YYYY-MM-DD'),
      query('effectiveBefore', str({ format: 'date' }), 'YYYY-MM-DD'),
      query('sort', enumOf(['updatedAt', 'effectiveDate', 'title']), '默认 updatedAt'),
      query('order', enumOf(['asc', 'desc']), '默认 title 升序，其余降序'),
      query('page', int({ minimum: 1, default: 1 })),
      query('pageSize', int({ minimum: 1, maximum: 200, default: 50 })),
    ],
    response: { status: '200', schema: ref('KnowledgeDocListResponse') },
  },
  'GET /v1/knowledge/docs/:id': {
    response: { status: '200', schema: ref('KnowledgeDocResponse') },
  },
  'POST /v1/knowledge/search': {
    request: ref('KnowledgeSearchRequest'),
    response: { status: '200', schema: ref('KnowledgeSearchResponse') },
  },
  'POST /v1/knowledge/docs': {
    request: ref('KnowledgeDocCreateRequest'),
    response: { status: '202', schema: ref('ApprovalCreatedResponse') },
  },
  'GET /v1/admin/approvals': {
    query: [
      query('status', enumOf(approvalStatusEnum)),
      query('user_id', str()),
      query('limit', int({ minimum: 1, maximum: 200, default: 50 })),
      query('cursor', str()),
    ],
    response: { status: '200', schema: ref('ApprovalListResponse') },
  },
  'GET /v1/admin/approvals/export': {
    query: [
      query('status', enumOf(approvalStatusEnum)),
      query('user_id', str()),
      query('limit', int({ minimum: 0, maximum: 5000, default: 5000 }), '导出上限'),
      query('cursor', str()),
    ],
    response: { csv: true },
  },
  'POST /v1/admin/approvals/:id/decide': {
    request: ref('ApprovalDecisionRequest'),
    response: { status: '200', schema: ref('ApprovalDecisionResponse') },
  },
  'POST /v1/admin/approvals/batch-decide': {
    request: ref('ApprovalBatchDecisionRequest'),
  },
  'GET /v1/admin/traces': {
    query: traceQuery(100, true),
    response: { status: '200', schema: ref('TraceListResponse') },
  },
  'GET /v1/admin/traces/export': {
    query: traceQuery(1000),
    response: { csv: true },
  },
  'GET /v1/admin/audit': {
    query: auditQuery,
    response: { status: '200', schema: ref('AuditListResponse') },
  },
  'GET /v1/admin/audit/export': {
    query: auditQuery,
    response: { csv: true },
  },
  'GET /api/sessions': {
    response: { status: '200', schema: ref('SessionListResponse') },
  },
  'GET /api/sessions/:id': {
    response: { status: '200', schema: ref('SessionResponse') },
  },
  'GET /api/sessions/:id/messages': {
    response: { status: '200', schema: ref('AgentMessageListResponse') },
  },
  'GET /api/sessions/:id/skills': {
    response: { status: '200', schema: ref('SessionSkillsResponse') },
  },
  'PATCH /api/sessions/:id/skills': {
    request: ref('SessionSkillsUpdateRequest'),
    response: { status: '200', schema: ref('SessionSkillsResponse') },
  },
  'DELETE /api/sessions/:id': {
    response: { status: '204', schema: { type: 'null' } },
  },
};

const paths = {};
const operationIds = new Set();
for (const entry of routeEntries) {
  const oaPath = toOpenApiPath(entry.path);
  const id = operationId(entry.method, entry.path);
  if (operationIds.has(id)) throw new Error(`operationId 冲突：${id}`);
  operationIds.add(id);
  const meta = ENDPOINT_META[`${entry.method.toUpperCase()} ${entry.path}`] ?? {};
  const parameters = [
    ...pathParams(entry.path).map((name) => ({
      name, in: 'path', required: true, schema: { type: 'string' },
    })),
    ...(meta.query ?? []),
  ];
  const operation = {
    tags: [entry.tag],
    operationId: id,
    summary: `${entry.method.toUpperCase()} ${entry.path}`,
    'x-route-file': entry.routeFile ?? `packages/gateway/src/routes/${entry.file}`,
    ...(entry.server ? { servers: [{ url: 'http://127.0.0.1:8090', description: '本地 Agent Core（/api/sessions）' }] } : {}),
    ...(parameters.length ? { parameters } : {}),
    ...(meta.request
      ? {
        requestBody: {
          required: true,
          content: { 'application/json': { schema: meta.request } },
        },
      }
      : {}),
    responses: meta.response?.csv
      ? csvOperation()
      : meta.response
        ? jsonOperation(meta.response.schema, meta.response.status)
        : {
          '200': { description: '成功（请求/响应字段见 docs/api.md 与对应路由实现）' },
          ...standardErrors,
        },
  };
  if (entry.path === '/v1/auth/config' || entry.path === '/v1/auth/dev-token') {
    operation.security = [];
  }
  paths[oaPath] ??= {};
  paths[oaPath][entry.method] = operation;
}

const document = {
  openapi: '3.0.3',
  info: {
    title: 'EAP Agent Gateway API',
    version: '1.1.0',
    description: '由 scripts/generate-openapi.mjs 从网关路由源码与 Agent Core 会话路由生成的契约；字段级细节见 docs/api.md。',
  },
  servers: [{ url: 'http://127.0.0.1:8080', description: '本地默认网关地址' }],
  security: [{ bearerAuth: [] }],
  components: {
    securitySchemes: {
      bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
    },
    schemas,
    responses: {
      Error: {
        description: '错误响应（400/401/403/404/413/429/500 等）',
        content: { 'application/json': { schema: ref('ErrorResponse') } },
      },
      Csv: {
        description: 'CSV 文件（UTF-8 BOM，Excel 友好）',
        content: { 'text/csv': { schema: { type: 'string' } } },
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
    console.error('docs/openapi.json 与路由/契约定义不一致，请运行 node scripts/generate-openapi.mjs 并提交变更');
    process.exit(1);
  }
  console.log(`docs/openapi.json 与路由/契约定义一致（${routeEntries.length} 条路由）`);
} else {
  writeFileSync(outputPath, serialized);
  console.log(`已生成 docs/openapi.json：${routeEntries.length} 条路由，${Object.keys(schemas).length} 个 schema`);
}
