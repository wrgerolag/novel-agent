# manifest / PromptBundle 基线快照（QA-04 ⑥）

由 `pnpm fixtures:snapshots` 生成，供 S1-AI-05 / S1-AI-06 的回归比对使用。
这些是**实现基线快照**（先由装配器生成再冻结），不是文风黄金值；文风黄金值见
`fixtures/style/expected.json`（由 `ops/fixtures-style.ts` 独立实现产出）。

## 3 份 ContextManifest

| 文件 | 场景 | 关键断言 |
|---|---|---|
| `manifest-normal.json` | 128k、全部来源、无裁剪 | `totalTokens ≤ 102,400`，`trimLog=[]` |
| `manifest-trimmed.json` | 超限触发阶梯 | `trimLog` 为 reference 12→6→3、sample 3→2→1、recall 8→5、summary 6→1；warnings 含 `E_CONTEXT_COMPRESSED`/`E_STYLE_SAMPLES_TRIMMED`；`totalTokens=76,216` |
| `manifest-memory-degraded.json` | 无约束包、`memoryDegraded=true` | `segments` 无 `constraint`；`memoryDegraded=true`；`memoryModel=qwen-long` |

## 3 份 PromptBundle

| 文件 | 场景 | 关键断言 |
|---|---|---|
| `prompt-chapter-01.json` | chapter_draft，第 1 章 | 稳定前缀 L1/L2/L5；L4 动态含“第 1 章” |
| `prompt-chapter-02.json` | 同稳定前缀，第 2 章 | `cachePrefixHash` 与 01 相同，`bundleHash` 不同 |
| `prompt-outline-01.json` | taskKind=outline | 稳定前缀相同，`cachePrefixHash` 与 01/02 相同 |

## 重新生成

```bash
pnpm fixtures:snapshots
```

脚本会打印 3 份 manifest 与 3 份 bundle 的写入位置，并提示 01/02 的
`cachePrefixHash` 应相同。审查 diff 后再提交；任何稳定前缀/预算/裁剪逻辑的
有意变更都必须同步更新快照并记录原因。
