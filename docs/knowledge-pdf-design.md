# 知识库支持 PDF —— 设计方案（v2，参考《PDF RAG 最佳实践》）

- 状态：**P0–P3 已实现**：P0（M1–M3）通过浏览器端到端验收（交付记录第六十五节）；P1（Docling/MinerU 适配器 + OCR 兜底、reranker、Contextual Retrieval、黄金集评测）与 P2/P3（原页图片、视觉检索接入 + RRF 融合）默认关闭/需外部服务，见第十一节（交付记录第六十六节；全量 125 文件 / 1707 用例通过）
- 分支：`feat/knowledge-pdf`（自 `main` `e7f4582` 切出）
- 日期：2026-12-22
- 参考：
  - 用户给的分享：<https://share.mcode.cn/share/WfxKvV3CLEa9Lj4x_8QomA?site=agent>（标题《PDF RAG最佳实践》，已取到正文并吸收进本稿）
  - 仓库现状调研（见第二节，逐条给代码位置）

### 决策记录（2026-12-22 用户确认）

| 编号 | 待决项 | 结论 | 对设计的影响 |
|---|---|---|---|
| Q1 | P0 只覆盖「干净原生 PDF」，复杂版面标低质量并提示，VLM 解析放 P1 | **接受** | 3.1 的 `local-text` 只做文本层基线；`parse_quality=low` 提示保留；增强解析进 M4 |
| Q2 | VLM 解析器选型：Docling 和 MinerU **一起接**可以吗 | **可以，双适配器都做** | 3.1 改为解析器注册表：`local-text`（P0 基线）、`docling`（默认增强解析器，MIT，CPU 可跑）、`mineru`（可选高精度，1.2B VLM，AGPL-3.0 需合规确认，建议有 GPU 或独立解析主机再启用） |
| Q3 | Infinity 表结构变更要重建 + 回灌，是否有可接受窗口 | **接受** | 3.5 重建回灌按发布窗口执行，失败 fail-closed 回退 BM25 不变 |
| Q4 | TEI 除 BGE-M3 外还有什么可选 | **见新增 3.8 节** | 无 GPU（本机 4 vCPU / 31GB）下推荐先用黄金集对比 `Qwen3-Embedding-0.6B` 与 `BGE-M3`；reranker 先试 TEI 官方支持的 `gte-multilingual-reranker-base` / `bge-reranker-v2-m3`，CPU 实测延迟后再开 |
| Q5 | 首个落地场景 | **制度 / 合同文本为主** | 优先级放在结构清洗（页眉页脚/目录）、条款/表格不切断、父子块 + 章节前缀；视觉检索（ColPali 系）维持 P2 不做（见第十节附录） |

---

## 〇、参考分析要点 → 本平台的取舍

分享的核心结论：**2026 年做 PDF RAG，收益的 80% 来自「解析成结构 + 结构化分块 + 混合召回/重排」，而不是换更贵的向量模型或上 Agentic RAG**。默认组合是
`VLM 文档解析 → Markdown/JSON 结构 → 父子分块 + 上下文前缀 → 向量 + BM25 混合召回 → 重排 → 带页码引用生成`，视觉检索（ColPali 系）作为第二条路径。

把它折到本平台（TypeScript/Node + Infinity + TEI + 已有自研知识库/审批/权限链路）的具体取舍：

| 参考要点 | 本平台怎么做 | 放在哪期 |
|---|---|---|
| 先对 PDF 分流：原生文本层 / 扫描件 / 复杂版面 / 小知识库 | 上传即做文本层探测与质量自检（可抽字符数、空页率、乱序信号）；扫描件无文本层直接拒收并提示需 VLM/OCR；复杂版面提示建议增强解析器；<20 万 tokens 的极小库给出「可直塞上下文」提示（不做自动改写） | P0（检测与提示） / P1（增强解析） |
| 传统文本抽取（PyMuPDF 等）只适合**干净的原生文本 PDF**；`pypdf` 直抽会错行（最高频坑） | P0 的纯 JS 解析器**不是终局**：只承担「干净文本层 PDF」基线，解析产物统一成**结构化元素列表 + Markdown**；判定为复杂版面（多栏/表格/低质量）时标记 `parse_quality=low` 并引导管理员改用外部 VLM 解析器 | P0 基线 + 质量标记；P1 外部 VLM 适配 |
| VLM 解析器（MinerU 2.5 / PaddleOCR-VL / Docling / 商用 API）输出结构 | 解析器做成**可插拔服务接口** `POST /parse`（输入 PDF，输出统一 JSON：元素类型/标题层级/表格 HTML/bbox/页码）；Node 侧只做适配调用与归一化，不在网关进程内嵌 GPU 模型。选型建议：**PaddleOCR-VL（Apache-2.0，中文稳）或 Docling（MIT）优先，MinerU（AGPL-3.0）先过许可证评估** | P1 适配器（含 PaddleOCR-VL / MinerU / Docling 任一） |
| 结构化清洗：页眉页脚/目录/水印、跨页表格合并、跨页段落拼接 | 归一化层做规则清洗（重复页眉页脚识别、页码行剔除、相邻页段落/表格续接），并保留原始页码与 bbox | P1（P0 先保留页码，清洗做最基础的去空行/去页眉页脚） |
| 结构感知分块 + 父子块（子 200–500 tokens 检索、父 1000–2000 tokens 喂 LLM）+ 每块前置章节路径与页码 | 分块器改成**结构感知**：不跨章节、不切断条款、表格整表一块（重复表头）；**父子两级**：child 检索、parent 返回；每块前置 `文档标题 > 一级标题 > 二级标题` 前缀 + `[第 N 页]` | P0 核心（父子块 + 前缀 + 页码，先按标题/段落/表格结构切；VLM 的标题层级 P1 接入后自动更好） |
| Contextual Retrieval（便宜 LLM 生成 50–100 tokens 块背景说明，失败率 5.7%→1.9% 含 rerank） | 作为 **P1 可选开关** `KNOWLEDGE_CONTEXTUAL_CHUNKS`：用平台已有虚拟模型给块生成背景说明，拼在块前再做 embedding/BM25；记录每块 `context_summary` 便于重算与审计 | P1（默认关，按评测收益开） |
| Hybrid + rerank 是基础配置；BM25 必须有；召 50–150 → rerank → 取 5–10 父块 | 已有 Infinity（dense + fulltext + RRF）与本地 BM25 降级，**保留**；新增 **reranker**（TEI 支持 rerank 模型，如 `bge-reranker-v2-m3`；不可用时降级 RRF）；结果从「块」聚合为「父块 top 5–10」 | P0 检索改块级 + 父块返回；P1 接入 reranker（可先上 bge-reranker-v2-m3 567M） |
| 向量模型推荐 BGE-M3 / Qwen3-Embedding（中文友好） | 现状 TEI 是 `multilingual-e5-small`（384 维），可继续用；升级到 **BGE-M3**（dense+sparse、中文好）列为可选项（要重建 Infinity 表 + 回灌，见风险） | P1 选配（评测驱动） |
| 元数据过滤（版本号、生效日期、部门/权限）和向量一样重要 | 部门/密级过滤**保持现有单一来源口径**（`platform-core/knowledge.ts`）；新增文档级元数据 `doc_version`、`effective_date`（PDF 属性/表单可选填），检索支持按生效日期/版本过滤 | P0 预留字段；P1 过滤与界面 |
| 生成时强制 `[文件名, p.12]` 引用；资料不足说不知道 | 检索证据 `snippet` 带页码；`knowledge.search` 返回父块与 `page`；系统提示约定引用格式；前端检索验证显示「第 N 页」；证据链仍按 `doc_id` 复核 | P0（页码进返回与前端） |
| 视觉检索（ColQwen3 / ColPali）只适合图表/页面型 PDF，存储成本高 | **本期不做**；在文档里留作 P2 方向（财报/研报类知识库再评估） | P2 |
| 评测：100–300 条黄金集；检索看 recall@k/nDCG@10、生成看 faithfulness/引用准确率；解析器选型用 30–50 页样本实测，不只看榜单；固定解析器版本 | 新增小型黄金集回归测试（fixtures 问题→期望文档/页）；`parse_version` 入库；解析器选型评测脚本 `scripts/eval-knowledge-pdf.mjs`（可选，非 CI）；上线后按需扩充黄金集 | P1 评测骨架；P0 先固定版本号 |
| 常见坑：pypdf 直抽、1000 字一刀切切断条款/表格、丢表头、页眉页脚/目录进索引、只有向量无 BM25/无 rerank、扫描件走文本路径、多版本混索引、只测生成不测召回 | 每一条在第七节给出**对应设计与门禁** | 贯穿 |

---

## 一、目标与非目标

### 目标（P0，本期要做的）

1. 控制台「知识库」支持**上传 PDF**：填标题 / 归属部门 / 密级，走现有审批链路（平台管理员发起 → 另一位审批人通过 → 入库）。
2. 解析管线：**结构化解析接口 + 内置文本层解析器基线**（干净原生 PDF），输出统一结构（Markdown + 元素列表：标题/段落/表格/页码/bbox）；**上传时做质量分流**：扫描件（无文本层）与损坏/加密/超限直接拒绝并给明确错误码；复杂版面标 `parse_quality=low` 提示。
3. 分块：**结构感知 + 父子块 + 上下文前缀（章节路径） + 页码**；表格整表一块；不跨章节/条款。
4. 索引与检索：Infinity 由「整篇一行」改为**子块一行**；`knowledge.search` 返回**父块上下文** + `page` + `chunkId/parentId`；本地 BM25 降级同步改块级；部门/密级/租户过滤口径不变。
5. 来源与留档：原 PDF 存对象存储；文档详情展示来源元信息与按页预览；删除时清理对象存储 + 分块 + 索引。
6. 解析器版本 `parse_version` 入库；新增依赖与配置项、迁移 `0009_knowledge_pdf`、测试与浏览器验收脚本。

### 非目标（明确不做，避免范围蔓延）

- P0 不接入 VLM/OCR 解析服务（扫描件直接拒收并提示「需 OCR / VLM 解析器」）；**P1 做可插拔外部解析适配器**（候选：PaddleOCR-VL / Docling / MinerU 之一），不做模型微调，不把 GPU 模型塞进网关进程。
- 不做 ColPali 视觉检索、不做 GraphRAG/RAPTOR、不做 multi-query/HyDE（参考分析也把它们列为非默认）。
- 不做 Contextual Retrieval（P1 可选开关）；不做 reranker 的强制依赖（P1 接入，失败降级 RRF）。
- 不做 PDF 表格/公式的完整结构化（OTSL/LaTeX）——P0 表格保留整表文本与表头；VLM 适配器接入后自然提升。
- 不改 MCP `knowledge.upsert_document`（纯文本文档）语义；不改资料空间 Library 的存储与 UI（后续可复用解析器）。
- 不做 PDF 文档版本替换/多版本并存（删除后重传；`doc_version/effective_date` 只预留字段）。

---

## 二、现状摸底（代码证据）

| 环节 | 现状 | 证据 |
|---|---|---|
| 数据表 | `knowledge_docs(id, tenant_id, dept_id, title, content, sensitivity, owner_id, updated_at)`，无来源/文件/页码/分块字段 | `packages/platform-core/src/store/metadata.ts:673`、`packages/platform-core/src/store/pg.ts:209` |
| 控制台写入 | `POST /v1/knowledge/docs`：`title` + 纯文本 `content` → `requestWrite` 生成审批单（args 内嵌整篇正文） | `packages/gateway/src/routes/knowledge.ts:345` |
| 审批回放 | 审批通过后 `executeApprovedKnowledgeWrite` 用**申请人身份范围**调 MCP 工具 | `packages/gateway/src/routes/knowledge.ts:106`、`packages/gateway/src/routes/admin.ts:1229` |
| 入库 + 索引 | mcp-hub 写主库后同步 Infinity：**整篇文档一行**（`doc_id` 唯一 + 整篇 content 一条向量） | `packages/mcp-hub/src/servers/knowledge.ts:429`、`packages/mcp-hub/src/retrieval/infinity.ts:145` |
| 检索 | Infinity 混合检索（dense + fulltext + RRF）优先，异常降级本地 BM25（整篇打分）；可见性口径单一来源 | `packages/mcp-hub/src/servers/knowledge.ts:179`、`packages/platform-core/src/knowledge.ts` |
| Infinity 表维护 | 表已存在不会自动加列（`ignore_if_exists` 实测不纠正），靠 `recreateTable` + `onRebuild` 全量回灌 | `packages/mcp-hub/src/retrieval/infinity.ts:150`、`packages/mcp-hub/src/main.ts:197` |
| 嵌入 | TEI（本地重型栈 `multilingual-e5-small` 384 维；compose 默认示例 `BAAI/bge-m3`） | `deploy/compose/.env:185`、`packages/platform-core/src/config.ts:256` |
| 控制台 | `KnowledgePage`：检索验证、列表、新增文档（标题/部门/密级/正文 textarea）、详情、删除审批 | `apps/webui/src/pages/KnowledgePage.tsx` |
| 对象存储 | 网关持有 `ctx.objects`；资料空间已用 `express.raw({type:'application/octet-stream'})` + `objects.put('library/<tenant>/<uuid>')` + 配额/审计 | `packages/gateway/src/context.ts:42`、`packages/gateway/src/routes/library.ts:174,356` |
| 依赖 | 各 workspace 无任何 PDF 解析库 | 各 `packages/*/package.json` |
| 评测 | 无知识库检索黄金集（只有证据链与通用测试） | `docs/gating-contract.md` |

**结论**：缺 ①二进制上传与原文留档；②结构化解析与质量分流；③结构感知父子分块（不是固定 1000 字一刀切）；④块级索引与父块返回；⑤reranker（P1）；⑥审批载荷不能内嵌长文（需 staging）。

---

## 三、总体方案

```
控制台「上传 PDF」
  │ POST /v1/knowledge/pdf（octet-stream + query 元信息）
  ▼
网关 knowledge 路由
  ├─ 权限/身份/限额/magic 校验
  ├─ 原文件 → ctx.objects.put('knowledge/<tenant>/<docId>/<uuid>.pdf')
  ├─ 解析：PdfParser 接口（P0 = 内置文本层解析器）
  │    └─ 输出 ParsedDocument { markdown, pages[], elements[]（标题/段落/表格+bbox+page）}
  │    └─ 质量自检与分流：无文本层/加密/损坏/超限 → 4xx 明确错误码
  ├─ 分块：结构感知 + 父子块 + 上下文前缀（章节路径 + 页码）
  ├─ 解析结果写 staging 表（不含原文二进制）
  └─ requestWrite('knowledge.upsert_pdf_document', { stagingId, 元数据… })
  ▼
审批人通过（args 只有元数据，不含正文）
  ▼
executeApprovedKnowledgeWrite → knowledge.upsert_pdf_document（mcp-hub）
  ├─ 读 staging → upsert knowledge_docs（content=全文 Markdown，来源元信息）
  ├─ 写 knowledge_chunks（parent 行 + child 行；section_path/page/bbox/context）
  ├─ 同步 Infinity：每个 **child** 一行（chunk_id/doc_id/page_no/section_path/…）
  └─ 删除 staging（原文对象保留）
  ▼
knowledge.search
  ├─ Infinity 混合（dense+fulltext+RRF）→ 可选 rerank（P1）→ 命中 child
  ├─ 按 parent 聚合：返回父块上下文 + 页码 + [文件名, p.N] 引用提示
  └─ Infinity 不可用 → 本地 BM25 对 child 打分（同样返回父块）
```

### 3.1 解析层：接口、基线与 VLM 增强路径

**统一解析器接口（P0 就定下来，避免 P1 返工）**

```ts
export interface ParsedElement {
  type: 'heading' | 'paragraph' | 'table' | 'caption' | 'list' | 'other';
  page: number;                 // 1 起
  text: string;                 // 文本（表格为管道/HTML 文本，保留表头行）
  level?: number;               // heading 级别
  bbox?: [number, number, number, number]; // 可选，VLM/版式解析给
}
export interface ParsedDocument {
  parser: string;               // 解析器名，如 "local-text" | "paddleocr-vl"
  parserVersion: string;        // 写入 parse_version
  pageCount: number;
  markdown: string;             // 归一化后的全文（带 # 标题与表格）
  elements: ParsedElement[];
  warnings: string[];           // 如 low_text_layer / multi_column_suspect / table_flattened
  quality: 'ok' | 'low';
}
export interface PdfParser {
  readonly name: string;
  readonly version: string;
  available(): boolean;
  parse(pdf: Buffer, options: { maxPages: number; timeoutMs: number }): Promise<ParsedDocument>;
}
```

- **P0 内置基线 `local-text`**：用 `unpdf`（pdfjs 的无服务端依赖封装，**按页**返回文本，Node 22 兼容，MIT）。定位明确：**只服务「干净的原生文本 PDF」**（参考分析：传统文本抽取只适合这类）。
  - 页文本 + 简单结构识别：按行长度/编号/中文小标题模式识别 heading（`一、`、`1.`、`（一）`、`第X章` 等，规则在 `parse.ts` 单测），其余按段落；表格暂以「含连续多列分隔/制表符的行组」标 table，整组一个块（P0 不重建表格结构，仅保留表头行）。
  - 质量自检（决定放行/提示/拒收）：
    - `no_text_layer`：全篇有效字符 < 50 或「非空页平均 < 10 字」→ 判定扫描件/纯图片，**拒绝上传**（`422 pdf_no_text_layer`，文案提示需要 OCR/VLM 解析器）；
    - `multi_column_suspect`：单页行长短交替剧烈、或同一行出现多个大间隔——标 warning（P0 不自动重排，提示 `parse_quality=low`，建议后续用增强解析器）；
    - `table_suspect`：连续行含多段空白分列 → 标 table 元素（整块保留，禁止按固定字符数切断——见 3.2）。
  - 错误分类：`not_pdf`（不以 `%PDF-` 开头）、`pdf_too_large`、`pdf_too_many_pages`、`pdf_encrypted`、`pdf_no_text_layer`、`pdf_too_long`、`pdf_parse_failed`。
- **P1 可插拔外部解析器（已确认：Docling + MinerU 都接）**——Node 只做 HTTP 调用与归一化，不把模型塞进网关进程：
  - 统一约定：每个外部解析器由独立服务提供 HTTP 接口，输出上述 `ParsedDocument` JSON（元素含 `type/level/page/text/bbox`）；超时、大小与页数限额由配置控制；解析器注册表按 `KNOWLEDGE_PDF_PARSER`（全局默认）或上传时 `parser` 参数选择；
  - **`docling`（默认增强解析器）**：对接 Docling 的 REST 服务（`docling-serve` 的 `/v1/convert/...` 产出 Markdown/JSON）；MIT 许可；**纯 CPU 可跑**（本机 4 vCPU / 31GB 内存可承载，速度较慢但可接受），版面/表格/多栏识别明显优于文本层直抽；
  - **`mineru`（可选高精度解析器）**：对接 MinerU 2.5（1.2B VLM，独立容器/服务；`/file_parse` 风格 API 或 CLI 包装为 HTTP）；**AGPL-3.0**，作为独立服务通过网络边界调用可降低传染性，但**上线前必须过许可证合规确认**；当前本机 **无 GPU**（4 vCPU），MinerU 在 CPU 上会非常慢（不适合在线同步解析），因此默认关闭，等有 GPU 或独立解析主机时再启用；
  - **回退与选择**：全局默认 `local-text`（P0）→ M4 起默认改为 `docling`（若服务可用），`mineru` 只在上传时显式选择或全局显式切到它；外部服务不可用 / 超时 → 回退 `local-text` 并在结果里带 `warnings: ['parser_fallback_local']`、`parse_quality='low'`，界面提示「已用基础解析，复杂版面可能需要增强解析」；
  - **不做「线上双跑」**：同一次上传只跑一个解析器（成本/时延考虑）；Docling 与 MinerU 的质量对比放到离线评测脚本（`eval-knowledge-pdf.mjs`，见第五节），按评测结果决定默认值与推荐值；
  - 外部解析产物的清洗（跨页段落/表格合并、页眉页脚/目录/水印去除）在归一化层实现，M4 落地；
  - `parse_version` 固定写入：`<parser>@<version>+chunker@<v>`，如 `docling@2.x+chunker@1` / `mineru@2.5+chunker@1`，便于「固定解析器版本 + 可重解析」。

### 3.2 分块：结构感知 + 父子块 + 上下文前缀

> 参考分析的两个高频坑：**固定 1000 字符一刀切**切断条款/表格；**表格丢表头**。设计逐条规避。

- **结构感知切分**（`chunk.ts` 纯函数，可单测）：
  1. 以 `elements` 的 heading 为章节边界，维护 `section_path`（`文档标题 > 一级标题 > 二级标题`）；
  2. **不跨章节**、条款编号开头（`第X条`、`1.2` 等）的段落作为不可拆单元的起点；表格 `table` 元素**整表成块**（保留表头行；超过单块上限时按行组切并**每块重复表头**）；
  3. 段落按句/行聚合，目标 **child 块 300–500 tokens**（用近似 token = 字符数/1.6 做预算，`KNOWLEDGE_CHUNK_TARGET_TOKENS=400`，中文按 1 字≈1 token 的保守系数可配）；
  4. **父子两级**：先聚合出 parent 块（目标 1000–2000 tokens，不跨章节，最多跨 `KNOWLEDGE_PARENT_MAX_PAGES=3` 页），再把 parent 细分为 child 块；`parentId` 关联；
  5. **上下文前缀**：每个 child 存储时前置 `section_path + [第 N 页]`（如 `员工年假管理制度 > 三、年假天数 > 第 4 页`），embedding 与 BM25 都用「前缀 + 正文」；前缀不入展示片段（展示时剥掉）。
- 输出结构与落库：`knowledge_chunks` 同时存 parent（`level='parent'`，用于返回给 LLM）与 child（`level='child'`，用于检索索引），child 有 `parent_id`、`section_path`、`page_no`（块首所在页；跨页块记 `page_start/page_end`）、`chunk_type`（text/table）、`bbox`（P1 VLM 才有，JSON 文本可空）、`token_count`、`content_hash`。
- **Contextual Retrieval（P1，开关默认关）**：`KNOWLEDGE_CONTEXTUAL_CHUNKS=true` 时在入库流程里调平台虚拟模型为每个 child 生成 50–100 tokens 背景说明（例如「本段属于《员工年假管理制度》三、年假天数，说明司龄满 1 年的年假档位」），存 `context_summary` 并拼进 `search_text`；失败不阻塞入库（回退无上下文）。失败率收益参考分析：仅 contextual embedding 5.7%→3.7%，加 contextual BM25→2.9%，加 rerank→1.9%。
- 旧 `source_type='text'` 文档：视作单块、`section_path=标题`、无 parent（检索命中即返回全文片段），不改旧数据。

### 3.3 数据模型与迁移 `0009_knowledge_pdf`

沿用既有迁移架构：自包含（不 import 迁移目录外模块）、SQLite + PostgreSQL 两端脚本、`computeMigrationChecksum` 覆盖两端、`init()` 另有老库补列（与 0007/0008 同模式）。

**1）`knowledge_docs` 增列**（默认值保证老数据为 `text`）：

| 列 | 类型 | 说明 |
|---|---|---|
| `source_type` | TEXT NOT NULL DEFAULT `'text'` | `text` / `pdf` |
| `source_name` | TEXT | 原文件名（仅展示，**不进对象 key**） |
| `source_mime` | TEXT | `application/pdf` |
| `source_size` | INTEGER | 原始字节数 |
| `source_sha256` | TEXT | 原文件摘要 |
| `source_object_key` | TEXT | `knowledge/<tenant>/<docId>/<uuid>.pdf` |
| `page_count` | INTEGER | PDF 页数 |
| `parse_quality` | TEXT | `ok` / `low`（复杂版面或降级解析） |
| `parse_version` | TEXT | 解析器 + 分块器版本，如 `local-text@unpdf-1.2+chunker@1` |
| `chunk_count` | INTEGER NOT NULL DEFAULT 0 | child 块数 |
| `doc_version` | TEXT | **预留**：制度版本号（P1 过滤） |
| `effective_date` | TEXT | **预留**：生效日期（P1 过滤） |

**2）`knowledge_chunks`**（父子两级同表，检索只查 child）：

```sql
CREATE TABLE IF NOT EXISTS knowledge_chunks (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  level TEXT NOT NULL,              -- 'parent' | 'child'
  parent_id TEXT,                   -- child 指向 parent；parent 为 NULL
  chunk_index INTEGER NOT NULL,
  chunk_type TEXT NOT NULL DEFAULT 'text',
  section_path TEXT,
  page_no INTEGER,                  -- child：块首所在页（1 起）
  page_end INTEGER,                 -- 跨页块结束页
  bbox TEXT,                        -- JSON 数组或 NULL（VLM 解析器才有）
  context_summary TEXT,             -- P1 Contextual Retrieval
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  token_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_kchunks_doc ON knowledge_chunks(tenant_id, doc_id, level, chunk_index);
CREATE INDEX IF NOT EXISTS idx_kchunks_parent ON knowledge_chunks(tenant_id, parent_id);
```

**3）`knowledge_doc_staging`**（审批前暂存解析/分块结果，避免 `approval.args` 内嵌正文）：

```sql
CREATE TABLE IF NOT EXISTS knowledge_doc_staging (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  payload TEXT NOT NULL,            -- JSON：{ markdown, pageCount, pages?, chunks:[parent/child] }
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

- staging 生命周期：审批通过 → 写 docs/chunks/索引后删除；审批驳回 / 过期（默认 24h TTL）/ 过期执行 → 惰性清理（上传时顺带清理过期行，与 `mcp_assertion_jti` 风格一致），过期后执行失败关闭（不会写空文档）。
- 仓库接口（`MetadataStore` / `PgStore` 双端）：`upsertKnowledgeDocWithChunks`（事务写 doc + 删旧 chunks + 写新 chunks）、`listKnowledgeChunks(tenantId, docId, { level })`、`getKnowledgeChunksByParent`、`listKnowledgeChunksForTenant`（Infinity 回灌用）、`deleteKnowledgeDoc` 级联删 chunks、staging CRUD；`deleteKnowledgeDoc` 另需清理对象存储（网关侧编排，与现有删除回放一致）。

### 3.4 审批载荷与执行链路

- 现有 `requestWrite` 把 `args` 整段写进 `approvals.args` 并参与 `canonicalJson` 一致性校验 —— **不能**内嵌 PDF 全文/分块。
- 新增内部工具 `knowledge.upsert_pdf_document`（`meta` 同级：`requiresConfirmation: true`、`readOnly: false`、`dataScope: 'write'`），**只供审批回放使用**：对普通 Agent 调用拒绝（按调用上下文区分，见风险 7）。
- 审批 args 只带：`{ stagingId, id, title, deptId, sensitivity, sourceName, sourceSha256, pageCount, chunkCount, charCount, parseVersion }`；`executeApprovedKnowledgeWrite` 白名单加入该工具。
- 执行：读 staging → 校验 sha256 → 写 docs（`content`=markdown）+ chunks → 同步 Infinity（每个 child 一行）→ 删 staging。失败保留 staging 可重试；成功审计走现有 `knowledge.write.executed`，发起时新增 `knowledge.pdf.upload`。
- 权限沿用：上传仅 `WRITER_ROLES`（`admin` / `platform-admin`）+ 身份属性已确认；审批人 `APPROVER_ROLES` 且不得自审；执行时身份 = 申请人真实范围（现有 C2 口径不变）。

### 3.5 索引与检索（块级 + 父块返回 + 可降级）

**Infinity 行模型改为「child 块一行」**：在既有列基础上增加 `chunk_id`、`parent_id`、`chunk_index`、`section_path`、`page_no`、`chunk_type`（title 仍存文档标题）。`doc_id` 不再唯一，`upsert` 改为按 `doc_id` 删该文档全部行 → 批量插入所有 child；text 文档合成 1 行（`chunk_index=0`、`page_no=null`）兼容。
- 表结构变更走现有 `recreateTable` + `onRebuild` 全量回灌（扩展回灌为 docs+chunks；索引失败/回灌不完整则 Infinity 标不可用、检索回退 BM25，fail-closed 口径不变）。
- 查询返回 child 命中 → 按 `parent_id` 取父块；`knowledge.search` 聚合规则：召回 topK×N 个 child（默认 `KNOWLEDGE_RECALL_CANDIDATES=30`），按文档去重、每文档最多返回 `KNOWLEDGE_MAX_CHUNKS_PER_DOC=3` 个父块，总量受 `topK` 约束。
- **返回结构（向后兼容）**：保留 `docId/docTitle/snippet/sensitivity` 等，新增 `page`（child 页）、`pageEnd`、`sectionPath`、`chunkId`、`parentId`、`context`（父块正文，供生成用）；`renderHits` 文本带 `[文件名, p.N]` 标注。
- **Reranker（P1，可开关）**：`KNOWLEDGE_RERANK_ENABLED`（默认关，待评测）。**TEI 官方支持的 rerank 模型**是 XLM-RoBERTa / GTE / ModernBERT 分类头：`Alibaba-NLP/gte-multilingual-reranker-base`（305M，Apache-2.0，CPU 相对轻，推荐先试）、`BAAI/bge-reranker-v2-m3`（568M，MIT，质量更好但 CPU 更慢）、`BAAI/bge-reranker-base/large`、`Alibaba-NLP/gte-reranker-modernbert-base`。`Qwen3-Reranker-0.6B/4B`（Apache-2.0）**不在 TEI 官方支持列表中**（decoder 架构），需 vLLM/自建服务，本期不做；`jina-reranker-v3` 是 CC-BY-NC，商用不选。接入走 TEI 的 `/rerank` 端点（TEI 一个实例只服务一个模型，需独立容器/端口，不挤占 embedding 实例）；链路：`recall 30–50 → rerank → 取 top 5–10 父块`；**本机无 GPU（4 vCPU）**，rerank 只跑少量候选并实测延迟后决定开启；不可用时降级为 RRF 排序。
- **本地 BM25 降级**：按 child 打分（text 文档整篇单块），同样返回父块；**必须保留**（参考分析：BM25 必须有，编号/金额/法条靠它兜底）。
- **元数据过滤**：租户/部门/密级过滤口径不变（`knowledgeDocScope` 单一来源）；`doc_version`/`effective_date` 过滤 P1 加在存储层查询与 Infinity filter 上。
- 证据链：`evidence_records` 仍只存 metadata + snippet（不存全文），引用复核仍按 `doc_id` 走 `canViewKnowledgeDoc`；页码体现在 snippet/renders 中（P1 可加列）。

### 3.6 接口契约

**新增 `POST /v1/knowledge/pdf`**（网关；沿用 library 的 raw body 风格，避免引入 multipart 依赖）

- 请求：`Content-Type: application/octet-stream`，body = PDF 字节；元信息走 query（与 `/v1/library/files` 一致）：`name`（原文件名）、`title`（缺省取文件名去扩展名）、`deptId`（缺省取身份主部门）、`sensitivity`（`public`/`internal`/`confidential`，默认 `internal`）
- 成功 `202`：`{ data: { approvalId, stagingId, docId, pageCount, chunkCount, charCount, parseQuality, warnings } }`
- 错误码：
  - `400`：`bad_request`
  - `401/403`：未登录 / 非管理员 / 身份属性未确认
  - `413`：`pdf_too_large`
  - `422`：`not_pdf`、`pdf_encrypted`、`pdf_no_text_layer`、`pdf_too_many_pages`、`pdf_too_long`、`pdf_parse_failed`
- 限额与开关（`packages/platform-core/src/config.ts` 的 knowledge 段，`.env.example` 登记）：`KNOWLEDGE_MAX_PDF_BYTES`（默认 20MB）、`KNOWLEDGE_MAX_PDF_PAGES`（默认 200）、`KNOWLEDGE_MAX_PDF_CHARS`（默认 2,000,000）、`KNOWLEDGE_MAX_CHUNKS`（5000）、`KNOWLEDGE_CHUNK_TARGET_TOKENS`（400）、`KNOWLEDGE_PARENT_TARGET_TOKENS`（1500）、`KNOWLEDGE_STAGING_TTL_HOURS`（24）、`KNOWLEDGE_PDF_ENABLED`（默认开）、`KNOWLEDGE_OFFICE_ENABLED`（默认开，Word / Excel / PPT 上传解析开关）、`KNOWLEDGE_PARSE_CONCURRENCY`（2，PDF/Office 同时解析上限）、`KNOWLEDGE_PARSE_QUEUE_LIMIT`（8，解析排队上限）、`KNOWLEDGE_PARSE_QUEUE_TIMEOUT_MS`（15000，排队超时）、`KNOWLEDGE_PDF_PARSER`（P0 `local`；M4 起 `docling`，可显式 `mineru`）、`KNOWLEDGE_PDF_DOCLING_URL`、`KNOWLEDGE_PDF_MINERU_URL`、`KNOWLEDGE_PDF_PARSER_TIMEOUT_MS`、`KNOWLEDGE_CONTEXTUAL_CHUNKS`（P1 默认关）、`KNOWLEDGE_RERANK_ENABLED`（P1 默认关）、`KNOWLEDGE_RERANK_URL`（TEI 独立实例）；上传接口可选 query `parser=docling|mineru|local`（不填用全局默认）。

**扩展 `GET /v1/knowledge/docs/:id`**

- 增加 `source: { type, name, mime, size, sha256, pageCount, chunkCount, parseVersion, parseQuality }`；`content` 仍是抽取全文；新增可选 `?chunks=1` 返回父块列表（含 `sectionPath/pageNo/pageEnd`），默认不带避免大响应。

**内核（mcp-hub）**

- 新增 `knowledge.upsert_pdf_document`（审批回放专用）；
- `knowledge.upsert_document` 不变（text）；
- `knowledge.search` 返回结构向后兼容扩展（3.5）；
- `knowledge.list_documents` 增 `sourceType`/`pageCount`。

### 3.8 嵌入与重排模型选项（TEI 口径，回答 Q4）

前提：当前部署 TEI 是 `ghcr.io/huggingface/text-embeddings-inference:cpu-1.8`，加载 `intfloat/multilingual-e5-small`（384 维）；本机 **4 vCPU / 31GB / 无 GPU**；TEI 一个实例只服务一个模型（多模型要起多个容器），支持 `/embed` 与 `/rerank`。以下为 TEI 官方支持列表中与本平台相关的选项：

**Embedding 候选（TEI `/embed`）**

| 模型 | 规模 / 维数 | 许可 | 中文与特点 | 本机 CPU 可行性 | 结论 |
|---|---|---|---|---|---|
| `intfloat/multilingual-e5-small`（现状） | 118M / 384 | MIT | 多语言基础，最轻；中文语义一般 | 最快 | **P0 保持不动**（基线） |
| `BAAI/bge-m3` | 568M / 1024 | MIT | 多语言强（dense+sparse+ColBERT 一体，TEI 只用 dense）；中文稳 | 可跑，查询延迟明显高于 e5-small | **M2 候选 #1**（成熟、社区验证多） |
| `Qwen/Qwen3-Embedding-0.6B` | 0.6B / 1024 | Apache-2.0 | 新一代 MTEB 排名靠前（TEI 列表 rank 4），指令感知，中文强 | 可跑（CPU 与 568M 模型相近或稍慢） | **M2 候选 #2**（新、强、许可证友好） |
| `intfloat/multilingual-e5-large-instruct` | 560M / 1024 | MIT | e5 家族升级，带指令模板 | 可跑 | e5 路线的升级备选 |
| `google/embeddinggemma-300m` | 308M / 768 | Gemma 许可（gated） | 多语言、Matryoshka 可裁剪维度 | 可跑 | 许可证与访问门槛，暂不选 |
| `Snowflake/snowflake-arctic-embed-l-v2.0` | 568M / 1024 | Apache-2.0 | 多语言，Matryoshka 可裁剪 | 可跑 | 备选 |
| `Qwen/Qwen3-Embedding-4B` / `8B`、`gte-Qwen2-7B-instruct` | 4B–8B | Apache/MIT | 质量最高档 | **CPU 不可接受**（需 GPU） | 本期不做 |

**Reranker 候选（TEI `/rerank`）**

| 模型 | 规模 | 许可 | TEI 支持 | 本机 CPU 可行性 | 结论 |
|---|---|---|---|---|---|
| `Alibaba-NLP/gte-multilingual-reranker-base` | 305M | Apache-2.0 | 官方示例列出 | 可跑、相对轻 | **P1 先试**（省资源） |
| `BAAI/bge-reranker-v2-m3` | 568M | MIT | XLM-R 分类头，可加载 | 可跑但较慢 | **P1 质量优先候选** |
| `BAAI/bge-reranker-base` / `large` | 278M/560M | MIT | 官方示例列出 | 可跑 | 旧一代，优先级低 |
| `Alibaba-NLP/gte-reranker-modernbert-base` | 小 | Apache-2.0 | 官方示例列出 | 快 | 备选 |
| `Qwen3-Reranker-0.6B/4B` | 0.6B/4B | Apache-2.0 | **不在 TEI 官方支持列表**（decoder） | 需 vLLM/额外服务 | 本期不做 |
| `jina-reranker-v3` | — | CC-BY-NC | — | — | 非商用许可，**不选** |

**推荐决策**

- P0 不改嵌入模型（保持 e5-small，384 维，零重建）；检索改造（块级 + 父块 + 页码）先用 e5-small 跑通。
- M2 用黄金集（第五节）对比 `e5-small` / `BGE-M3` / `Qwen3-Embedding-0.6B` 的 recall@k、nDCG@10 与延迟，胜出者上线（换模型需重建 Infinity 表 + 全量回灌，用户已接受窗口）。
- Reranker 在 M2 之后按评测加：先 `gte-multilingual-reranker-base`（CPU 轻）跑 20–30 候选，实测 P95 延迟可接受再开启；有 GPU 后再评估 `bge-reranker-v2-m3` 或更大模型。
- 任一模型切换都必须更新 `.env.example`、`TEI_MODEL`/`TEI_EMBED_DIMENSIONS` 与重灌脚本，并记录 `embedding_model`（实施时定落点：配置快照或索引元信息）。

### 3.7 控制台（`apps/webui/src/pages/KnowledgePage.tsx`）

- 顶栏加次按钮「**上传 PDF**」（共享 `btn` 样式，不新造 CSS 类）：隐藏 `<input type="file" accept="application/pdf">` → 上传对话框（显示文件名/大小；标题自动带出文件名可改；部门下拉；密级；「上传并提交审批」）。前端只做大小与非 `.pdf` 的基础拦截，解析错误按后端错误码映射中文提示（如 `pdf_no_text_layer` →「未检测到文本层，可能是扫描件，当前需要 OCR 解析能力」）。
- `parseQuality=low` 的文档在详情显示黄色提示，说明「复杂版面解析质量一般，建议换增强解析器（P1）」。
- 列表：来源徽标 `PDF · N 页`（现有 `Badge`）；筛选/分页不变。
- 详情：新增「来源」区（共享 `DetailGrid`：文件名/大小/页数/字符数/SHA-256 前 12 位/解析版本/解析质量）；正文按页折叠预览（`<details>` + 页码标题）。
- 检索验证结果：显示 `[文件名, p.N]` / 章节路径。
- 删除：沿用删除审批，弹窗文案补「PDF 附件与分块索引会一并清理」。
- 触控与字号：新增按钮/徽标满足 ≥24px 与 ≥12px，复用现有令牌类；`verify-console-layout-baseline.mjs` 几何基线不退化。

---

## 四、安全、限额与运维

- **权限**：上传仅 `admin`/`platform-admin`（与 `POST /v1/knowledge/docs` 同 `assertWriter`）；双人审批、不得自审；受限身份禁止上传；检索口径单一来源不变。
- **内容校验**：只信 `%PDF-` magic；拒绝加密/损坏/无文本层/超限；错误不外泄栈与绝对路径。
- **对象存储 key**：`knowledge/<tenant>/<docId>/<uuid>.pdf`，不含用户文件名（仅展示）；删除文档一并 `objects.delete`（幂等）。
- **资源上限**：见 3.6；P0 请求内同步解析（单请求 ≤20MB/≤200 页，超限拒绝）；若产品要求支持 100MB/上千页，改受控后台任务 + 进度轮询（M4）。
- **staging 清理**：TTL 24h 惰性清理；过期后执行失败关闭。
- **审计**：`knowledge.pdf.upload`（发起）+ 复用 `knowledge.write.executed/failed`（结果）；审计不落正文。
- **解析器版本**：`parse_version` 入库；更换解析器/分块器版本可触发重解析（P1 管理入口）。

---

## 五、评测与验收计划

> 参考分析：**必须有黄金集，不能只测生成不测召回**；解析器选型用自有样本实测，不只看榜单。

| 层次 | 内容 | 落点 |
|---|---|---|
| 解析与分块单测 | fixtures（小文本 PDF、加密 PDF、纯图 PDF、损坏、双栏样例）→ 错误分类、元素/标题识别、父子块不跨章节、表格整表、表头重复、前缀、页码、hash 稳定 | `tests/knowledge-pdf.test.ts` + `tests/fixtures/knowledge/*.pdf`（<50KB） |
| 存储契约 | 迁移 0009 双端幂等；老库补列；chunks 事务写/父子查询/级联删；staging CRUD/TTL；SQLite + 真实 PG | `tests/knowledge-pdf.test.ts`、`tests/knowledge-pdf-store-pg.test.ts` |
| 网关接口 | 上传解析→审批 args 不含正文；审批通过写 docs/chunks + 调 Infinity + 删 staging；对象写入/删除；非管理员 403；各 4xx 错误码 | `tests/knowledge-pdf-api.test.ts` |
| 检索与证据 | child 命中→父块聚合、页码、`section_path`、每文档块数上限；部门/密级过滤不变；BM25 降级；旧 text 文档回归；`renderHits` 引用格式 | `tests/knowledge-pdf.test.ts`、`tests/knowledge.test.ts` |
| 黄金集回归 | 小型黄金集（12–20 条：问题 → 期望文档/页）：断言 recall@k 与页码命中；`scripts/eval-knowledge-pdf.mjs`（本地/人工扩充） | `tests/knowledge-pdf-eval.test.ts` + `tests/fixtures/knowledge/golden.sample.json`（另有 `golden.local.json` / `golden.offline.json`） |
| 前端 / 门禁 | 错误码→中文文案映射；徽标/详情/检索结果；`ui-tokens` / `console-layout` 不退化 | `tests/knowledge-pdf.test.ts`、`tests/ui-tokens.test.ts`、`tests/console-layout.test.ts` |
| 浏览器验收（默认 `verify` CI 不跑；可选 `Browser E2E (可选)` 的 `full` 轻栈套件覆盖） | 上传 PDF / Word（.docx）→审批→列表 `PDF · N 页` / `Word · N 页`→详情按页预览与原文件下载→检索验证命中带页码→删除审批清理对象与索引 | `scripts/verify-console-knowledge-pdf.mjs`（登记 `docs/guards.md`；轻栈由 `scripts/ci-browser-stack.sh` 启动，无需真实模型） |
| 交付前 | `npm run build` + `npm run typecheck` + 全量 `npx vitest run`（真实 PG/Redis）+ CI；交付记录 | — |

> 反向验证：解析错误分类、父子块边界、审批载荷不含正文、检索权限过滤、黄金集页码命中 —— 新增判据都要「写坏→红→改回→绿」。

---

## 六、分期与工作量（估）

| 阶段 | 范围 | 预估 |
|---|---|---|
| **M1 解析/分块/落库** | 迁移 0009；`PdfParser` 接口 + `local-text`（unpdf）+ 质量分流；结构感知父子分块 + 上下文前缀；staging；上传接口；`knowledge.upsert_pdf_document` + 审批回放；对象留档/删除；单测 + 存储契约（不接外部 VLM） | 3–4 天 |
| **M2 检索改造** | Infinity child 行 schema + 重建回灌；父块聚合 + 页码/章节/`[文件名, p.N]`；BM25 块级降级；黄金集与评测脚本；P1 预留 rerank 开关（先不强制） | 2–3 天 |
| **M3 控制台与验收** | KnowledgePage 上传/徽标/详情按页预览/检索显示页码；样式门禁；浏览器验收脚本；README/门控登记 | 1–2 天 |
| **M4 生产增强（P1/P2，另排期）** | 外部解析器双适配：**Docling（默认增强，CPU 可跑，MIT）+ MinerU 2.5（可选高精度，AGPL 需合规确认，建议 GPU 主机）**；reranker 接入（TEI `gte-multilingual-reranker-base` / `bge-reranker-v2-m3`，CPU 实测后开）；Contextual Retrieval；表格局部的 Markdown/HTML 结构；`doc_version/effective_date` 过滤；embedding 升级评测（Qwen3-Embedding-0.6B / BGE-M3，见 3.8）；视觉检索仅 P2 评估 | 依选型另估（Docling 适配约 1–2 天；MinerU 适配 + 部署另算） |

M1–M3 合计约 **6–9 人日**（不含 M4 与 OCR 服务部署）。

---

## 七、常见坑 → 本设计的对策（对照参考分析）

| 参考分析的坑 | 本设计的对策 | 门禁 / 落点 |
|---|---|---|
| 用 `pypdf`/PyPDF2 直抽，双栏、表格错行 | P0 文本层解析器明确只服务干净原生 PDF；`multi_column_suspect`/`table_suspect` 进 `warnings` 与 `parse_quality=low`；P1 用 VLM 解析器换质量 | 单测双栏 fixture 标 `low`；详情页提示 |
| 固定 1000 字一刀切切断条款与表格 | 结构感知分块：不跨章节、条款起点不可拆、表格整表（超长按行组切并重复表头）；父子块由 `section_path` 组织 | 单测：超长表格/跨页条款不被切碎、每块有章节路径 |
| 表格转文本丢表头、数字错位 | table 元素整表保留表头行；超长表格每段重复表头；P1 VLM 产出保留表格结构 | 单测断言每块含表头 |
| 页眉/页脚/目录/版权行进索引 | P0 基础清洗：重复行（跨页出现 ≥2 次且含页码/标题样式）与孤立页码行剔除；P1 完整清洗（目录/水印） | 清洗单测 |
| 只做向量、不做 BM25、不做 rerank | Infinity 混合（dense+fulltext+RRF）保留；BM25 降级保留；rerank P1 可开关 | 检索测试覆盖混合与 BM25；rerank 开关测试 |
| 扫描件没有文本层却走文本路径 | `pdf_no_text_layer` 在上传阶段硬拒收并提示需 OCR/VLM；不产生审批单 | 单测 + 接口测试 |
| 同一文档多版本混在索引里、无版本过滤 | `doc_source_sha256` + `parse_version` 入库；`doc_version/effective_date` 字段预留；P0 删除后重传，不支持同 ID 多版并存 | 迁移字段 + 详情展示 |
| 只评测生成、不评测召回；只在榜单比解析器 | 黄金集回归（recall@k、页码命中）进 CI 测试；解析器选型用自有样本评测（`eval-knowledge-pdf.mjs`） | `tests/knowledge-pdf-eval.test.ts` |
| 基线未跑通就上 GraphRAG / 多 Agent / 视觉检索 | P0–P1 不做 GraphRAG/RAPTOR/ColPali；先跑通「解析→结构块→混合召回→引用」 | 非目标清单 |
| 小知识库（<20 万 tokens）不必上 RAG | 在实现说明与运维文档中提示该经验值（`<500 页` 可考虑长上下文），不作为自动化行为；工作流/对话侧仍走知识库 | README/运维说明 |

---

## 八、已确认事项与剩余风险

**已确认（2026-12-22，见「决策记录」）**：Q1 P0 文本层基线；Q2 Docling + MinerU 双适配（Docling 默认 / CPU 可行，MinerU 可选 + AGPL 合规确认 + 建议 GPU）；Q3 接受 Infinity 重建回灌窗口；Q5 制度/合同文本为主、视觉检索不做。

**剩余风险 / 待办（实施前或实施中拍板）**

1. **本机无 GPU（4 vCPU / 31GB）**：Docling CPU 可跑但解析百页级 PDF 可能需分钟级（在线同步解析的体验要告知或改为异步）；MinerU 1.2B VLM 在 CPU 上极慢，**默认关闭**，需明确是否有 GPU/独立解析主机；若长期无 GPU，MinerU 只能作为离线批处理选项。
2. **MinerU 的 AGPL-3.0 合规**：以独立服务/容器通过网络边界调用一般可降低传染风险，但需法务/合规确认再放入生产；Docling（MIT）无此问题。
3. **Embedding / reranker 选择**：见 3.8，用黄金集对比后再切换；切 embedding 需重建 Infinity 表 + 回灌（Q3 已接受窗口）；reranker 在 CPU 上的延迟需实测（先 20–30 候选，可关）。
4. **`knowledge.upsert_pdf_document` 的暴露面**：只应审批回放可用、Agent 不可直调；需定实现方式（内部 service 断言 / 工具元数据标记隐藏）。
5. **大文件 / 长 PDF**：P0 请求内同步解析（上限 20MB / 200 页）；若业务要求 100MB / 上千页，需改后台任务 + 进度轮询（M4）。
6. **审批双人制 + staging 生命周期**：审批可能跨天；TTL 与过期失败语义已在 3.3/3.4，需在界面提示。
7. **PDF 原文留存 vs 删除合规**：默认随文档删除；若要求留档，改软删/延长保留期待确认。
8. **P0 文本层解析的质量边界（已接受但需产品文案配合）**：双栏、表格、复杂排版在 `local-text` 下会标 `parse_quality=low`；在 Docling/MinerU 接入前，界面明确提示「复杂版面建议使用增强解析（即将支持）」。

---

## 九、改动文件预估（实施时）

| 位置 | 改动 |
|---|---|
| `packages/platform-core/src/store/migrations/0009_knowledge_pdf/` | 新增迁移（sqlite / postgres DDL + index.ts，自包含） |
| `packages/platform-core/src/store/migrations/index.ts` | 注册 0009 |
| `packages/platform-core/src/store/metadata.ts` / `pg.ts` | `KnowledgeDoc` 扩展、`knowledge_chunks`（父子）/ `knowledge_doc_staging`、事务写、级联删、回灌查询 |
| `packages/platform-core/src/config.ts` | PDF/分块/staging/解析器/rerank 等配置项 |
| `packages/gateway/src/knowledge/pdf.ts` | `PdfParser` 接口、`local-text` 解析器（unpdf）、元素/标题/表格识别、质量自检、错误分类 |
| `packages/gateway/src/knowledge/chunk.ts` | 结构感知父子分块 + 上下文前缀 + 清洗 |
| `packages/gateway/src/routes/knowledge.ts` | `POST /v1/knowledge/pdf`、详情扩展、审批新工具回放白名单、对象存储编排 |
| `packages/mcp-hub/src/servers/knowledge.ts` | `knowledge.upsert_pdf_document`、child 索引同步、父块聚合、页码/引用、BM25 块级、rerank 开关（P1） |
| `packages/mcp-hub/src/retrieval/infinity.ts` | child 行模型（chunk_id/parent_id/chunk_index/section_path/page_no/chunk_type）、重建回灌 |
| `packages/mcp-hub/src/main.ts` | 回灌按 docs + chunks 同步 |
| `apps/webui/src/pages/KnowledgePage.tsx` | 上传 PDF 入口 / 对话框 / 列表徽标 / 详情来源与按页预览 / 检索命中页码 / `parseQuality` 提示 |
| `scripts/verify-console-knowledge-pdf.mjs`、`scripts/eval-knowledge-pdf.mjs` | 浏览器验收（轻栈可选 `full` CI 套件）与黄金集评测（非 CI） |
| `tests/knowledge-pdf*.test.ts`、`tests/fixtures/knowledge/` | 单测、存储契约、接口、检索、黄金集回归与 fixtures |
| `.env.example`、`README.md`、`docs/gating-contract.md`、`docs/guards.md` | 配置项、功能表、门禁登记 |

---

## 十、附录：视觉检索与「看原件」的取舍（Q5 延展结论）

**结论：制度/合同为主的知识库，P0 不做视觉检索（ColPali/ColQwen 系），用更便宜的「原页/原件预览」覆盖验真需求。**

| 场景 | 文本解析 + 块级检索 | 视觉检索 | 本平台取舍 |
|---|---|---|---|
| 纯文字制度、合同条款 | 足够（Docling/unpdf 全文抽取） | 基本无增益 | 走文本链路 |
| 制度表格附件 / 扫描版合同 | 由 Docling/MinerU/OCR 转文本（P1 接入） | 解析失败时的兜底 | P1 走增强解析器 |
| 财报/研报图表、页面型 PDF | 图表数值抽不到 | **价值最大** | 场景出现后再评估（P3 立项） |
| 合同盖章、手写签名验真 | 拿不到图像信息 | 能做「以图搜页」，成本高 | **原 PDF 查看/按页预览（已实现）** |

**本期已实现的低成本「看原件」能力**（不引入 GPU / 多向量索引）：
- 详情页按 `sectionPath / 页码` 折叠预览解析父块（`?chunks=1`）；
- 详情页「查看原 PDF」按钮：`GET /v1/knowledge/docs/:id/pdf` 按与详情相同的可见性口径从对象存储流式返回原 PDF，前端以 blob 新开标签页由浏览器内置阅读器查看；
- 权限口径沿用 `isDocVisible`（密级优先、部门隔离），PDF 二进制不绕过鉴权。

**若未来要做视觉检索（P3 立项条件）**：
1. 硬件：需要 GPU 主机（ColQwen/ColPali 3B 级模型约 16GB+ 显存）；本机 4 vCPU/无 GPU 不可行；
2. 管线：PDF → 页图（150–200 DPI PNG，需渲染服务）→ 页图向量；
3. 索引：多向量 / MaxSim 索引（Qdrant multivector、Vespa 或改 Infinity），与 `knowledge_chunks` 双索引；
4. 分流策略：**只对** `parse_quality=low`、扫描件（无文本层）或用户标记「含图表/盖章页」的文档建页图索引，文本检索仍为主路径；
5. 权限与存储配额：页图继承文档的租户/部门/密级，计入对象存储配额，删除文档时一并清理；
6. 评测：黄金集必须包含「图表/扫描页」问题，证明增益覆盖 GPU 与存储成本后才上线。

---

## 十一、P1–P3 实施说明（2026-12-23）

按用户要求把 P1/P2/P3 也实现进代码库。**原则：全部做成可开关/可插拔，默认行为与 P0 完全一致；没有外部服务时自动降级，不拖垮主链路。**

### 11.1 P1：解析器适配器与 OCR 兜底（`packages/gateway/src/knowledge/parsers.ts`）

- 解析器注册表：`local`（P0 基线）、`docling`（`KNOWLEDGE_PDF_DOCLING_URL`）、`mineru`（`KNOWLEDGE_PDF_MINERU_URL`），单次上传可用 `?parser=docling|mineru|local` 覆盖默认（`KNOWLEDGE_PDF_PARSER`）。
- 外部解析器统一 HTTP 契约：`POST <baseUrl>/parse`（body=PDF 二进制，`Content-Type: application/pdf`）→ 返回 `ParsedDocument` JSON；`normalizeExternalDocument` 同时兼容 `{ elements }`、`{ markdown }`、`{ pages: string[] }`、`{ document: { md_content } }` 形态，部署时只需一层薄包装把 Docling Serve / MinerU 输出转成该结构（Docling 默认增强解析器、MinerU 可选高精度，许可证与 GPU 限制见第八节）。
- **回退**：显式选外部解析器但不可用/超时/报错 → 回退 `local-text`，结果加 `warnings: ['parser_fallback_local']` 且 `quality='low'`；
- **OCR 兜底**：`local-text` 报 `pdf_no_text_layer`（扫描件）时，若配置了 Docling/MinerU → 自动改走外部解析器，结果加 `warnings: ['ocr_via_external_parser']`；否则仍明确拒收。
- 未在本机部署真实 Docling/MinerU 服务（需 GPU/大模型，见第八节）：适配器用假 HTTP 服务做了契约与回退测试。

### 11.2 P1：Reranker（`packages/mcp-hub/src/retrieval/rerank.ts`）

- `KNOWLEDGE_RERANK_ENABLED=true` 且配置 `KNOWLEDGE_RERANK_URL`（TEI `/rerank` 端点，独立容器/端口）时启用；
- 检索链路：候选命中（Infinity 或 BM25）→ `rerank(query, texts)` → 按 rerank 分排序 → 按父块聚合并截断到 `topK`；rerank 失败自动回落原排序（记 warn），不影响检索可用性；
- 候选规模沿用 `topK × 4`（上限 60），CPU 环境可把 `topK` 调小或后续把候选数做成配置。

### 11.3 P1：Contextual Retrieval（`packages/gateway/src/knowledge/contextual.ts`）

- `KNOWLEDGE_CONTEXTUAL_CHUNKS=true` 时，上传入库前为每个 **child** 块生成 50–100 字背景说明（并发 4、最多 `KNOWLEDGE_CONTEXTUAL_MAX_CHUNKS=100` 块）；模型端点二选一：配了 `KNOWLEDGE_CONTEXTUAL_LLM_URL`+`_MODEL` 走外部 OpenAI 兼容 `/chat/completions`，否则**走平台虚拟模型（`LlmRouter`，默认 `fast-model`，自动复用已配置的 MiniMax 等厂商凭据，无需另配 key）**；推理模型需 `maxTokens=1024` 的预算（120 时正文被 thinking 占满）；涉密身份受 `deny-confidential-egress` 限制会自动跳过；
- 生成的 `context_summary` 落 `knowledge_chunks.context_summary`，并拼进 Infinity 向量化/searchText 与本地 BM25 的检索文本（`chunkSearchText` 第 5 参），不改 `content` 展示片段；单块失败/服务不可用只跳过，不阻塞入库。

### 11.4 P1：黄金集与评测（`tests/knowledge-pdf-eval.test.ts` + `scripts/eval-knowledge-pdf.mjs`）

- 单测内建 3 条黄金用例（文档 + 页码），走块级 BM25 路径断言「《文档》第 N 页」命中，作为换 embedding/reranker 前的回归基线；
- `scripts/eval-knowledge-pdf.mjs`（非 CI）读取黄金集 JSON（样例 `tests/fixtures/knowledge/golden.sample.json`），真实调用 `/v1/knowledge/search` 输出 Hit@K、Recall@K 与页码命中率；换 Qwen3-Embedding-0.6B / BGE-M3 或 reranker 时用同一份黄金集对比。

### 11.5 P2/P3：原页图片（`packages/gateway/src/knowledge/page-images.ts`）

- 上传时用 `unpdf.renderPageAsImage` + `@napi-rs/canvas` 把 PDF 前 `KNOWLEDGE_PAGE_IMAGE_MAX_PAGES`（默认 30）页渲染为 PNG，存对象存储 `knowledge/<tenant>/<docId>/page-<n>.png`，元数据落 `knowledge_page_images` 表（随文档级联删除，删除文档时同步清理对象）；
- `GET /v1/knowledge/docs/:id/pages/:page`（权限同详情）返回 PNG；详情接口返回 `pageImages: [{ pageNo, hasEmbedding }]`；控制台详情显示「第 N 页」原图按钮（blob 新开标签页）；
- 渲染失败只记 warn 并跳过页图，不影响 PDF 入库（`KNOWLEDGE_PAGE_IMAGES_ENABLED=false` 可整体关闭）。

### 11.6 P2/P3：视觉检索（`packages/mcp-hub/src/retrieval/visual.ts` + 检索融合）

- 外部多模态 embedding 服务契约：`POST <baseUrl>/embed { images?: base64[], texts?: string[] } → { embeddings: number[][] }`；
- 上传时**分流策略**：只有 `KNOWLEDGE_VISUAL_ENABLED=true` 且（`parsed.quality === 'low'` 或使用外部解析器 或 `KNOWLEDGE_VISUAL_ALL_PAGES=true`）才为页图生成向量（存 `knowledge_page_images.embedding` JSON），普通干净 PDF 只留页图预览不建向量；
- 检索时若启用且配置了 `KNOWLEDGE_VISUAL_URL`：查询文本向量化 → 对**当前用户可见文档**的页图算余弦相似度取 topK 页 → 以 `chunkType='page_image'` 命中返回（带 `pageNo` 与「按页图匹配：第 N 页」说明）；与文本命中用 RRF（k=60）融合，权限过滤沿用 `canViewKnowledgeDoc` 同一口径（跨密级/跨部门在视觉路径同样被挡）；
- **未在真实 GPU 模型上验证**：本机无 GPU（4 vCPU），ColQwen/ColPali 类多向量模型未部署；本实现按「外部服务返回单向量」接入并配假服务单测（渲染、入库、权限、融合）。若接 late-interaction 多向量模型，需要在视觉服务侧做 MaxSim 或用支持多向量的索引，属服务侧适配，检索侧契约不变。

### 11.7 新增配置项（均已登记 `.env.example`）

`KNOWLEDGE_PDF_DOCLING_URL`、`KNOWLEDGE_PDF_MINERU_URL`、`KNOWLEDGE_PDF_PARSER_TIMEOUT_MS`、`KNOWLEDGE_PAGE_IMAGES_ENABLED`、`KNOWLEDGE_PAGE_IMAGE_MAX_PAGES`、`KNOWLEDGE_PAGE_IMAGE_SCALE`、`KNOWLEDGE_RERANK_ENABLED`、`KNOWLEDGE_RERANK_URL`、`KNOWLEDGE_RERANK_TIMEOUT_MS`、`KNOWLEDGE_CONTEXTUAL_CHUNKS`、`KNOWLEDGE_CONTEXTUAL_LLM_URL`、`KNOWLEDGE_CONTEXTUAL_LLM_MODEL`、`KNOWLEDGE_CONTEXTUAL_LLM_API_KEY`、`KNOWLEDGE_CONTEXTUAL_TIMEOUT_MS`、`KNOWLEDGE_CONTEXTUAL_MAX_CHUNKS`、`KNOWLEDGE_VISUAL_ENABLED`、`KNOWLEDGE_VISUAL_URL`、`KNOWLEDGE_VISUAL_TIMEOUT_MS`、`KNOWLEDGE_VISUAL_ALL_PAGES`。

## 十二、收尾批次（2026-12-23）：异步 Contextual、驳回清理、解析增强

### 12.1 Contextual Retrieval 改为**审批通过后后台生成**

- 原来在上传请求里同步生成（2 块 ~26s），上传与审批都跟着等模型。现在拆成两步：
  1. 上传/审批立即返回（正文与分块先落库，无 `context_summary` 也能检索）；
  2. 审批通过、分块写库后，`executeApprovedKnowledgeWrite` 触发 `schedulePdfContextual(...)`
     （**不 await**）：读该文档 child 块 → 生成 `context_summary` → `updateKnowledgeChunkContexts`
     批量回写 → 调内部工具 `knowledge.reindex_pdf_document` 重建 Infinity 块级索引（带上下文重新向量化）。
- 本地 BM25 直接查库，回写后立刻生效；Infinity 索引刷新失败只记日志（不阻塞、不回滚已入库文档）。
- 后台完成日志带 `chunks` / `withContext` / `updated` / `reindexOk` / `latencyMs`（见第八节后续观测约定）。
- 内部工具 `knowledge.reindex_pdf_document`：`internalOnly: true`、`requiresConfirmation: false`
  （系统刷新，不是用户发起的新写操作），handler 强制 `session_id === 'console'`；与
  `knowledge.upsert_pdf_document` 共用 `syncChunksToInfinity()`（一处口径，避免两处漂移）。

### 12.2 审批驳回 / 过期 / 取消：立刻清理暂存

- 之前只靠 TTL 惰性清理（`deleteExpiredKnowledgeStaging`）。现在审批终态**不是 approved** 时
  （且不是工作流审批、工具是 `knowledge.upsert_pdf_document`）立刻 `cleanupRejectedKnowledgeStaging`：
  删除 `knowledge_doc_staging` 行、对象存储里的 PDF 原件、原页图片（对象 + `knowledge_page_images` 行）。
- 清理失败只记 warn，不推翻已经生效的审批结论。

### 12.3 解析增强：文档版本 / 生效日期、表格结构化、清洗、审计与延迟

- **文档版本 / 生效日期**：`POST /v1/knowledge/pdf` 新增查询参数 `docVersion`（≤64 字）与
  `effectiveDate`（`YYYY-MM-DD`，非法 400）；随审批 args 传回 `knowledge.upsert_pdf_document` 落库
  （`knowledge_docs.doc_version` / `effective_date`）；详情接口（含 `source` 视图）返回；
  `knowledge.search` 新增 `effectiveAfter` / `effectiveBefore` 过滤（**没填生效日期的文档在有区间过滤时不命中**），
  命中项带 `docVersion` / `effectiveDate`。
- **表格结构化**：按文字项坐标重排一页文本（`extractTextItems` + y 聚行 + x 间距；pdf.js 用「纯空白项 +
  超宽 width」表示列间距），列间插入两个空格 ⇒ `looksLikeTableRow` 能识别；`tableToMarkdown()` 把
  表格行转成 Markdown 表格（表头 + 分隔行、补齐列、转义竖线）；`splitTableByBudget` 对 Markdown 表格
  连同**表头两行**一起重复。
- **清洗增强**：页码行扩展支持 `Page 1 of 10`；水印（严格词表、独立成行且跨页重复）与目录
  （目录标题行 + 点线引导 + 页码条目）在「跨页重复行」判定之前清洗并计数；`ParsedDocument.removed`
  记录 `repeated / pageNumbers / watermark / toc`，便于观测清洗是否过度。
- **审计与延迟**：解析成功记 `knowledge.pdf.parse_completed`（parser / parserVersion / pageCount /
  chunkCount / charCount / quality / warnings / bytes / latencyMs），解析失败记
  `knowledge.pdf.parse_failed`（code / httpStatus / bytes / sourceName / parser / latencyMs），并同步打日志。

### 12.4 中文 PDF 文本层归一化与合成夹具（2026-12-24）

- **问题**：Chromium / Skia 生成的 PDF 在 ToUnicode 里会把部分汉字映射到部首区码点（实测 `页` → `⻚` U+2EDA、
  `目` 在部分字体下 → `⽬` U+2F6C）。文本层肉眼像中文，但页脚 `第 3 ⻚ / 共 3 ⻚` 既删不掉，中文检索也搜不到。
- **改法**：`parsePdf` 的 `reconstructPageText` 对每个文字项先做 `normalizeExtractedText()`：
  康熙部首区（U+2F00–U+2FDF）与兼容汉字区（U+F900–U+FAFF）走标准 NFKC；CJK 部首补充区（U+2E80–U+2EFF）
  没有兼容分解，按常用字映射表归一（`⻚→页`、`⻔→门`、`⻋→车` 等）。对正常汉字是恒等变换。
- **夹具**：`scripts/make-chinese-pdf-fixture.mjs` 用本机 Chromium（`Droid Sans Fallback` 字体）把 HTML 合成
  `tests/fixtures/knowledge/chinese-policy.pdf`（3 页：目录 + 页眉水印 `内部资料` + 页脚 `第 N 页 / 共 3 页`
  + 章节标题 + HTML 表格）与 `tests/fixtures/knowledge/chinese-leave.pdf`（3 页：员工年假与考勤管理制度，
  无目录、含请假流程表格），产物入库、生成器不在 CI 跑；支持 `--only policy|leave`。
- **判据**（`tests/knowledge-pdf-cn.test.ts`）：清洗计数精确为 `watermark:3 / pageNumbers:3 / toc:4`（policy）
  与 `toc:0`（leave）；Markdown 文本无部首码点残留；表格逐行精确等于 Markdown 表格；中文查询命中正确页码
  （住宿费第 2 页、附则第 3 页）；第二份夹具解析、表格与章节标题同样通过。

### 12.5 书签大纲、双栏重排、Contextual 分布式锁与进度（2026-12-25）

- **书签大纲**：`parsePdf` 通过 `pdf.getOutline()` + `getDestination`/`getPageIndex` 解析 `/Outlines`（字符串命名目标与
  显式数组目标都支持），归一化标题后记录到 `ParsedDocument.outline`（`{ title, level, page }`），并在对应页首补一条
  `heading` 元素（若正文已有同名行则不重复补）。好处：真实 PDF 里大量标题并不是「第 X 章 / Chapter N」这种文本形态，
  没有大纲就只能落成普通段落，`sectionPath` 丢层级。
- **双栏重排**：`detectTwoColumns` 保守启发式（左右两栏各 ≥ 3 行、**按 y 聚合后的行文本**平均长度 ≥ 12 字符、
  几乎无文字项横跨中线、两栏间隙 ≥ 页宽 8%）判定后按「左栏全部行 → 右栏全部行」重排；被处理的页不再报
  `multi_column_suspect`。**真实 Chromium 双栏夹具**（`scripts/make-pdf-layout-fixtures.mjs` 生成的
  `tests/fixtures/knowledge/two-column.pdf`）暴露过旧启发式的缺陷：Chromium 把文本项拆成逐词（平均 4–8 字符），
  按「项」算平均长度会漏判并退化成 2 列表格；现已改为按行聚合判定，并有真实入库夹具回归。
  书签侧同脚本生成带 `/Outlines` 的 `tests/fixtures/knowledge/outlined.pdf`（qpdf 校验通过）做真实文件回归。
- **Contextual 多副本互斥与状态**：`schedulePdfContextual` 用 `ctx.cache.incr('knowledge:contextual:lock:<tenant>:<doc>')`
  当分布式锁（TTL 600s，拿锁返回 1；进程崩溃靠 TTL 自动释放；缓存故障时降级不互斥以免丢上下文），拿不到锁直接跳过。
  后台任务失败/0 成功会等 1.5s 重试一次；索引刷新（`knowledge.reindex_pdf_document`）失败也会重试一次，
  仍失败状态记 `blocked` + 错误摘要 `索引刷新失败：<原因>`。文档行记录 `contextual_status / contextual_error /
  contextual_updated_at`（迁移 0012），成功/失败/blocked 写 `knowledge.pdf.contextual_completed` / `contextual_failed` 审计。
- **进度与列表可见**：`GET /v1/knowledge/docs/:id` 返回 `contextual: { total, withContext, status, error, updatedAt }`，
  控制台详情按状态展示「生成失败 / 后台生成中 / m / n 个子块已生成（索引刷新失败）」；列表摘要补 `docVersion` /
  `effectiveDate` / `contextualStatus`（控制台列表徽标）；列表支持 `effectiveAfter` / `effectiveBefore` 生效日期过滤与
  `sort=updatedAt|effectiveDate|title` + `order=asc|desc` 排序；检索命中可展开父块 `context`。
- **离线评测**：`scripts/eval-knowledge-pdf.mjs --offline`（默认黄金集 `tests/fixtures/knowledge/golden.offline.json`：
  4 份 PDF 夹具（两份中文制度 + 真实双栏 / 书签大纲）/ 19 条用例 + 加密 PDF 失败断言）直接解析本地夹具 + 内存 SQLite 建块级 BM25 索引评测，不依赖在线栈；
  当前夹具 Hit@K 19/19、页码命中 19/19，基线写入 `tests/fixtures/knowledge/baseline.offline.json`；默认 CI 已常驻执行 `--offline --fail-on-regression`；
  支持 `--baseline` / `--write-baseline` / `--json` / `--fail-on-regression`。

## 十三、Office（Word / Excel / PPT）上传解析复用方案（2026-12-28）

目标：在**不新增依赖**的前提下，为知识库补齐 Word（`.docx`）/ Excel（`.xlsx`）/ PPT（`.pptx`）上传与解析，
并尽量复用 PDF 的「解析 → 结构感知父子分块 → staging 暂存 → 审批回放 → 检索 / 详情 / 原件」全链路。

### 13.1 解析器（`packages/gateway/src/knowledge/office.ts`）

- **零依赖 OOXML 解析**：自实现最小 ZIP 读取（EOCD + 中央目录；单条目上限 32MB、累计展开 96MB、条目数上限 2048、
  CRC32 校验；拒绝加密条目与不支持的压缩方式/ZIP64）与受限 XML 扫描（不解析 DTD/ENTITY，支持 CDATA 与实体），
  入口 `parseOfficeFile(buf, limits, fileName)` 产出与 PDF 相同的 `ParsedDocument`
  （`parser='local-office'`、`parserVersion='ooxml@1+chunker@1'`）。
- **Word（`.docx`）**：读 `word/document.xml` 与可选 `word/styles.xml`（识别 `heading N` / `Title` / `outlineLvl`）；
  段落中的 `w:numPr` 识别为列表、`w:tbl` 转 Markdown 表格、显式分页（`w:br type="page"` / `lastRenderedPageBreak`）
  切页（无显式分页符时为 1 页）；遍历 `sdt` / `customXml` / 文本框内容。
- **Excel（`.xlsx`）**：读 `xl/workbook.xml` + 关系表，按工作表顺序解析 `sharedStrings` / `inlineStr` / 数字 / 布尔 /
  公式缓存值；**每个非空工作表 = 1 页**，工作表名作为一级标题，行转 Markdown 表格。
- **PPT（`.pptx`）**：按 `ppt/presentation.xml` 与关系表顺序遍历幻灯片；**每张幻灯片 = 1 页**，
  标题占位符转二级标题，`buChar` / `buAutoNum` 转列表项，其余段落保留。
- **错误码**：`not_office`、`office_too_large`（413）、`office_legacy_format`（旧版 `.doc/.xls/.ppt`）、
  `office_encrypted`（加密 ZIP 或加密 OLE 容器）、`office_too_many_pages`、`office_no_text`、
  `office_too_long`、`office_macro_format`（含宏格式/内嵌 vbaProject.bin）/ `office_parse_failed`。空文档或有效文本少于 50 字符按 `office_no_text` 拒绝。

### 13.2 复用链路与接口

- **分块与审批**：Office 与 PDF 共用 `chunkParsedDocument`（标题层级 → `sectionPath`、pageNo/pageEnd、表格整表）、
  `knowledge_doc_staging` 暂存、`knowledge.upsert_pdf_document` 审批回放与 `schedulePdfContextual` 后台 Contextual；
  MCP 工具新增可选 `sourceType`（枚举 `pdf/docx/xlsx/pptx`，缺省 `pdf` 兼容旧审批单）与 `sourceMime`。
  `knowledge_docs.source_type` 扩为 `text/pdf/docx/xlsx/pptx`；页图渲染仍只对 PDF 执行。
- **接口**：新增 `POST /v1/knowledge/office`（与 `/v1/knowledge/pdf` 相同的 raw body + query 元信息与校验规则）；
  新增 `GET /v1/knowledge/docs/:id/source` 统一下载原件（`Content-Disposition: attachment`、
  `filename*=UTF-8''…`、`X-Content-Type-Options: nosniff`）；原 `/v1/knowledge/docs/:id/pdf` 仅服务 PDF（非 PDF 404）。
- **解析并发闸门**：`packages/gateway/src/knowledge/parse-gate.ts` 在解析阶段限制同时解析数（默认 2）、
  队列长度（默认 8）与排队超时（默认 15s）；队列满/超时统一返回 `503 parse_busy` 并写 `knowledge.*.parse_failed`
  审计（带 `queuedMs`），成功解析审计与日志同样记录 `queuedMs`；PDF 外部解析器与 Office 本地解析共用该闸门。
- **引用与资料空间**：检索命中返回 `sourceType`，人读位置文案按来源区分 `第 N 页` / `第 N 个工作表` /
  `第 N 张幻灯片`（引用方括号维持 `[标题, p.N]` 契约）；资料空间 Office 支持只读文本预览、加入工作任务
  （`GET /v1/library/items/:id/task-context`，独立 LRU 缓存/并发闸门，429 `office_parse_busy`；响应带
  `sourceType` 与按页拆分的 `pages` Markdown，控制台按工作表/幻灯片分页并渲染标题/列表/表格，Office 版本对比
  也复用该文本）与正文搜索（`content-search`，Office 与 PDF 各自最多读取 20 个）。
- **引用直达原件（2026-12-29）**：控制台检索结果点击命中会携带 `pageNo` / `chunkId` / `sourceType` 打开详情：
  PDF 原页图自动翻到对应页、分块列表自动展开并滚动到匹配块；Office 显示「引用定位」提示（第 N 个工作表/幻灯片/
  页）并可继续下载原件。
- **开关**：`KNOWLEDGE_OFFICE_ENABLED`（默认 `true`；关闭时 `POST /v1/knowledge/office` 返回
  `404 knowledge_office_disabled`），已同步 `.env.example`、Compose 与 Helm values。
- **审计**：上传/解析审计按类型区分：`knowledge.office.upload.requested`、
  `knowledge.office.parse_completed`、`knowledge.office.parse_failed`（PDF 仍为 `knowledge.pdf.*`）。
- **控制台**：知识库「上传文档」对话框统一接收 PDF / Word / Excel / PPT（按扩展名分流 `/v1/knowledge/pdf` 与
  `/v1/knowledge/office`）；列表徽标 `Word · N 页` / `Excel · N 表` / `PPT · N 页`；详情展示来源文件、页数/工作表数/
  幻灯片数、解析版本与大小摘要，Office 提供「下载原文件（类型）」按钮；PDF 保留「查看原 PDF」与内嵌原页图预览。

### 13.3 判据

- `tests/knowledge-pdf.test.ts`（37 用例，含 Office 9 例 + ParseGate 3 例）：docx 标题/列表/表格/分页/文本框与页眉页脚忽略、
  styles.xml 标题识别、xlsx 多表/各类单元格/空表跳过与错误值、pptx 幻灯片顺序/列表/组合形状/表格/备注忽略、命中引用文案
  按来源类型区分、全部错误分类；解析并发闸门排队顺序/队列满/超时与释放不泄漏。
- `tests/knowledge-pdf-api.test.ts`（19 用例，含 Office 4 例）：管理员上传 docx 202 + 审批 args 元数据含 `sourceType/sourceMime`
  且不含正文、错误分类/权限/开关关闭、`/source` 下载 attachment + 正确 MIME + nosniff（`/pdf` 对 Office 404）、
  审批驳回清理 staging 与原件对象。
- `tests/library-api.test.ts` 与 `tests/library-ui.test.ts`：资料空间 Office 识别/预览/加入任务/正文搜索/忙时 429/损坏 422。
- `scripts/eval-knowledge-pdf.mjs --offline`：黄金集新增生成的 Word/Excel/PPT 夹具 3 份、6 条用例（共 7 份文档 25 条用例，
  基线 `tests/fixtures/knowledge/baseline.offline.json` 已更新为 25/25）。
- `scripts/verify-console-knowledge-pdf.mjs`：浏览器端到端覆盖 PDF + Word + Excel + PPT（**48 项**：Word 14 项含引用定位、Excel/PPT 各 6 项，
  含上传、审批载荷、列表徽标、详情口径与下载按钮、原件下载接口、检索命中、删除审批清理）。
