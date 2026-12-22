# 知识库支持 PDF —— 设计方案（v1 草案）

- 状态：**草案，待评审**（本次只交付设计，不写实现代码）
- 分支：`feat/knowledge-pdf`（自 `main` 切出）
- 日期：2026-12-22
- 参考：用户给的 Mavis 分析链接 `https://agent.minimax.cn/mavis?id=476717686768863`
  在本机**抓不到正文**（页面为客户端渲染且需登录，内置 Browser 能力在此会话不可用）。
  本稿全部基于对仓库现状代码的调研；如果那份分析里还有额外要点，补进来后可以再合并修订。

---

## 一、目标与非目标

### 目标（P0）

1. 控制台「知识库」支持**上传 PDF** 作为知识文档：填标题 / 归属部门 / 密级，提交后走现有审批链路（平台管理员发起 → 另一位审批人通过 → 真正入库）。
2. 服务端抽取 PDF 文本（**保留页码**），解析失败 / 加密 / 扫描件（无文本层）给出**明确错误**，绝不静默入一个空壳文档。
3. 审批通过后，PDF 文档能被现有 `knowledge.search` 召回；命中结果带**文档标题 + 页码 + 片段**；租户 / 部门 / 密级过滤口径**完全不变**。
4. 控制台能看到来源元信息（PDF、文件名、大小、页数、抽取字符数、解析版本）与按页文本预览；删除时同步清理对象存储与检索索引。
5. 原 PDF 文件留档在对象存储（按租户 + 文档 + UUID），供后续重解析、审计与「查看原文」。

### 非目标（本期不做，写清楚免得评审误解）

- **不做 OCR**：扫描件 / 纯图片 PDF 在 P0 直接拒绝并提示（给出「无文本层」错误码）；OCR 作为 P2 另评估（可走 Infinity / RAGFlow 的解析器或外部 OCR 服务）。
- 不做 PDF 表格结构化、图片抽取、页眉页脚清理、多栏阅读顺序重建的精细排版处理。
- 不做「替换/更新已入库 PDF 文档」的版本管理（删除后重传即可）；不做文档分块的可视化编排。
- 不接 RAGFlow 解析链路（RAGFlow 是平台知识库的可选参照实现，数据与主链路互不相通，见 `packages/gateway/src/routes/knowledge.ts` 文件头）。
- 不改 MCP `knowledge.read` / `knowledge.list_documents` 的既有入参语义（新增字段只做向后兼容扩展）。
- 不改资料空间（Library）的 PDF 解析（它本来就能存任意文件字节；两套能力后续可复用同一个解析器，本期不合并）。

---

## 二、现状摸底（代码证据）

| 环节 | 现状 | 证据 |
|---|---|---|
| 数据表 | `knowledge_docs(id, tenant_id, dept_id, title, content, sensitivity, owner_id, updated_at)`，**无来源/文件/页码/分块字段** | `packages/platform-core/src/store/metadata.ts:673`、`packages/platform-core/src/store/pg.ts:209` |
| 控制台写入 | `POST /v1/knowledge/docs`：`title` + 纯文本 `content` 必填 → `requestWrite(...)` 生成审批单（`knowledge.upsert_document`，审批单 args 内嵌整篇正文） | `packages/gateway/src/routes/knowledge.ts:345` |
| 审批回放 | 审批通过后 `executeApprovedKnowledgeWrite` 用**申请人身份范围**调用 `knowledge.upsert_document` | `packages/gateway/src/routes/knowledge.ts:106`、`packages/gateway/src/routes/admin.ts:1229` |
| 入库 + 索引 | mcp-hub `knowledge.upsert_document` 写主库后同步 Infinity：**整篇文档一行**（`doc_id`、`title`、`content`、整篇 embedding） | `packages/mcp-hub/src/servers/knowledge.ts:429`、`packages/mcp-hub/src/retrieval/infinity.ts:145` |
| 检索 | `knowledge.search`：优先 Infinity 混合检索（dense + fulltext + RRF），失败降级本地 BM25（对整篇 `title + content` 打分）；可见性口径在 platform-core 单一来源 | `packages/mcp-hub/src/servers/knowledge.ts:179`、`packages/platform-core/src/knowledge.ts` |
| 控制台页面 | `KnowledgePage`：检索验证、列表、新增文档（标题 / 部门 / 密级 / 正文 textarea）、详情、删除（审批） | `apps/webui/src/pages/KnowledgePage.tsx` |
| 对象存储 | 网关持有 `ctx.objects: ObjectStore`（`FsObjectStore` / MinIO），资料空间已用 `express.raw({type: 'application/octet-stream', limit})` + `ctx.objects.put('library/<tenant>/<uuid>', ...)` | `packages/gateway/src/context.ts:42`、`packages/gateway/src/routes/library.ts:174,356` |
| 依赖 | 各 workspace 都没有 PDF 解析库 | 各 `packages/*/package.json` |

**结论**：缺的是四件事 —— ①二进制文件入口（上传 + 对象存储留档）；②PDF 文本抽取（带页码）与失败分类；③长文分块索引（现在的「整篇一行」模型放进几十页 PDF 会丢召回精度、向量也会被截断）；④审批载荷不能内嵌整篇正文（现在的 `approval.args` 自带全文，长 PDF 会把审批表撑爆）。

---

## 三、总体方案

```
控制台「上传 PDF」
   │  POST /v1/knowledge/pdf  (octet-stream + query: title/deptId/sensitivity/name)
   ▼
网关 knowledge 路由
   ├─ 校验：写权限(WRITER_ROLES) / 身份已确认 / magic %PDF- / 大小 / 页数 / 文本量
   ├─ 原文件 → ctx.objects.put('knowledge/<tenant>/<docId>/<uuid>.pdf')
   ├─ 抽取文本（unpdf，按页）+ 分块（纯函数）→ 失败直接 4xx，不产生审批单
   ├─ 解析结果写入 staging 表（knowledge_doc_staging）
   └─ requestWrite(knowledge.upsert_pdf_document, { stagingId, docId, title, deptId, sensitivity, sha256, pageCount })
   ▼
另一位审批人通过（审批单 args 只有元数据，不含正文）
   ▼
executeApprovedKnowledgeWrite → knowledge.upsert_pdf_document（mcp-hub）
   ├─ 读 staging → upsert knowledge_docs（content = 抽取全文，source_type='pdf'，元信息）
   ├─ 写 knowledge_chunks（逐块，page_no / chunk_index / content_hash）
   ├─ 同步 Infinity：每块一行（chunk_id / doc_id / page_no / chunk_index / content / embedding）
   └─ 删除 staging（对象存储里的原 PDF 保留）
   ▼
knowledge.search → 命中的是「块」，返回 doc 标题 + 页码 + 片段；权限过滤不变
```

### 3.1 技术选型：PDF 文本抽取

| 候选 | 结论 | 理由 |
|---|---|---|
| **`unpdf`（推荐）** | ✅ 采用 | pdfjs 的无服务端依赖封装，`extractText(buf, { mergePages: false })` 直接返回**每页字符串数组**（天然带页码）；Node 22 可用、无需 canvas / worker 文件配置；MIT |
| `pdfjs-dist` | 备选 | 功能全但需要自己处理 worker / ESM legacy 入口，且体积大；本项目只需要文本与页数，用不上标注/渲染 |
| `pdf-parse` | ❌ 不选 | 长期缺少维护，错误分类与页码控制弱；返回结构不直接给每页文本 |
| 外部解析服务（Infinity / RAGFlow） | ❌ P0 不选 | 新增跨服务依赖与网络失败面；与「平台主链路不依赖 RAGFlow」的既定口径冲突 |

- 解析放在**网关侧纯函数模块**（`packages/gateway/src/knowledge/pdf.ts`）：输入 `Buffer`，输出 `{ pageCount, pages: string[], charCount }` 或抛带错误码的 `PdfParseError`。
- 错误分类（响应 4xx，不产生审批单）：
  - `not_pdf`：魔数不是 `%PDF-` / 扩展名与内容不符（只信内容）；
  - `pdf_too_large`（> `KNOWLEDGE_MAX_PDF_BYTES`，默认 20MB）；
  - `pdf_too_many_pages`（> `KNOWLEDGE_MAX_PDF_PAGES`，默认 200 页）；
  - `pdf_encrypted`：需要密码加密的 PDF；
  - `pdf_no_text_layer`：全篇抽取字符 < 阈值（如 50 字或「非空页 > 0 时平均每页 < 10 字」）→ 判定为扫描件/纯图片，提示需要 OCR；
  - `pdf_too_long`：抽取字符 > `KNOWLEDGE_MAX_PDF_CHARS`（默认 2,000,000）；
  - `pdf_parse_failed`：其余解析异常（损坏文件等），附原始错误摘要（截断）。

### 3.2 分块策略（纯函数，可单测）

- 输入：`pages: string[]`；输出：`chunks: { index, page, content, charStart, charEnd, hash }[]`。
- 规则：
  1. **按页优先**，块不跨页（页码引用准确、也方便前端按页预览）；
  2. 页内按空行/换行聚合段落，单块目标上限 `KNOWLEDGE_CHUNK_SIZE=800` 字符（可配），相邻块重叠 `KNOWLEDGE_CHUNK_OVERLAP=80` 字符；
  3. 单页超长时按段落/句子边界切分，硬切兜底也受上限约束；
  4. 丢弃纯空白块；记录每块 `page_no`（1 起）、`chunk_index`（全局递增）、`content_hash`（sha256，便于幂等与证据链）；
  5. 同步产出 `chunkCount`；块数超过 `KNOWLEDGE_MAX_CHUNKS`（默认 5000）时在解析阶段拒绝（`pdf_too_long`）。
- 文案型旧文档（`source_type='text'`）**不强制回填分块**：检索侧把整篇当一条逻辑块处理（见 3.5），旧数据零迁移成本。

### 3.3 数据模型与迁移 `0009_knowledge_pdf`

沿用既有迁移架构（每个迁移自包含、SQLite + PostgreSQL 两端脚本、`computeMigrationChecksum` 覆盖两端脚本、`init()` 内另有老库补列兜底——与 0007/0008 同模式）。

**1）`knowledge_docs` 增列**（全部带默认值，老数据自动落 `text`）：

| 列 | 类型 | 说明 |
|---|---|---|
| `source_type` | TEXT NOT NULL DEFAULT `'text'` | `text` / `pdf` |
| `source_name` | TEXT | 原文件名（仅展示，**不进对象 key**） |
| `source_mime` | TEXT | `application/pdf` |
| `source_size` | INTEGER | 原始字节数 |
| `source_sha256` | TEXT | 原文件摘要（审计 / 去重 / 重解析校验） |
| `source_object_key` | TEXT | 对象存储 key：`knowledge/<tenant>/<docId>/<uuid>.pdf` |
| `page_count` | INTEGER | PDF 页数 |
| `parse_version` | TEXT | 解析器版本（如 `unpdf@<ver>+chunker@1`），便于将来判断是否需要重解析 |
| `chunk_count` | INTEGER NOT NULL DEFAULT 0 | 分块数（text 文档为 0） |

**2）新表 `knowledge_chunks`**（PDF 分块存储，检索降级与证据下钻都用它）：

```sql
CREATE TABLE IF NOT EXISTS knowledge_chunks (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  page_no INTEGER,
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_kchunks_doc ON knowledge_chunks(tenant_id, doc_id, chunk_index);
```

**3）新表 `knowledge_doc_staging`**（审批前暂存解析结果，避免 `approval.args` 内嵌正文）：

```sql
CREATE TABLE IF NOT EXISTS knowledge_doc_staging (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  payload TEXT NOT NULL,          -- JSON：{ pages, chunks:[{index,page,content,hash,charStart,charEnd}] }
  payload_chars INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  object_key TEXT NOT NULL,
  created_by TEXT NOT NULL,
  approval_id TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_kstaging_tenant ON knowledge_doc_staging(tenant_id, expires_at);
```

- staging 的生命周期：审批通过 → 写 docs/chunks/索引后删除；审批驳回 / 过期（默认 24h TTL）/ 显式取消 → 惰性清理（每次上传顺带清理过期行，与 `mcp_assertion_jti` 的惰性清理风格一致）。若审批迟迟未决超过 TTL，执行时按「staging 已过期」失败关闭（不会写空文档）。
- 仓库层接口（`MetadataStore` / `PgStore` 两端同步实现）：`upsertKnowledgeDocWithChunks`（事务性写 doc + 删旧 chunks + 写新 chunks）、`listKnowledgeChunks(tenantId, docId)`、`deleteKnowledgeDoc` 时级联删 chunks、`createKnowledgeStaging/getKnowledgeStaging/deleteKnowledgeStaging`。

### 3.4 审批载荷与执行链路

- 现有 `requestWrite` 会把 `args` 整段写进 `approvals.args`，且回放时按 `canonicalJson(args)` 校验一致性——**不能**把 PDF 全文塞进去（几 MB 的正文会撑大审批表、拖慢审批中心列表、还可能超过字段限制）。
- 新工具名：`knowledge.upsert_pdf_document`（仅审批回放与内部使用；`meta` 设 `requiresConfirmation: true`、`readOnly: false`、`dataScope: 'write'`，与 `knowledge.upsert_document` 同级）。
- 审批单 `args` 只带元数据：`{ stagingId, id, title, deptId, sensitivity, sourceName, sourceSha256, pageCount, chunkCount, charCount }`。
- `executeApprovedKnowledgeWrite` 需要把 `KB_UPSERT_PDF_TOOL` 也纳入回放白名单（当前只认 upsert/delete 两个常量，见 `packages/gateway/src/routes/knowledge.ts:111`）。
- 执行时（mcp-hub 侧）：读 staging → 校验 `sourceSha256` 与 `payload` 摘要 → 写 `knowledge_docs`（`content`= 全文、`source_type='pdf'` 等元信息）+ `knowledge_chunks` → 同步 Infinity 分块 → 删除 staging。写库失败则不清 staging（可重试）；成功后的审计由现有审批审计 + `knowledge.write.executed` 承担，另加 `knowledge.pdf.upload` 审计事件（发起时）。
- 权限沿用：上传仅 `WRITER_ROLES`（`admin` / `platform-admin`）且身份属性已确认；审批人仍按 `APPROVER_ROLES` 且不得自审（与现有知识写入完全一致）。

### 3.5 检索与索引改造（长文的关键）

**问题**：现在 Infinity `eap_knowledge_chunks` 表虽然叫 chunks，实际是**整篇文档一行**（`doc_id` 唯一 + 整篇 `content` 一条向量，见 `infinity.ts` 的 `upsert` 按 `doc_id` 删旧插新）。几十页 PDF 整篇 embed 会被模型截断，fulltext 打分也被长文稀释，召回质量不可接受。

**方案**：

1. **Infinity 行粒度改为「块」**：表列在 `doc_id / tenant_id / dept_id / sensitivity / title / content / updated_at` 基础上增加 `chunk_id`、`chunk_index`、`page_no`（`title` 仍存文档标题，便于摘要展示）。
   - 写入：`upsert` 改为按 `doc_id` 先删该文档全部行再批量插入所有块（text 文档合成 1 条逻辑块，`chunk_index=0`、`page_no=null`，保持兼容）；
   - 重建/回灌：`InfinityClient.recreateTable` 已有 `onRebuild` 全量回灌钩子（`packages/mcp-hub/src/main.ts:197`），扩展为「按 docs + chunks 回灌」；表结构变更（新增列）走同一重建路径——**已有表不会自动加列**（`infinity.ts` 的 `ignore_if_exists` 实测不纠正已存在表结构），所以启动时检测缺列 → 触发重建 + 回灌；回灌不完整则重建失败、降级本地 BM25（现有 fail-closed 口径不变）。
   - 查询：`search()` 返回 `{ docId, title, pageNo, chunkIndex, content, score }`；`knowledge.search` 把同一 `docId` 的多个块聚合：按块分取 topK 后按文档聚合、每文档最多返回 `KNOWLEDGE_MAX_CHUNKS_PER_DOC`（默认 3）块，总量仍受 `topK` 约束。
2. **本地 BM25 降级路径**：改为对块打分 —— 有 `knowledge_chunks` 的文档按块取；`source_type='text'` 文档把整篇当单块（不改旧数据）。命中结果同样带 `page`。
3. **返回结构（向后兼容）**：现有 `hits[]` 字段（`docId/docTitle/snippet/sensitivity/...`）保留，新增 `page`（1 起，text 文档为 `null`）、`chunkIndex`、`chunkId`；`renderHits` 文本里加「第 N 页」标注，方便 Agent 引用与用户溯源。
4. **证据链**：`evidence_records` 只存 snippet + content_hash（不存全文），本轮可**不加列**；引用复核仍按 `doc_id` 走 `canViewKnowledgeDoc`（口径单一来源不变）。页码仅在证据快照的 `snippet` 前加 `[第 N 页]` 或后续加列，留作 P1 小项。
5. 可配开关：`KNOWLEDGE_CHUNK_INDEX_ENABLED`（默认开）；出问题可回退到旧的整篇索引方式（回退路径要保留，不能一改就不可用）。

### 3.6 接口契约

**新增：`POST /v1/knowledge/pdf`**（网关；沿用 library 的 raw body 风格，避免引入 multipart 依赖）

- 请求：`Content-Type: application/octet-stream`，body 为 PDF 原始字节；query / JSON 元信息（哪个更贴近现有风格？——**统一放 query**，与 `/v1/library/files` 一致）：
  - `name`（原文件名，必填用于展示，可选）、`title`（必填，缺省取文件名去扩展名）、`deptId`（可选，缺省取身份主部门）、`sensitivity`（`public` / `internal` / `confidential`，默认 `internal`）
- 成功：`202` `{ data: { approvalId, stagingId, docId, pageCount, chunkCount, charCount } }`（与现有写接口一致走审批）
- 错误：`400` 解析类错误码（3.1 所列）、`403` 非管理员 / 身份未确认、`413` `pdf_too_large`
- 限额来自配置：`KNOWLEDGE_MAX_PDF_BYTES`、`KNOWLEDGE_MAX_PDF_PAGES`、`KNOWLEDGE_MAX_PDF_CHARS`、`KNOWLEDGE_MAX_CHUNKS`、`KNOWLEDGE_CHUNK_SIZE`、`KNOWLEDGE_CHUNK_OVERLAP`、`KNOWLEDGE_STAGING_TTL_HOURS`（新增到 `packages/platform-core/src/config.ts` 的 knowledge 段，`.env.example` 登记）。

**扩展：`GET /v1/knowledge/docs/:id`**

- 响应增加 `source: { type, name, mime, size, sha256, pageCount, chunkCount, parseVersion }`；`content` 仍返回抽取全文（受现有详情展示宽度限制，前端折叠/按页展示即可）；另增 `chunks?: { index, page, content }[]`（可选查询参数 `?chunks=1`，默认不带，避免大响应拖慢列表详情）。

**修改：内核（mcp-hub）**

- 新增内部工具 `knowledge.upsert_pdf_document`（审批回放调用，见 3.4）；
- `knowledge.upsert_document` 不变（text 文档）；
- `knowledge.search` 返回结构向后兼容扩展（见 3.5）；
- 可选：`knowledge.list_documents` 响应增加 `sourceType` / `pageCount`。

**修改：审批回放白名单**（`packages/gateway/src/routes/knowledge.ts`）：纳入 `KB_UPSERT_PDF_TOOL`；审批单 `tool` 为新工具名时调用新回放逻辑；其它语义（申请人身份范围、fail-closed、决定审计）不变。

### 3.7 控制台改造（`apps/webui/src/pages/KnowledgePage.tsx`）

- 顶栏主按钮旁加次按钮「**上传 PDF**」（共享 `btn` 样式，不新造 CSS 类）。点击打开文件选择（隐藏 `<input type="file" accept="application/pdf">`）；选完文件进入上传对话框：
  - 显示文件名 / 大小；标题自动填文件名（可改）；部门下拉（复用现有 `deptOptions`）；密级选择；「上传并提交审批」。
  - 前端**不做**复杂校验复制：只拦非 `.pdf` 与超大文件的大小提示；页数 / 加密 / 扫描件等错误以后端返回错误码为准，映射成中文提示显示在对话框内。
  - 提交成功：toast「已提交 PDF 审批（…）」，关闭对话框。
- 文档列表：标题前或旁显示来源徽标 `PDF · N 页`（用现有 `Badge`）；列表筛选 / 分页 / 排序行为不变。
- 文档详情：新增「来源」信息区（用共享 `DetailGrid`：文件名、大小、页数、字符数、SHA-256 前 12 位、解析版本）；正文区对 PDF 按页折叠展示（`<details>` + 页码标题），首屏不展开全文。
- 检索验证结果：命中条目增加「第 N 页」小字（后端 `page` 为空不显示）。
- 删除：沿用现有删除审批，弹窗文案补一句「PDF 附件与分块索引会一并清理」。
- 样式门禁：只使用既有令牌类；新增元素进 `verify-console-layout-baseline.mjs` 的页面几何检查不需要改（同页元素不改变基线测量点，但新增按钮需满足触控 ≥24px 与字号 ≥12px——`btn` 默认满足）。

---

## 四、安全、限额与运维

- **权限**：上传仅 `admin` / `platform-admin`（与 `POST /v1/knowledge/docs` 相同的 `assertWriter`）；仍需另一位有审批权限的人通过；受限身份（身份属性未确认）禁止上传；检索侧口径单一来源不变。
- **内容校验**：只信 magic `%PDF-`，不只看 `Content-Type` / 后缀；拒绝加密 PDF；解析异常不外泄绝对路径 / 堆栈（只返回错误码 + 截断摘要）。
- **对象存储 key**：`knowledge/<tenantId>/<docId>/<uuid>.pdf`，不含用户输入的文件名（文件名只做展示，防路径穿越 / 头注入）；删除文档时一并 `objects.delete`（幂等）；审计记录对象 key 与 sha256。
- **资源上限**：见 3.6 配置项；解析在请求内同步做——单请求最多 20MB / 200 页，超限直接拒绝；如后续需要更大 PDF，改为受控后台任务（`KNOWLEDGE_PDF_PARSE_TIMEOUT_MS` 先兜底）。
- **审批与暂存清理**：staging TTL 默认 24h，惰性清理；审批过期 / 驳回时前端不展示残留；`knowledge_doc_staging` 只存解析文本与分块（不含原始二进制）。
- **审计**：新增 `knowledge.pdf.upload`（发起）、复用 `knowledge.write.executed` / `knowledge.write.failed`（回放结果）；审计不落正文。
- **可配置开关**：`KNOWLEDGE_PDF_ENABLED`（默认开，可灰度关掉上传入口与接口；前端读配置或由后端 404 控制）。

---

## 五、测试与验收计划

| 层次 | 内容 | 落点（新增/扩展） |
|---|---|---|
| 纯函数单测 | 分块：按页不跨页、段落聚合、overlap、空页、超长页、块数上限、hash 稳定性；扫描件判定；错误分类（损坏 / 加密 / 非 PDF / 过大 / 无文本层） | `tests/knowledge-pdf.test.ts` + `tests/fixtures/knowledge/*.pdf`（小体积文本 PDF、加密 PDF、纯图 PDF、损坏文件，全部 < 50KB，仓库内生成脚本或直接提交） |
| 存储契约 | 迁移 0009 两端 DDL 幂等；老库（缺列）由 `init()` 补列并可正常读写；`upsertKnowledgeDocWithChunks` 事务性；删除级联删 chunks；staging CRUD / TTL 清理；SQLite + 真实 PG 都过 | `tests/knowledge-pdf-store.test.ts`（沿用 `workflow-store` 的双端契约写法） |
| 网关接口 | 上传解析 → 审批单 args **不含正文**；审批通过后 docs/chunks 落库、Infinity upsert 被调用（假 Infinity）、对象写入与删除；非管理员 403；加密 / 非 PDF / 超限 4xx；受限身份被拒 | `tests/knowledge-pdf-api.test.ts`（复用现有 gateway 测试 harness） |
| MCP 检索 | 分块命中有 `page` / 每文档块数上限 / 跨文档 topK；部门 + 密级过滤不变；Infinity 不可用走 BM25 降级；旧 text 文档回归不破 | `tests/knowledge-pdf-search.test.ts` + 既有 `tests/knowledge.test.ts` 全绿 |
| 前端纯函数 / 门禁 | 错误码 → 中文文案映射；列表徽标；`tests/ui-tokens.test.ts` / `tests/console-layout.test.ts` 不退化 | `tests/knowledge-pdf-ui.test.ts`（或并入现有 knowledge 测试）、`tests/ui-tokens.test.ts` |
| 浏览器验收（非 CI） | 管理员上传 PDF → 提交审批 → 审批人通过 → 列表出现 `PDF · N 页` → 详情按页预览 → 检索验证命中显示「第 N 页」→ 删除审批后对象/索引清理 | `scripts/verify-console-knowledge-pdf.mjs`，登记 `docs/guards.md` |
| 交付前标准动作 | `npm run build`（含新依赖） + `npm run typecheck` + 全量 `npx vitest run`（真实 PG/Redis 自动启用） + CI；交付记录进 `docs/ui-consistency-fixes.md`（或单开 `docs/knowledge-pdf-delivery.md` 视规模） | — |

> 反向验证要求：解析错误分类、分块边界、审批载荷不含正文、检索权限过滤这四条新增判据都要做「故意写坏 → 红 → 改回 → 绿」。

---

## 六、分期与工作量（估）

| 阶段 | 范围 | 预估 |
|---|---|---|
| **M1 解析与落库** | 依赖 `unpdf`；迁移 0009；解析 + 分块纯函数与单测；staging；上传接口；`knowledge.upsert_pdf_document` + 审批回放；对象存储留档 / 删除；存储契约测试 | 2–3 天 |
| **M2 检索改造** | Infinity 分块 schema + 重建回灌；`knowledge.search` / BM25 降级改块级并返回页码；证据 snippet 标注；MCP 检索测试 | 2 天 |
| **M3 控制台与验收** | KnowledgePage 上传 / 徽标 / 详情按页预览 / 检索验证页码；样式门禁；浏览器验收脚本；README/门控文档更新 | 1–2 天 |

合计约 **5–7 人日**（不含 OCR 与表格结构化）。

---

## 七、风险与待决问题

1. **Infinity 表结构变更需要重建 + 回灌**：现有表无 ALTER 迁移（`ignore_if_exists` 不会加列），只能按现有 `recreateTable` 路径重建并回灌。需要确认：本地 / 生产是否有可接受的短暂索引不可用窗口，或要做到「新表双写 → 切读」零窗口（更复杂）。
2. **扫描件 / 图片 PDF**：P0 明确拒绝并提示需要 OCR；是否马上立项 OCR（外部服务选型、费用、中文识别率）待产品确认。
3. **解析质量**：多栏排版、表格、页眉页脚重复文本、竖排中文——`unpdf` 返回的页文本顺序可能不理想；P0 以「可检索、带页码」为验收标准，质量优化放 P1（必要时评估 RAGFlow / 版面分析）。
4. **大文件解析阻塞**：当前计划在请求内同步解析（受上限约束）。如果产品要求 100MB / 上千页 PDF，需要改为后台任务 + 进度轮询（与工作流一样异步化），工作量和状态机都要加一层。
5. **审批双人制与 staging 数据**：审批可能几小时后才通过，staging 需 TTL 与过期失败语义（已在 3.3 设计）；如果审批被长期挂起，用户重传会产生新的 staging，需要确保旧 staging 不会被执行（按 approvalId 绑定 staging，过期失效）。
6. **PDF 原文留存 vs 删除**：默认随知识文档删除一起删原文与对象；如果合规要求保留原件（如审计留档），要改成软删或延长保留期，待确认。
7. **MCP 外部调用者**：`knowledge.upsert_pdf_document` 只应给审批回放用，是否要在 MCP 工具目录里可见（Agent 可能误调）需要决定：倾向于对普通调用方隐藏/拒绝，只认内部审批回放上下文（沿用现有的 service 身份断言机制）。
8. **参考分析链接**：本稿未能读取用户给的 Mavis 分析正文（见文首），如果那份分析里有不同的取舍（例如直接引入 RAGFlow 解析、或先做 OCR），以确认后的版本为准修订本设计。

---

## 八、改动文件预估（实施时）

| 位置 | 改动 |
|---|---|
| `packages/platform-core/src/store/migrations/0009_knowledge_pdf/` | 新增迁移（sqlite / postgres DDL + index.ts，自包含） |
| `packages/platform-core/src/store/migrations/index.ts` | 注册 0009 |
| `packages/platform-core/src/store/metadata.ts` / `pg.ts` | `KnowledgeDoc` 扩展字段、新表 CRUD、chunks 事务写、staging |
| `packages/platform-core/src/config.ts` | knowledge PDF 限额与开关配置项 |
| `packages/gateway/src/knowledge/pdf.ts` | PDF 解析 + 分块 + 错误分类（纯函数） |
| `packages/gateway/src/routes/knowledge.ts` | `POST /v1/knowledge/pdf`、详情扩展、审批新工具回放白名单 |
| `packages/mcp-hub/src/servers/knowledge.ts` | `knowledge.upsert_pdf_document`、分块索引同步、search 页码/聚合、BM25 降级分块 |
| `packages/mcp-hub/src/retrieval/infinity.ts` | 分块行模型（chunk_id/chunk_index/page_no）、重建回灌 |
| `packages/mcp-hub/src/main.ts` | 回灌函数按 docs+chunks 同步 |
| `apps/webui/src/pages/KnowledgePage.tsx` | 上传 PDF 入口 / 对话框 / 列表徽标 / 详情来源与按页预览 / 检索命中页码 |
| `scripts/verify-console-knowledge-pdf.mjs` | 浏览器端验收脚本（登记 guards.md） |
| `tests/knowledge-pdf*.test.ts`、`tests/fixtures/knowledge/` | 单测 / 存储契约 / 接口 / 检索测试与 fixtures |
| `.env.example`、`README.md`、`docs/gating-contract.md`、`docs/guards.md` | 配置项、功能表与门禁登记 |
