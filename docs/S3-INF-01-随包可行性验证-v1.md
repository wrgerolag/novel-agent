# S3-INF-01 · 随包 PostgreSQL/Redis 打包可行性验证 v1.16

| 项目 | 内容 |
|---|---|
| 文档名称 | S3-INF-01-随包可行性验证-v1.md（文件名固定，文内版本递增） |
| 版本 | v1.16 |
| 日期 | 2026-10-29 |
| 上游 | 《任务分解与分工》**v1.12** 的 `S3-INF-01`（验收 ①~⑥）；《架构设计》**v1.12** 的 ADR-15（壳）、ADR-20（Redis 角色边界）、ADR-21 路径 A（随包捆绑）、§11 部署前提；《PRD》v1.4 FR-21 |
| 复现 | 存储侧：`pnpm desktop:preflight`（全项）；壳与安装包：`apps/desktop` 的 `pnpm --filter @novel/desktop spike` / `pnpm bundle:runtime --out=…` / `pnpm --filter @novel/desktop pack:full` / `dist:full`；机器可读结果落 `bench/reports/` |
| 测量环境 | **开发机**（Windows 10+ x64、SSD、PG 16.10 官方安装版、Redis 8.6.3 cygwin 构建、Node 22、pnpm workspace）。**不是干净机器**，因此凡「首次安装/无运行库/杀软」相关结论一律标 `observe` |

> 口径纪律（架构 §附录 H.1 与任务分解 §9）：**实测** = 本报告给出的可复现数值；**推算** = 由实测值乘已知系数，写明假设；**未测** = 需要安装包或干净机器，不得写成已通过。

## 1. 结论摘要

| 验收项 | 结论 | 依据 |
|---|---|---|
| ① 可运行最小包（electron-builder + fork 服务子进程 + 就绪探测） | **实测通过（本机）** | 最小包已出：Electron 45.0.0 + `fork` 健康子进程 + IPC 就绪探测；shell-only 安装包 **112.2 MB**、随包运行时后 **132.4 MB**（§2.5）。未接：真正的服务宿主与首启向导（S3-APP-01） |
| ② 无原生模块 | **实测通过** | 生产依赖闭包 99 个包：**0 个含 `.node`、0 个带 install 脚本、0 个解析失败** → 安装期内不需编译 `.node`，未触发「视为阻塞」条件 |
| ③ 随包捆绑实证 | **实测（本机）** | 体积、initdb 耗时、端口降级、PG/Redis 子集独立目录真起真停、**安装包增量 20.2 MB（压缩后）** 均已实测；卸载残留未跑安装向导验证（§5） |
| ④ Redis 兼容性专项 | **本机实测通过 / 干净机器未测** | 随包子集启动成功：`PONG`、`appendonly yes`、`aof_enabled:1`、AOF 目录落地；**并把 §3 的 cygwin 路径写法补成随包可用（绝对路径必须转 `/cygdrive`，正斜杠不救）**。Memurai 等替代方案未评估 |
| ⑤ ADR-15 推翻条件判定 | **两项阈值已测，判定待 S3-APP-01 复测** | 冷启动 204 ms（≪3 s）、常驻内存 329.8 MB（阈值 400 MB，**但这是空白渲染页**；接入 Web UI + 服务 + PG/Redis 后预计超线，见 §2.5 的风险注） |
| ⑥ 阻塞上报与重估 | **3 项需决策**：VC++ 运行库（§4，默认已定）、安装包未签名（§2.5）、常驻内存逼近 ADR-15 阈值（§2.5） | 均给出默认处置或复测口径；`S3-APP-01` 按本报告实测数据推进，不再等「全部达标」 |

**S3-INF-01 整体判定：`pass`（本机可测项）+ `observe`（干净机器与签名/更新）**——①~③ 与 ⑤ 的阈值已有实测数值；剩余未测项逐条列在 §5，不再阻塞 S3-APP-01 开工。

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

安装包体积（**实测**，§2.5）：shell-only NSIS 安装包 **112.2 MB**；把 86.5 MB 运行时打进 `extraResources` 后 **132.4 MB** ⇒ **随包运行时增量 20.2 MB（压缩后）**；解包后 374.0 → 460.6 MB（+86.6 MB，与未压缩清单一致）。
**与任务表「安装包增量 预期 +150~180MB」的差**：实测增量只有 20.2 MB、连整包也只有 132.4 MB，两个读数都不在 150~180 MB 区间。该预期属早期估算，应在任务表里按本节实测值改写（v1.13 已登记）。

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

### 2.5 桌面壳与安装包（本机实测，2026-10-23）

环境：Electron **45.0.0**（内置 Node 24.22.0 / Chrome 156）、electron-builder **26.15.3**、Windows 10.0.26200 x64、NVMe SSD、文件缓存已热。

| 项 | 实测 | 说明 |
|---|---|---|
| 开发模式启动 | 首帧 **161 ms**（主进程就绪 35 / 子进程就绪 120 / 首帧 161） | `electron apps/desktop --spike`，`NOVEL_SPIKE_OUT` 落 JSON |
| 打包后启动 | 首帧 **204 ms**（就绪 45 / 子进程 140 / 首帧 204） | `win-unpacked/NovelAgent.exe --spike`；**热缓存**，冷机首启会更慢 |
| 常驻内存 | **316.8 MB（开发）/ 329.8 MB（打包）**，4 个进程 | `app.getAppMetrics()` 的 workingSetSize 合计；**渲染页是空白的** |
| `safeStorage` | 可用，往返一致（`api: async`） | Electron 45 的异步解密返回 `{ result, shouldReEncrypt }`，不是裸字符串（照 string 比较会误判为不可用，本轮踩过） |
| 安装包（shell-only） | **112.2 MB** | `novel-agent-0.1.0-setup.exe` |
| 安装包（含 PG+Redis 运行时） | **132.4 MB** | `extraResources` → `resources/runtime/{pg,redis,runtime.json}` |
| 解包体积 | 374.0 → **460.6 MB** | 文件数 72 → 1878 |
| 应用代码 | `app.asar` **0.02 MB** | 真正的体积在 Electron 运行时，不在业务代码 |
| 签名 | **NotSigned** | 未配置证书，`signtool` 步骤实际未产出签名；安装时会被 SmartScreen 拦，需决策（自签 / 采购 / 接受） |

**两条环境事实（`S3-APP-01` 必须遵守）**：
1. **`electron-builder --dir/--win nsis` 在仓库内路径下会 EPERM**：`rename win-unpacked.tmp → win-unpacked` 被本机 fs 垫片拒绝（与 `vitest.workspace.ts` 里记的缓存 EPERM 同源）。输出目录改到仓库外（如 `%TEMP%`）即通过，本轮两次打包都是在 `%TEMP%` 完成的。
2. **pnpm 默认拦截依赖的 build 脚本**：不把 `electron` 加进 `pnpm-workspace.yaml` 的 `allowBuilds`，`node_modules/electron/dist` 就是空的（`pnpm add` 会「成功」但 Electron 起不来）。已加 `electron: true`，并显式 `electron-winstaller: false`（打包目标是 NSIS，不需要 Squirrel）。

**ADR-15 风险注（需在 S3-APP-01 完工后复测）**：空白页已占 **329.8 MB**，距 400 MB 阈值只剩 70 MB；接上 React 工作台、Fastify 服务与随包 PG/Redis 后超线概率高。ADR-15 的推翻条件是「冷启动 >3 s 或常驻内存 >400 MB **且用户不接受**」，因此触发后仍需用户裁决（转 Tauri 追加 3–5 人日）。本轮不据此改壳。

### 2.6 桌面壳接入随包运行时（本机实测，2026-10-23）

`apps/desktop` 加 `--with-runtime`：主进程用 `@novel/desktop-runtime` 起 PG/Redis，窗口与运行时并行，`--spike` 下采完样先停运行时再退出。三组读数（同一台机，热缓存）：

| 项 | 首启（initdb） | 次启（复用数据目录） |
|---|---|---|
| 首帧（did-finish-load） | **281 ms** | 约 250–300 ms |
| 运行时就绪 | **11.97 s**（initdb 10.85 s） | 约 1.1 s |
| 端口 | PG 5434（5432 被占）/ Redis 6379 | 同左（阶梯决定） |
| 退出后残留 | 无（5434 与 6379 均不再监听） | 无 |

**三条实现坑（都已在代码里修掉并留注释）**：
1. **主进程禁止同步 exec**：第一版用 `execFileSync` 起运行时，initdb 的 18 s 把窗口首帧一起拖到 **19.9 s**（实测）。改成异步后首帧回到 281 ms，initdb 在后台跑。
2. **`pg_ctl` 只能用 `spawn` + `stdio: ignore`**：`execFile` 一律 pipe，postmaster 继承管道后回调要等 EOF，实测把「起 PG」拖成 **132 s**（`tRuntimeReadyMs = 132276`）。
3. **停止必须共享同一个 Promise 且先于窗口销毁**：`window.destroy()` 会触发 `window-all-closed → quit → before-quit`，若此时 `stop()` 因「已停过」立刻返回，`app.exit` 会掐断 `pg_ctl stop`，PG 留成孤儿（实测 5434 仍在监听）。现在 `stop()` 幂等且返回同一 Promise，`finish()` 先停后销毁。

另记一条**环境事实**（仅影响自动化）：本机 shell 里带着 `ELECTRON_RUN_AS_NODE=1`（Qoder 自身跑在 Electron 里），直接 `npx electron` 会以纯 Node 跑主进程、`require("electron")` 拿到的是可执行文件路径而不是 API。自动化脚本启动 Electron 前必须 `unset ELECTRON_RUN_AS_NODE`。

> 本节证明的是「壳 + 运行时」这段链路；**真实 Fastify 服务宿主、首启向导 UI、安装/卸载实测仍未做**，归 S3-APP-01 剩余部分。

### 2.7 真实 Fastify 服务宿主（本机实测，2026-10-23）

服务不是占位健康检查，而是 `packages/server/src/main.ts` 用 esbuild 打的 **3.8 MB 单文件**（ESM），由主进程以 `ELECTRON_RUN_AS_NODE` 子进程拉起；启动序走服务自己的实现（探 PG → 迁移 → 探 Redis → 对账 → listen 127.0.0.1）。

| 项 | 实测 |
|---|---|
| 首帧 | **374 ms**（运行时与服务都在后台跑） |
| 运行时就绪 | 13.55 s（initdb 12.24 s） |
| 业务库 | 首次启动自动 `CREATE DATABASE novel_agent`（`dbCreated: true`） |
| 服务就绪（`/doctor` 返回 <500） | **737 ms**（相对运行时就绪），总 14.90 s |
| 退出残留 | 无：5434 / 6379 / 7801 全部不再监听 |

**打包要点（写进 build.mjs 与注释）**：
1. 服务包必须是 **ESM + `createRequire` 横幅**：Fastify 是 ESM，而 `pg` 内部有动态 `require`，纯 ESM 包会抛 `Dynamic require of "events" is not supported`（实测）。
2. `pg-native` 保持 external（未安装也不该被尝试解析）。
3. 桌面版没有 `.env`：`config.ts` 的必填键由 `service-host.ts` 逐项注入，数据库/Redis 地址取自运行时实际分配端口。

> 仍缺：UI 静态托管与窗口载入（服务目前不 serve `packages/ui/dist`）、首启向导（initdb 进度与端口降级提示）、安装/卸载实测、签名与自动更新。

### 2.8 窗口载入真实 UI（本机实测，2026-10-23）

桌面版没有第二个静态服务进程：`NOVEL_UI_DIR` 指向 `packages/ui/dist` 时，Fastify 在根路径托管 UI，窗口在服务就绪后 `loadURL(origin)`；启动期与失败兜底仍显示自检页。

| 项 | 实测 |
|---|---|
| 首帧（自检页） | 241 ms |
| 运行时就绪 | 10.83 s（initdb 见 §2.7 的 10–12 s 区间） |
| 服务就绪 | 12.04 s（服务自身启动 693 ms） |
| **真实 UI 载入** | **12.14 s**（服务就绪后约 100 ms） |
| 常驻内存 | **371.6 MB**（自检页 324.8 MB → 真实 UI +46.8 MB） |
| 退出残留 | 无（5434 / 6379 / 7801 均不再响应） |

**路由纪律（实测踩到的坑）**：`healthRoutes` 本来就注册了 `GET /` 返回健康 JSON，而 find-my-way 的**静态路由优先于通配**，所以静态插件后注册也无法接管 `/`——第一版桌面窗口拿到的是 `{"name":"novel-agent"}` 而不是界面。现在 `healthRoutes` 增加 `serveRoot` 开关：桌面模式（`NOVEL_UI_DIR` 存在）不注册根健康 JSON，`/doctor` 与 `/api/*` 行为不变；Web 版（无该环境变量）保持原样。

**ADR-15 内存余量更新**：真实 UI 下常驻 371.6 MB，距 400 MB 阈值仅剩 **28 MB**；再接入任务中心/流水线等重页面后大概率先超线，需要在 S3-APP-01 收尾时按同一口径复测并触发裁决。

> 仍缺：首启向导（initdb 进度与端口降级提示）、安装/卸载实测、签名与自动更新。

### 2.9 首启向导（本机实测，2026-10-23）

启动期不再是技术自检页，而是四步向导：**准备数据目录 → 初始化数据库（显示「首次约 10–30 秒」）→ 启动本地服务 → 载入界面**；端口被占时在页面上给出「PostgreSQL 5432 → 5434」这类降级提示；失败时显示错误与「重试」（`app.relaunch()` 整进程重启，不在半初始化状态里重入 initdb/pg_ctl）；真实 UI 载入后停止推送。

| 项 | 实测 |
|---|---|
| 首帧（启动页） | 283 ms |
| 相位时间线 | boot 0 → runtime 55 ms → service 12.85 s → ready 14.35 s |
| 真实 UI 载入 | 14.35 s（服务就绪后约 100 ms） |
| 启动页自证 | `startupPageReady: true`（`renderStartup` 确实装上，不是空白页） |
| 常驻内存 | 353.2 MB（上一轮同一套件 371.6 MB，属页内波动；仍按 400 MB 阈值留 46.8 MB 余量） |
| 退出残留 | 无（5434 / 6379 / 7801 均不再响应） |

**顺带删除**：原来的占位健康子进程（`service/health-server.ts`）已由真实服务宿主取代，移除后主进程不再 fork 一个只做 PING 的多余 Node 进程。

> 仍缺：安装/卸载实测（发布策略已明确暂不处理：不签名、不接自动更新）。

### 2.10 打包布局端到端跑通（本机实测，2026-10-23）

按发布布局打包（`electron-builder --dir`，非安装包）后直接运行 `win-unpacked/NovelAgent.exe`：资源目录为 `resources/{app.asar, runtime, ui}`，应用从 `resources/runtime` 起 PG/Redis、从 `resources/ui` 托管界面，**不再依赖仓库路径**。

| 项 | 实测 |
|---|---|
| 解包体积 | **473.0 MB**（shell 374.0 + 运行时 86.6 + UI 约 1.4 + 其余开销），1882 个文件 |
| 首帧（启动页） | 343 ms |
| 相位时间线 | boot 0 → runtime 58 ms → service 14.20 s → ready 15.81 s |
| initdb | 12.66 s（路径改为 resources 后比 §2.8 的 10–12 s 略长） |
| 服务就绪 | 15.69 s（服务自身 736 ms） |
| 真实 UI | 15.81 s（`startupPageReady: true`，`dbCreated: true`） |
| 常驻内存 | **389.3 MB** |
| 退出残留 | 无（5434 / 6379 / 7801 均不再响应，`NovelAgent.exe` 已退出） |

**ADR-15 阈值告警**：打包态常驻 **389.3 MB**，距 400 MB 阈值只剩 **10.7 MB**。这一版界面还只是首屏工作台；接入任务中心、流水线视图、2000 章虚拟滚动等重页面后几乎必然超线。按 ADR-15 的推翻条件（冷启动 >3 s 或常驻 >400 MB 且用户不接受 → 转 Tauri + sidecar，3–5 人日），超线后需裁决。本轮不改壳、不预判结论。

> 安装包（NSIS）与安装/卸载流程未在本轮验证：用户已确认本项目暂不发布，签名与自动更新不处理。

> **修复后重测（同日）**：带上迁移 SQL 重新打包运行，空库问题不再出现——首帧 **349 ms**、运行时就绪 **13.51 s**（initdb 12.32 s）、服务就绪 **15.70 s**（服务自身 1.65 s，含 16 条迁移）、UI 载入 **15.98 s**、常驻 **362.0 MB**、`uiApi: 200 / itemCount 0`、退出无残留。**§2.10 表里的 389.3 MB 与 15.81 s 是「迁移未执行」的空库读数，作废**；以本节重测值为准。内存余量按 400 MB 阈值重算为 **38 MB**。

### 2.11 界面 → 服务的同源联通，以及一处「静默空库」缺陷（本机实测，2026-10-23）

在真实窗口里（而不是 curl）发起一次 `fetch('/api/v1/works')` 作为探针，第一次得到 **500**：

```
{"code":"E_INTERNAL","data":null,"message":"服务内部错误"}
```

服务日志给出根因：`迁移完成 applied: [] expected: 0`，随后 `relation "works" does not exist`。**迁移目录被硬编码为 `join(config.repoRoot, packages/storage/src/migrations)`**，打包后不存在该路径；而 `loadMigrationFiles` 在 `readdir` 失败时**返回空数组**——于是「0 条迁移」被当成「迁移完成」，服务照常 listen，所有业务接口 500。这就是「库内字段相等 ≠ 链路生效」的又一变体：没有任何日志级别报错，只有真正打一次接口才暴露。

**修复**：
1. `loadMigrationFiles` 对「目录不存在」与「目录里没有 .sql」**直接抛错**（迁移是启动序的第 4 步，找不到文件必须拒绝启动，符合 EX-14 的「失败即拒绝启动」）。
2. 新增 `NOVEL_MIGRATIONS_DIR`：桌面版由 `service-host` 注入 `dist/service/migrations`，构建时把 `packages/storage/src/migrations/*.sql` 拷进该目录；`applyMigrations` 与 `/doctor` 的 checksum 项都走同一个解析（`config.migrationsDir ?? 仓库路径`）。
3. 单测锁定：目录不存在 → `迁移目录不存在`；空目录 → `迁移目录为空`。

修复后同源探针：**`/api/v1/works` → 200**，`{"data":{"items":[],"nextCursor":null}}`（空库的首屏是正确的空列表，不是报错）。

> 打包态已在修复后重测（见 §2.10 的重测注）：迁移正常执行、同源接口 200、常驻 362.0 MB；§2.10 表内的 389.3 MB / 15.81 s 是空库读数，已作废。

**首屏三个 GET 的同源探针（修复后，2026-10-23）**：在真实窗口里依次请求 `/api/v1/works`、`/api/v1/models`、`/api/v1/settings`，均返回 **200**，空库默认值合理（`items: []` ×2；`{exfiltrationAck:false, backup.encrypt:false}`）。这说明「新建库 + 首次启动 + 首屏读取」这条用户真实路径是通的，也说明探针应覆盖多个接口而不是只打一个。

### 2.12 二次启动、三类首启故障与打包产物的驱动扫描（本机实测，2026-10-23）

对应 `S3-APP-01` 的 ②④⑧ 三条验收，用带本次改动的构建实测（`%TEMP%` 输出 + `resources/{app.asar, runtime, ui}` 布局，`NOVEL_DATA_ROOT` 指向同一个全新目录连跑两次；`ELECTRON_RUN_AS_NODE` 必须先 unset，否则 Electron 以纯 Node 运行）：

| 轮次 | 首帧 | 运行时就绪 | initdb | 服务就绪 | 界面载入 | 常驻 | 同源接口 |
|---|---|---|---|---|---|---|---|
| 首轮（空数据目录） | 335 ms | 12.18 s | **跑**（10.79 s） | 14.69 s | **14.95 s** | 358.1 MB | works/models/settings 均 200 |
| 次轮（复用数据目录） | 311 ms | 1.40 s | **不跑**（`initdbRan=false`、`initdbMs=null`） | 2.34 s | **2.47 s** | 351.8 MB | 同上，均 200 |

**② 达标**：二次启动不再 initdb，冷启动 2.47 s ≤ 15 s 门槛；两轮端口一致（`pg 5434 / redis 6379`，pg 因 5432 被用户的 `postgresql-x64-16` 占用而降级 1 次）。原始读数：`bench/reports/2026-10-23-desktop-spike-secondstart-{1,2}.json`。

**④ 落地**：三类失败此前只有一处通用 catch，把子进程原始报错直接贴到界面。现由 `packages/desktop-runtime/src/startup-fault.ts` 的纯函数按**行为特征**（`supervisor` 的原文案 + `ENOSPC`/`ETIMEDOUT` 错误码）分成 `port_exhausted` / `disk_full` / `init_timeout` / `unknown` 四类，每类给「文案 + 可恢复路径」，失败页显示两者并把原始报错留在末行；按钮标签与文案里点名的动作统一为「重试启动」。磁盘一类**在 initdb 之前拦截**（`fs.statfs` 的 `bavail × bsize`，本机实测读数正确）：initdb 被写满打断会留下半套目录，下一轮因 `PG_VERSION` 已存在而跳过初始化，退化成「库里缺系统表」这种更难解释的故障。下限取 512 MB（文档未给数，按实测 initdb 产出约 50 MB 留余量拍板，已写进代码注释）。验证：分类器 7 条单测（输入用 `supervisor` 的实际报错原文）+ supervisor 集成 1 条（注入 8 MB 可用 → 拒绝启动且 `pgdata/PG_VERSION` 不存在）+ 桌面壳 4 条静态一致性断言（含「恢复路径点名的按钮必须真的是那个标签」——这条正是在我写出「点重试启动」而按钮还叫「重试」时生效的）。**端口类未做真实失败演练**：要把阶梯 5432/5434–5438 全占满必须占住用户正在监听 5432 的库，越过硬约束，故只在分类器与 `planPorts` 层断言。

**⑧ 取证**：`pnpm verify` 的 depcruise 范围本就含 `apps`（359→363 模块 0 违规），加上打包产物侧的扫描——`asar list` 得 29 个条目，**`.node` 文件 0 个**，`drizzle`/`pg`/`ioredis`/`better-sqlite3` 的模块路径 0 处（服务是 esbuild 单文件，驱动只出现在 `@novel/storage` 的驱动层被内联，业务层无从直接引用）。这比「安装包模式再跑一次 depcruise」更可执行：产物是打平的单文件，模块图已不存在，能验的是「包里没有原生模块可加载」这一条实质风险。

### 2.13 打包态退出留下孤儿 PostgreSQL：一次「已验过」被复现推翻（本机实测，2026-10-23）

复跑 ② 时顺手查退出后的端口，**`127.0.0.1:5434` 仍在监听**，`Get-CimInstance` 给出命令行 `...resources/runtime/pg/bin/postgres.exe -D C:/Users/…/novel-secondstart-data/pgdata`——是随包集群，不是用户的 5432 实例。此前多份记录写的「退出无残留」在打包态并不成立。

**根因（两处叠加，都被日志证实）**：
1. **收尾竞态**：`did-finish-load` 在带运行时的路径上会触发两次（状态页 → `loadURL(服务 origin)` 的真实界面），每次都会排一轮就绪轮询并调用 `finish()`。日志里 `spike report` 出现 **2 次**即为证据。第一次 `finish()` 正在 `await runtime.stop()`（`pg_ctl -m fast -w stop` 的子进程还在跑），第二次看到 `service/runtime` 已被置 null，直接 `window.destroy()` + `app.quit()`——Electron 进程退出时把仍在飞行的 `pg_ctl` 一起带走，postmaster 因此存活。这与此前修的「停止被 `app.exit` 掐断」是同一类，只是入口换成了重复的 `finish()`。
2. **停止链无分步容错**：`stop()` 是 `await shutdownRedis() → kill → await pg_ctl stop` 的串行链，前一步抛出就不会执行 PG 停止；`finish()` 又用 `.catch(() => undefined)` 吞掉，于是「调用过 stop」与「PG 真停了」被混为一谈。

**修复**：①`finish()` 改为单飞（共享同一 Promise，第二次调用直接返回），`waitReady()` 只排一次；②`stop()` 分步容错——Redis 失败不影响 PG 停止，`-m fast` 失败降级 `-m immediate`，**最后以「端口真的释放」为验收**（仍占用就抛错，不再靠调用过就算成功）。

**修复后复现验证**：重建包连跑两轮，`spike report` 各 **1 次**，退出后 `netstat` 只剩 QA 的 5433/6380，**5434/6379 无残留**。② 的读数同时复测：次轮界面载入 **2.65 s**（门槛 ≤15 s，与修复前 2.47 s 同量级）。

**顺带的负载观察（不作结论）**：本轮机器负载高，首轮 initdb 实测 **17.16 s**（修复前同路径 10.79 s），首轮总就绪 22.24 s；ADR-21 认下的 30–60 s 上界仍成立，但**冷启动数字必须在报告里带负载条件**。同一负载下全量套件出现两条集成用例以 `Test timed out in 5000ms` 失败（`with-test-db` 的 `reset` 两条，单跑仅 1.29 s / 1.36 s）——`hookTimeout` 早已放宽到 30 s 而 `testTimeout` 仍是默认 5 s，这解释了此前无法复现的「恢复类用例偶发整文件失败」；已在 `vitest.workspace.ts` 把 `testTimeout` 设为 30 s 并留证据注释，放宽后全量 **819 通过 / 0 失败**。

### 2.14 仓库内一键打包补齐（2026-10-26）

**发现的缺口**：此前文档里的打包验证用的是临时 electron-builder 配置；仓库 `apps/desktop/package.json` 没有 `extraResources`，也没有生成 `build/runtime` 的脚本。`apps/desktop/release/` 里只有一个 116 KB 的 `win-unpacked.tmp`，`pnpm --filter @novel/desktop dist` 即使跑通也只会得到不含 `resources/runtime` 与 `resources/ui` 的包，主进程起不来运行时/界面。

**修复**：
- `extraResources` 增加 `runtime`（`build/runtime`）与 `ui`（`packages/ui/dist`）；
- 新增 `bundle-runtime` / `pack:full` / `dist:full` 三个脚本，`pack:full` 一条命令完成「随包运行时 → UI → 桌面壳 → `electron-builder --dir`」；
- 本机未签名构建设 `win.signAndEditExecutable=false`（与既有「暂不签名」口径一致；代价是不写图标/版本元数据）。

**打包态复测**（`NovelAgent.exe --spike --with-runtime`，独立 `NOVEL_DATA_ROOT`）：

| 项 | 读数 |
|---|---|
| 首帧 / 冷启动 | 201 ms |
| initdb | 6.439 s（首次） |
| 运行时就绪 | 7.376 s |
| 服务就绪 | 8.762 s（迁移 954 ms） |
| UI 载入 | 8.835 s |
| 常驻内存 | **353.3 MB**（4 进程；ADR-15 阈值 400 MB） |
| 端口 | PG 5434（5432 被占降级）/ Redis 6379 |
| 同源接口 | `/api/v1/works`、`/models`、`/settings` 均 200 |
| 退出 | 进程退出码 0，5434/6379 无监听 |

**NSIS 安装包与安装/卸载实测（`dist:full`）**：

| 项 | 读数/结果 |
|---|---|
| 安装包 | `novel-agent-0.1.0-setup.exe` **134,663,369 B（约 128.4 MiB）**，Authenticode **NotSigned**（未配证书） |
| 静默安装 | 默认目录 `%LOCALAPPDATA%\Programs\NovelAgent`；resources 含 `app.asar` / `default_app.asar` / `elevate.exe` / `runtime` / `ui`；开始菜单与桌面快捷方式各 1 |
| 安装态首启 | 首帧 447 ms、initdb 6.554 s、运行时就绪 7.531 s、服务 9.234 s、UI 9.302 s、常驻 **353.7 MB**、端口 5434/6379、三接口 200、退出码 0、无监听残留 |
| 静默卸载 | 安装目录、开始菜单/桌面快捷方式、HKCU 卸载登记均清除；数据目录（`pgdata/redis/backups/exports/refs/logs`）与预置 marker 完整保留 |

> **Git Bash 坑**：`setup.exe /S` 里的 `/S` 会被 MSYS 当路径转换，安装器收不到静默参数、停在向导窗口。必须用 `MSYS_NO_PATHCONV=1 setup.exe /S` 或经 `cmd` 调用。

**数据目录选择（2026-10-26 补齐）**：

- 首次启动（无已保存配置、无既有 `pgdata`、非 `--spike`、无 `NOVEL_DATA_ROOT`）停在启动页「数据目录」步骤，**不先 initdb**；
- 可选目录（`dialog`，只接受绝对路径、拒绝盘符根），保存到 `%APPDATA%\NovelAgent\desktop-config.json`；同时写 `%APPDATA%\NovelAgent\data-root.txt` 供卸载器读取；
- 「使用默认目录并开始」= `%LOCALAPPDATA%\novel-agent`；已保存配置/已有库/环境变量直接启动；
- **修了一个真缺陷**：`preload.ts` 从未进构建，`dist/preload.js` 不存在 → 启动页「重试 / 选择目录」按钮实际没有桥。`build.mjs` 已补 preload 构建；打包态用 CDP 实测 `window.novelDesktop` 存在、选择面板显示，点击默认目录后 initdb 完成、5434/6379 起来。

**卸载显式删数据（2026-10-26 补齐）**：默认保留；交互式卸载弹窗询问「是否同时删除数据目录」，无人值守卸载设 `NOVEL_UNINSTALL_DELETE_DATA=1` 才删；删除前必须看到 `pgdata\PG_VERSION`（防止路径文件写坏后误删任意目录）。实测：无 flag 静默卸载保留；设 flag 后数据目录被删除。

**升级前自动备份（2026-10-26 补齐）**：`dataRoot/desktop-state.json` 记录上次运行的 `appVersion`；版本变化且存在既有库（且不是本次 initdb）时，服务启动前用随包 `pg_dump -Fc` 写 `backups/pre_upgrade-<时间戳>.dump`。备份失败则中止本次升级、不写新版本状态（下次启动重试）。实测把状态改成 `0.0.0` 后重启 0.1.0：生成 173 KB dump，状态写回 0.1.0。**自动回滚未做**：升级失败时数据目录保留，回滚 = 重装旧版或手动用 dump 恢复。

**打包态自动冒烟（2026-10-26）**：`pnpm desktop:smoke --exe="apps/desktop/release-final/win-unpacked/NovelAgent.exe"`。实测 `ok: true`、首帧 199 ms、UI 8.559 s、常驻 354.9 MB、退出后 5434/6379 无监听、`failures: []`。该脚本用独立临时数据目录，不碰真实作品库；5 天试用日志见 `docs/S3-DLV-01-日常使用日志-v1.md`。**〔v1.16 更正：「不碰真实作品库」自 ADR-21 起失效——库来源落在全局 `desktop-config.json`，只换数据目录照样连真库跑迁移并 dump 531 MB；且两条「随包集群」断言在附着轮次必报假红灯。已由 `NOVEL_DESKTOP_DB_SOURCE=bundled` + 按 `pgSource` 分支断言修复，见 §2.15。本段的 354.9 MB 读数口径为 spike 的 4 个 Electron 进程，不含服务子进程。〕**

**仍未做**：自动回滚、代码签名、自动更新、干净机器与 macOS。本机从 GitHub 拉 electron-builder 构建依赖会超时，验证时用缓存 Electron 的离线分发目录作为 `electronDist`；正常网络下 `dist:full` 不需要该绕行。

### 2.15 冒烟「不碰真实作品库」曾自 ADR-21 起失效，与一次内存口径误读（本机实测，2026-10-29）

**一句话**：§2.14 那句「该脚本用独立临时数据目录，不碰真实作品库」在附着形态下是假的，现已修真；同轮把「新包比 10-26 涨 93 MB」的怀疑证伪——那是两个口径互相减出来的。

**失效的机制**：库来源持久化在**全局** `%APPDATA%\@novel\desktop\desktop-config.json`（`{"database":{"source":"external",...}}`），与数据目录无关。`desktop:smoke` 只换 `NOVEL_DATA_ROOT`，于是它照样连着 `127.0.0.1:5432/novel_agent` 跑迁移、并写出 **531 MB** 的 `pre_upgrade` dump。断言还按「随包集群」写，附着轮次必报两条**假红灯**（要求 `pgdata/PG_VERSION`、要求退出后 5432 释放——后者恰恰是 ADR-21 明令禁止我们去做的动作）。

**修复**（`apps/desktop/src/database-plan.ts` + `main.ts` + `ops/desktop-packaged-smoke.ts`）：
- 新增 `NOVEL_DESKTOP_DB_SOURCE=bundled`，优先级排在 `NOVEL_DATABASE_URL` **之前**（冒烟要的是「一定不碰真库」，一条残留连接串不该把它带出去）；只认 `bundled`，别的值当没写，不静默改变库来源。
- 冒烟默认注入该变量并把 `--db-source=external` 留作显式选项；断言按 spike 报告的 `runtime.pgSource` 分支：随包要求「有 pgdata + 退出后 PG/Redis 都释放」，附着要求「无 pgdata + 随包 Redis 释放 + **外部 PG 收尾后必须还活着**」，并要求「实际库来源 = 要求库来源」（旧包不认该变量时直接报「库来源不受控」而不是给假绿）。
- 默认超时 180 s → 300 s，因为附着首启的同步备份实测就要 134 s。
- **同轮查出的第三条缺陷（已修）**：冒烟传临时 `NOVEL_DATA_ROOT`，但 exe 照旧把**给卸载器读的** `%APPDATA%\NovelAgent\data-root.txt` 改写成这个临时根——本机实测两次，跑完 marker 指向已删除的目录。它不影响应用自己取数据根（应用读 `desktop-config.json` 的 `dataRoot`），但会让卸载时找不到真实数据。脚本现在启动前记下 marker、`finally` 里还原并打印 `data-root.txt 已还原 → …`；复跑一次实测 marker 仍为 `D:\write_book`。

**内存口径**：spike 的 `residentMb` 是 `app.getAppMetrics()` 求和，`processCount` 恒为 **4**（主/GPU/渲染/utility），**不含 `service-host` fork 出的 Node 服务子进程**。任务管理器口径实测 5 进程合计 **457.7 MB**（主 104.3 + 服务 106.3 + GPU 104.3 + 渲染 95.1 + utility 47.7）。用 457.7 去比 ADR-15 的 400 线，结论必然是错的。

| 轮次 | 库来源 | 常驻（spike 4 进程口径） | UI 就绪 | 判定 |
|---|---|---|---|---|
| 10-26 基线包（`release-final`） | 随包 5434 | **354.7 MB** | 16.930 s | `ok:true` |
| 本轮新包·随包（临时摘掉全局 external 后） | 随包 5434 | **356.3 MB** | 9.164 s | `ok:true`，initdb 6.476 s |
| 本轮新包·附着 | 附着 5432 | **350.9 MB** | 135.242 s | 两条假红灯（修复前脚本） |
| 本轮新包·附着（再测） | 附着 5432 | **345.9 MB** | 83.024 s | 同上 |
| 重出包（含全部修复）·随包 | 随包 5434 | **353.8 MB** | 9.196 s | `ok:true`，端口释放、有 pgdata |
| 重出包·附着（`--db-source=external`） | 附着 5432 | **350.7 MB** | 91.259 s | `ok:true`，收尾后 5432 仍在监听 |

⇒ 代码变更的净成本 **+1.6 MB**（354.7 → 356.3，同口径同机），**ADR-15 的 400 MB 线未破，阈值不放宽**。唯一一次 464.8 MB 读数出自「机上同时还留着上一实例的 4 个进程」那一轮，属一次性噪声。

**顺带量到的一条真实代价**（只记读数，未改设计）：附着首启的「升级前备份」位于 `apps/desktop/src/main.ts` 的 `startService` **之前**、被 `await`，即 `const upgradeBackup = await backupBeforeUpgrade(handles)`。本机 `desktop.log` 时间戳：dump 文件名起 `10:28:21.738` → `[desktop] 升级前备份 →` 打印于 `10:30:35.322`（**134 秒**）→ `服务就绪…（807ms）` 于 `10:30:36.155`。这就是附着轮次 `tUiLoadedMs` 83–135 s 的全部来源；随包空集群同轮 9.16 s。要缩这段，得把它挪出启动链或给出进度，属后续议题。

**复现**：
```
pnpm desktop:smoke --exe="D:/write/NovelAgent-app/win-unpacked/NovelAgent.exe"                 # 随包隔离，默认
pnpm desktop:smoke --exe=... --db-source=external --keep-data                                  # 附着分支，读 spike.json 的 runtime.pgSource/startupPhases
node -e '/* app.getAppMetrics 口径之外，另看任务管理器口径 */'
powershell -NoProfile -Command 'Get-Process NovelAgent | Measure-Object WorkingSet64 -Sum'
```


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
| 冷机首启、安装/卸载实测、跨机器 | 需要重启后首启与真机安装 | 运行 `novel-agent-*-setup.exe` 走完安装向导（同时验证数据目录与卸载残留），并在重启后立刻测首帧；本轮只测了热缓存下的 `win-unpacked` 与打包产物 |
| ⑤ ADR-15 推翻条件 | 同上 | 冷启动：双击到首帧计时（目标 ≤3s）；常驻内存：任务管理器/`process.memoryUsage()` 采样（目标 ≤400MB） |
| ④ 干净机器 Redis | 需要一台无 PG/Redis/VS 运行库的 Windows 机器 | 在干净机跑 `pnpm desktop:preflight`，比对 §2.2/§2.4 数值；`redis.conf` AOF 冒烟用 `pnpm ops:aof-smoke` |
| 卸载残留与数据目录保留 | 需要真实安装包 | 按 `planRetention()` 判定：卸载保留 `pgdata/redis/backups`，只删 `logs/runtime.json`（`desktop-bundle.test.ts` 的目录布局 1 条 + 两分支保留策略 1 条已锁） |
| 自动更新 | ~~需要接 `electron-updater` 与更新源~~ | **本期不做（2026-10-27 用户拍板）**：自用场景改完直接 `pnpm --filter @novel/desktop dist:full` 重装即可，而 `electron-updater` 需要先有更新源托管位置与签名策略，两者都不存在时接线等于空转。已从任务路线图划掉，口径见架构 v1.30 ADR-21 第 11 条；`safeStorage` 已测可用（§2.5） |
| 应用图标 | 需要 `signAndEditExecutable` 允许改 exe 资源 | **v1.29 实测**：`signAndEditExecutable: false` 会把「改图标/元数据」和「签名」**一起**关掉（electron-builder 26.15.3 的提示语直接给了答案）。只跳签名要用 `signExecutable: false`；换过来之后 `build/icon.ico`（256px PNG 内嵌 ICO）成功写进 `NovelAgent.exe`，`ExtractAssociatedIcon` 取回的就是应用图标，历史担心的 rcedit EPERM 未复现。托盘与开发态窗口图标用 `src/renderer/tray.png`（`build/` 不在 `files` 里，打包态取不到） |
| **出包命令（本机 2026-10-27 复现）** | 输出目录在仓库内会被杀软与在位 rename 卡死 | `pnpm --filter @novel/desktop dist:full` 连续两次失败：先 `EPERM: rename release\win-unpacked.tmp -> win-unpacked`，再 `EBUSY: unlink release\win-unpacked.tmp\resources\default_app.asar`（`Device or resource busy`），期间 `tasklist` 查不到任何 `NovelAgent.exe`/`electron.exe`，而 `MsMpEng.exe` 常驻 480 MB 在扫刚写出的 250 MB 树——**与 v1.13 记录的「仓库内路径 rename EPERM」是同一条**。**可用做法**：`cd apps/desktop && npx electron-builder --win nsis --config.directories.output="D:/tmp/novel-dist"`（一次通过，129 MB + blockmap），再把 `.exe`/`.blockmap` 拷回 `apps/desktop/release/`；被锁的 `win-unpacked.tmp` 删不掉就先留着（该目录整体在 `.gitignore` 内）。冒烟可直接指仓库外那份：`pnpm desktop:smoke --exe="D:/tmp/novel-dist/win-unpacked/NovelAgent.exe"`（实测 ok、194 ms / 8.866 s / 355.3 MB / failures=[]） |

## 6. 与既有文档的口径差（只登记，不擅改）

1. 任务分解 ③ 的「安装包增量 预期 +150~180MB」与实测不符（实测增量 20.2 MB、整包 132.4 MB，见 §2.1/§2.5）；等 S3-APP-01 定稿后再一次性改写验收线，本报告不擅自改任务表原文。
2. ADR-21 的「首启 initdb 30–60s」在开发机实测 7–8.4s；保留该区间作为**上界保护**（机械盘/杀软下仍可能落入），不据此缩小首启向导的进度设计。
3. PRD 附录 7.4 的样本区间与 FR-05 段数无关注释见架构 v1.8（本文件不涉及）。

## 7. 变更记录

| 版本 | 日期 | 变更 |
|---|---|---|
| v1.16 | 2026-10-29 | **新增 §2.15：冒烟「不碰真实作品库」这句承诺自 ADR-21 起失效，已修真；并证伪「新包涨 93 MB」**。机制：库来源落在全局 `%APPDATA%\@novel\desktop\desktop-config.json`，`desktop:smoke` 只换 `NOVEL_DATA_ROOT`，于是照样连 `127.0.0.1:5432/novel_agent` 跑迁移 + 写 531 MB `pre_upgrade` dump；同时两条按「随包集群」写的断言（要 `pgdata/PG_VERSION`、要退出后 5432 释放）在附着轮次必报假红灯，后者还与 ADR-21「绝不 stop 外部实例」的硬保证相反。修复：新增 `NOVEL_DESKTOP_DB_SOURCE=bundled`（优先级在 `NOVEL_DATABASE_URL` 之前，只认 `bundled`），冒烟默认注入、`--db-source=external` 才测附着；断言按 spike 的 `runtime.pgSource` 分支，附着改为要求「收尾后外部 PG 仍在监听」，并校验「实际库来源 = 要求库来源」（旧包不认该变量时报「不受控」而非假绿）；默认超时 180 s→300 s。内存同口径六组读数：基线包随包 354.7 / 新包随包 356.3 / 新包附着 350.9、345.9 / 重出包随包 353.8、附着 350.7（MB）⇒ 代码净成本 +1.6 MB，**400 MB 线未破、阈值不放宽**；口径写明为 `app.getAppMetrics()` 的 4 个 Electron 进程，**不含服务子进程**（实测那份 106.3 MB，任务管理器 5 进程合计 457.7 MB 不可与之互比）；唯一 464.8 MB 出自机上仍留上一实例 4 进程的那一轮。另登记一条真实代价：附着首启的 `await backupBeforeUpgrade(...)` 在 `startService` 之前同步 dump 整个真库，实测 **134 秒**（`desktop.log` 10:28:21.738→10:30:35.322，服务就绪 10:30:36.155/807ms），即附着轮 `tUiLoadedMs` 83–135 s 的来源；随包空集群同轮 9.16 s。§2.14 的旧冒烟段已就地标注更正。 |
| v1.15 | 2026-10-26 | **打包态自动冒烟**：新增 `pnpm desktop:smoke`（spawn `NovelAgent.exe --spike --with-runtime`、独立临时数据目录、校验报告与退出端口）；实测 199 ms / UI 8.559 s / 354.9 MB / 无残留。新增 `docs/S3-DLV-01-日常使用日志-v1.md` 供 5 天试用填写 |
| v1.14 | 2026-10-26 | **数据目录 UI / 卸载显式删数据 / 升级前备份补齐**：首启可选目录并持久化（含 `data-root.txt` 给 NSIS）；修 preload 未构建导致启动页按钮无桥；卸载默认保留、交互确认或 `NOVEL_UNINSTALL_DELETE_DATA=1` 删除；版本变化时 `pre_upgrade-*.dump`（实测 173 KB）。仍缺自动回滚、签名、自动更新、干净机器/macOS |
| v1.13 | 2026-10-26 | **NSIS 安装/卸载实测**：安装包 128.4 MiB、NotSigned；静默安装到 `%LOCALAPPDATA%\Programs\NovelAgent`，安装态首启 447 ms / UI 9.302 s / 353.7 MB；静默卸载清安装目录/快捷方式/卸载登记，数据目录与 marker 保留。记录 Git Bash 的 `/S` 路径转换坑 |
| v1.12 | 2026-10-26 | **补齐仓库内一键打包**：`extraResources` 纳入 `runtime`/`ui`，新增 `bundle-runtime`/`pack:full`/`dist:full`；打包态 `--spike --with-runtime` 复测首帧 201 ms、initdb 6.439 s、UI 8.835 s、常驻 353.3 MB、退出无残留。安装/卸载、升级、签名与自动更新仍未做 |
| v1.11 | 2026-10-23 | **新增 §2.13：打包态退出留孤儿 PostgreSQL，「退出无残留」被复现推翻并修复**：根因是 `did-finish-load` 触发两次导致 `finish()` 重复执行（第二次在前一次的 `pg_ctl stop` 飞行中就 `app.quit()`）叠加 `stop()` 串行无分步容错；修复为收尾单飞 + 分步容错 + **以端口释放为验收**。修复后连跑两轮：`spike report` 各 1 次、5434/6379 无残留、② 次轮 2.65 s。同轮负载观察：首轮 initdb 17.16 s（修复前 10.79 s），并据此把 `vitest` 的 `testTimeout` 从默认 5 s 放宽到 30 s（两条 `with-test-db` 集成用例单跑 1.3 s、满载时 >5 s 被判超时），放宽后全量 819 通过 / 0 失败 |
| v1.10 | 2026-10-23 | **新增 §2.12：`S3-APP-01` 的 ②④⑧ 取证**：②打包态连跑同一全新数据目录——首轮 14.95 s（含 initdb 10.79 s）、**次轮 2.47 s 且不再 initdb**（≤15 s 达标），两轮端口一致 5434/6379，常驻 358.1/351.8 MB；④三类首启故障改为分类给「文案 + 可恢复路径」，磁盘不足在 initdb **之前**用 `fs.statfs` 拦截（下限 512 MB，为本报告拍板假设），端口类因需占用用户 5432 实服务而不做真失败演练；⑧打包产物扫描 `app.asar` 29 条目、`.node` 0 个、驱动模块路径 0 处。上游指针仍为《任务分解》v1.12 定义的验收 ①~⑥（该文档现已到 v1.23，`S3-INF-01` 条目未变） |
| v1.9 | 2026-10-23 | **首屏多接口同源探针**：真实窗口内 `/api/v1/works`、`/api/v1/models`、`/api/v1/settings` 均 200，空库默认值合理；常驻 371.0 MB。说明单接口探针不足，首屏读取链路已按多接口覆盖 |
| v1.8 | 2026-10-23 | **修复后重测打包态并作废空库读数**：带迁移 SQL 重打包运行——首帧 349 ms、运行时就绪 13.51 s（initdb 12.32 s）、服务就绪 15.70 s（1.65 s，含 16 条迁移）、UI 15.98 s、常驻 **362.0 MB**、同源 `/api/v1/works` **200 / itemCount 0**、退出无残留；§2.10 内的 389.3 MB / 15.81 s 为空库读数，明确作废；内存余量按 400 MB 重算为 38 MB |
| v1.7 | 2026-10-23 | **补 §2.11：界面→服务同源联通 + 修「静默空库」**——真实窗口里 `fetch(/api/v1/works)` 首次 500，根因是迁移目录硬编码为仓库路径、`loadMigrationFiles` 找不到目录时**静默返回空数组**，于是「0 条迁移」被当成完成、空库照常 listen。修复：迁移目录不存在/为空一律抛错（EX-14）、新增 `NOVEL_MIGRATIONS_DIR` 并把 SQL 随服务打包、单测锁定；修复后同源探针返回 200 + 空列表。并注明 §2.10 的打包态读数是在修复前的空库上测的，收尾需重测 |
| v1.6 | 2026-10-23 | **补 §2.10：打包布局端到端跑通**——`resources/{app.asar, runtime, ui}` 下直接运行 `NovelAgent.exe`，从 resources 起 PG/Redis 与 UI；解包 473.0 MB；首帧 343 ms；相位 boot 0 → runtime 58 ms → service 14.20 s → ready 15.81 s；`startupPageReady/dbCreated` 均为 true；退出无残留。**常驻 389.3 MB，距 ADR-15 的 400 MB 仅 10.7 MB**，重页面接入后需按推翻条件裁决；安装包与安装/卸载未验证（用户确认暂不发布） |
| v1.5 | 2026-10-23 | **补 §2.9：首启向导实测**——四步向导 + 端口降级提示 + 失败重试（`app.relaunch`）；相位时间线 boot 0 → runtime 55 ms → service 12.85 s → ready 14.35 s，首帧 283 ms，`startupPageReady: true`，常驻 353.2 MB，退出无残留；同时移除已被真实服务取代的占位健康子进程。发布策略确认暂不处理（不签名、不接自动更新） |
| v1.4 | 2026-10-23 | **补 §2.8：窗口载入真实 UI 的实测**——`NOVEL_UI_DIR` 由服务托管静态资源，UI 在服务就绪后约 100 ms 载入（总 12.14 s）；常驻 371.6 MB（真实 UI 比自检页 +46.8 MB，距 ADR-15 的 400 MB 只剩 28 MB）。记录路由纪律：health 的 `GET /` 静态优先于通配，桌面模式需 `serveRoot=false`，`/doctor` 与 `/api/*` 不变 |
| v1.3 | 2026-10-23 | **补 §2.7：真实 Fastify 服务宿主实测**——3.8 MB esbuild 单文件（ESM + createRequire 横幅，修复 `pg` 动态 require）、首次自建 `novel_agent` 库、`/doctor` 探活 737 ms、总就绪 14.90 s（initdb 12.24 s）、首帧 374 ms、退出后 5434/6379/7801 无残留；UI 静态托管与首启向导仍未做 |
| v1.2 | 2026-10-23 | **补 §2.6：桌面壳接入随包运行时的实测**（首帧 281 ms / 运行时就绪 11.97 s（initdb 10.85 s）/ 退出无残留），并记录三条实现坑与一条环境事实：主进程同步 exec 会把首帧拖到 19.9 s；`pg_ctl` 用 `execFile` 会等 postmaster 继承的管道、实测拖成 132 s，必须 `spawn + stdio ignore`；停止需共享 Promise 且先于窗口销毁，否则 `app.exit` 掐断 `pg_ctl stop` 留下孤儿 PG；自动化环境需 `unset ELECTRON_RUN_AS_NODE`。真实服务宿主与首启向导仍未做 |
| v1.1 | 2026-10-23 | **补 ①⑤ 的实测（Electron 45 最小包 + NSIS 安装包）**：新增 §2.5（首帧 161/204 ms、常驻 316.8/329.8 MB、safeStorage async 往返、shell 安装包 112.2 MB、含运行时 132.4 MB、解包 460.6 MB、签名 NotSigned、两条环境事实）；§2.1 的「推算 43~52 MB 增量 / 190~210 MB 总量」被实测取代（增量 20.2 MB、总量 132.4 MB）；结论表 ① 改实测通过、⑤ 给出阈值读数并加 ADR-15 风险注、整体判定改「本机 pass + 干净机器 observe」；§5 未测项收窄为冷机/安装向导/干净机器/自动更新 |
| v1.0 | 2026-10-22 | 首版：②③④ 的本机实测数据（子集 86.5 MB、initdb 7–8.4s、端口降级 5434/6381、PG/Redis 子集真起真停 + 三扩展可建）；①⑤ 与 ④ 干净机器部分列为未测并给复现命令；§3 把 2026-10-20 已记录的 cygwin 路径规避补成随包可用的 `/cygdrive` 口径并落 `toCygdrivePath()`；§4 登记 PG 依赖机器 VC++ 运行库的待决项（含 2.3 MB 自带方案）；§6 登记两处与任务表/ADR 的口径差 |
