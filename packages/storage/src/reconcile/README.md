# reconcile/ — PG↔Redis 对账（ADR-07 落地说明）

## 两个入口

| 入口 | 何时跑 | 做什么 |
|---|---|---|
| `reconcileOnBoot` | 启动序第 6 步（listen 之前） | 暴力复位：活跃生成→aborted、generating 章节→draft、running 任务→paused、按 PG 重建 `queue:wake`、清孤儿租约 |
| `reconcileTick` | 任务引擎每 30s（手动走 `POST /ops/reconcile`） | 只修偏：a) running 缺租约→重取 b) heartbeat 超时→paused c) queued 多于 wake→重建 d) 非 running 的租约→DEL |

返回 `{repaired, drifted, details, invariants}`：`drifted` 是**发现**数、`repaired` 是**改掉**数，两者不等说明有修不动的项（details 带原因）。

## 与 ADR-07 原文的两处修正（有意为之）

1. **孤儿生成的判定放宽**：ADR 原文是「活跃 generation 且其 task 不在 running」。但 boot 时**任何 running 任务都是上次进程的遗物**（第 1 步会把它复位成 paused），按原文写会在复位后立刻制造一批新孤儿 → 不变式 I5 必失败。因此 boot 期一律把活跃 generation 置 `aborted`（`abort_reason='orphan_boot'`）。
2. **`queue:delayed` 不重建**：ADR 的重建伪码引用 `tasks.retry_at / next_retry_at`，当前 schema（§5.2）没有这两列，重试调度归 S2。`ops/redis-rebuild` 如实报告 `delayedRebuilt: 0` 并说明原因，**不伪造一个空含义的集合**。

## POC-06 五场景 → 测试映射

| 场景 | 用例 |
|---|---|
| ① 入队后 FLUSHDB | `reconcile.integration.test.ts` → `POC-06 ①`（tick c 重建条数 == queued） |
| ② 运行中杀 Redis | 同上 → `POC-06 ②`（三原语全降级、PG 零变化、恢复后重取租约） |
| ③ 杀进程重启 | 同上 → `POC-06 ③`（任务 paused、生成 aborted、章节 draft、版本不重复） |
| ④ running 与租约不一致 | 同上 → `POC-06 ④`（tick a/b/c/d 各自修好） |
| ⑤ 两 runner 抢同一任务 | 同上 → `POC-06 ⑤`（SET NX，恰好一个赢） |

真实 Redis 的协议层验证（LPUSH/BRPOP、SET NX PX、PEXPIRE、PUBLISH、FLUSHDB）由 `pnpm ops:queue-smoke` 承担——替身证明不了 cygwin Redis 上的真实语义。

## 命令

```bash
pnpm ops:reconcile --target=dev --json   # 手动对账（tick 默认；--mode=boot 走复位口径）
pnpm redis:rebuild --target=dev          # 从 PG 一键重建 queue:wake（只清本项目键空间）
pnpm ops:queue-smoke --target=dev        # 真实 Redis 三原语冒烟（会自起 6379）
```

## 不变式 I1–I5

全部有可执行 SQL（`invariants.ts`），`GET /ops/reconcile` 直接返回判定结果：

- I1：租约集合 ∩ PG 非 running = ∅（并拒收非 uuid 脏租约）
- I2：`task_steps.status='done'` ⇒ `result_version_id` 非空且能 JOIN 到 `chapter_versions`
- I3：`running=0 → leases=0`；`running≥1 → leases ≤ running`
- I4：`done_units ≤ total_units`；跨重启单调性用 `snapshotProgress` + `diffProgress` 比对
- I5：无「活跃 generation 的 task 不在 running」，无「generating 章节但无活跃 generation」
