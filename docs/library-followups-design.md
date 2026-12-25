# 资料空间后续专项设计（2026-12-25）

路线图 §6 把资料空间的「孤儿对象 GC、回收站保留期、团队空间成员级权限、文件版本」列为后续专项。
本轮先落地了**低风险、只读+显式确认**的孤儿对象巡检/清理；其余三项给出设计取舍与建议实施顺序，避免直接写码
时把权限/配额模型打散。已实现部分见 `packages/gateway/src/routes/storage.ts` 与 `tests/storage-orphans.test.ts`。

## 1. 孤儿对象（已实现巡检 + dry-run 清理）

- 现状：资料软删/覆盖、知识文档删除、PDF 驳回清理都会删对象，但异常中断（进程崩溃 / 对象存储超时）可能留下
  「数据库没有引用、对象还在」的孤儿。对象来源：`library_items.object_key`、`knowledge_docs.source_object_key`、
  `knowledge_doc_staging.object_key`、`knowledge_page_images.object_key`；`audit/` 前缀由审计保留期清理逻辑管理。
- 已实现：
  - `MetadataStore.listReferencedObjectKeys()`（SQLite/PG 同 SQL，四表 UNION）；
  - `GET /v1/admin/storage/orphans[?prefix=]`（平台管理员）：返回对象总数、引用去重数、孤儿清单（最多 500，带 `truncated`）、忽略前缀；
  - `POST /v1/admin/storage/orphans/purge`：默认 dry-run 只算不删；`confirm: true` 才删；删除前**重新计算引用**
    （用过期清单也不会误删），一次最多删 200 个，写审计 `storage.orphans.purged`；响应带 `deletedKeys` 与 `skipped`。
- 刻意未做（自动 GC）：后台定时删除需要「对象存储与 DB 的最终一致性窗口」与「正在进行的上传/审批回放」白名单，
  建议先保留人工 dry-run 观察误报率为 0，再考虑按 prefix/年龄自动清理。

## 2. 回收站保留期清理（建议下一步）

- 现状：删进回收站只标记 `deleted_at`，对象与记录永久保留；彻底删除才删对象。缺少「超过 N 天自动清理回收站」。
- 设计：配置 `LIBRARY_TRASH_RETENTION_DAYS`（0 = 关闭，默认关闭，避免静默删数据）；后台维护任务（与证据/审计保留期清理
  同一调度器）分批：先按 `deleted_at < cutoff` 取 id → 事务删除元数据与容量计数 → 删对象（失败只记日志，孤儿交给第 1 项巡检）。
  配额释放与彻底删除走同一段逻辑；审计记 `library.trash.purged`（数量，不记文件名）。需先补「回收站列表」能展示剩余天数。

## 3. 团队空间成员级权限（先出 ACL 模型，暂不写码）

- 现状：团队空间按**部门**共享（同部门可见/可写），没有「某个团队空间只给指定成员/角色」的粒度；个人空间仅本人（管理员也不能读）。
- 建议模型：新增 `library_space_members(space_id, subject_type, subject_id, role)`（subject_type = user/department，
  role = viewer/editor/owner）；判定顺序保持「个人空间 → 本人；团队空间 → 所有者/显式成员 ∪ 部门共享（兼容现有）」；
  管理员仍不得读取他人个人空间（保持现有红线）。需要同步 `library_items` 可见性 SQL、下载/预览/加入任务的鉴权、
  以及搜索/列表的分页过滤；改动面较大，建议单独 milestone 并先写迁移与反向用例（跨部门越权）。

## 4. 文件版本历史（先出保留策略，暂不写码）

- 现状：上传新版本是覆盖对象（旧对象立刻删）；没有版本链。导出/审计只能看到当前内容。
- 建议模型：`library_item_versions(item_id, version, object_key, size, sha256, created_by, created_at)`；当前版本仍在
  `library_items` 上（兼容全部读取路径），新上传插入旧指针到版本表并保留对象；下载支持 `?version=`；保留策略
  （默认保留最近 N 版 / 容量上限）与回收站彻底删除联动清理所有版本对象；OCR/文本检索只需当前版本。先做「保留最近 3 版 +
  总容量计入配额」的最小闭环，再考虑版本对比 UI。

## 5. 建议顺序

1. 回收站保留期（配置默认关闭 + 审计 + 复用孤儿巡检兜底）；
2. 团队空间成员级 ACL（先迁移与判定矩阵单测，再逐个入口接线）；
3. 文件版本（先版本表 + 当前版本兼容 + 配额统计，再做 UI）。
