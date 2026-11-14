# 审查与升级：去 AI 感 · 大模型创作链路

| 项目 | 内容 |
|---|---|
| 审查对象 | 去 AI 感（L5 词表 / 文风门禁 / AI 文风风险分 / 审查项 / 自动修订）与创作链路（三角色流水线 / 七层提示词 / 参考召回 / 章纲约束） |
| 审查方法 | 读码核对（`packages/ai-engine/src/style/**`、`packages/prompt-kit/**`、`packages/server/src/chapter/runtime.ts`、`packages/eval/src/aistyle/**`）+ 外部证据比对（2024–2026 公开论文与工程实践） |
| 日期 | 2026-11-10 |
| 结论状态 | 已有三层防线可复用；**判据、基线、成本三处未闭环**，建议按三批施工 |
| 与既有文档关系 | 不改写《调研-AI文风检测技术与融合方案-v1》的路线判断；本文补充「已建成部分怎么修」与「下一版改什么」 |

---

## 0. 一页结论

去 AI 感这件事，代码里已经有三层防线：

1. **生成前**：L1 硬规则 + L2 风格档案 + L5 分级词表（25 条，按强度截断 8/15/25）+ 5 条正向配额 + 风格预设卡；
2. **生成后**：`computeStyleMetrics` 14 项确定性指标 → `evaluateStyleGates` 判级 → `computeAiStyleReport` 18 维风险分（F0 分位 / F1 逻辑回归）→ `style_findings` 审查项；
3. **闭环**：`autoStyleReviseLoop` ≤3 轮「修订 → 复检 → 自动采纳」，带 plot-invariant、25% 长度护栏、高原期截停。

**但这三层用的是三套不同的判据，而且最关键的那套没有数据。**

| 编号 | 结构性缺口 | 证据 | 后果 |
|---|---|---|---|
| A1 | 风险分没有基线，永远 skipped | `data/style/`、`bench/style/` 均不存在校准文件；`readAiStyleCalibrationFile` 两个候选路径都落空 | 18 维报告、F0/F1、`style_findings` 的高分触发、按 band 的回归口径全部空转；实际只有「免校准读数 + 词表门禁」在跑 |
| A2 | 约束只覆盖「词 / 句 / 段」，没有覆盖「角色声音」与「跨章同质化」 | 18 维特征全是章内静态统计；唯一的对话特征是 `dialogue_tag_diversity`（标签去重数/对话段数） | 读者最容易听出的两种 AI 味没有抓手：所有人一个腔、每章一个模子 |
| A3 | 修订是整章重写，且 `warn` 就触发 | `runStyleRevision` 单次 `streamChat` 出全章；触发条件是 `gate.level !== 'clear'` | 一次 warn 让单章费用与耗时变成 2–4 倍（1–3 轮重写）；重写引入新套话，与「降低 AI 味」目标相抵 |
| A4 | 闭环判据不对齐 | 触发看 gate，收敛也只看 `afterGate.level !== 'high'`；风险分不参与收敛 | band=very_high 但 gate=clear 的章「不修订」；风险分沦为装饰 |
| A5 | 评测链路存在但空跑 | `ops/ai-style.ts` 有 check/baseline/eval/adversarial/correlation 五种模式，`packages/eval/src/aistyle/**` 有 AUC/TPR/ECE/分片，但没有语料目录 | 无法回答「换了 L5 之后文风是变好还是变坏」；每次改动只能靠肉眼 |

**四条升级主线**（详细方案见 §3、§4）：

- **可校准**：D1 建最小语料 + 冷启动降级；D2 每作品基线（voice drift 用作者自己的章）。
- **可执行**：D3 检测词典与提示词清单分离 + 个人词表回炼；D4 角色声音指纹；D8 度量分轨与阈值复标。
- **可接受**：D5 窗口级修订替代整章重写；D6 三级触发 + 判据统一；D9 修订提示词版本化。
- **可度量**：D7 跨章、跨候选的多样性指标（这是唯一能防「越改越像」的指标）。

**不做**（沿用既有结论，本文不推翻）：不做署名判定、不做「AI 生成率」话术、不接第三方检测 API、不引 Python 神经分类器、不把分数当验收门禁。

---

## 1. 现状盘点

### 1.1 去 AI 感资产地图

| 层 | 资产 | 位置 | 状态 |
|---|---|---|---|
| 词表资产 | 25 条分级规则（zero 7 / density 5 / structure 13）+ 5 条正向配额 | `prompt-kit/src/templates/negative-list.ts` | 可用；提示词按强度截断，检测恒用全量 |
| 风格预设 | 12 张流派卡（番茄短句/文学腔/悬疑/古言/幽默/玄幻/都市/甜宠/末世/系统/武侠/规则怪谈） | `prompt-kit/src/templates/style-presets.ts` | 已接入 L2 之后（`runtime.ts` 拼接 `l2Text`），仍在稳定前缀内 |
| 基础指标 | 句长/句长 CV/标准差/短句率/长句率/对话占比/4-gram 重复/破折号比/元叙述/否定铺垫/密度命中 | `ai-engine/src/style/metrics.ts` | 口径锁定黄金值，只增不改 |
| 门禁判级 | `evaluateStyleGates`：短文不判级（<800 字）、零容忍按每千字密度、密度超限 2 倍才 high、电报体反向指纹 | 同上 | 可用；阈值来自单一来源（Lorn 实践），未按题材分片 |
| 风险分 | 18 维特征 → 6 维画像 → 0–100 分 + band + confidence + 证据 | `ai-engine/src/style/ai-style/{features,band,calibrate,lexicon}.ts` | **缺校准，恒 skipped** |
| 免校准诊断 | 短句占比/最长同长连跑/句长 CV/套语命中 + 人读提示 | `ai-style/quick-diagnostics.ts` | 可用，是当前唯一实际生效的读数 |
| 审查项 | `style_findings`（kind/severity/span/quote/metric/suggestion/status/feedback） | `storage` + `runtime.runAiStyleCheck` | 表与接口已通；依赖风险分，故当前只在有校准时才产条目 |
| 修订闭环 | ≤3 轮、plot-invariant、25% 长度护栏、高原期截停、`autoAdopt` | `runtime.ts:2424` `autoStyleReviseLoop` | 可用；成本与漂移问题见 D5/D6 |
| 离线评测 | check / baseline / eval / adversarial / correlation | `ops/ai-style.ts`、`eval/src/aistyle/**` | 代码完整；仓内无任何评测报告产物，**实际处于空跑状态** |

### 1.2 创作链路资产地图

| 环节 | 资产 | 位置 | 备注 |
|---|---|---|---|
| 提示词分层 | L1 系统 / L2 风格 / L5 词表 稳定前缀；L4 任务 动态；`worldview` 稳定 | `prompt-kit/src/assembler`、`layers.ts` | 稳定前缀连续在校验期强校验，前缀缓存可命中 |
| 层空槽 | L3 / L6 / L7 在 `DEFAULT_PROMPT_ORDER` 里，但 `chapter_draft` 只传 L1/L2/L5/L4 | `chapter/runtime.ts:1310` | L3 实际走 `context.samples`；L6/L7 未接装配 |
| 上下文装配 | bible / outline / previousChapter / futurePlan / threads / material / recall / reference / samples | `ai-engine/src/context`（ContextAssembler） | 有真实裁剪与预算；与 PromptAssembler 的 `budgetReport` 形成两套预算语义 |
| 章纲约束 | `buildOutlineRangeBlock` 追加在 system 末尾，带本批范围/全书章数/禁大结局 | `authoring/outline-candidates.ts:297`（由 `outline-l2` 使用） | 模板改不掉，属硬约束 |
| 三角色 | 记忆官 `memory_extract`（约束包，≤3K token）→ 主笔（流式）→ 巡检 `fullbook_audit` | `ai-engine/src/pipeline/**` | 能力位校验（file_reference / stream / json_schema），失败只降级 |
| 参考召回 | 共享池 + 参与位 + 向量/词法 RRF + 重排（50→12）+ 按需检索规划 | `chapter/ref-recall.ts`、`ref-planning.ts`、`rerank` | 召回侧成熟 |
| 样本注入 | 档案样本 + 原文取样，**均匀取样** | `listRefStyleChunks` 调用点 | 与「按本章场景/情绪召回」的调研结论不一致 |
| 批量 | `startBatchGeneration` + 三态巡检 + 断档放宽 + 续跑 | `chapter/runtime.ts` | 续跑语义见 Doc B S-01 |

### 1.3 已经能确认的断点（本文所有建议的出发点）

1. **风险分死路**：`readAiStyleCalibrationFile` 依次找 `dataDir/style/calibration-v1.json` 与 `cwd/bench/style/calibration-v1.json`，两者都不存在 → `runAiStyleCheck` 走 `recordSkipped('calibration_missing')`，只返回 `quickSignals`。
2. **提示词与检测不对称**：轻档作品提示词只渲染 8 条，检测侧 `styleGuardForWorkSetting` 恒用全部 zero/density 短语（函数签名保留 `_raw` 但不参与截断）。作者会收到「你命中了从没被告知过的规则」。
3. **修订整章重写**：`runStyleRevision` 把整章塞进一次调用，`temperature: 0.4`，代码注释自己写着「过低温会让修订器把每章改回同一副面孔」。用同一个模型、同一段指令反复重写，本身就是同质化引擎。
4. **风险分不参与收敛**：`autoStyleReviseLoop` 只在 `afterGate.level !== 'high'` 时采纳，`riskReport` 的 band 变化只用于第一次触发。
5. **度量混算**：`sentenceCv` 把对话句与叙述句混在一个分布里。对话章天然短句多，会被判「电报体」；叙述章天然长句多，会被判「节奏均匀」。两者都不是作者的问题。

---

## 2. 六视角审查

### 2.1 作者视角：三个真实场景

| 场景 | 现在的体验 | 断在哪 |
|---|---|---|
| 一眼看出这章像 AI，但说不出哪里 | 缺校准时只给「短句占比 62%」+「连续 7 句长度接近」 | 没有指向具体段落与改法的证据；`quickSignals.flags` 是章级结论，不是 span 级 |
| 按建议改了三轮，读起来更平 | 修订器只输出「改后全文」，作者只能整章接受或放弃 | 没有窗口级 diff；没有「这条建议改完是否真的更好」的对照 |
| 这章为什么被判 warn | `gate.reasons` 是 `telegraph_short=68%` 这类内部码 | 码没有产品文案映射；作者不知道阈值与基线 |

结论：**诊断的可解释性已经做到「维度」，还没做到「段落 + 改法 + 改后对照」**。

### 2.2 文本学视角：AI 味的六个层次与覆盖矩阵

把「AI 味」拆成六层，逐层看我们覆盖到哪：

| 层 | 具体表现 | 已有抓手 | 覆盖度 |
|---|---|---|---|
| 词 | 套话、万能量词（一丝/一抹）、软副词（缓缓/淡淡）、抽象情绪（五味杂陈） | L5 zero 7 条 + density 5 条；`negativeHits` / `densityHits` | **完整** |
| 句 | 句长均匀、否定铺垫（不是A而是B）、三项排比、破折号解释情绪 | `sentenceCv`/`sentenceStdDev`/`same_len_run`/`notButCount`/`dashRatio` | **完整**（但混算，见 D8） |
| 段 | 段尾总结、段落等长、每段一个情绪落点 | `summaryEndingRate`、`paragraph_cv` | **较完整** |
| 叙事 | 解释腔（「之所以…是因为」）、潜台词说破、视觉独大、视角漂移 | `sensory_nonvisual_share`、`voiceDrift` | **半覆盖**：解释腔与「说破」无特征 |
| 声音 | 所有角色一个腔、对话标签单一、每个人都说完整句 | 仅 `dialogue_tag_diversity`、`dialogue_full_sentence_rate` | **空白**（最大缺口） |
| 结构 | 每章同型开场、同型钩子、同一批意象、候选三案雷同 | 无 | **空白**（第二缺口） |

这张表解释了一个现象：**词句层修得越狠，声音与结构层的同质化越明显。** 因为 L5 是一组否定约束，模型满足否定的最省力方式就是「写得平」——短句、少比喻、少情绪词，结果所有角色、所有章都朝同一个中心收缩。这正是公开研究反复报告的「为过检而写 → 腔调变平」（见 §8.1）。

所以下一版的约束必须**从否定转向正向且具体**：不是「不要一样」，而是「A 说话是这样，B 说话是那样」（D4），以及「最近十章的开场不能同型」（D7）。

### 2.3 统计视角：阈值、基线、误报预算

| 问题 | 现状 | 影响 |
|---|---|---|
| 基线缺位 | 45/55/80 靠人类语料分位锚定，语料不存在 | 分数不存在，只剩绝对阈值 |
| 绝对阈值来源单一 | 门禁阈值来自一份实践文档（破折号 2.5%、否定铺垫 1.5/千字等） | 对题材不敏感：古言破折号天然少、悬疑对话天然多 |
| 样本量不足时的语义 | `confidenceFor` 在 `sampleCount<300` 时给 low，但 band 仍可出 high | 低置信度 + 高结论，产品语义矛盾 |
| 误报预算未量化 | 没有「人类文本 high 比例」的实测值（因为没跑过） | 无法证明「不误伤作者」这条最重要的承诺 |
| 混算 | 对话句/叙述句同分布 | 见 1.3 第 5 条 |

改法见 D1（基线）、D8（分轨与按题材复标）。核心原则不变：**所有阈值都相对作者基线，绝对阈值只用于「提示」不用于「判罚」**。

### 2.4 工程视角：一次 warn 的真实代价

按 1.7 token/字、单章 4000 字估算【量级估算，非实测】：

| 环节 | 输入 token | 输出 token | 耗时量级 | 触发条件 |
|---|---|---|---|---|
| 主笔生成 | 6k–10k（L1+L2+L5+L4+上下文） | ~6.8k | 40–150s（按档位） | 每章 |
| 文风复检（纯 TS） | — | — | <20ms | 每章 |
| 自动修订 ×1 | ~7k | ~6.8k | 30–90s | `gate !== clear` |
| 自动修订 ×3 | ~21k | ~20k | 90–270s | 连续不收敛 |
| 巡检（每 N 章） | 全书摘要 + 本章 | 结构化 issues | 10–40s | 按频率 |

结论：**只要触发一轮修订，单章实际耗时就会突破 P95 45s 的档位目标；触发三轮则翻数倍。** 而 PRD 的「单章生成时长 P95」只算了主笔那一段，没有把修订与巡检计入用户感知时间。这不是实现 bug，是**指标口径与真实链路脱节**（见 D6 与 §6）。

同时，`gate.level !== 'clear'` 的触发面太宽：`meta_narrative>0`、`dash_ratio>2.5%`、`telegraph_short>60%` 都会触发整章重写。一次破折号偏多就重写全章，性价比极低。

### 2.5 评测视角：LLM judge 的天花板是 73%

| 证据 | 数字 | 对我们的含义 |
|---|---|---|
| LitBench（2025，2,480 组去偏人类偏好对） | 最强零样本 judge（Claude-3.7-Sonnet）与人类一致率 **73%**；训练后的 Bradley-Terry / 生成式奖励模型 **78%** | 单次绝对打分不能当门禁；**成对比较 + 位置交换 + 长度控制**才可用 |
| LitBench 的去偏手段 | 只取同题、投票差 ≥25%、后发者票更高、长度直方图平衡 | 我们的 A/B 必须做同样的长度与顺序控制 |
| WebNovelBench（EACL 2026，4,000+ 中文网文） | 8 个叙事维度 → PCA 聚合 → 映射到人类作品百分位 | 可直接借它的「章节级多维 + 百分位」结构做内部评测，不必自造维度 |
| Echoes in AI（PNAS 2025） | 用 Sui Generis 分数量化「LLM 情节多样性缺失」，规模越大越收敛 | 多样性必须成为一等指标（D7） |
| LAMP（CHI 2025，1,057 段 × 8,035 处专业编辑） | 专业写手对 LLM 文本的七类不满可归纳成固定分类；三家模型互不占优 | 我们的证据分类（kind）应对齐这套七类，避免自造词；且「作者自己的编辑」是最好的信号源（D3） |

当前评测链路的真实状态：`eval/aistyle` 的 AUC / TPR@FPR / ECE / 分片 / 对抗变换 / 相关性全都实现好了，`ops/ai-style.ts` 也接好了五种模式，**只缺语料**。这是投入产出比最高的一块——不是写代码，是收集 300 段文本。

### 2.6 产品视角：三个「不能做」

1. **分数不能上屏。** 0–100 分一定会被读成「AI 生成率」。现有 `AiStyleReport` 同时含 `score` 与 `band`，UI 只应展示 band + 维度 + 证据；`score` 留给诊断页与趋势图。
2. **不能默认替作者改正文。** `autoAdopt` 在 `autonomyMode !== 'step'` 时默认开，作者不看就推进版本指针。可回退不等于可接受——修订稿应默认 pending，只有满足「窗口级、剧情不变、长度变化 <8%」三条时才自动采纳（D5/D6）。
3. **不能为了过检而写。** 一旦把「分数下降」当优化目标，模型会朝「平」收敛。目标只能是「盲评通过率上升 + 风格多样性不下降」，分数只做回归信号。

---

## 3. 去 AI 感升级方案（D1–D9）

> 每条按「现状 → 问题 → 改法 → 落点 → 验收」写。落点精确到文件，便于直接开工。

### D1 建最小语料，把风险分从死路救活

**现状**：`buildAiStyleBaseline` / `ops/ai-style.ts --mode=baseline` 都已就绪，但没有语料目录，`calibration-v1.json` 不存在。

**问题**：18 维报告、F1 权重、`style_findings` 的高分触发、按 band 的回归门禁全部空转。作者看到的是「缺校准」，测量体系名存实亡。

**改法**（不新增算法，只补数据与冷启动规则）：

1. 目录与清单，复用已有的 `parseCorpusManifest`：
   ```
   bench/style/corpus-v1/
     manifest.json          # { version, createdAt, slices[], items[{id,label,source,model,promptVersion,chars,hash,file}] }
     human/                 # 作者本人旧稿优先；公版文本单列 ood/
     ai/                    # 3 模型 × 3 提示词版本 × 5 章节类型（对话/动作/氛围/转场/钩子）
     mixed/                 # AI 初稿→人工改；人工初稿→AI 润色
   ```
2. 规模：人类 300–500 段、AI 300–500 段、混合 100–200 段，每段 200–600 中文字（沿用调研报告 §6.5 的口径，不重新论证）。
3. 语料来源优先级：**作者本人旧稿 > 导入的其他人类稿件 > 公版中文小说（只做 OOD 压力测试，不做主基线）**。参考书只能做模仿源，不能同时做基线（防泄漏）。
4. 冷启动降级（新增，本轮必须做）：
   - `sampleCount < 300` 时，`band` 封顶 `watch`（与现有 `MIN_CONCLUSIVE_CHARS` 的「只降不升」逻辑同构）；
   - `warnings` 增加 `baseline_provisional`；
   - 统计页显示「基线样本 128/300（临时）」。
   这一条让「先跑起来」不再以「假装有结论」为代价。
5. 口径纪律：`manifest` 只提交哈希与派生特征，原文按现有惯例放 `data/`（gitignore）。

**落点**：`bench/style/corpus-v1/**`（新增）、`ops/ai-style.ts`（baseline 分支补 `--min-samples` 校验）、`band.ts`（`bandForScore` 增加 `provisional` 参数）。

**验收**：`pnpm style:baseline` 产出 `bench/style/calibration-v1.json`；`pnpm eval:style` 出报告，AUC ≥0.75、TPR@FPR=5% ≥0.50、人类文本 high ≤5%（沿用 PRD FR-23 口径）。达不到 → 按 §7 止损线只保留实验仪表盘。

---

### D2 每作品基线：让 voice drift 用作者自己的章

**现状**：`voiceDrift` = 所有特征相对**全局**人类分位的平均偏离；`buildAiStyleBaseline` 接收任意 `samples`，但调用方只传全局语料。

**问题**：换模型导致的漂移，会被全局基线「平均掉」；作者个人腔调（爱用短句、爱写对话）会被当成异常。

**改法**：

1. 每部作品维护一份 `WorkBaseline`：取该作品**作者实际写过的章**，≥20 章即可建基线。判定直接用现有列，不需要新增标记：
   - `chapter_versions.origin IN ('human','import')` — 作者手写/导入的稿；
   - 或 `origin='mixed' AND human_edit_ratio >= 0.3` — 作者实质改过的 AI 稿。
2. 计算两层：全局分位（跨作者，判断「像不像模型」）+ 作品分位（同作者，判断「像不像你」）。`profile.voiceDrift` 改用作品分位，新增 `profile.modelDrift` 用全局分位。
3. 存储：不建新表，`work_settings` 增一列 `style_baseline jsonb`（迁移 0060；现存设置都是 typed 列，这一列是派生数据、只读缓存，走 jsonb 更合适），内容含 `corpusHash`、`quantiles`、`sampleCount`、`builtAt`；重建走 `POST /works/:id/style-baseline/rebuild`。
4. **污染防护**：`origin='ai'` 的章一律不进基线（否则基线会自己向模型收敛，这是最隐蔽的失败模式）；`origin='mixed'` 只在 `human_edit_ratio>=0.3` 时才用。

**落点**：`ai-engine/src/style/ai-style/calibrate.ts`（新增 `buildWorkBaseline`，复用 `buildAiStyleBaseline`）、`server/src/chapter/runtime.ts`（`computeAiStyleReport` 传两份 quantiles）、`band.ts`（`rawRiskFromFeatures` 接受 `workQuantiles`）。

**验收**：同一作品第 1 章与第 40 章的 `voiceDrift` 在换模型时能显著抬升（人工构造换模型对照，观察 ≥0.15 抬升）；作者手改率高的章不被判 high。

---

### D3 检测词典与提示词清单分离 + 个人词表回炼

**现状**：`L5_RULES` 一份数据同时服务「渲染提示词」与「检测词表」；`styleGuardForWorkSetting(_raw)` 下划线参数说明强度不参与检测截断。

**问题**：
- 提示词说 8 条、检测查 25 条 → 不对称，作者被未告知的规则打扰；
- 调研结论明确要求两者分开维护（提示词求「少而可执行」，检测求「全而可回归」）；
- 最了解这部作品套话的人是作者，但作者的删除行为没有被利用。

**改法**：

1. 拆成两个源：
   - `prompt-kit/.../negative-list.ts` 保留为**提示词资产**（按强度截断 + 正向配额）；
   - 新增 `ai-engine/src/style/lexicon/detector.ts` 作为**检测资产**，每条带 `source: 'builtin'|'preset'|'personal'`、`tier`、`since`、`hitCount`、`ignoredCount`。
   两者共享同一份 id 命名，避免「同一个套话两个名字」。
2. **个人词表回炼**（对标 LAMP 的「用编辑而非偏好来对齐」）：
   - 输入：`chapter_versions` 中「AI 稿 → 作者合并稿」的段落级 diff；
   - 规则：某短语在作者改稿中被删除或替换 ≥3 次、且删除率 ≥80% → 候选 `personal/zero`；
   - 出口：写入 `style_findings` 的 `kind='personal_candidate'`，作者一键确认后进作品词表；
   - 反向规则：某短语被作者反复**加回** → 从 zero 降级为 density 或豁免（防误伤作者习惯用语）。
3. 检测侧对「未告知条目」的处理：命中来源为 `personal` 且作者从未确认 → 只记 `hint`，不计入 gate 判级。

**落点**：`ai-engine/src/style/lexicon/*`（新增）、`runtime.ts` 的 `styleNegativePhrases`/`styleGuardForWorkSetting` 调用点、`style_findings` 增加 `kind` 枚举值（无需迁移，`kind` 是 text）。

**验收**：个人词表上线 10 章后，该作品 `negativeHits/千字` 下降 ≥30%，且审查项忽略率不上升（≤ 上线前 +5pp）。

---

### D4 角色声音指纹（本轮最高优先级的「正向约束」）

**现状**：只有全局 `dialogue_tag_diversity` 与 `dialogue_full_sentence_rate`。没有「谁在说话」的区分度。

**问题**：读者判断「AI 写的」最常用的一句是「这几个人说话一模一样」。这是六层里唯一完全空白、且最容易被听出来的一层。且它只能靠正向约束解决，加负面词表只会让所有人一起变平。

**改法**（纯确定性 + 可选 LLM 增强）：

1. **抽取**：对每个主要人物，取其台词（引号内且归属可判定的句子；归属判定用「对话前后 30 字内出现该人名/代词」的启发式）：
   - 平均句长、句长标准差；
   - 问句比例、感叹句比例、省略号/破折号偏好；
   - 口头禅 n-gram（2–4 字，出现 ≥3 次且集中在该人物）；
   - 文言/口语词比例（复用 `AI_STYLE_LEXICON`）；
   - 回避项（该人物从未谈论的话题类型，需 LLM 可选增强）。
2. **存储**：`bible_characters` 增加 `voice_json`（迁移 0058），或在作品设置里存 `characterVoices`（若不想动表）。建议前者：声音是人物卡的一部分，跟人物一起被 PATCH。
3. **注入**：L4 追加「本章对话声音卡」，每人 3 行，例：
   ```
   林昭：平均 9 字，问句多，不说完整句，口头禅「行吧」。
   老周：平均 26 字，爱用比喻，从不提问，句尾常带「你说呢」。
   ```
   这比「对话要有辨识度」有效一个量级，因为它给了可执行的落点。
4. **检测**：新增特征 `dialogue_voice_separation` = 两两人物台词的分布距离（句长分布 JS 散度 + 口头禅重合度的补），低 → evidence `kind='dialogue_flatness'`，引文给「这两句分别是谁说的，读者分不出」。
5. **冷启动**：人物台词 <5 句时不建卡（样本不足），不参与检测。

**落点**：`ai-engine/src/style/ai-style/features.ts`（新特征）、`ai-engine/src/style/voice.ts`（新增抽取器）、`prompt-kit`（L4 片段渲染）、`server/.../runtime.ts`（生成前注入）、`storage` 迁移 0058。

**验收**：构造 A/B（同一章纲，一组带声音卡一组不带），盲评「能分辨说话人」的比例从基线提升 ≥20pp；`dialogue_voice_separation` 与人工判定一致率 κ≥0.5。

---

### D5 窗口级修订：不再整章重写

**现状**：`runStyleRevision` 单次调用输出全章，`temperature 0.4`，靠 plot-invariant + 25% 长度护栏兜底。

**问题**：
- 成本：整章输入输出，一轮 ≈ 全章重写；
- 漂移：整章重生成会改写没问题的段落，作者的手笔被磨掉；
- 同质化：代码注释已承认「过低温会把每章改回同一副面孔」，而三次重写等于三次向中心收缩；
- 证据：LAMP 的结论是自动编辑对段落级有效、对长篇整体效果弱——正确粒度是段落/窗口，不是全章。

**改法**：

1. 把 `report.evidence` 的 `span` 合并成 ≤5 个窗口（每个 ≤400 字，前后各留 80 字上下文，窗口不重叠）。
2. 逐窗口调用修订（同一 system prompt，但 user 只给该窗口 + 该窗口对应的 1 条证据），未命中窗口原样保留。
3. 拼回后统一跑：`checkPlotInvariant`（已有）+ `summarizeRevisionDiff`（已有）+ 长度变化（阈值从 25% 收到 12%，因为局部改不应该大幅变长）。
4. 降级：当窗口覆盖正文 >60% 时，直接走整章模式（避免 5 次调用的总成本超过 1 次）。
5. 失败语义不变：任一窗口失败 → 该窗口保留原文，`abortReason='partial'`，仍产出 pending 稿供作者对照。

**落点**：`ai-engine/src/style/revise.ts` 新增 `runWindowedStyleRevision`（保留 `runStyleRevision` 作为整章 fallback，不改既有调用方签名）、`server/.../runtime.ts` 的 `reviseChapterStyle` 选择路径。

**验收**：同章修订 token 消耗下降 ≥40%；`plot_changed` 拒绝率下降；盲评「改后更好」比例不低于整章模式（非劣性，n≥50 配对）。

---

### D6 三级触发 + 判据统一（含「不改的权利」）

**现状**：触发 `gate.level !== 'clear' || risk.band in (high, very_high)`；收敛只看 `afterGate.level !== 'high'`；`autoAdopt` 由 `autonomyMode` 决定。

**问题**：warn 级（破折号偏多、一句元叙述）就触发整章重写；风险分在收敛阶段不参与；默认自动采纳与「作者最终裁决」有张力。

**改法**：

| 级别 | 触发条件 | 动作 | 是否自动采纳 |
|---|---|---|---|
| L0 静默 | gate=clear 且 band∈{low, watch} | 只记录指标 | — |
| L1 建议 | gate=warn 或 band=watch | 产出 `style_findings`（hint），**不调模型** | — |
| L2 自动修订 | gate=high 或 band=very_high 且有证据 | 窗口级修订（D5），≤2 轮 | 仅当「只动证据窗口 + plot 不变 + 长度变化 <8%」 |
| L3 人工 | L2 两轮不收敛 / 高原期 / 改动过大 | 留 pending 稿 + warning | 否 |

收敛判据（三条同时满足才停）：
1. `gate.level === 'clear'`；
2. 用修订稿重算的 `risk.score` 不高于修订前（纯 TS，毫秒级，`computeAiStyleReport` 是纯函数，无需落库）；**无校准时跳过此条**，只用 1 与 3。
3. 修订稿没有引入**新的** zero 命中（集合差，不是计数差）。

停止线补充：连续两轮 `score` 下降 <2 分 → 停止（现有高原期判据是「reasons 集合完全相同」，太粗，一次措辞变化就会重置）。

**落点**：`runtime.ts:1821`（触发条件）、`runtime.ts:2424`（收敛判据、停止线）、`chapter/pipeline.ts` 无需改。

**验收**：单章平均模型调用次数从「1 + 0–3」降到「1 + 0–1」；`style_auto_adopted` 事件的盲评通过率不下降；被自动采纳的章，作者后续手动改动的字符比例 ≤ 未采纳章。

---

### D7 多样性指标：防「越改越像」

**现状**：所有指标都是章内静态统计。没有任何跨章、跨候选的度量。

**问题**：这是当前设计最大的盲区。研究一致表明 LLM 的核心缺陷不是「单章不像人」，而是「十章像一个模子」（复现的意象、同型开场、同型钩子、候选三案雷同）。现有体系对这件事完全无感，甚至会因为「每章都过检」而加剧。

**改法**（纯 TS，无需模型）：

1. **章间多样性**（最近 10 章滑窗）：
   - 开场类型分布熵（按首句是否对话/环境/动作/心理分类，规则判定）；
   - 章末钩子类型分布熵（未解疑问/新变化/决定/情绪余韵，用 `hook` 字段的关键词 + 规则）；
   - 高频意象词集合的两两 Jaccard（取每章 top 20 名词，`Intl.Segmenter`）；
   - 输出 `narrativeDiversity = { openingEntropy, hookEntropy, imageryOverlap }`，只进统计页与 warning，不进 gate。
2. **候选多样性**（大纲候选，已有 `outline-candidates` 多案 + angle 机制）：
   - 计算三案之间的角色名集合 Jaccard、场景地点集合 Jaccard、核心事件动词集合 Jaccard；
   - 任一 >0.6 → 触发一次「换角度重跑」，最多 1 次；
   - 记录 `candidate_diversity` 指标，作为大纲质量的一部分。
3. **命名与定位**：叫「叙事多样性」，不叫「AI 率」；只提示，不阻断。

**落点**：`ai-engine/src/style/diversity.ts`（新增）、`server/src/chapter/stats`（聚合）、`authoring/outline-candidates.ts`（候选判重）、UI 统计页新增一张卡。

**验收**：滑窗指标能识别出人工构造的「连续 5 章同型开场」；候选重跑后三案 Jaccard 中位数从 >0.6 降到 <0.45。

---

### D8 度量分轨与阈值复标

**现状**：`sentenceCv` 混算对话与叙述；门禁阈值单一来源。

**改法**：

1. 拆两个特征（保留旧字段，只增不改，黄金值不受影响）：
   - `narrative_sentence_cv`：只统计引号外句子；
   - `dialogue_sentence_cv`：只统计引号内句子。
   节奏判据改用 `narrative_sentence_cv`；`dialogue_sentence_cv` 只用于「对话是否过于齐整」的独立证据。
2. 阈值复标：用 D1 的语料，按题材分片（古言/悬疑/都市/玄幻/甜宠）各算 P50/P95，存进 `calibration-v1.json` 的 `slices`；门禁阈值从「全局常量」改为「按题材查表，缺省回全局」。
3. `minChars` 保留 800（单章 4000 字足够），但 `minSentences` 从 20 提到 30——20 句的句长分布估计太不稳。

**落点**：`metrics.ts`（新字段 + `evaluateStyleGates` 读 slices）、`band.ts`（feature spec 增加两条）、`ops/ai-style.ts`（分片报告已有 `computeStyleSlices`）。

**验收**：对话章（对话占比 >50%）的误报率下降 ≥50%，叙述章判级不变。

---

### D9 修订提示词版本化（与 L1–L5 同治理）

**现状**：`revise.ts` 的 `SYSTEM_PROMPT` 是硬编码常量（7 条检查顺序 + 2 组示例），不在模板库、不可 A/B、不可按作品覆盖。

**问题**：去 AI 感最核心的那条提示词，恰恰是唯一不受版本库管理的。改它等于改代码发版；也无法回答「哪版修订指令更好」。

**改法**：注册 `L4.style_revision` 任务模板（走现有 `listTemplates(workId)`，work > global > builtin 三层），把现有常量作为内置兜底逐字迁入；`runStyleRevision` 从模板库取 system，`buildUserPrompt` 保持不变。

**落点**：`prompt-kit/src/templates/l1-l5.ts`（新增常量 + `BUILT_IN_L4_TASK_TEMPLATES` 条目）、`storage` 播种迁移 0059、`revise.ts`（改为注入模板）、`ops` 迁移对齐测试（现有 `outline-migration-parity.test.ts` 的同类断言）。

**验收**：模板库改一版即可生效，无需发版；`prompt_versions` 能查到修订模板的使用记录与 A/B 结果。

---

## 4. 创作链路升级方案（C1–C7）

### C1 两段式生成：beat 规划 → 正文（可选精修档）

**现状**：单次调用直出 4000 字，靠「字数内控」在末尾自查。

**问题**：长输出中段塌陷（重复动作、原地打转、配角消失）是高概率事件；一次成型没有纠错点。

**改法**：
1. 新增 `chapter_beat` 任务（复用 `L4.suggest_next_beats` 的结构）：输入章纲 events/infoGain/hook + 上一章尾巴，输出 3–6 个 beat（场景/人物目标/阻碍/结果/信息增量）。
2. 主笔按 beat 逐段写（可一次调用给全部 beat，也可分段流式），每段带「本段必须改变什么」。
3. **档位**：默认「直出」（保持 P95 指标不变）；作者可开「精修档」（+1 次调用，约 +10–15% 成本）。
4. 失败降级：beat 生成失败 → 直接直出，不阻塞。

**落点**：`prompt-kit`（新模板）、`ai-engine/src/chapter/generate.ts`（分段拼接）、`runtime.ts`（按 work 设置选择档位）。

**验收**：精修档的「空转章」比例（C4 指标）下降 ≥40%；直出档指标不退化。

### C2 样本注入从「均匀取样」改为「按本章场景召回」

**现状**：`listRefStyleChunks` 均匀取样，与「按章情绪/场景召回」的调研结论不一致。

**改法**：用章纲 `events + hook + function` 拼 query 向量（pgvector 已有、维度 2560 已锁），在参考书 `content` 块里召回 top 20 → 重排（已有 `model_configs.kind='rerank'`）→ 取 2–3 段，每段 ≤800 字。同时做**冲突检测**：样本的成语密度/平均句长若与 L2 目标区间偏离 >30%，换下一段或降权，避免「指令说少用成语、样本全是成语」。

**落点**：`chapter/ref-samples.ts`、`ai-engine/src/refs`（新增 `recallStyleSamplesByScene`）、`runtime.ts:1208`（samples 来源）。

**验收**：L3 样本与本章场景相关度（人工 1–5 分）提升 ≥1 分；L2/L3 冲突提示从 0 变为「能被检出」。

### C3 角色声音卡注入 L4（依赖 D4）

同 D4 第 3 步。注意注入位置：放在 L4 的「出场人物」之后，不改动稳定前缀，缓存不受影响。

**验收**：盲评「人物说话可分」提升 ≥20pp；单章 prompt token 增加 ≤120。

### C4 本章兑现检查（防「空转章」）

**现状**：生成后只查一致性（巡检）与文风，不查「这一章有没有推进」。

**改法**：生成后追加一次轻量判定（可走便宜模型，或纯规则 + 关键词）：
- 章纲的 `infoGain` 是否在正文中有对应信息（关键词/实体命中 + 语义近似）；
- `hook` 是否在末段兑现；
- 主要人物是否都有状态变化（动作/决定/关系变化）。
未兑现 → `warning`（`E_CHAPTER_STALLED`），不阻断，进统计页「待复核」。

**落点**：`ai-engine/src/check`（新增 `chapter-fulfillment.ts`）、`runtime.ts`（生成后旁路，失败只丢 warning）。

**验收**：人工抽查 30 章，召回率 ≥60%、误报 ≤20%；作者据此重生成的比例 ≥30%。

### C5 候选与章纲的多样性闸门（依赖 D7）

同 D7 第 2 步。补充：L2 章纲每 20 章一批生成时，批内也要做「事件动词集合」去重检查，避免同批 20 章都是「遇袭—反击—突破」。

### C6 成本路由与增量抽取

**现状**：`archive_extract` 逐章 ≥1 次 LLM，本机 40–100s/章，上限 200 章；三角色可绑定不同模型但抽取任务是长尾。

**改法**：
1. 抽取拆两段：结构化字段（人物/关系/时间线）用便宜模型；文风特征用主模型或纯统计（`computeStyleMetrics` 已能给大部分）。
2. 增量：只抽新增章与「作者改动 >20%」的章；其余复用旧档案（按 `content_hash` 判）。
3. 抽样：>100 章的作品，文风字段按 1/5 抽样 + 全量统计特征。

**落点**：`ai-engine/src/archive`、`runtime`/`authoring` 的抽取入口。

**验收**：200 章作品的抽取总耗时下降 ≥50%，档案准确率（抽样 30 人）不低于现状。

### C7 上下文预算单入口

见 Doc B S-03。这里只记约束：创作链路的「必需项」（章纲/上一章/约束包）超预算时必须**显式失败并提示作者裁剪**，不能静默丢——静默丢会产生「看起来正常但缺设定」的章节，这类事故最难排查。

---

## 5. 实现路径

### 5.1 三批施工（按「先能测 → 再能改 → 再能防」排序）

| 批次 | 主题 | 包含 | 依赖 | 预估 |
|---|---|---|---|---|
| **B1 可测** | 把测量体系接上电 | D1 语料与冷启动降级、D8 度量分轨、D9 修订模板版本化、D6 判据统一 | 无 | 3–4 人日（不含语料人工） |
| **B2 可改** | 让修订可接受、约束可执行 | D5 窗口级修订、D4 角色声音、D3 词典分离 + 个人词表、C2 样本按场景召回 | D1（阈值）、D8（特征） | 6–8 人日 |
| **B3 可防** | 防同质化与空转 | D7 多样性、D2 每作品基线、C1 精修档、C4 兑现检查、C5 候选闸门、C6 成本路由 | D1/D4/D5 | 8–10 人日 |

排序理由：D1/D8 是所有阈值与判据的前提；没有基线就改阈值等于拍脑袋。D6 必须早于 D5——**先止血**（warn 不再触发整章重写），再换粒度（窗口级）；若顺序颠倒，窗口级修订仍会被 warn 触发，等于把一个贵操作拆成五个贵操作。

### 5.2 文件级清单（B1 + B2）

| 文件 | 动作 | 说明 |
|---|---|---|
| `bench/style/corpus-v1/**` | 新增 | 语料 + manifest（原文 gitignore） |
| `packages/ai-engine/src/style/ai-style/band.ts` | 改 | `bandForScore(score, conclusive, provisional)`；`rawRiskFromFeatures` 接受 workQuantiles；新增 `modelDrift` |
| `packages/ai-engine/src/style/ai-style/features.ts` | 改 | 新增 `narrative_sentence_cv`、`dialogue_sentence_cv`、`dialogue_voice_separation`；保留旧字段 |
| `packages/ai-engine/src/style/ai-style/lexicon.ts` | 改 | 只保留特征词典（虚词/感官/套语），检测短语迁出 |
| `packages/ai-engine/src/style/lexicon/detector.ts` | 新增 | 检测词表 + 来源标记 + 计数 |
| `packages/ai-engine/src/style/voice.ts` | 新增 | 角色声音抽取（纯 TS） |
| `packages/ai-engine/src/style/diversity.ts` | 新增 | 跨章/跨候选多样性（B3） |
| `packages/ai-engine/src/style/revise.ts` | 改 | 新增 `runWindowedStyleRevision`；system 从模板注入 |
| `packages/ai-engine/src/check/chapter-fulfillment.ts` | 新增 | 兑现检查（B3） |
| `packages/prompt-kit/src/templates/l1-l5.ts` | 改 | `L4.style_revision`、`L4.chapter_beat`、声音卡片段 |
| `packages/prompt-kit/src/templates/negative-list.ts` | 改 | 只做渲染；导出 id 供检测侧对齐 |
| `packages/server/src/chapter/runtime.ts` | 改 | 触发/收敛/采纳三段（D6）、声音卡注入、samples 来源（C2） |
| `packages/server/src/chapter/ref-samples.ts` | 改 | 按场景召回 |
| `packages/server/src/authoring/outline-candidates.ts` | 改 | 候选判重与重跑（B3） |
| `packages/storage/src/migrations/0058_bible_character_voice.sql` | 新增 | `bible_characters.voice_json`（D4） |
| `packages/storage/src/migrations/0059_prompt_style_revision.sql` | 新增 | 播种 `L4.style_revision` 与 `L4.chapter_beat`（D9/C1） |
| `packages/storage/src/migrations/0060_work_style_baseline.sql` | 新增 | `work_settings.style_baseline jsonb`（D2） |
| `packages/storage/src/migrations/README.md` | 改 | 迁移说明（现有纪律：一文件一事项、表数断言三处同步） |
| `ops/verify-schema.ts` / `with-test-db.integration.test.ts` | 改 | 表数断言同步（加列不改表数，需确认） |
| `packages/ui/src/pages/WorkspacePage.tsx` | 改 | 风险卡片改为 band + 维度 + 证据；分数只在诊断页 |
| `packages/ui/src/pages/WorkspaceStatsPages.tsx` | 改 | 新增多样性卡、基线样本进度 |

### 5.3 数据与迁移

- 迁移编号从 **0058** 起（现有最新 0057）：0058 `bible_characters.voice_json`（D4）、0059 修订/beat 模板播种（D9/C1）、0060 `work_settings.style_baseline`（D2）。任务引擎与盲评相关的迁移见《审查-现有设计不足与优化-v1》（0061 起），本文不占用。
- 一文件一事项。
- 只加列/加表，不改既有 CHECK；`style_findings.kind` 是 text，新增枚举值不需要迁移。
- 表数断言三处必须同步：`ops/verify-schema.ts`、`migrations/README.md`、`with-test-db.integration.test.ts`。若只加列则表数不变，需在 PR 说明中写清「表数不变」。

### 5.4 接口与事件

| 类型 | 名称 | 说明 |
|---|---|---|
| API | `POST /works/:id/style-baseline/rebuild` | 重建作品基线（D2） |
| API | `GET /works/:id/style-diversity` | 滑窗多样性（D7） |
| API | `GET /chapters/:id/ai-style/windows` | 窗口级修订预览（D5） |
| 事件 | `style_risk_computed` | 已有，补 `baselineKind`（global 或 work）与 `provisional` |
| 事件 | `style_window_revised` | 每窗口一条（round/window/span/tokens） |
| 事件 | `style_auto_adopted` | 已有，补 `rounds`、`scoreBefore`、`scoreAfter` |
| 警告码 | `E_CHAPTER_STALLED` | C4，非阻断 |
| 警告码 | `E_STYLE_PROVISIONAL_BASELINE` | D1，样本不足 |

### 5.5 测试与门禁

| 层 | 内容 | 时机 | 阻断 |
|---|---|---|---|
| 单元 | 新特征口径、分轨统计、窗口切片、判据组合、voice 抽取 | 每次 PR | 是 |
| 黄金 | 固定文本 → 固定特征（现有 `fixtures/style` 口径不变，新特征单独 golden） | 每次 PR | 是 |
| 集成 | 真库：`runAiStyleCheck` 幂等、findings 忽略回流、窗口修订落 pending、自动采纳三条件 | 每次 PR | 是（`pg_advisory_lock`，5433 实例） |
| 语料 | `pnpm eval:style` AUC/TPR/ECE/分片 | 手动/版本前 | 否（B1）；B2 起只做回归门禁 |
| 对抗 | 改写/同义替换/回译/humanizer/混合 | 版本前 | 否，出报告 |
| 配对 | `ops/eval-pairwise.ts`（新增）：同章纲两版各 1 稿，A/B 交换顺序，长度差 >15% 作废 | 版本前 | 条件（一致率显著下降则人工复核） |

### 5.6 回滚

- 每个 D 项独立开关（作品级 `settings_json.styleUpgrade = { windowedRevision, voiceCards, personalLexicon, diversity }`），默认关，逐项开。
- 迁移只加列，回滚不需要 down 脚本；开关关掉即回到旧行为。
- 窗口级修订与整章修订共用同一 pending/merge 通道，回滚不产生孤儿版本。

---

## 6. 验收与度量

| 指标 | 口径 | 现状 | 目标 | 数据来源 |
|---|---|---|---|---|
| 风险分可用性 | `style_risk_computed(status=completed)` 占比 | 0%（缺校准） | ≥90% 的章 | events |
| 人类文本误报 | 作者人类章 band=high/very_high 比例 | 未测 | ≤5%（very_high ≤1%） | eval:style |
| 排序能力 | 人类 vs AI 段落 AUC | 未测 | ≥0.75 | eval:style |
| 低误报检出 | TPR@FPR=5% | 未测 | ≥0.50 | eval:style |
| 单章调用次数 | 主笔 + 修订 + 巡检 的模型调用数 | 1 + 0–3 + 0–1 | 1 + 0–1 + 0–1 | events |
| 单章总耗时 | 从请求到 `done`（含修订） | 未独立统计 | 直出档 P95 不高于现状；精修档 ≤1.6× | events |
| 修订接受率 | `style_auto_adopted` ÷ 触发的修订 | 未统计 | ≥60% | events |
| 修订改动幅度 | 修订前后字符差 | 护栏 25% | P95 ≤12% | events |
| 声音可分性 | 盲评「能分辨说话人」比例 | 基线待测 | +20pp | qa04 |
| 叙事多样性 | 滑窗开场熵/钩子熵/意象重合 | 无 | 能识别构造样本；不设绝对值门禁 | stats |
| 多样性不退化 | 候选三案 Jaccard 中位数 | 未测 | <0.45 | events |
| 真人感盲评 | 双盲 n≥100，判「是否本人所写」 | QA-04 未执行 | 点估计 ≥60%、Wilson 下限 ≥50%、κ≥0.6 | qa04 |

**指标纪律**：上表除「风险分可用性」「单章调用次数」「修订改动幅度」外，其余都是**观察型**。唯一验收口径仍是真人盲评。

---

## 7. 风险与止损线

| 风险 | 表现 | 应对 |
|---|---|---|
| 为过检而写，腔调变平 | 分数下降但盲评不变；角色差异消失 | 以盲评为主指标；D7 多样性作为「不许退化」的护栏；D4 正向约束 |
| 修订把作者手笔磨掉 | 作者改回修订稿的比例升高 | 窗口级修订（D5）+ 自动采纳三条件（D6）+ 默认 pending |
| 个人词表误伤作者习惯 | 作者反复加回同一短语 | 反向规则（加回即降级）+ `ignoredCount` 回流 |
| 声音卡把人物写死 | 人物成长后仍按旧卡说话 | 声音卡按「最近 20 章台词」滚动更新，不是一次性 |
| 基线被 AI 稿污染 | 基线自己向模型收敛，越测越「正常」 | 只用作者改过的版本建基线（D2 污染防护） |
| 多样性指标被当门禁 | 为提熵而强行变化，读起来刻意 | 只进统计页与 warning；不进 gate |
| 语料版权 | 参考书同时做模仿源与基线 | 参考书不进入人类基线；公版只做 OOD |

**止损线**（与既有口径一致，不放松）：

1. `eval:style` AUC <0.70，或作者人类文本 high 比例 >5% → 不进入审查集成，只保留实验仪表盘；
2. F1 相对 F0 的 AUC 提升 <0.03 → 保留 F0，不引入模型复杂度；
3. 窗口级修订的盲评非劣性不成立 → 退回整章模式，只保留「warn 不自动改」这一条；
4. 出现「分数下降但盲评不变」→ 立即停止用分数驱动提示词优化；
5. 多样性指标与盲评负相关 → 下线该指标，承认当前不可测。

---

## 8. 复用清单：不重复造的轮子

本方案的每一条都尽量落在已有能力上。开工前先看这张表，避免重写：

| 要做的事 | 已有的轮子 | 位置 | 还差什么 |
|---|---|---|---|
| 特征提取 | `computeStyleMetrics` / `computeAiStyleRawFeatures` | `ai-engine/src/style` | 只差分轨与声音特征（D8/D4） |
| 分档与校准 | `buildAiStyleBaseline` / `scoreFromIndex` / `thresholdsFromIndices` | `ai-style/band.ts` | 缺语料；缺每作品基线（D1/D2） |
| 逻辑回归 | `buildAiStyleCalibration`（含 GroupKFold、非负权重、CV 报告） | `ai-style/calibrate.ts` | 直接用，不改 |
| 离线评测 | AUC/TPR@FPR/ECE、分片、对抗变换、相关性、退化汇总 | `eval/src/aistyle/**` | 只补语料与配对评测（D1/§5.5） |
| CLI | `style:check` / `style:baseline` / `eval:style` / adversarial / correlation | `ops/ai-style.ts` | 补 `--min-samples` 与分片阈值 |
| 审查项存储 | `style_findings` + 幂等键 + 忽略回流 | 迁移 0016、`runtime.runAiStyleCheck` | 补 stale 判定（Doc B S-08） |
| 修订 | `runStyleRevision` + `plot-invariant-v1` + 行级 LCS diff | `style/revise.ts` | 补窗口切片（D5）、模板化（D9） |
| 闭环控制 | `autoStyleReviseLoop`（轮数/护栏/高原期/采纳） | `runtime.ts:2424` | 改判据与触发（D6） |
| 样本召回 | 向量 + 词法 RRF + 重排 + 按需检索规划 | `chapter/ref-recall.ts`、`rerank` | 换 query 构造（C2） |
| 大纲分批 | 20 章一批 + 卷界约束 + 缺口合并 | `authoring/outline-l2.ts`、`outline-fill-gaps.ts` | 复用做改纲分批（Doc B S-05） |
| 盲评材料 | `prepareQa04`（去重/分片/种子） | `eval/src/qa04-prepare.ts` | 补采集界面（Doc B S-04） |
| 统计 | Wilson / McNemar / bootstrap | `eval/src/stats.ts` | 接盲评报告 |
| 黄金值 | `fixtures/style/golden-01.txt` + `expected.json` | `fixtures/style` | 新特征另建 golden，不动旧口径 |

## 8.1 外部参考（可借鉴 / 不借鉴）

| 来源 | 关键结论 | 我们借什么 | 不借什么 |
|---|---|---|---|
| LitBench（arXiv 2507.00769，2025） | 零样本 judge 上限 73%，训练奖励模型 78%；必须去偏（长度/顺序/时间） | 成对偏好 + 顺序交换 + 长度差作废的协议 | 不训练奖励模型（单人自用，样本量不够） |
| WebNovelBench（EACL 2026 Findings） | 4,000+ 中文网文，8 维叙事质量 → PCA → 人类百分位 | 8 维框架与「百分位而非绝对分」的呈现 | 不追求跨作品排名（我们只比自己） |
| LAMP / Can AI writing be salvaged（CHI 2025） | 专业编辑对 LLM 文本的七类不满可固化；编辑比重写更有效 | 「用编辑对齐」→ 个人词表回炼（D3）；七类 kind 对齐 | 不请专业编辑标注（成本） |
| Echoes in AI（PNAS 2025） | Sui Generis 量化情节多样性缺失，规模越大越收敛 | 跨章/跨候选多样性作为一等指标（D7） | 不在产品里报 Sui Generis 绝对值 |
| Stylistic homogenization 综述（2026） | 同质化源于「向均值收缩」+ RLHF 平滑 | 「否定清单越严 → 越平」的机制解释 | 不据此否定负面清单，只做平衡 |
| 《调研-AI文风检测技术与融合方案-v1》 | 不做署名判定；分档锚定人类基线；三处落地 | 全部沿用 | — |
| 《调研-提示词体系与文风真人感-v1》 | 样本 > 形容词；负面清单 10–15 条；每章注入 | L5 条数与注入节奏 | — |

---

## 附录 A：新增/变更特征清单

| 特征 ID | 维度 | 方向 | 说明 | 批次 |
|---|---|---|---|---|
| `narrative_sentence_cv` | rhythm | low | 引号外句子的句长 CV | B1 |
| `dialogue_sentence_cv` | narrative | neutral | 引号内句子的句长 CV | B1 |
| `dialogue_voice_separation` | narrative | low | 两两人物台词的分布距离均值 | B2 |
| `opening_type_entropy` | structure | low | 最近 10 章开场类型熵 | B3 |
| `hook_type_entropy` | structure | low | 最近 10 章钩子类型熵 | B3 |
| `imagery_overlap` | structure | high | 相邻章意象词集合 Jaccard | B3 |
| `model_drift` | voiceDrift | high | 相对全局基线的偏离（与 `voice_drift` 并列） | B3 |

## 附录 B：与现有文档的口径差异（需同步修订）

| 位置 | 现状 | 应改为 |
|---|---|---|
| `runtime.ts:1249` 注释 | 「light=basic 8 / medium=standard 12 / heavy=strong 15」 | `L5_VARIANT_COUNTS` 实际是 8 / 15 / 25 |
| `style-presets.ts` 头注释 | 「接线方式（后续版本）」 | 已接线（`runtime.ts:1273` 拼接 `l2Text`） |
| 本文 §1.1 | 「25 条规则」 | 与 `L5_RULES` 实际条数对齐（zero 7 / density 5 / structure 13） |

> 这三处是读码时发现的文档漂移，不影响功能，但会让下一个人误判。建议随 B1 一并修掉。

---

*本文只做审查与方案，不含代码实现。开工前需拍板两件事：① 人类语料来源与版权边界（D1）；② 自动采纳是否收紧为「默认 pending」（D6）。*
