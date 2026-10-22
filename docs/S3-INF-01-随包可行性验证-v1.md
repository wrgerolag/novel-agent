# S3-INF-01 · 随包 PostgreSQL/Redis 打包可行性验证 v1.0

| 项目 | 内容 |
|---|---|
| 文档名称 | S3-INF-01-随包可行性验证-v1.md（文件名固定，文内版本递增） |
| 版本 | v1.0 |
| 日期 | 2026-10-22 |
| 上游 | 《任务分解与分工》**v1.9** 的 `S3-INF-01`（验收 ①~⑥）；《架构设计》**v1.8** 的 ADR-15（壳）、ADR-20（Redis 角色）、ADR-21 路径 A（随包捆绑）、§11 部署前提、§6.1 `db_listen_scope`；《PRD》v1.4 FR-21 |
| 复现 | `pnpm desktop:preflight`（全项）/ `--mode=bundle\|native\|ports\|initdb\|portable`；机器可读结果落 `bench/reports/{date}-{gitSha}-desktop-preflight.json` |
| 测量环境 | **开发机**（Windows 10+ x64、SSD、PG 16.10 官方安装版、Redis 8.6.3 cygwin 构建、Node 22、pnpm workspace）。**不是干净机器**，因此凡「首次安装/无运行库/杀软」相关结论一律标 `observe` |

> 口径纪律（架构 §附录 H.1 与任务分解 §9）：**实测** = 本报告给出的可复现数值；**推算** = 由实测值乘已知系数，写明假设；**未测** = 需要安装包或干净机器，不得写成已通过。

## 1. 结论摘要

| 验收项 | 结论 | 依据 |
|---|---|---|
| ① 可运行最小包（electron-builder + fork 服务子进程 + 就绪探测） | **未测（observe）** | 依赖链已实测为「无需编译」，但 `electron` / `electron-builder` 尚未安装，无包可测。复现命令见 §5 |
| ② 无原生模块 | **实测通过** | 生产依赖闭包 99 个包：**0 个含 `.node`、0 个带 install 脚本、0 个解析失败** → 安装期内不需编译 `.node`，未触发「视为阻塞」条件 |
| ③ 随包捆绑实证 | **部分实测** | 体积、initdb 耗时、端口降级、**PG/Redis 子集独立目录真起真停**均已实测；安装包压缩后增量与卸载残留未测 |
| ④ Redis 兼容性专项 | **本机实测通过 / 干净机器未测** | 随包子集启动成功：`PONG`、`appendonly yes`、`aof_enabled:1`、AOF 目录落地；**并把 §3 的 cygwin 路径写法补成随包可用（绝对路径必须转 `/cygdrive`，正斜杠不救）**。Memurai 等替代方案未评估 |
| ⑤ ADR-15 推翻条件判定 | **未测（observe）** | 冷启动与常驻内存只能在打包后测；无数据即不判定，也不转 Tauri |
| ⑥ 阻塞上报与重估 | **1 项待决（§4 VC++ 运行库）+ 1 项已定位并落码的写法（§3 cygwin 路径）** | 均给出默认处置建议与影响面，不「先写着看」 |

**S3-INF-01 整体判定：`observe`**（本机可测部分全部达标并已留证；①⑤ 与 ④ 的干净机器部分需真实安装包/干净环境才能收口）。

## 2. 实测数据

### 2.1 随包子集体积（`--mode=bundle`，实测）

| 组 | 内容 | 未压缩体积 |
|---|---|---|
| PG 可执行（8 个） | `initdb` / `postgres` / `pg_ctl` / `pg_isready` / `psql` / `pg_dump` / `pg_dumpall` / `pg_restore` | 10.7 MB |
| PG `lib/**` | libpq、ICU、`pg_trgm` / `pgcrypto` / `uuid-ossp` / `vector` 等 DLL | 26.8 MB |
| PG `share/**` | `postgres.bki`、system catalog SQL、`extension/*.control+*.sql`、时区、错误信息 | 29.2 MB |
| **PG 小计** | 整目录收 `lib` 与 `share`（逐文件挑会踩「扩展装了但 `CREATE EXTENSION` 找不到」的坑） | **66.8 MB** |
| Redis | `redis-server.exe` 5.5 + `redis-cli.exe` 1.1 + 8 个 cygwin 运行库 13.2 | **19.8 MB** |
| **合计** | 清单缺件项 0 | **86.5 MB** |

裁剪决策：`redis-check-aof/rdb`、`redis-sentinel` 各为 5.5 MB 的服务端副本，合计 16.6 MB；因 ADR-20 已定「Redis 非正确性依赖，丢了从 PG 重建」，**不进包**。
未收进包的安装内容：`pgAdmin 4`、`include`、`installer`、`data` 模板等（整个 PG 目录实测 6,488 MB，可见清单裁剪的必要性）。

安装包增量（推算）：NSIS/LZMA 对已含压缩产物的混合目录按 0.5~0.6 计 → **约 43~52 MB**；Electron 45.0.0 `win32-x64` 运行包实测 content-length = **158,223,852 B（151.2 MiB）**，故总安装包量级约 **190~210 MB**。
**与任务表「安装包增量 预期 +150~180MB」不同口径**：150~180MB 是「整个壳+捆绑」的量级，而纯存储二进制的增量按实测只占 43~52 MB。真实压缩率与总体积须等 ① 出包后回填，本行不得当实测用。

### 2.2 initdb 首次初始化耗时（`--mode=initdb`，实测五次）

| 次序 | 1 | 2 | 3 | 4 | 5 |
|---|---|---|---|---|---|
| 耗时 | 8.4 s | 8.2 s | 7.0 s | 7.7 s | 7.5 s |

判定：**五次全部达标**（留档 JSON 取最后一次 7.5s）。

- 判定线：目标 30–60 s，>90 s 视为阻塞 → 本机**远低于目标下界**，`--auth=trust --encoding=UTF8 --locale=C`，只初始化不启动 postmaster，目录用完即删（五次 `cleaned: true`）。
- 结论：ADR-21 认下的「首启 initdb 30–60 s」在 NVMe/SSD 开发机上是**保守估计**；首启向导仍需进度条（机械盘与杀软扫描下会显著变长，干净机器未测）。

### 2.3 端口占用与自动分配（`--mode=ports`，实测）

本机实测占用：`5432`（用户 PG 服务）、`5433`（QA 测试集群）、`6379`（开发 Redis）、`6380`（QA Redis）。

`planPorts()` 结果：**PG 5434 / Redis 6381**，`blocked = []`，提示文案为「…5432 已被占用，改用 5434；…6379 已被占用，改用 6381。端口会写入运行时配置，下次启动沿用。」

规则（`ops/lib/desktop-bundle.ts`；`ops/lib/desktop-bundle.test.ts` 共 12 条，其中端口 6 条）：
- 阶梯 PG `5432→5434→5435→5436→5437→5438`、Redis `6379→6381→…→6385`；
- **永不选 QA 预留的 5433/6380**（与测试纪律同口径）；
- 顺序固定不随机（随机端口 = 用户下次启动连不上自己的库）；
- 阶梯耗尽 → `blocked`，首启**停在提示页**，不自编端口；
- **一次性实例（本预检自己起的 PG/Redis）另走 `sparePort()`：从阶梯第 2 档起取，永远跳过默认 5432/6379**。理由：验证脚本抢走默认端口，用户装正式版时会看到「端口已被占用」，排查成本落在人身上；本轮实测因此仍是 5434/6381。

### 2.4 随包子集真起真停（`--mode=portable`，实测）

| 步 | 结果 |
|---|---|
| 拷贝 66.8 MB PG 子集到 `%TEMP%` 独立目录 | OK |
| `initdb` → 追加首启 `postgresql.conf`（`port=5434`、`listen_addresses='localhost'`） | OK |
| `pg_ctl start`（**子进程方式，未注册 Windows 服务**）+ `pg_isready` 接受连接 | OK |
| `SELECT version()` | `PostgreSQL 16.10, compiled by Visual C++ build 1944, 64-bit` |
| `CREATE EXTENSION pg_trgm / pgcrypto / vector` | **三项全部 OK**（证明 `lib` + `share/extension` 整目录收法是充分的） |
| `pg_ctl stop -m fast` + 目录删除 | OK，`stoppedAndCleaned: true` |
| 拷贝 19.8 MB Redis 子集 → 生成 conf → 启动 | **修复 §3 后** OK：`PONG`、`appendonly yes`、`aof_enabled:1`、`appendonlydir` 落地 |
| `shutdown nosave` + 目录删除 | OK，`stoppedAndCleaned: true` |

Windows 下 PG 随包启动方式已由实测确定为 **`pg_ctl` 子进程**（ADR-21 路径 A 落地；不注册服务 = 不需要管理员权限，卸载无服务残留）。

**这套起停能力受既有护栏约束管**：`packages/storage/src/probes/guard.test.ts` 有一条「谁能发 `pg_ctl`」的白名单。本轮把两个新文件按**不同性质**收进去，并各加一条可机检的约束，而不是只挂名字：

| 文件 | 允许理由 | 机检约束 |
|---|---|---|
| `ops/lib/desktop-bundle.ts` | 只在清单里出现 `pg_ctl.exe` 这个**条目名**（随包要带的文件），不执行任何东西 | 源码内不得出现 `child_process` / `execFileSync` / `spawn(` |
| `ops/desktop-preflight.ts` | 真起 postgres，但只允许在 `%TEMP%` 新建的一次性目录上操作 | 必须含 `mkdtemp(join(tmpdir()`；不得引用 `PostgreSQL/16/data`；PG 与 Redis 都必须经 `sparePort(...)` 取端口（不许抢 5432/6379） |

## 3. 随包启动必须处理的 cygwin Redis 路径口径

**已知前提**：`ops/lib/redis-dev.ts` 里已留有一条 2026-10-20 的实测注释——cygwin 程序传 Windows 绝对路径会被拼成
`/cygdrive/d/code/book/D:/code/book/ops/redis-dev.conf` 而打不开，当时的规避是「`cwd` = 仓库根 + **相对** conf 路径」。

**本轮补充实测**（开发机，随包形态）：随包 conf 必然落在 `%LOCALAPPDATA%`，相对路径规避不再适用，于是把三种写法都跑了一遍：

| 传给 `redis-server.exe` 的 conf 参数 | 结果 |
|---|---|
| `C:\Users\…\redis.conf`（反斜杠绝对路径） | `exit 1`，`Fatal error, can't open config file '/cygdrive/d/code/book/C:\Users\…'` |
| `C:/Users/…/redis.conf`（正斜杠绝对路径） | 同样 `exit 1`，同样被当相对路径拼接 |
| `/cygdrive/c/Users/…/redis.conf` | **启动成功**：`PONG`、`appendonly yes`、`aof_enabled:1`、`appendonlydir` 落地 |

两个额外事实值得记：正斜杠形态**也**不救（很多人以为换成 `/` 就行）；错误消息打在 **stdout 而非 stderr**，`stdio: 'ignore'` 会把它整个吞掉——预检因此把子进程输出落文件再取尾部。

**处置**（已落代码）：新增单点转换 `toCygdrivePath()`（`C:\x` → `/cygdrive/c/x`；已是 POSIX、UNC 或相对路径原样返回），conf 参数与 conf 内的 `dir` 都过它；由 `ops/lib/to-cygdrive.test.ts` 3 条单测锁定。S3-APP-01 的 `service-host.ts` 必须复用该函数，不得再写一份 `replace`。

**未证**：「干净 Windows 机器上 cygwin Redis 是否有 fork/bgsave 类问题」。本机侧我只验到 **随包子集能起、AOF 开着（`aof_enabled:1`）、能 `shutdown`**；`kill -9 → 重启 → 键还在` 那类冒烟属 `pnpm ops:aof-smoke`（AR-08 口径），本轮未重跑，不并入本节证据。

## 4. 待决项：PG 依赖机器上的 VC++ 运行库

实测：`C:/Program Files/PostgreSQL/16/lib` **不含** `vcruntime140*.dll` / `msvcp140.dll` / `ucrtbase.dll`；本机 `System32` 四个都在（装过 VS/PG 运行库）。
即：**未装 VC++ 2022 运行库的干净机器上，随包 `postgres.exe` 可能直接启动失败**——这正是 ⑥ 要求「立即上报」的那类风险。

默认处置建议（已按此准备数据，无需用户裁决即可继续验证）：**随包附带这 4 个 DLL（实测合计 2.3 MB）放进 `extraResources` 的 PG bin 目录**。理由：2.3 MB 换掉一个「装不上就完全起不来」的外部前提，代价可忽略；微软分发许可允许应用自带运行库。
反方案（要求用户先装运行库）会把安装失败模式变成用户侧排障，与 FR-21「双击即可运行」相悖，不采纳。

## 5. 未测项与复现命令

| 未测 | 缺什么 | 复现/推进命令 |
|---|---|---|
| ① 最小包、安装包体积、冷启动、常驻内存 | 需要 `electron` + `electron-builder`（约 151 MB 下载，且会改根 `devDependencies` 与 lockfile） | `pnpm add -D -w electron electron-builder` 后按 ADR-15 写 `apps/desktop/src/main` + `service-host.ts`（`fork` 服务子进程 + 就绪探测），再 `pnpm --filter @novel/desktop build` 出包计时 |
| ⑤ ADR-15 推翻条件 | 同上 | 冷启动：双击到首帧计时（目标 ≤3s）；常驻内存：任务管理器/`process.memoryUsage()` 采样（目标 ≤400MB） |
| ④ 干净机器 Redis | 需要一台无 PG/Redis/VS 运行库的 Windows 机器 | 在干净机跑 `pnpm desktop:preflight`，比对 §2.2/§2.4 数值；`redis.conf` AOF 冒烟用 `pnpm ops:aof-smoke` |
| 卸载残留与数据目录保留 | 需要真实安装包 | 按 `planRetention()` 判定：卸载保留 `pgdata/redis/backups`，只删 `logs/runtime.json`（`desktop-bundle.test.ts` 的目录布局 1 条 + 两分支保留策略 1 条已锁） |
| 自动更新、`safeStorage` | 需要包与签名/机器 | 更新方案候选 `electron-updater`；`safeStorage` 需实测 DPAPI 可用性后才能替换 `MemoryVault` 的桌面态 |

## 6. 与既有文档的口径差（只登记，不擅改）

1. 任务分解 ③ 的「安装包增量 预期 +150~180MB」与实测「存储二进制未压缩 86.5 MB / 压缩后约 43~52 MB」不同口径（前者像总量）。等 ① 出包后用真实数值一次性收口，不提前改验收线。
2. ADR-21 的「首启 initdb 30–60s」在开发机实测 7–8.4s；保留该区间作为**上界保护**（机械盘/杀软下仍可能落入），不据此缩小首启向导的进度设计。
3. PRD 附录 7.4 的样本区间与 FR-05 段数无关注释见架构 v1.8（本文件不涉及）。

## 7. 变更记录

| 版本 | 日期 | 变更 |
|---|---|---|
| v1.0 | 2026-10-22 | 首版：②③④ 的本机实测数据（子集 86.5 MB、initdb 7–8.4s、端口降级 5434/6381、PG/Redis 子集真起真停 + 三扩展可建）；①⑤ 与 ④ 干净机器部分列为未测并给复现命令；§3 把 2026-10-20 已记录的 cygwin 路径规避补成随包可用的 `/cygdrive` 口径并落 `toCygdrivePath()`；§4 登记 PG 依赖机器 VC++ 运行库的待决项（含 2.3 MB 自带方案）；§6 登记两处与任务表/ADR 的口径差 |
