# 运维速查（本地/单机）

- **启动**：`npm run build` → `./scripts/start-all.sh start`（重型栈）；无模型轻栈：`scripts/ci-browser-stack.sh start` + `scripts/ci-browser-smoke.sh full`（默认 16 个脚本，需 `LANG=en_US.UTF-8` 与临时 `EAP_CI_DIR`/`EAP_CI_CONTAINER`）。
- **迁移/备份**：迁移脚本在 `packages/platform-core/src/store/migrations/`（SQLite/PostgreSQL 同构 + `tests/knowledge-pdf-parity.test.ts` 一致性守卫）；备份与恢复演练见 `docs/operations.md` 与 `scripts/backup.sh`；重型演练 `npm run test:slow` 自动按 4 分片并行（`scripts/run-slow-tests.mjs`）。
- **关键环境变量**：`KNOWLEDGE_PDF_ENABLED` / `KNOWLEDGE_OFFICE_ENABLED`、`KNOWLEDGE_PARSE_CONCURRENCY` / `KNOWLEDGE_PARSE_QUEUE_LIMIT` / `KNOWLEDGE_PARSE_QUEUE_TIMEOUT_MS`、`KNOWLEDGE_PARSE_REDIS_URL`（可选分布式闸门，不可用自动降级）、`KNOWLEDGE_OFFICE_WORKER` / `KNOWLEDGE_OFFICE_WORKERS` / `KNOWLEDGE_OFFICE_WORKER_TIMEOUT_MS`、`KNOWLEDGE_UPLOAD_RATE_LIMIT_PER_MINUTE`（0 关闭）。
- **指标（管理员 `/metrics`）**：`eap_knowledge_parse_total{kind,result}`、`eap_knowledge_parse_queue_wait_ms_{sum,count,max}`、`eap_knowledge_parse_active`、`eap_knowledge_parse_queued`、`eap_knowledge_parse_gate_degraded_total`、`eap_knowledge_parse_duration_ms` 直方图；规则示例 `docs/examples/prometheus-eap-rules.yml`（可用 `prom/prometheus` 镜像 `promtool check rules`），看板 `docs/examples/grafana-eap-knowledge-parse-dashboard.json`。
- **审计重点**：`knowledge.pdf.*` / `knowledge.office.*` 解析成功失败（含 `queuedMs`、`gateDegraded`）、`knowledge.batch.reindex` / `knowledge.batch.delete`、`approval.batch.approved|rejected`、`knowledge.write.executed|failed`。
- **守护测试**：`tests/guards-registration.test.ts`（测试文件登记集合、§六 文件总数、无循环脚本断言数机检）；`verify-console-*.mjs` 浏览器脚本均在 `scripts/ci-browser-smoke.sh full` 登记。
