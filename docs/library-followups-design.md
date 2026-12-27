# 资料空间后续专项设计（2026-12-25，已全部落地）

路线图 §6 把资料空间的「孤儿对象 GC、回收站保留期、团队空间成员级权限、文件版本」列为后续专项。
第一轮先落地了低风险孤儿巡检 + 设计；第二轮（第七十六节）把四项全部实现并验证：
**回收站保留期清理、团队空间成员级 ACL、文件版本历史、孤儿巡检控制台入口 + 自动 GC 观察模式**。
实现入口：`packages/platform-core/src/store/library.ts` / `library-pg.ts`、`library-followups.ts`（迁移 0013）、
`packages/gateway/src/routes/library.ts`、`routes/storage.ts`、`library/maintenance.ts`、`apps/webui/src/pages/LibraryPage.tsx` / `AuditPage.tsx`。

## 1. 孤儿对象（巡检 + 清理 + 控制台入口 + 自动 GC 观察模式）

- 引用来源：`library_items.object_key`、`knowledge_docs.source_object_key`、`knowledge_doc_staging.object_key`、
  `knowledge_page_images.object_key`；`audit/` 前缀由审计保留期清理逻辑管理，不在孤儿判定内。
- `MetadataStore.listReferencedObjectKeys()`（SQLite/PG 同 SQL 四表 UNION）；
  `GET /v1/admin/storage/orphans[?prefix=]`（平台管理员，返回对象总数/引用去重数/孤儿清单最多 500/`truncated`/忽略前缀）；
  `POST /v1/admin/storage/orphans/purge`：默认 dry-run，`confirm:true` 才删，删除前**重新计算引用**，
  单次最多 200，写审计 `storage.orphans.purged`。
- 控制台入口：「审计与 Trace」页底部「对象存储孤儿巡检」面板（仅 platform-admin）：扫描 → 清理预演 → 确认清理。
- **自动 GC（off / observe / apply）**：`STORAGE_ORPHAN_GC_MODE` 默认 `off`；`observe` 只记录
  `objectTotal / referenced / orphanCount / 前 10 个 key 样例`；`apply` 启用后按 `STORAGE_ORPHAN_GC_INTERVAL_MS`
  （默认 6h，最小 60s）周期扫描并在启动时跑一次，删除前必须同时满足：
  ① key 命中 `STORAGE_ORPHAN_GC_ALLOW_PREFIXES`（默认 `library/,knowledge/`）；
  ② 对象有 `lastModified` 且年龄 ≥ `STORAGE_ORPHAN_GC_MIN_AGE_MS`（默认 24h，缺失时间 fail-closed 跳过）；
  ③ 删除前**重新读取 DB 引用集**仍无引用；
  ④ 单轮最多 `STORAGE_ORPHAN_GC_MAX_DELETE_PER_RUN`（默认 50，硬上限 200）。
  为此 `ObjectStore` 增加可选 `listWithMeta(prefix)`（Fs 用 mtime，MinIO 用 listObjectsV2.lastModified）。
  兼容旧开关 `STORAGE_ORPHAN_GC_OBSERVE=true`（等价 observe）。`audit/` 始终排除。
- **分租户策略/告警/可观测（2026-12-26 补充）**：apply 支持 `STORAGE_ORPHAN_GC_TENANT_ALLOWLIST`（从 key 解析租户，未命中或无法解析跳过）、`STORAGE_ORPHAN_GC_MAX_DELETE_PER_TENANT`；孤儿数达到 `STORAGE_ORPHAN_GC_ALERT_THRESHOLD` 或 apply 有删除时写 WARN 告警并标记 `alert`；`GET /v1/admin/storage/maintenance` 返回完整配置与最近一次运行，`/healthz.eap.maintenance` 返回脱敏摘要；审计页「对象存储孤儿巡检」面板展示回收站保留期与 GC 模式/配置/最近运行。真实 MinIO 上已用隔离 prefix 验证 apply 只删孤儿、保留被引用对象。
- 刻意仍未做：按租户自定义不同阈值/白名单文件（当前为全局 env + 租户白名单）、删除前人工确认链路（apply 是全局运维开关，需谨慎开启）。

## 2. 回收站保留期清理（已实现）

- 配置 `LIBRARY_TRASH_RETENTION_DAYS`（0 = 关闭，默认关闭，避免静默删用户数据）。
- 后台维护：网关 `createContext` 在保留期 > 0 时注册每日任务（启动时先跑一轮），调用
  `purgeExpiredLibraryTrash`（`packages/gateway/src/library/maintenance.ts`）：
  - `MetadataStore.listExpiredLibraryTrash(cutoff, limit)` 按 `deleted_at` 升序跨租户取过期条目（子项先于父目录）；
  - 每批 200、单轮最多 10 批；逐条调用 `purgeLibraryItem`（与手动彻底删除同一段元数据逻辑，容量计数同步释放）；
  - 元数据删掉后删当前对象与全部历史版本对象；对象删除失败只记 WARN（留给孤儿巡检兜底）；
  - 按租户写审计 `library.trash.purged`（只记 `{ purged, retentionDays, cutoff }`，不记文件名）。
- 回收站 UI：`GET /v1/library/trash` 返回 `retentionDays`，条目带 `deletedAt`；开启保留期后列表顶部显示
  「回收站保留 N 天：到期后每天由后台任务自动清理」，每行显示「剩余 N 天自动清理 / 今天将自动清理」
  （`trashRemainingDays` 纯函数，向上取整）。

## 3. 团队空间成员级 ACL（已实现，迁移 0013）

- 表 `library_space_members(tenant_id, space_id, subject_type, subject_id, role, created_by, created_at, updated_at)`，
  PK `(tenant_id, space_id, subject_type, subject_id)`；`subject_type ∈ user|department`，`role ∈ viewer|editor|owner`。
- 判定顺序：个人空间 → 仅本人（管理员也不能读，红线不变）；团队空间 → 管理员 / 部门共享（兼容现有）/ 显式成员并集；
  受限身份不享用显式 ACL（仍仅 `all` 且非涉密）。同主体多条命中取最高角色（owner > editor > viewer）。
- 角色能力：`viewer` 只读；`editor` 可改名/移动/替换内容/上传/新建；`owner` 额外可改密级/删除/还原（以及管理该空间资料）。
  部门共享成员保留原有可写权限；`canEdit`/`canManage` 随视图返回。
- 接口：`GET /v1/library/spaces`（自身角色）、`GET /v1/library/spaces/:spaceId/members`、
  `POST /v1/library/spaces/:spaceId/members`（新增 201 / 更新 200）、
  `DELETE /v1/library/spaces/:spaceId/members/:subjectType/:subjectId`（404 不存在）；
  仅 admin/platform-admin 且身份属性已确认；拒绝 `spaceId='all'`；审计 `library.space_member.upsert` / `delete`；
  前端「资料空间 → 团队空间 → 管理成员」对话框增删成员；上传目标选择器会合并自身被授权的团队空间。
- 授予/撤销即时生效（每次请求重新读取角色，不缓存在令牌里）；不可见仍统一 404。
- **目录级继承（迁移 0014 `library_item_members`，2026-12-26 补充）**：ACL 可授予团队空间文件夹并向下继承给全部子孙项（`listLibraryFolderAclRoles` + `listLibraryFolderParents` + 递归 `listLibraryFolderSubtreeIds` 进入列表可见性 SQL；权限判断沿父链取最高角色；移出目录/撤销即时失效）；接口 `GET/POST/DELETE /v1/library/items/:id/members` 与 `/members/batch`；权限变更历史 `GET /v1/library/spaces/:spaceId/members/history`（或 `/items/:id/members/history`）返回最近 500 条审计过滤；前端成员对话框展示最近权限变更并支持目录 ACL；已做真实多账号（eap-ops dept-general 授权 eap-manager dept-finance）浏览器验证。

## 4. 文件版本历史（已实现，迁移 0013）

- 当前版本仍在 `library_items` 上（新增 `version INTEGER NOT NULL DEFAULT 1`，兼容全部读取路径）；
  旧版本指针存 `library_item_versions(tenant_id, item_id, version, object_key, size_bytes, sha256, mime_type, created_by, created_at)`。
- 内容替换（`PUT /v1/library/files/:id/content`）：旧当前版写入版本表并**保留对象**（并记录旧内容 sha256），
  当前版 `version+1`；保留策略 `LIBRARY_VERSION_RETENTION`（默认 3，含当前版 = 当前 + 最近 2 历史），
  超出部分连同对象一起删除；响应与审计带版本号/裁剪数。
- 读取：`GET /v1/library/items/:id/versions` 返回 `currentVersion` + 版本列表（不暴露 `objectKey`）；
  `GET /v1/library/files/:id/content?version=N` 可下载历史版本（非法版本 400、已裁剪/不存在 404）。
- 配额：历史版本字节计入空间与租户容量（`getLibraryUsage` / `listLibrarySpaceUsage` / 创建/更新/还原/替换的配额校验），
  升级当前版时净增量 = 新版本大小（旧版仍占空间）；还原也把该条目的历史版本字节计入校验。
- 联动清理：彻底删除（`DELETE .../purge`）与回收站保留期清理都会删除版本行与当前/全部历史对象。
- 前端：详情弹窗展示「版本历史」区块（版本号、大小、时间、下载历史版本按钮）与当前版 `vN` 徽标。
- **回滚与对比（已实现）**：`POST /v1/library/files/:id/versions/:version/restore` 需要 `canEdit`，
  把目标版本内容复制为新当前版（`version+1`，不重写历史；原当前版进历史表，受保留策略裁剪与配额校验），写审计
  `library.file.version.restore`；前端详情对文本文件提供「对比 vN」行级 diff（LCS，`diffLines` 纯函数，超长退化）
  与「回滚」二次确认。
- **三方对比与批量回滚（2026-12-26 补充）**：控制台版本对比面板可选任意第三版本作为**基准版本**，并排展示「旧版 vs 基准 / 当前 vs 基准」行级 diff（`diffLines`）；新增 `POST /v1/library/files/versions/batch-restore`（1–50 条，逐项成功/失败，汇总审计 `library.file.version.batch_restore`）。资料文件本身不在 RAG 检索索引中（检索索引只覆盖知识库 `knowledge_docs`），因此**历史文件版本不建检索索引**（知识库文档的 `docVersion`/生效日期过滤已在检索面提供）。
- 刻意未做（后续）：字符级 diff、历史文件版本进入检索索引（无此检索面）。

## 5. 后续可做

1. ACL 按目录继承/批量导入 UI 已落地；**2026-12-27 已补继承来源可视化**：详情对话框与目录权限对话框展示「我的有效权限 + 来源」（空间成员/目录继承链含父链深度与目录名，`GET /v1/library/items/:id/access`）；列表行内仍未内联展示（可选后续）；
2. 自动 GC 分租户白名单/每租户上限/告警已落地，并可在控制台「审计与 Trace → 存储维护开关」覆盖 GC 模式 / 回收站保留期（迁移 0015 `runtime_settings` 持久化 + 二次确认 + 审计 + `/metrics` 指标）；后续可做按租户自定义不同策略文件与外部告警通道；
3. 三方对比与批量回滚已落地（2026-12-26 补齐列表多选前端入口：勾选可编辑文件 → 逐文件选择历史版本 → 二次确认 → 完成后刷新；无历史版本文件自动跳过；浏览器验收 `scripts/verify-console-library-batch.mjs`）；**2026-12-27 已补**：相邻删/加行的字符级 diff 高亮、列表多选「批量版本对比（当前 vs 上一版）」对话框（非文本/无历史标注原因）、PDF 资料加入工作任务（文本抽取）与历史版本 PDF 内嵌预览切换；
