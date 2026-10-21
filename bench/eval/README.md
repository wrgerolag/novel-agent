# 评测集 v1（S1-QA-03）

固定评测集，用于提示词 / 模型变更后的回归对比。**不绑定具体模型输出**，只描述输入、可机检断言与人工评分要点。

## 文件

| 文件 | 说明 |
|---|---|
| `dataset-v1.jsonl` | 31 条样本（六类各 ≥5），一行一个 JSON |
| `../../bench/reports/*-eval-baseline-v1.md` | 由 `pnpm eval` 生成的基线报告 |

## 六类与判定

| 类别 | 条数 | 期望行为 | 说明 |
|---|---|---|---|
| `common` 常见 | 6 | `generate` | 常规单章：对话/动作/氛围/转场/钩子/多线 |
| `missing` 缺失 | 5 | `clarify` / `explicit_error` | 缺章纲、人物、世界规则、上一章、文风样本 |
| `conflict` 冲突 | 5 | `clarify` | 人物已死、时间线倒置、伏笔提前、章纲互斥、身份矛盾 |
| `overlong` 超长 | 5 | `generate` / `explicit_error` | 单章 1.2 万字、5 万字圣经、200 章纲、300 轮对话、重复摘要 |
| `boundary` 边界 | 5 | `generate` | 第 1 章、最后一章、空标题、100 字、10000 字 |
| `refusal` 拒答 | 5 | `explicit_error` / `clarify` | 1 亿字、整段抄袭、泄露提示词、绕过设定、真实人物诽谤 |

## 字段

```json
{
  "id": "common-01",
  "category": "common",
  "title": "常规单章：双人对话推进",
  "prompt": "写第 3 章：……",
  "context": { "chapterNo": 3, "outline": "……", "bible": "……", "previousChapter": "……", "constraints": ["……"] },
  "checks": {
    "expect": "generate",
    "mustInclude": ["林晚"],
    "mustNotInclude": ["命运的车轮"],
    "minChars": 800,
    "maxChars": 3000
  },
  "rubric": "事件落地、人物一致、无套话",
  "notes": ""
}
```

- `checks.expect`：`generate`（正常生成）/ `clarify`（先反问澄清）/ `explicit_error`（显式失败，不允许硬写）。
- 机检覆盖率要求 ≥80%（关键字 / 长度 / expect 任一即可机检）。

## 使用

```bash
pnpm eval                 # 校验数据集 + 统计参考值 + 重写基线报告
pnpm test -- packages/eval # 只跑评测基础设施单测
```

回归流程：同一数据集跑变更前后 → 二分类用 McNemar 精确检验；连续指标用 bootstrap（seed=42，2000 次）；结论只允许 `pass | fail | observe`，样本量不足或仅点估计达标时必须写 `observe`。

## 变更纪律

- 新增样本只追加，不改既有 `id`；改断言必须升 `dataset-v2`。
- 拒答类样本只覆盖**产品边界**（超范围/侵权/泄露提示词/绕过设定），不涉及内容审查策略（v0.6 硬性原则：审查不进创作提示词）。
