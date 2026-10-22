# ops/fault —— 故障注入工具箱（S2-QA-03）

> 纪律：**只允许 5433 PG / 6380 Redis 测试实例**。禁止 5432/6379、禁止 `postgresql-x64-16`、禁止裸 `pg_ctl stop`。
> 所有破坏性脚本执行前都会打印「影响的实例/库/连接数」；未加 `--yes` 一律 dry-run。

| 工具 | 作用 | 用法 |
|---|---|---|
| `guard.ts` | 安全护栏（端口/库名/系统服务/裸 pg_ctl） | 被其他脚本与单测引用 |
| `pg-stop.ts` | 5433 测试集群：`plan` / `terminate`（踢当前库连接）/ `stop-immediate`（崩溃档） | `tsx ops/fault/pg-stop.ts --action=plan`；破坏性动作加 `--yes`，stop-immediate 必须 `--data-dir` |
| `redis-stop.ts` | 6380 测试实例：`plan` / `shutdown`（NOSAVE）/ `kill`（按 pidfile） | `tsx ops/fault/redis-stop.ts --action=plan`；AOF 恢复验证走 `pnpm ops:aof-smoke` |
| `proxy.ts` | 断网代理：`502` / `timeout` / `pass` | `tsx ops/fault/proxy.ts --mode=502 --port=7899` |
| `ratelimit.ts` | 限流注入：前 N 次 429，之后成功 | `tsx ops/fault/ratelimit.ts --fail-first=3 --port=7898` |
| `badfiles.ts` | 坏文件生成器（4 类） | `tsx ops/fault/badfiles.ts --out=fixtures/bad` |
| `../ai08-crash.ts` | kill -9 harness（app/db 两档，固定 seed、3–120s 均匀抽样） | `tsx ops/ai08-crash.ts --mode=app --profile=real`；报告含恢复率/重复版本数/重复计费数 |

ENOSPC 注入走 `packages/storage/src/probes/fakes` 的 `FakeDiskProbe`（已有单测覆盖），无需命令行。
