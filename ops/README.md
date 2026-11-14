# ops/ — 运维脚本（不进安装包；开发者与本机运维用）

归属任务：**S1-INF-03**（建库/扩展/一键启动/健康检查）。架构 §4 规划内容：

| 脚本 | 职责 | 状态 |
|---|---|---|
| `pnpm db:init`（ops/db-init.ts） | 幂等建库 novel_agent/_test/_e2e + 逐库 CREATE EXTENSION vector/pg_trgm/pgcrypto；白名单纪律（绝不触碰 postgres/llm_helper/ashare_fund*） | **已落地** |
| `pnpm dev-up`（ops/dev-up.ts） | 一键启动序：探测 PG（维护库）→ **db:init（幂等）** → 迁移（同 server 同源）→ 探测/拉起 Redis（8.6.3 锁定路径 + 本 conf）+ AOF 断言 → detached 起服务 → 等 /doctor → healthcheck（退出码透传） | **已落地** |
| `pnpm dev-down`（ops/dev-down.ts） | 停 dev-up 拉起的服务与 Redis（只停 pidfile 记录的 PID；架构未列，运维卫生附赠） | **已落地** |
| `pnpm healthcheck`（ops/healthcheck.ts） | /doctor 命令行壳（同一份 JSON、同一判据；退出码 0/1） | **已落地（S1-INF-02）** |
| `pnpm ops:aof-smoke`（ops/redis-aof-smoke.ts） | INFO persistence 断言 aof_enabled:1 + SET→kill -9→**等端口释放**→重启→键仍在冒烟（ADR-20 问题 6） | **已落地** |
| `pnpm ops:reindex-vectors`（ops/reindex-vectors.ts） | 维度不一致闸门：schema_meta.vector_dim 与 chunk_vec.embedding 不符 → 明确拒绝（判定逻辑在 `lib/vector-dim.ts`，有单测；全量重算归 S2，ADR-05） | **已落地（闸门）** |
| `redis-dev.conf` | 开发实例独立配置：appendonly yes / everysec / dir 指向项目外临时目录 / dbfilename redis-dev.rdb；**绝不使用安装目录 redis.conf** | **已落地** |
| `lib/db-init.ts` | 建库/建扩展核心实现（db-init 命令行与 dev-up 共用，避免 import 副作用） | 已落地 |
| `lib/vector-dim.ts` | 维度一致性纯判定（可单测） | 已落地 |
| `lib/redis-dev.ts` | Redis 8.6.3 绝对路径锁定（PATH 3.0.504 是陷阱）+ conf 生成/pidfile 管理/停机等待 | 已落地 |
| `lib/db-allowlist.ts` | 库名白名单守卫（受保护库显式拒绝） | 已落地 |
| `db-test-cluster.{sh\|ts}` | 5433 独立测试集群（initdb；C1/C2 唯一「真停」对象） | S1-QA-01 |
| `db-reset.{sh\|ts}` | 仅测试/开发：drop+create+migrate（guarded() 白名单断言，ADR-17） | 后续 |
| `backup.{sh\|ts}` / `restore.{sh\|ts}` | pg_dump -Fc / pg_restore --clean --if-exists + 7 份 FIFO | S2-DATA-01 |
| `bundle-pg-redis.{ps1\|ts}` | S3：PG 便携版与 Redis 二进制收进 extraResources（ADR-21） | S3 |
| `redis-rebuild.ts` | 从 PG 重建 queue:wake / queue:delayed（ADR-20） | S1-DATA-03 |
| `reindex-vectors.ts` 全量重算 | 换嵌入模型/维度时全量重算 + 重建 HNSW（ADR-05） | S2 |

> **纪律（架构 §4.5 v1.4）**：任何脚本**不得停止或修改本机 5432 的 `postgresql-x64-16`**
> （用户的 `llm_helper` / `ashare_fund` 依赖它）；「真停 / 真改配置」只能在 **5433 集群** /
> **6380 实例**上执行。Redis 二进制一律锁 8.6.3 绝对路径，脚本开头断言版本。

> **维护库说明**：`ops/db-init` 连 `postgres` 维护库**仅**用于 `CREATE DATABASE` 与
> `pg_database` 目录查询，不执行任何 DDL/DML；三个目标库名先过正白名单
> （`lib/db-allowlist.ts`），受保护库显式拒绝。

---

## 脚本索引（按用途，2026-11-14 现状）

> 上面几张表是 S1 时期的规划与验收记录，保留作历史；**日常用哪条看这一节**。
> 共 70 条脚本，按「我会在什么时候用它」分组。

### A. 环境与启动（本机开发）

| 命令 | 什么时候用 | 说明 |
|---|---|---|
| `pnpm dev-up` / `pnpm dev-down` | 每天开工/收工 | 探 PG → 幂等建库 → 迁移 → 拉 Redis → 起服务 → 等 /doctor |
| `pnpm healthcheck` | 服务起了但界面不对 | `/doctor` 的命令行壳，同一判据、退出码 0/1 |
| `pnpm db:init` | 新机器第一次 | 建 `novel_agent`/`_test`/`_e2e` + 扩展，白名单守卫 |
| `pnpm test:env-up` | 跑集成测试前 | 起 5433 测试集群（tempdir，不碰 5432）与 6380 Redis |
| `pnpm ops:aof-smoke` | 怀疑 Redis 持久化没开 | AOF 断言 + kill -9 后重启查键 |
| `pnpm ops:queue-smoke` | 怀疑任务队列丢消息 | 打一发 wake 队列往返 |

### B. 数据与迁移

| 命令 | 什么时候用 | 说明 |
|---|---|---|
| `pnpm db:migrate --target=dev` | 拉了新迁移 | 逐条事务 + 校验和账本；**升级前自动整库备份**（本机约 10 分钟，别在中途杀进程） |
| `pnpm db:verify-schema` | 迁移后对账 | 表数/关键列与 `schema-meta.ts` 一致 |
| `pnpm db:schema-drift` | 怀疑库被手改过 | 反查库内结构与迁移期望的差集 |
| `pnpm db:backup` / `db:restore` | 动结构前/回滚 | `pg_dump -Fc`；恢复走 `--clean --if-exists` |
| `pnpm ops:reconcile` | 任务卡死/账本不平 | 任务与用量对账（幂等） |
| `pnpm redis:rebuild` | Redis 整个丢了 | 从 PG 重建 `queue:wake`/`queue:delayed` |

### C. 参考书与向量

| 命令 | 什么时候用 | 说明 |
|---|---|---|
| `pnpm refs:import --work-id=<id> --dir=<path>` | 批量导入 | 默认**不挂载**；`--attach=N` 才挂（挂载须作者显式同意） |
| `pnpm ops:reparse-refs` | 解析规则改过 | 重新分章/切块 |
| `pnpm ops:embed-all-refs` | 换了嵌入模型 | 全库补向量（可断点续跑） |
| `pnpm ops:embed-versions` | 只想知道哪些书没向量 | 清单式核对 |
| `pnpm ops:ref-profiles` | 选书推荐为空 | 重建每本书的画像（约 3000 字原料） |
| `pnpm ops:refs-tidy` | 文件名带作者后缀/重复 | 改名与去重建议（只报告，不删） |
| `pnpm ops:reindex-vectors` | 维度对不上 | **闸门**：维度不符直接拒绝，不静默重建 |
| `pnpm bench:rerank` / `bench:retrieval` | 调重排/召回参数 | hit@k / MRR 对比 |
| `pnpm refs:verify` | 交付参考书功能前 | 端到端验收（导入→检索→注入） |

### D. 文风与评测

| 命令 | 什么时候用 | 说明 |
|---|---|---|
| `pnpm style:check` | 改完检测词表 | 一致性自检 |
| `pnpm style:db-baseline` | 想用库内章节做基线 | 生成 `calibration-v1.json` |
| `pnpm eval:style` / `eval:style:nightly` | 定期回归 | 语料评测；nightly 带 `--strict` 与上轮对比 |
| `pnpm eval:style:adversarial` | 改检测规则后 | 对抗样本集 |
| `pnpm eval:style:correlation` | 校准方法变更 | 与人工评分的相关性 |

### E. 提示词治理

| 命令 | 什么时候用 | 说明 |
|---|---|---|
| `pnpm ops:verify-prompt-registry --target=dev` | 加/删模板 key 后 | 注册表 27 条 vs 库内 active key 集合对账 |
| `pnpm tsx ops/prompt-l1-rollout.ts --work-id=<id>` | 灰度 L1/L2 新版本 | work 级启用；`--global` 全量；`--rollback` 回退 |
| `pnpm verify:tokens` | 改 UI 设计令牌 | 只允许令牌表里的颜色/间距 |

### F. 测试与门禁

| 命令 | 什么时候用 | 说明 |
|---|---|---|
| `pnpm lint` | 提交前 | 悬空 Promise / 显式 any / 空 catch / console |
| `pnpm build` | 提交前 | 全仓构建 + `ops/` 类型检查 |
| `pnpm test:unit` | 快速回归 | 不需要数据库（排除 integration/e2e） |
| `pnpm test` | 全量 | **有 pretest 探活**：5433 不通会直接给三条出路，不再刷 78 个红文件 |
| `pnpm test:all` | 一条命令跑全量 | `test:env-up && test` |
| `pnpm test:coverage` | 看覆盖率 | core-domain / ai-engine / prompt-kit 三包 |
| `pnpm verify` | 改包依赖后 | dependency-cruiser 分层约束 |
| `pnpm e2e` | 桌面壳改动 | 打包产物冒烟（需先 `desktop:smoke` 打出 exe） |

### G. 桌面打包与冒烟

| 命令 | 什么时候用 | 说明 |
|---|---|---|
| `pnpm desktop:preflight` | 打包前 | 检查随包 PG/Redis 与资源清单 |
| `pnpm bundle:runtime` | 换 PG/Redis 版本 | 收二进制进 extraResources |
| `pnpm desktop:smoke --exe=<path>` | 出包后 | 起壳 → 等 /doctor → 建库 → 关窗 |
| `pnpm ops:export-smoke` | 改导出逻辑 | txt/docx/epub 三种格式落地校验 |
| `pnpm ops:ui-perf` | 工作台卡顿 | 首屏/滚动耗时探针 |

### H. 故障注入与 QA（只在 5433/6380 上做）

`fault:pg-stop` / `fault:redis-stop` / `fault:proxy` / `fault:ratelimit` / `fault:crash` / `fault:badfiles`
——分别模拟库挂、缓存挂、代理断、限流、进程崩、坏文件；**严禁对 5432 执行**。
`trial` / `trial2` 是小样本试跑。QA-04/05/06 的取数与判读链路（口径见 `docs/S2-QA-04-06-执行工具-v1.md`）：

| 命令 | 什么时候用 | 说明 |
|---|---|---|
| `pnpm qa:sample --work=<uuid> --out=<dir>` | 换作品重抽 | 生成 4 张预填工作表 + 缺口清单；**显式给 uuid 时允许抽历史软删作品**（测的是已生成文本，与在架状态无关），不指定仍只列在架作品 |
| `pnpm qa:materialize-04` | 备盲评素材 | 从目标库等距抽 50 段 2000–3000 字真实 AI 章稿落 `raw/ai`；本人稿只统计实有、不拿参考书或 mixed 版本冒充，见 `bench/qa/QA-04-素材状态.md` |
| `pnpm qa:prepare-04` | 50+50 段齐备后 | 打乱、隐去来源，生成 100 段片段 / 工作表 / 答案键 / 复判表 |
| `pnpm qa:worksheet --dir=<dir>` | 开始判读 | 生成自包含 `bench/qa/判读工作台.html`（双击即用、逐格自动存、一键导出同名 CSV）；**不含答案键**，生成物不入库 |
| `pnpm qa:collect --dir=<dir>` | 填完判定列 | 9 张表 → `bench/qa/qa02-input.json`；缺表/空表只写 observe，不伪造 0；`--strict` 在填齐前拒绝出结论 |
| `pnpm qa:report --in=<json>` | 出报告 | 10 条指标的 pass / fail / observe 与 Wilson、κ 判定 |

2026-11-14 现状：抽样落在 `bench/qa/青楼长生客-225章/`（30 章分层含第 10/50 章、21 条关系、225 份 L2 章纲），QA-04 的 AI 侧 50 段已就位、本人侧 0/50（库内没有够长的纯人写稿），汇总报告 10 条指标全 observe。

