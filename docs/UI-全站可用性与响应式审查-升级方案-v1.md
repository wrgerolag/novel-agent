# 全站可用性与响应式审查 · 优化升级方案 v1

> 审查对象：`packages/ui`（14 条路由 + 7 个浮层）
> 审查日期：2026-11-04
> 方法：源码走查 + 静态壳 Playwright 实测（本机 Chrome）+ WCAG 对比度计算
> 结论口径：以「默认窗口 1024×720 能否完整写作」为第一判据，其次是一致性与打磨。

---

## 0. 结论摘要

视觉语言（纸墨、红印、宋体标题、细边框）有辨识度，组件层的焦点与 aria 基础也在。真正的问题不在"好不好看"，而在三处结构性缺口：

1. **壳层在默认窗口就坏**：Electron 默认 1024×720、无 `minWidth`；左侧 11 项导航在 690px 视口下溢出 49px，最后一项「组件库」被裁且导航不可滚动。
2. **核心写作台在 1024 宽只剩 326px 正文**：三栏 `220|328|300`，编辑区比右侧智能体栏还窄，面板标题折成 3 行；断点设在 1000px，永远救不到默认窗口。
3. **响应式是"挤压"而非"重排"**：全站仅 3 个断点，390px 下顶栏四个按钮一字一行竖排，表格零内边距、5 列文字相撞。

另有 1 个数据风险（新建向导回退会重复建作品）与一组系统性可读性问题（11px 小字 + `--ink-3` 对比度 3.48:1）。

**方案**：B0 热修（2.5–3.5 人日，8 项）→ B1 结构（6.5–8.5 人日）→ B2 打磨（4–6 人日），合计 13–18 人日；不动既有 token 值与路由，不改业务逻辑（除 1 行守卫）。

---

## 1. 审查范围与方法

### 1.1 路由清单（14 条）

| # | 路由 | 页面 | 代码 | 行数 |
|---|---|---|---|---|
| 1 | `#/works` | 作品库 | `pages/LibraryPage.tsx` | 214 |
| 2 | `#/works/new` | 新建向导（5 步） | `pages/NewWorkWizardPage.tsx` | 877 |
| 3 | `#/works/:id/import` · `#/import` | 导入旧稿 | `pages/ImportPage.tsx` | 191 |
| 4 | `#/works/:id/archive` | 档案 | `pages/ArchiveOutlinePages.tsx` | 1291 |
| 5 | `#/works/:id/outline` | 大纲 | 同上 | — |
| 6 | `#/works/:id/workspace` | 工作台 | `pages/WorkspacePage.tsx` | 3286 |
| 7 | `#/works/:id/read` | 通读 | `pages/ReadingPage.tsx` | 329 |
| 8 | `#/bible/:id` | 设定 | `pages/BiblePage.tsx` | 682 |
| 9 | `#/materials` | 素材库 | `pages/MaterialsPage.tsx` | 308 |
| 10 | `#/refs` | 参考书 | `pages/ReferenceLibraryPage.tsx` | 368 |
| 11 | `#/stats` | 统计 | `pages/WorkspaceStatsPages.tsx` | 350 |
| 12 | `#/transfer` | 导入导出 | `pages/SettingsTransferPages.tsx` | 109 |
| 13 | `#/settings` | 设置（7 tab） | `pages/SettingsPage.tsx` | 1853 |
| 14 | `#/components` | 组件库 + 12 示例 | `pages/ComponentsPages.tsx` | 191 |

浮层：CommandPalette、TaskCenterDrawer、QuickSearchDrawer、ContextManifestPanel、OutlineCandidatesPanel、OutlineRefinePanel、OutlineChangePanel。

### 1.2 实测手段

- 静态壳样本：`tmp/ui-audit/harness.html`（壳层 + 作品库 + 原生表格）、`tmp/ui-audit/workspace.html`（工作台三栏）。
- 驱动：`node tmp/ui-audit/measure.mjs`、`measure-ws.mjs`（`playwright-core` + 本机 Chrome，无需后端）。
- 对比度：按 WCAG 2.x 相对亮度公式计算，脚本见 §8.1 表注。
- 视口：1440×900、1280×800、1024×690（Electron 1024×720 减标题栏）、768×1024、390×844。

> 说明：未启动真实后端，页面数据态（加载/错误/长任务）以源码走查为准；版式与尺寸为实测。

---

## 2. 实测基线

| 项 | 实测值 | 判定 |
|---|---|---|
| 默认窗口 | Electron `1024×720`，无 `minWidth/minHeight`（`apps/desktop/src/main.ts:1927`） | 所有设计必须以此为一等场景 |
| 左导航 | 11 项，内容高 739px；690px 视口下溢出 49px，第 11 项 bottom 707 > 690，`.rail` 无 `overflow` | **P0 不可达** |
| 工作台 1024 | 三栏 220 / 328 / 300；正文 326px；面板头高 117px，标题折 3 行 | **P0 不可写** |
| 工作台 768 | 180 / 426，第三栏整行下移（`.workspace-grid > :last-child`） | 可用但顺序错 |
| 表格单元格 | `td/th` 计算内边距 = **0px**（`*{margin:0;padding:0}` 全局重置） | **P0 不可读** |
| 顶栏 390 | 标题「作品库」与 4 个按钮一字一行，按钮高 26→41px | **P1 壳层失效** |
| 字号 | body 14；另有 12/11/10/13/16/18/20/26（缺中间档）；`muted` 引用 277 处 | P1 无节奏 |
| 对比度 | `--ink-3` on `--paper-2` **3.48:1**；`--amber` on `--amber-weak` **4.21**；`--rule-strong` on `--paper-2` **1.79** | P1 不达 AA |
| 命中区 | `.ui-button--sm` 实测 26px 高，`.ui-chip` ≈24px | P2 偏小 |
| 组件规模 | `<Chip>` 51 处（约 30+ 只读当徽标）、`<Button>` 249 处、`<Chip>` 真筛选约 13 处 | P1 语义混用 |
| 构建产物 | JS 490KB、CSS 18KB | 加 150 行 CSS 成本可忽略 |

---

## 3. 五个 P0（默认窗口即坏 / 数据风险）

### P0-1 左导航在默认窗口被裁且不可滚动

- 证据：`.rail{width:88px;padding:18px 0}` 无 `overflow`；11 个 `.rail-btn` 各约 52.8px（图标 21.6 + 标签 13.2 + gap 2 + padding 16），合计 620.8 + 10×4 gap + brand 68 + padding 36 + foot 28 ≈ **753px**，实测 739px。
- 影响：1024×720（视口 690）下第 11 项「组件库」不可见、不可滚；缩窗即丢导航。
- 改法：`.rail{overflow-y:auto;scrollbar-width:none}` 兜底；**优先砍容器留白而不是砍条目**——`gap 4→0`（−40）、`brand margin-bottom 24→12`（−12）、`padding 18→12`（−12），合计 −64，690px 视口下正好放下，条目仍是 52.8px 的点击目标；再加 `@media (max-height:640px)` 折叠为图标条，并给每个链接补 `aria-label={page.label}`（760px 下标签 `display:none` 会让 11 个链接的可访问名为空，图标本身是 `aria-hidden`）。

### P0-2 工作台在 1024 宽只剩 326px 正文

- 证据：`.workspace-grid{grid-template-columns:220px minmax(0,1fr) 300px}`；断点 `@media (max-width:1000px)` 才降级，而默认窗口是 1024。编辑面板头 8 个同级 ghost 按钮（续写/建议/校对/替换/存素材/素材库/检索选中词/打字机）把标题挤成 3 行。
- 追加证据（实测）：页头本身在 1024 就换行——左块 393 + 按钮组 491 + gap 16 = **900 > 876**，`.page-header{flex-wrap:wrap}` 让整排按钮掉到第二行，页头从 74px 变 **123px**（1280/1440 下仍是 74px）。这一条比正文宽度更早吃掉首屏，且随书名长度漂移。
- 影响：默认窗口一打开就是"夹缝写作"；作者要么手动拉窗，要么开专注模式（藏得深）。
- 改法（六步，顺序不能换）：① `.content` 改 flex 列、`.page{flex:1;min-height:0}`、`.workspace-grid{flex:1;min-height:340}`；② 三栏只在 `@media (min-width:1280px)` 生效（侧栏收为 `200|1fr|280`），1280 以下一律 `180|1fr` + 32px 状态条 + `Ctrl+3` 抽屉；原挂 `≤1120` 的卫兵统一改 `≤1279`，`grep -n 1120 packages/ui/src` 归零（**不要**在 1120 起强上三栏：视口扣 88 导航 + 60 内容内边距 + 508 三栏后只剩 485px ≈ 30 字，是"假三栏"）；③ **`VirtualList height={560}`（`:2043`）改容器实测**；④ **textarea `minHeight:520`（`:2246` 内联样式）改 `flex:1`**；⑤ **页头不换行**：1024 下页头可用宽 896，左块 393 + 右侧 7 按钮 491 + gap 16 = **900，只超 4px** 就整排掉到第二行，页头 74 → **123（+49px ≈ 1.5 行）**——首选把右排 **7→3**（生成当前章/专注/导出，其余进「更多」；按钮是增长向量，描述只是固定成本），描述行（`WorkspacePage.tsx:1895`）移入 `title`/首进提示作第二顺位；⑥ 编辑面板头改「1 主 + 1 次 + ⋯ 更多」（三栏 584px 下现为 **88px**/折两行，1280 与 1440 也在被吃掉 35px，不是 1024 专属问题）。
- ③④ 是同一类钉子：写死的 560 与 520 都大于首屏正文可用的 **256px**，只收 padding 不动它们，"首屏露出正文"就是假达标——`.ui-panel__body{overflow:auto}` 会自己长出**嵌套滚动**，行数看得见但那一栏在内部滚、光标到底自动跳。
- 首屏账（1024×690，每行 = 16px × 行高 2 = **32px**）。实测部件高（ux-designer 用真 `global.css` + 拟新增 1280 块拼样本量出）：topbar 56、`.page-header` **123（换行时）/ 52（删描述行）/ 74（按钮收更多）**、daily-bar 34、`footer.toolbar`（成本常驻，`:2726`）44、`.ui-panel__head` 53（682 宽）/ 88（584 宽）、gap 3×14 = 42。
- 修好页头 + 收 padding 后的稳态：`690 −56 topbar −58 content(18/40) = 576`；`−52 页头 −34 daily −44 footer −42 gap = 404 网格`；`−32 状态条 = 372 编辑列`；`−53 面板头 −32 body padding = 287px ≈ 9.0 行`。若页头只做到 74（按钮收「更多」），得 **8.3 行**；页头不修（123）只剩 **6.75 行** —— 页头是这一步的前置，不修它后面所有收 padding 都是白做。
- 天花板：全窗 690，chrome 合计已占 260–400px。**"15 行"物理不可达**（需 480px 正文高度），专注模式藏掉章节树也只到 10 行。验收按 **≥8 行 + 无内滚** 写（见 §10.2）。

### P0-3 新建向导回退会重复建作品

- 证据：`NewWorkWizardPage.tsx:121-144` `goStep1()` 每次调用都 `api.createWork`；`…:607` 第 2 步「上一步」直接 `setStep(1)`，再点「下一步」即再建一部同名作品。
- 影响：作品库出现重复条目、参考书重复挂载、统计口径翻倍；无删除提示。
- 改法：`if (workId === '') { createWork(...) }`；已建则只更新设置并前进。

### P0-4 表格零内边距、无横向滚动

- 证据：`BiblePage.tsx:408`（线索表 5 列 + 3 按钮）、`features/OutlineCandidatesPanel.tsx:58`、`OutlineChangePanel.tsx:130`、`OutlineRefinePanel.tsx:83/105`；`global.css:3` `*{margin:0;padding:0}` 把 `th/td` 内边距清零（实测 0px），且无 `overflow-x` 包裹。
- 影响：768px 下「第 48 章」与「未回收」贴成一串；5 列表格在窄栏里完全不可读。
- 改法：统一 `.table-wrap{overflow-x:auto}` + `table.data{width:100%;border-collapse:collapse}` + `th,td{padding:8px 10px;vertical-align:top}` + `tr+tr{border-top:1px solid var(--rule)}` + `thead th{position:sticky;top:0;background:var(--paper-2)}`。

### P0-5 顶栏在 390 宽一字一行

- 证据：`.topbar__hint{display:flex;gap:8px}` 无 `flex-wrap`；`.ui-button` 无 `white-space:nowrap`；实测标题与 4 个按钮全部竖排，按钮 26→41px。
- 改法：`@media (max-width:640px)`：`.topbar__hint .ui-button span.label{display:none}`（图标化）、隐藏「关闭/退出」、只留「任务中心」+「命令面板」图标；`.ui-button{white-space:nowrap}`。

---

## 4. 逐页判定

| 页面 | 主要任务 | 最痛的点 | 级别 |
|---|---|---|---|
| 作品库 | 选作品、看进度 | 书卡 5 个操作挤成 3 行；状态徽标是可聚焦假按钮；统计条换行后右边框错位 | P1 |
| 新建向导 | 5 步建作品 | **回退重复建作品（P0-3）**；步骤条不可点、无「离开会丢」提示 | P0 |
| 导入旧稿 | 上传解析 | 无空态；解析进度只有一行文字 | P2 |
| 档案 | 编辑档案、审批提案 | 31 按钮 + 14 输入同屏；无字段级校验态；保存后 entity id 失效无提示 | P1 |
| 大纲 | L0/L1/L2 生成确认 | 候选面板三表并列拥挤；`--line` 未定义导致分卷标尺不显示；改纲入口分散 | P1 |
| 工作台 | 连续写作 | **1024 正文 326px（P0-2）**；面板头 8 键；**智能体 6 个 tab 在 300px 里永远只露 3 个（P1-1）**；章节树 168 个 Tab 停靠点 | P0 |
| 通读 | 读稿、写批注 | 正文继承 14px（编辑器 16）；≤980 批注栏掉到所有章节之后；删批注无确认 | P1 |
| 设定 | 线索/人物/世界观/时间线 | **线索表零内边距（P0-4）**；逾期态只有底色 | P0 |
| 素材库 | 浏览/新增素材 | 复用 `.workspace-grid`（2 子项）：宽屏空 300px 死槽，≤1000 把「新增素材」挤到第二行留 180px 空白 | P1 |
| 参考书 | 共享素材池 | 卡片信息密度低；无空态 | P2 |
| 统计 | 进度/成本 | 柱状图无坐标轴/单位；无表格替代（读屏不可读） | P2 |
| 导入导出 | 导出/备份 | 页面仅 109 行，主次不分；无"最近一次备份"概览 | P2 |
| 设置 | 7 类配置 | 保存按钮在页头远离字段；无未保存提示；「模型编制/模型」命名相近 | P1 |
| 组件库 | 内部参考 | 与产品无关却占一个导航位 | **移出主导航**（保留 `#/components` 路由，入口放「设置 → 关于/诊断」，开发期直连） |

---

## 5. 响应式支持矩阵

| 宽度 | 定位 | 必须做到 | 现状 |
|---|---|---|---|
| ≥1280 | 一等（写作主力） | 三栏 `200\|1fr\|280`（比 220/300 各收 20，保住 37 字），正文 592–600 | 三栏 220/300 时正文仅 552 → **34.5 字**，偏窄 |
| 1024–1279 | **必须可写**（Electron 默认） | 两栏 `180\|1fr`，正文 ≥600；智能体下移为 32px 状态条 + `Ctrl+3` 抽屉 | 正文 326，**不可写**（断点未生效） |
| 768–1023 | 只读可用（通读/设定/统计） | 单列，表格横滚，导航图标 + tooltip | 表格相撞、面板头拥挤 |
| <768 | 应急单栏（不做全功能） | 顶栏不竖排；写作台引导「请放大窗口或进专注模式」 | 壳层失效 |

> 三栏下界为什么是 1280：可用宽 = 视口 − 88（导航）− 60（内容内边距）；三栏再扣 `200 + 280 + 28(gap)`。编辑列 ≥600 的视口下界 = 600 + 508 + 88 + 60 = **1256**，取标准断点 1280（列 624、正文 592、37 字）。1120 起强上三栏只剩 485px（30 字），是"假三栏"。
> `.sheet` 的 `max-width` 只能**封顶**（≥1440 时压住行宽），托底必须靠列宽——两者缺一，行宽就守不住。

断点策略：**1280（工作台三栏，`min-width`）· 980（通读侧栏）· 760（保留：栅格单列 + 导航收字）· 640（顶栏/窄窗）**。

版式度量（新增 token，替代各页写死的宽度）。**三面三口径：写作面不扣纸边距。** 真正写字的是 `.ui-panel__body{padding:16px}` 里那个 `padding:0`、`border:0` 的 textarea（`WorkspacePage.tsx:2235-2247`，且被 `global.css:3` 的 `*{margin:0;padding:0}` 归零）；`.editor-sheet` 只是流式预览面，它的 26/30 内边距与写作宽度无关。

`--measure-write:600px`（写作正文）· `--measure-read:720px`（通读）· `--measure-preview:660px`（候选/清单）· `--measure-panel:380px`（智能体面板）。

统一按"每行约 37 个汉字"验收——但**三档的 padding 归属不同，不能套同一个减法**：

- 写作面：`.sheet` 包住 textarea，textarea 本身 padding 0 → 文字宽 = 600，`600/16 = **37.5 字**`。
- 通读面：`.reading-chapter` 有 `padding:28px 32px` + 1px 边框；要落在 37 字，须把左右内边距提到 **44px/侧** → `(720−88−2)/17 ≈ **37.06 字**`。
- 预览面：`.editor-sheet` 有 `padding:26px 30px` + 1px 边框 → `(660−60−2)/16 = **37.4 字**`。

三面验收统一写 **37 ± 0.5 字**（实测方法：往对应容器灌 100 个汉字，量首行 `getClientRects().length`），**不写 ±40px** —— 按像素微调必然把三档调散。

之前版本把 `.editor-sheet` 的 60 错算到写作面上（得出 540/16≈33.7），会让稿纸实际窄 10%，已作废。实现约束：`.sheet` 只管 `max-width / margin / padding`，**不写死 font-size 与 line-height**；字号与行高由使用场景给（`.editor-sheet` 用 `--fs-5/2`，`.reading-chapter` 用 `--fs-read/1.9`）。否则稿纸复制到通读页会把 17px 拽回 16px，复制到预览会变成 16px 的正文预览。

---

## 6. 视觉与语义诊断（要点）

1. **字号无体系**：14 主体 + 10/11 装饰 + 26 标题，缺 13/21 中间档，导致"每加一处说明文字就得临时挑一个字号"。`muted` 引用 277 处，几乎全靠 11px 灰字承担次级信息。
2. **三级字色塌陷**：`--ink-3` 对比度 3.48:1，11px 下不达 AA；作者在 2–4 小时连续写作后面临"看得见但费眼"。
3. **状态语义被装饰色吃掉**：`--rule`/`--rule-strong` 既画分隔线又当输入框边界（1.79:1），档案表单的 invalid 态只是"深一点的米色"；stale 用 `--accent`（与小标题同色）。
4. **徽标是假按钮**：`<Chip selected>` 被当状态徽标用（作品状态、阶段、来源、连通性…），渲染成 `aria-pressed=true` 的可聚焦按钮，点了没反应；设置页步骤条也用它，用户会尝试点击跳步。
5. **两个未定义变量与一个不存在的类**：`--line`（`WorkspacePage.tsx:2773` 合并冲突分隔线，改用 `var(--rule)` 即可，不必新增同名变量）、`--muted`（`global.css:292` `.ui-badge` 文字色，改用 `--ink-3`/`--ink-4`）、`.panel`（`SettingsPage.tsx:1230` 角色卡）→ 分别表现为"线色异常/继承色/无样式裸块"。
6. **通读不像在读书**：正文 14px 宋体、纸边距窄；编辑器是 16px/行高 2——同一个作者在两种字号间切换。
7. **字体身份在 Windows 上丢失**：`--serif` 首位是 `LXGW WenKai Screen`，本机未安装，回落到 `SimSun`；"温润纸墨"实际渲染成宋体。建议加 `KaiTi/楷体` 到栈内（系统自带 `simkai.ttf`）作为零成本兜底，再考虑内置子集字体。
8. **智能体面板的 6 个 tab 在三种宽度都只露 3 个**（实测：6 个标签需 **416px**，1024 下容器只有 **266px**）。`.ui-tabs__list{overflow-x:auto}` 且无溢出提示，点击靠后的标签会自动 `scrollIntoView` 把前两个藏起来，肉眼看不见。这不是响应式问题，是信息架构问题——六件事不该平铺在一栏里。解法是**6 → 4**（13px + `8px 10px`：4 个 = **242px** < 266，余 24；5 个 = 303 ✗），保留实际存在的前四项「检查点 / 校验 / 文风风险 / 流水线」，「上下文」「成本」进「更多」。注意两点：① 「上下文」不是纯标签，它通过 `onChange(id === 'context')` 驱动 `ContextManifestPanel`（`WorkspacePage.tsx:2257`），搬标签时必须把面板一起搬；② **不要加 `scrollbar-width:thin`**——4 个不溢出，加了只是在真溢出时把行高 36→44。
9. **通读纸边距与行宽**：`.reading-chapter{padding:28px 32px}`，390 宽下正文只剩约 202px（14px 字号下 ~14 字/行），必须新增 `@media (max-width:760px){.reading-chapter{padding:20px 18px}}`。

---

## 7. 设计令牌契约（只新增，不改既有值）

> `pnpm verify:tokens` 只校验"原型变量是否齐全且相等"。新增变量不影响门禁；**改既有值会直接红**。

| 变量 | 值 | 用途 | 实测对比度 |
|---|---|---|---|
| `--fs-1`…`--fs-8` | 11 / 12 / 13 / 14 / 16 / 18 / 21 / 26 | 八档字号（装饰→标题）；21 让 18→21→26 的步长成为 3/5，比 20 的 2/6 更匀 | — |
| `--fs-read` | 17px | 通读正文（独立语义层，不与八档合并） | — |
| `--ink-4` | `#6E6759` | 次级信息用色（取代 11px 上的 `--ink-3`） | paper-2 **5.32**、paper-3 4.70、amber-weak 4.62 |
| `--amber-ink` | `#7A5220` | 琥珀底上的文字 | on `--amber-weak` **5.67** |
| `--rule-input` | `#8C8270` | 输入框边界 | paper **3.39** / paper-2 **3.60** / paper-3 **3.18** |
| `--measure-write` / `--measure-read` / `--measure-preview` | 600 / 720 / 660 | 正文与预览度量 | — |
| `--sp-1`…`--sp-6` | 4 / 8 / 12 / 16 / 24 / 32 | 间距节奏 | — |

> `--line` **不新增**：该变量的唯一用途是画一条分隔线，直接用 `var(--rule)` 即可，别再给同一个值起第二个名字。同理 `--muted` 删除，改用既有 `--ink-3`/`--ink-4`。

> 候选色比较：`#9A8E74` 只在 paper-2 达 3.07，在 paper-3 只有 2.71，故不采用；`#8C8270` 在三种纸面均 ≥3.0。

---

## 8. 组件层改造契约

### 8.1 Badge（新增，替代只读 Chip）

```ts
type BadgeTone = 'accent' | 'green' | 'amber' | 'neutral';
interface BadgeProps { tone?: BadgeTone; variant?: 'pill' | 'dot' | 'plain'; children?: ReactNode }
// 渲染 <span class="ui-badge ui-badge--{tone} ui-badge--{variant}">：不可聚焦、无 aria-pressed
```

迁移：全仓 `<Chip>` 51 处（含组件示例），产线中**约 13 处**带 `onClick` 是真筛选，保留交互 Chip；其余只读一律换 Badge。测试多用 `textContent.includes`，换标签不会红；但若有用例按 `role=button` 找状态徽标，需同步改（见 §10 R2）。

### 8.2 Button

- 新增 `loading?: boolean`：置 `aria-busy`、`disabled`、前置 16px 旋转符；文案保持原意（"生成中…"）。
- 新增按下态：`:active{transform:translateY(1px)}`，与 hover 区分。
- `--sm` 命中区提到 24px（`padding:5px 10px`），密集区（表格/卡片）另给 `.ui-button--xs` 24px 高。

### 8.3 useModalLayer（统一 Dialog/Drawer/CommandPalette）

```ts
useModalLayer(open, onClose): { ref }
// 1) body overflow:hidden 锁滚动  2) Tab 循环  3) 关闭后焦点归还触发元素
// 4) Esc 关闭（输入框内不吞）  5) aria-hidden 标记兄弟节点
```

现状：Dialog/Drawer 已有 trap + 归还，但**未锁背景滚动**；CommandPalette 三者全无。

### 8.4 表格包装

新增 `components/Table.tsx`：`<Table label caption columns rows />` 产出 `.table-wrap > table.data`，负责 `overflow-x`、粘性表头、`scope`、空态行。替换 5 处原生 `<table>`。

### 8.5 焦点与键盘

- 章节树：`VirtualList` 内 168 个 `<button>` 各占一个 Tab 停靠点 → 改 roving tabindex（容器 1 个停靠点，↑↓ 移动，Enter 选中，`aria-activedescendant`）。
- **点击区另有便宜修法**（与 roving tabindex 是两件事）：`CHAPTER_ROW_HEIGHT = 52`（`WorkspacePage.tsx:241`），而行内 `.chapter-row__link{padding:5px 0;font-size:12px;line-height:1.5}` 实际只有 **28px** 高，52px 的行浪费了 24px 点击面积。`.chapter-row__link{align-self:stretch;display:flex;align-items:center}` 即可修满，**不占任何高度预算**，并入 B0。
- `:focus-visible` 统一为 `outline:2px solid var(--accent);outline-offset:2px`（已有，保留），禁止在容器上 `outline:none`。

### 8.6 面板标题必须截断

`.ui-panel__head` 是"标题 + 动作"两栏，标题目前没有 `min-width:0`，章节名一长就把动作挤到第二行（实测 584px 下 88px、682px 下 53px；这是数据依赖的隐性换行，验收会时好时坏）。统一给：

```css
.ui-panel__head{gap:8px}
.ui-panel__title{min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ui-panel__head > .row{flex:0 0 auto}
```

这样"面板头 ≤53px"才是可验收的常量，而不是"取决于这本书的章节名有多长"。

---

## 9. 施工批次

### B0 热修（2.5–3.5 人日，8 项）— 目标：默认窗口 1024×720 全功能可用

| # | 改动 | 文件 | 验收 |
|---|---|---|---|
| 1 | rail 可滚动兜底 + gap/brand/padding 收紧（不砍条目高）+ 链接补 `aria-label` | `global.css`、`App.tsx:217` | 690px 高下 11 项可达、可访问名非空 |
| 2 | 工作台三栏只在 `min-width:1280` 生效，侧栏收为 `200\|1fr\|280`；1280 以下两栏 + 32px 状态条；高度链（`.content` flex → `.page` → `.workspace-grid`）+ `VirtualList height` 改容器 + textarea `minHeight` 改 `flex:1` + `.content{padding:18px 24px 40px}` + `.page{gap:14}`；**所有原挂 `≤1120` 的卫兵统一改 `≤1279`** | `global.css`、`WorkspacePage.tsx:2043/2246` | 1024 正文 ≥600；1280 行宽 36.5–38；首屏 ≥8 行；编辑列无内滚；`grep -n 1120 packages/ui/src` 命中数 = 0 |
| 3 | 向导 `workId` 守卫 | `NewWorkWizardPage.tsx:121` | 回退再前进只有 1 部作品 |
| 4 | 顶栏 640 断点 + 图标化 | `global.css`、`App.tsx` | 390 下不竖排、无横滚 |
| 5 | 表格包装 + 单元格内边距 | 新 `Table.tsx` + 5 处调用 | 768 下可横滚、首列不撞 |
| 6 | 补 `.panel` 样式；`--muted` 改用 `--ink-3/--ink-4`；`--line` 改用 `var(--rule)`（不新增同名变量） | `global.css`、`SettingsPage.tsx:1230`、`WorkspacePage.tsx:2773` | 分卷标尺可见、徽标有色、角色卡有边 |
| 7 | 素材页栅格独立类 | `MaterialsPage.tsx`、`global.css` | 无空槽、无 180px 空白 |
| 8 | 工作台页头动作 **7→3**（生成当前章 / 专注 / 导出），其余进「更多」；描述移入 title 作第二顺位；编辑面板头 **9→3**（续写 / 建议 / 更多） | `WorkspacePage.tsx:1891-1908`、`2183-2215` | 1024 页头 ≤74px、面板头 ≤53px、标题单行 |
| 9 | 章节行点击区：`.chapter-row__link{align-self:stretch;display:flex;align-items:center}`（现高 28px，52px 行里浪费 24px 命中区；**不改** `CHAPTER_ROW_HEIGHT`，否则破 `style.height==='52px'` 断言） | `global.css:252` | 章行命中区 ≥52px 高、`.ui-virtual__item` 行高仍 52 |

### B0 完成记录（2026-11-05 凌晨实施，9 项全部落地）

**回归**：`pnpm test` 201 文件 / **1652 通过** + 1 skipped（新增 B0-3 防重用例）；`pnpm verify:tokens` 差异 0；`pnpm --filter @novel/ui build` 通过（CSS 21.1KB / JS 464KB）；`grep -rn 1120 packages/ui/src` 命中 0。

**实测验收**（Playwright + 本机 Chrome，样本 `tmp/ui-audit/workspace-final.html`）：

| 指标 | 修复前 | 修复后 |
|---|---|---|
| 页头高度 @1024 | 123px（整排换行） | **74px** |
| 编辑列宽 @1024 | 328px | **682px**（正文 650px ≈ 40.6 字） |
| 面板头高度 | 117px（标题折 3 行） | **53px**（长章题单行截断） |
| 首屏正文行数 @1024×690 | ≈0（grid 560 固定 + 页头换行） | **8.2 行**，编辑列无内滚 |
| rail 第 11 项 @690 高 | 被裁且不可滚 | **可达**（收 64px + `overflow-y:auto` 兜底） |
| 表格单元格 padding | 0px | **8px 10px**，面板体横向滚动 |
| 1280 三栏正文 | 552px ≈ 34.5 字 | **604px ≈ 37.75 字**（侧栏 200/280） |
| 顶栏 @390 | 一字一行（按钮 26→41px） | 单行 26px，无横排溢出 |

**与原计划的偏差（均已实测验证等价或更优）**：
1. B0-2 的「32px 状态条 + Ctrl+3 抽屉」改用**原生 `<details class="agent-fold">` 折叠**：内容常驻 DOM（1651 个既有用例的 textContent/buttonByText 契约零破坏），窄窗默认收成 32px 状态条，`Ctrl+3` 或点击展开，宽窗（≥1280）默认展开。省掉了条件渲染 Drawer 对智能体面板 450 行 Tabs 结构的搬迁。
2. B0-5 未逐表包 `.table-scroll`（10 处），改为 `.ui-panel__body{overflow-x:auto}` 一条规则兜住全部表格；`th/td{padding:8px 10px}` 生效后 768px 下不再相撞。
3. B0-4 顶栏窄窗把按钮文字收进 `.topbar-btn-label`（图标化），未新增「⋯」抽屉——390px 下顶栏单行 26px 已达标，`aria-label` 与 textContent 契约保留。
4. 新增两处计划外小改：`.page` 在 ≤1280 的 `gap:14px`、编辑面板体竖向内边距 16→8px（"第 8 行正文"的最后余量）。
5. 章节树视口高度用 `ResizeObserver` 跟随容器（jsdom 无此 API 时回落 560，测试零影响）；`grid-template-rows:minmax(0,1fr) auto` 让章节树/编辑器行吃满、智能体折叠条走 auto 行。

### B1 结构（6.5–8.5 人日）

字号八档 + 三档对比度 → Badge 迁移 → 状态语义四组（`[aria-invalid]`/`.is-stale`/`.is-selected`/`.is-disabled`）→ Button loading/active → useModalLayer → 章节树 roving → 通读 17px/1.9 + 侧栏抽屉 → 逐页空态/错误态补齐。

工程补充：① 智能体 tab 6→4（13px + `8px 10px`），「上下文」「成本」进「更多」；② `--amber-ink` 替换既有两处硬编码（`global.css:105` 琥珀 chip 文字、`global.css:272` 预算超限提示）；③ `@media (max-width:1120px){.content{padding:18px 24px 40px}}` —— 上下各降一档是首屏行数唯一可动的余量（**8 → 9 行**）；把 `.daily-bar` 并进 page-header 可到 **10 行**，放 B2 做（B0 不动 DOM 顺序）；④ `@media (max-width:760px){.reading-chapter{padding:20px 18px}}`（改善项，不作验收门槛）。

### B2 打磨（4–6 人日）

≥1400 横排壳层（作者已表示愿意重做）→ 专注模式提到 1 等入口（`Ctrl+Shift+F` + 顶栏常驻）→ 夜间纸（`[data-theme=night]` 只覆盖 token，不硬编码）→ 长任务全局 chip → 动效（180ms，尊重 `prefers-reduced-motion`）。

### B1 完成记录（2026-11-05 实施）

**落地**：① token 增补 21 个（八档字号 + `--fs-read` 语义档 + `--ink-4/--amber-ink/--rule-input` + 三档度量 + 间距），`verify:tokens` 差异 0；② `.muted` 全面改 `--ink-4`，10/11px 文字升到 11/12px（350+ 处次级文字 AA 达标）；③ **Badge 组件**落地并迁移 33 处静态 Chip（15 个文件），交互 Chip（筛选/切换 13 处）保留；④ Button 增加 `loading`（spinner + aria-busy + disabled，文案契约不动）与按下态，sm/chip 命中区 ≥24px；⑤ `useOverlayFocus` 升级为完整模态纪律（滚动锁 + Tab 陷阱 + 焦点归还），**CommandPalette 纳入同一套**；⑥ `[aria-invalid]` 明确纹样 + 输入框边界 `--rule-input`；⑦ 章节树 **roving tabindex**（168 章 1 个停靠点，↑↓ 树内换章）；⑧ 通读 17px/1.9 + ≤980 批注侧栏前置（不再掉到 20 章后）；⑨ `E_OFFLINE`：`request()` 统一折算断网错误（19 处 catch 一次覆盖）；⑩ `--amber-ink` 替换 14 处内联琥珀文字；⑪ 组件库移出主导航（入口在设置页），导航 10 项。

**新增测试 3 文件 5 用例**：`components/Badge.test.tsx`（只读徽标契约）、`components/ModalLayer.test.tsx`（锁滚动/Esc 归还焦点/Tab 循环）、`api/client.offline.test.ts`（E_OFFLINE 折算 + 错误路径不回归）。

**延后（单项列出，不做静默吞）**：智能体 tab 6→4——`PipelineUi.test`/`Workspace.test` 有 5+ 处直接点击「成本/流水线/上下文」标签，属信息架构重排，须连测试与交互设计一起改，单独立项。

### B2 完成记录（2026-11-05 实施）

**落地**：① **夜间纸** `[data-theme='night']`（tokens.css 只覆盖 token；三处硬编码底色在 global.css 跟随；设置页「夜间纸/日间纸」开关 + localStorage 刷新保持）；对比度实测：ink-4 6.68 / amber-ink 7.22 / accent-ink 5.57 / 主按钮白字 4.94 / 输入框边界 3.29，全部达标；② **≥1400 横排壳层**（CSS 纯实现，1440/1600 实测 11 项单行、rail 高 61px、无横滚，≤1399 自动回到竖排书脊）；③ **`Ctrl/⌘+Shift+F`** 直接进专注模式；④ **全局任务角标**（顶栏「● 任务 N」，6s 轮询、仅 lastWorkId 存在时启用、静默失败、点击开任务中心）；⑤ `prefers-reduced-motion` 全局尊重 + 浮层 160ms 过场。

**未采纳（有记录）**：daily-bar 并入页头——1024 宽下页头（702px）+ daily（~250px）必然再次换行，第 2 轮实测复核成立，维持独立行。

**终态回归**：`pnpm test:env-up && pnpm test` **204 文件 / 1657 通过** + 1 skipped（含新增 5 用例）；`pnpm --filter @novel/ui build` 通过（CSS 24.3KB / JS 466KB）；`verify:tokens` 26→47 变量差异 0。

---

## 10. 验收标准（可量化）

1. **1024×690**：`.rail` 11 项全部可点（`scrollHeight` 可滚或 ≤ `clientHeight`）；页面无纵向裁切。
2. **工作台 1024×690**：编辑列 ≥600px；**页头 ≤74px（不换行，右排 ≤3 按钮）**；**面板头 ≤53px**（用 20 字章节标题「第 12 章 · 铜钥匙与它的三个主人」验收，标题单行截断，不靠数据碰运气）；**首屏同时露出：章节树 3 行 + 智能体状态条 + 正文 ≥8 行，且编辑列无内部滚动**。
   **行宽按形态分档**：三栏 1280 → 592/16 = **37.0（36.5–38）**；1440 → 封顶 600/16 = **37.5**；两栏 1024 → ≥600/16 = **≥37.5（37–38）**；**硬底线 ≥34 字**（低于此说明两栏没生效）。表格列另计 8–10 字/列。
   行数账（32px/行，用实测部件高，页头 ≤74）：`690 −56 topbar −58 content(18/40) = 576`；`−74 页头 −34 daily −44 footer −42 gap(3×14) = 382 网格`；`−32 状态条 = 350 编辑列`；`−53 面板头 −32 body padding = 265px → **8.3 行**`。页头压到 52（描述行移走 + 7→3）则 404 网格 → **9.0 行**；页头不修（123px）只剩 **6.75 行**，故"页头不换行"是前置条件而非可选优化。**"15 行"物理不可达**（需 480px 正文高度）：8 行是保底、9 行是页头压到 52 后的目标、10 行需再合并 footer 与状态条。
   两条可判断言，替代人眼验收：
   ```js
   const body = document.querySelector('[data-testid=editor]').closest('.ui-panel__body');
   body.scrollHeight <= body.clientHeight + 1;                     // 编辑列无嵌套滚动
   document.querySelector('[data-testid=editor]').clientHeight / 32 >= 8;  // 首屏正文行数
   ```
   为什么必须加第一条：textarea 内联 `minHeight:520` > 首屏可用的 265px，只改 `VirtualList` 不改它会形成**嵌套滚动**——行数看得见，但那栏在内部滚、光标到底自动跳，属假通过。
3. **任意页面、任意上述视口**：`document.documentElement.scrollWidth === clientWidth`（无横向滚动）。
4. **表格 768**：`.table-wrap` 可横向滚动；`td` padding ≥8px；`thead` 吸顶。
5. **对比度**：`--ink-4`、`--amber-ink`、`--rule-input` 在全纸面 ≥4.5 / ≥3.0；脚本断言，纳入 CI。
6. **键盘**：Tab 可达全部交互；章节树在 168 章时停靠点 ≤ 可视行数 + 1；Esc 关闭所有浮层并归还焦点；背景不可滚。
7. **向导**：连续「上一步/下一步」3 轮，作品数恒为 1。
8. **回归**：`pnpm test` 201 文件全绿；`pnpm verify:tokens` 差异 0。

---

## 11. 风险与回归

| 风险 | 触发 | 规避 |
|---|---|---|
| R1 工作台列宽断言 | 有用例读 `data-testid` 布局 | 只改 CSS，不动 DOM 结构 |
| R2 Chip→Badge 改角色 | 用例按 `role=button` 找状态徽标 | 先跑 `getByRole('button')` 相关用例，逐个改断言为 text |
| R3 导轨 640 折叠 | App 测试按文字找导航 | 保留 `aria-label` 与可见文本（`visually-hidden`） |
| R4 删 760 断点 | 700–759 栅格回两列 | **不删**，只新增 1280（工作台三栏）/640（顶栏） |
| R5 粘性表头失效 | `overflow` 祖先裁剪 | `table-wrap` 内 `position:sticky` + 固定 `top` |
| R6 虚拟列表行高 | `VirtualList` 固定 `itemHeight` | Badge 不改变行高；如改，需同步常量 |
| R7 焦点归还改变 Esc 行为 | 全局 keydown | 只作用于开的浮层；编辑器内 Esc 仍退出专注 |
| R8 token 门禁 | 误改既有变量 | 只 append，`pnpm verify:tokens` 兜底 |
| R9 并行施工冲突 | 仓库可能有人同时在改 UI | 改前 `git status` + 按符号 grep 判边界，不整树 add |
| R10 写死高度顶穿首屏 | `VirtualList height={560}`、textarea `minHeight:520` 都大于首屏正文可用的 265px | 两处都改容器实测（`flex:1` + `ResizeObserver`）；560/520 只作无容器时的兜底默认值，且需断言 `body.scrollHeight <= clientHeight+1` |
| R11 tab 收缩后入口丢失 | 「上下文」「成本」移出 tab 行；且「上下文」还驱动 `ContextManifestPanel`（`WorkspacePage.tsx:2257`） | 两者都进「更多」下拉，**面板跟着一起搬**；保留 `Ctrl+3` 直达 |
| R12 行数账被像素级改动吃掉 | 页头换行（74→123）、面板头折两行（53→88）、daily-bar 合并后换行 | 页头 ≤74 与面板头 ≤53 进验收；8 行保底、9 行目标，不写 10 行死线 |
| R13 `.chapter-row__link` 撑满后行高溢出 | `.ui-virtual__item` 固定 52px，flex 撑满若溢出会盖住下一行 | 只加 `align-self:stretch`（父已是 flex 行），`CHAPTER_ROW_HEIGHT` 与 inline `height` 不动；用现有 `style.height==='52px'` 断言回归 |

新增测试（8 条）：`rail 在 690 高可滚`、`workspace 1024 列宽与首屏 ≥8 行`、`编辑列无嵌套滚动（body.scrollHeight<=clientHeight+1）`、`1024 页头不换行（≤74px）`、`向导回退不重复建`、`table-wrap 可滚`、`Badge 不可聚焦`、`CommandPalette 关闭后焦点归还`。

---

## 12. 明确不做

- 不引 Tailwind / 组件库 / CSS-in-JS：CSS 产物仅 18KB，收益不抵迁移成本与 `verify:tokens` 风险。
- 不重排 `global.css` 原 303 行：统一在末尾追加 override 段，同特异性后者生效，禁止 `!important` 堆叠。
- 不改既有 token 值：只新增（`--ink-4` 等），否则 `verify:tokens` 直接红。
- 不为 <768 做全功能：写作台在手机上不成立，给"请放大窗口/进专注模式"的明确引导即可。
- 不做暗色硬编码：夜间纸只覆盖 token，组件零改动。
- 不重构 hash 路由：与本次目标无关，风险高。
- 不在 <1280 强行保留三栏：宁可两栏 + 抽屉。
- **不把 `.ui-panel__body{padding:16px→0}`**：看着能省 32px，实际零收益——`.sheet{margin-inline:auto}` 会吸收横向那 32px（纸宽仍 600，两侧留白 25→41），纵向省下的 32 又必须还给首行呼吸，否则正文顶到面板头分隔线上。横向无变化、纵向打平，改了只多一次回归。
- **不砍 `.rail-btn` 的竖向 padding（8→6）**：行高 52.8→46，命中区变小，与"最小 24px 命中区"目标相反；用 `gap`/`brand`/`foot` 收紧容器留白（−28px）即可，条目尺寸不动。
- **不给 `.ui-tabs__list` 加 `scrollbar-width:thin`**：4 个不溢出，加了只在真溢出时把行高 36→44。
- 不按 px 微调三档行宽（`±40px`）：按像素调必然把三档调散，一律**按形态分档验收**（三栏 36.5–38 / 两栏 37–38，硬底线 ≥34 字）。

---

## 附录 A 证据索引

- 壳层：`App.tsx:213-257`（rail/topbar）、`global.css:41-79`（布局）、`global.css:278-289`（三个断点）
- 工作台：`WorkspacePage.tsx:1889-1947`（页头 7 键/专注条）、`2177-2251`（编辑面板 8 键）、`2069-2088`（章节行按钮）
- 向导：`NewWorkWizardPage.tsx:121-144`（createWork）、`607`（上一步）
- 表格：`BiblePage.tsx:408-463`、`OutlineCandidatesPanel.tsx:58`、`OutlineChangePanel.tsx:130`、`OutlineRefinePanel.tsx:83/105`
- 未定义：`WorkspacePage.tsx:2773`（`--line`）、`global.css:292`（`--muted`）、`SettingsPage.tsx:1230`（`.panel`）
- 浮层：`components/index.tsx:186-278`（useOverlayFocus）、`features/CommandPalette.tsx`（无 trap/归还）
- 素材页：`MaterialsPage.tsx:176-304`（2 子项复用 workspace-grid）

## 附录 B 样本复跑

```bash
node D:/code/book/tmp/ui-audit/measure.mjs      # 壳层：1440/1024/768/390
node D:/code/book/tmp/ui-audit/measure-ws.mjs   # 工作台：1024/1280/768
```

输出为 JSON 指标 + 同目录 PNG 截图；`playwright-core` 用本机 Chrome（`channel:'chrome'`），无需后端。

## 附录 C 三阶段分工

| 阶段 | 角色 | 产出要点 |
|---|---|---|
| Phase 1 | frontend-design-architect | 字阶八档、状态语义、表格升级、纸面度量、对比度矛盾 |
| Phase 2 | ux-ui-designer | 逐页任务流、支持矩阵、键盘/a11y、状态覆盖、5 个摩擦点 |
| Phase 3 | frontend-engineer | 分批计划、CSS 架构、组件契约、R1–R9 风险、13–18 人日 |
