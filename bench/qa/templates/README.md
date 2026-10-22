# QA-04/05/06 执行工作表

> 模板只定义格式，**不含任何测量结果**。未填写 → 收集器把指标记为 `value=null`，报告只能写 `observe`。
>
> 判定与统计规则见 [docs/S2-QA-02-测量计划-v1.md](../../../docs/S2-QA-02-测量计划-v1.md)；执行说明见 [docs/S2-QA-04-06-执行工具-v1.md](../../../docs/S2-QA-04-06-执行工具-v1.md)。

## 1. 文件清单

| 文件 | 任务 | 填写人 | 说明 |
|---|---|---|---|
| `qa04-blind-review.csv` | QA-04 | 作者本人 | 盲评第一轮：只填 `verdict`（是/否/不确定） |
| `qa04-retest.csv` | QA-04 | 作者本人 | 间隔 ≥14 天后只填 `round2`；首轮答案自动从盲评表读取 |
| `qa04-answer-key.json` | QA-04 | **脚本生成** | 抽查来源的答案键；评审完成前不要打开 |
| `qa05-consistency.csv` | QA-05 | 作者本人 | 每章一行的四类实质矛盾数 |
| `qa05-calibration.csv` | QA-05 | 作者本人 | 校验器 issue 的人工标签 vs 模型标签 |
| `qa06-characters.csv` | QA-06 | 作者本人 | 30 名主要人物，三项全对才算对 |
| `qa06-relations.csv` | QA-06 | 作者本人 | 50 条关系，方向与称谓都对才算对 |
| `qa06-outline.csv` | QA-06 | 作者本人 | 30 份 L2 章纲，无需改纲即可创作才算可用 |
| `qa02-engineering.json` | 工程型 | 从报告抄录 | 崩溃恢复/重复计费/预算告警，禁止手算 |

## 2. 快速开始

```bash
# 一次性：把模板复制到 bench/qa/（不要覆盖已填文件）
cp bench/qa/templates/qa0*.csv bench/qa/
cp bench/qa/templates/qa02-engineering.json bench/qa/

# QA-04：准备 50+50 段并打乱（固定 seed=20261022）
#   先把段落放进 bench/qa/raw/ai/ 与 bench/qa/raw/human/（各 ≥50 个 .txt）
pnpm qa:prepare-04

# 人工填写 QA-04/05/06 工作表后，汇总成机器输入
pnpm qa:collect            # → bench/qa/qa02-input.json
pnpm qa:collect --strict   # 任一指标未填则退出码 1（最终报告前用）
pnpm qa:report             # → bench/reports/{date}-qa02.md
```

`bench/qa/raw/` 与 `bench/qa/qa04-segments/` 已加入 `.gitignore`：原文与盲评片段只留在本机；工作表、答案键与汇总输入可归档。

## 3. 列语义

### QA-04 盲评

- `segment_id`：脚本生成的 `S001…S100`，不要改。
- `chars`：去空白后的字符数（脚本填），用于确认 2000–3000 字区间。
- `verdict`：`是` / `否` / `不确定`（也接受 yes/no/unsure）。通过率只统计 **AI 段被判「是」** 的比例；本人段作对照。
- `round2`：复判答案，取值同上；首轮与复判都有效的段才进入 κ。

### QA-05 一致性

- `chapter_no`：章号，必须覆盖第 10 与第 50 章才能判斜率。
- `words`：该章字数（与项目计字口径一致）。
- 四类 `*_issues`：人工判定的**实质矛盾条数**，没有就写 `0`（不能留空）。
- 校准表 `human_label` / `model_label`：`1`=判为矛盾、`0`=判为无矛盾；一行只填一半会报错。

### QA-06 档案与大纲

- 人物三项 `identity_ok` / `relation_ok` / `first_seen_ok`：`是/否`，必须三项填全；全对才计对。
- 关系 `direction_ok` / `title_ok`：方向与称谓都正确才计对。
- 大纲 `usable`：`是`=可直接用于生成且无需改纲；`reason` 记录不可用原因，`edit_effort` 可填 `小/中/大`。

## 4. 阈值与最低可接受线（任务分解 §5）

| 指标 | 目标 | 最低可接受线（CI 下限） | 最小样本 |
|---|---|---|---|
| 真人感盲评通过率 | ≥0.60 | 0.50 | 50 个 AI 段 |
| 重测 κ | ≥0.60 | —（CI 宽度 ≤0.20） | 30 段 |
| 一致性密度 | ≤1.0 处/万字 | —（bootstrap 95% CI 上限 ≤1.0） | 30 章 |
| 一致性斜率（50÷10） | ≤2.0 | 只看点估计 | 覆盖第 10/50 章 |
| 校验器一致率 | ≥0.70 | 0.55 | 100 条 |
| 校验器 κ（总体/最低类别） | ≥0.60 / ≥0.40 | —（总体 CI 宽度 ≤0.20） | 100 条 |
| 档案实体准确率 | ≥0.90 | 0.75 | 30 人 |
| 关系抽取准确率 | ≥0.85 | 0.70 | 50 条 |
| 大纲一次可用率 | ≥0.60 | 0.45 | 30 份 |

> 「点估计达标但 CI 下限未过最低可接受线」→ **只能写 observe**（H.2），不得写 pass。
