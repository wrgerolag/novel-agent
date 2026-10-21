# 评测基线报告 v1（S1-QA-03）

- 生成时间：2026-10-21T14:46:42.977Z
- 数据集：`bench/eval/dataset-v1.jsonl`（31 条）
- 统计函数：`packages/eval/src/stats.ts`（wilson / mcnemarExact / bootstrapMean）
- 总体结论：**PASS（工程项）**；模型质量类指标全部为 observe（未跑真实模型/未人工评分）

## 1. 六类样本覆盖

| 类别 | 样本数 | 门槛 | 结论 |
|---|---|---|---|
| 常见（common） | 6 | ≥5 | PASS |
| 缺失（missing） | 5 | ≥5 | PASS |
| 冲突（conflict） | 5 | ≥5 | PASS |
| 超长（overlong） | 5 | ≥5 | PASS |
| 边界（boundary） | 5 | ≥5 | PASS |
| 拒答（refusal） | 5 | ≥5 | PASS |

## 2. 指标与结论（附录 H.5 口径）

| 指标 | 观测值 | 门槛/口径 | 结论 | 说明 |
|---|---|---|---|---|
| 样本总数 | 31 | ≥30 | **pass** | 六类样本覆盖 PRD 2.4 / 7.3-D |
| 六类最小样本数 | 5 | 每类 ≥5 | **pass** | 常见6 / 缺失5 / 冲突5 / 超长5 / 边界5 / 拒答5 |
| 机检断言覆盖率 | 100.0% | ≥80% | **pass** | 含 mustInclude/mustNotInclude 或长度约束的样本占比 |
| wilson(60,100) | [0.5020, 0.6906] | ≈ [0.5020, 0.6906] | **pass** | 附录 H.2 参考值，容差 ±0.0006 |
| mcnemar(10,2) p | 0.038574 | ≈ 0.0386 | **pass** | 双侧精确二项检验，容差 ±0.0002 |
| bootstrap seed=42 ×2000 | mean=22.1250 CI=[17.38, 27.50] | 同 seed 结果完全一致 | **pass** | Mulberry32；两次运行 JSON 相等 |
| 模型质量基线（六类 pass 率） | 未运行 | 回归对比用 McNemar / bootstrap | **observe** | 需真实模型 + 人工评分；FakeProvider 结果不构成质量结论 |
| 真人感盲评通过率 | n=0 | 点估计 ≥60% 且 Wilson CI 下限 ≥50%（n≥100） | **observe** | 附录 H.3；样本量未达标前不得写 pass/fail |
| 一致性错误密度 | 未抽样 | ≤1 处/万字，且第 50 章 ≤ 第 10 章 2 倍 | **observe** | 需 30 章人工抽查（附录 H.4） |
| 档案实体准确率 | 未抽样 | 主要人物三项全对 ≥90%（n=30） | **observe** | 依赖真实抽取运行与人工标注 |
| 大纲一次可用率 | 未抽样 | ≥60%（n≥30） | **observe** | 首版只观察，不作硬门槛 |

## 3. 使用方式

```bash
pnpm eval   # 校验数据集 + 统计函数参考值，重写本报告
```

> 回归流程：提示词/模型变更 → 跑同一数据集 → 二分类用 McNemar 精确检验，连续指标用 bootstrap（seed=42, 2000 次）比较；
> 结论字段只允许 `pass | fail | observe`，样本量不足或只有点估计达标时必须写 observe。
