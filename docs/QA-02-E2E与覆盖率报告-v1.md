# QA-02 报告 · 核心单测覆盖率 + E2E 主流程

| 项目 | 内容 |
|---|---|
| 任务 | S1-QA-02（FR-01~12 回归） |
| 时间 | 2026-10-21 |
| 结论 | **PASS**（覆盖率三包均 ≥70%；E2E 连续 3 次通过、真实网络 0 次） |
| 命令 | `pnpm test:coverage`、`pnpm e2e` |

## 1. 覆盖率（行覆盖，路径大小写已合并）

| 包 | 文件数 | 行数 | 已覆盖 | 行覆盖率 | 门槛 | 结论 |
|---|---|---|---|---|---|---|
| core-domain | 8 | 265 | 257 | 96.98% | ≥70% | PASS |
| ai-engine | 54 | 4354 | 3102 | 71.24% | ≥70% | PASS |
| prompt-kit | 10 | 507 | 488 | 96.25% | ≥70% | PASS |
| **合计** | 72 | 5126 | 3847 | **75.05%** | ≥70% | PASS |

口径：
- 只统计 `packages/{core-domain,ai-engine,prompt-kit}/src/**`，排除 `*.test.ts`；
- 只跑**单测**（排除 `*.integration.test.ts`，集成测试单独在 `pnpm test` 里跑）；
- **Windows 坑**：v8 provider 会把同一文件报成 `D:/...`（未加载副本 0%）与 `d:/...`（有数据）两份，直接相加会让分母翻倍。`ops/coverage-check.ts` 按路径小写合并（取行数较大的那份）后再计算并卡门槛，报告落 `coverage/summary.md`。

## 2. E2E 主流程

`packages/e2e/src/main-flow.e2e.test.ts`，单测试内**连续 3 轮**完整链路（每轮新作品、新参考书）：

1. `POST /works` 新建作品
2. `PUT /settings` 出域确认
3. `POST /works/:id/refs` 上传 txt（3 章）→ `POST /refs/:id/parse` → 断言 `status=ready`、章节数 ≥3
4. `POST /works/:id/archives` 抽取 → 断言 run `completed`、逐章收据 ≥3、档案含「林晚/沈鸦」、关系/世界观/文风齐全
5. `GET /works/:id/entity-proposals` → `POST /entity-proposals/:id/approve` → `GET /works/:id/bible` 断言实体已入圣经
6. L0 → L1 → L2 逐级创建并确认
7. `POST /chapters` 建章 → `POST /chapters/:id/generations` → drain → 断言 `completed`、版本与 usage
8. `POST /chapters/:id/adopt` 采纳
9. `POST /works/:id/export`（txt/全量）→ 轮询 `GET /exports/:id` → `GET /exports/:id/download` 断言正文包含角色名

**硬化措施**
- 进程内把 `globalThis.fetch` 替换为「计数 + 抛错」桩，测试结束断言 `realNetworkCalls === 0`；生成与抽取全部走 `FakeProvider`（`NOVEL_FAKE_MODEL=1`）。
- 数据隔离：`withTestDb()`（PG 5433 独立 schema）＋ `mkdtemp` 数据目录；结束清理。
- 单 fork 串行（本机 fs 垫片约束），固定剧本，3 轮实测每轮 ≈1.0s，无 flaky。

## 3. 与任务书口径的差异（需登记）

| 任务书要求 | 实际实现 | 原因 |
|---|---|---|
| Playwright + `--repeat-each=3` | Fastify `inject` 走**同一套路由与用例**，单测内循环 3 次 | 本机未安装 Playwright 浏览器；接口级 E2E 已覆盖「新建→…→导出」全部契约，且零网络。`playwright.config.ts` 保留（已固定 5173/7801 与 `NOVEL_FAKE_MODEL=1`），UI 级 spec 待 CI 有浏览器时补 |

> 注意：接口级 E2E **不覆盖** UI 交互（编辑器、合并弹窗、无障碍）；那部分由 `Workspace.test.tsx` / `App.test.tsx`（axe）覆盖。

## 4. 复现

```bash
pnpm test:coverage   # 覆盖率 + 门槛（失败时退出码 1）
pnpm e2e             # E2E 门禁：主流程 3 连跑 + 12 项冒烟清单（v1.2 起）
pnpm test            # 全量（含集成/E2E/UI）
```

环境前提：PG 5433（`novel_agent_test`）与 Redis 6380 已启动（`pnpm test:env-up`）。

## 5. 追加（2026-10-23，v1.2）

`pnpm e2e` 从「只跑 `main-flow.e2e.test.ts` 一条」改为跑 `packages/e2e` 整个目录，纳入 `S3-APP-01` ⑦ 的 12 项冒烟清单（`desktop-smoke.e2e.test.ts`，12 项各 1 条 + 真实网络 0 次，共 13 条）。当前读数：**2 文件 / 14 条全绿，14.73s**；备份与恢复两项跑真 `pg_dump` / `pg_restore --clean`，只打 `127.0.0.1:5433/novel_agent_e2e`（连接串在用任何备份动作前先由 `assertE2eDatabase` 校验，另有 `probes/guard.test.ts` 的静态断言盯住源码，防止退化成连开发库）。
