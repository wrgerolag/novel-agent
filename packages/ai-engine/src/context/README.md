# ContextAssembler v1（S1-AI-05）

把 6 类来源装进模型窗口的 80%，产出可审计的 `ContextManifest`。
纯函数：不读库、不调模型；`parts` 交给 PromptAssembler，`manifest` 落
`generations.context_manifest_json`。

## 契约

```ts
const { manifest, parts, warnings } = buildContext({
  modelWindow: 128_000,
  bible: [...], outline: [...], constraint: { items: [...] },
  summaryDetail: [...], summaryVolume,
  recall: [...], reference: [...], samples: [...], promptCore: [...],
});
```

- `manifest.totalTokens <= modelWindow × 0.8`（含输出预留）；
- 超限按 **参考书 → L3 样本 → 召回 → 前文摘要** 裁剪；
- 设定圣经/章纲/约束包/提示词核心**永不裁剪**（`trimmed=false`）；
- 裁剪后 `warnings[0].code === 'E_CONTEXT_COMPRESSED'`；样本被裁时追加
  `E_STYLE_SAMPLES_TRIMMED`；用 `toSseWarningFrames(warnings)` 得到 §6.4 的
  `warning` 帧；
- 裁剪到底仍超限 → `ContextAssemblerError`（`code=E_CONTEXT_OVERFLOW`，
  HTTP 413），调用方**不得**发起模型调用。

## 预算表（128k 十进制口径；usable = 102,400）

| 段 | 优先级 | 目标 | 最小保护 | 裁剪 |
|---|---|---|---|---|
| bible 设定圣经 | 1 | 22%（22.5k） | 4k | 不裁 |
| outline 章纲 | 2 | 8%（8k） | 1.5k | 不裁 |
| constraint 约束包 | 3 | 3%（3k） | 2.5k | AI-05 v1 整段不裁（内部字段裁剪归 S2-AI-06） |
| summary 前文摘要 | 4 | 19%（19.5k） | 3k | 细摘要 → 卷级 |
| recall 召回 | 5 | 15%（15k） | 2k | 8→5 |
| reference 参考书 | 6 | 12%（12k） | 1k | 12→6→3 |
| prompt L1/L2/L4/L5 | 7 | 8%（8k） | 3k | 不裁 |
| sample L3 样本 | 8 | 4%（4k） | 0 | 3→2→1 |
| output_reserve | — | 9%（9.2k） | 5k | 不裁 |

- 架构表把 L1–L5 合为 12%；这里拆成 `prompt`（8%，受保护）与 `sample`（4%，可裁），
  这样「样本 3→2→1」是独立可观测、可发 `E_STYLE_SAMPLES_TRIMMED` 的段；
- 目标占比是规划值，不是硬上限：受保护段按实际内容占位，剩余预算才给可裁段；
- 最小保护值随 `usable / 102,400` 缩放；128k 以外窗口按比例计算。

## token 估算

`ceil(码点数 × k)`，默认 `k=1.7`；`calibrateTokenRatio(actual, chars, previous)` 在偏差
>10% 时才更新，结果夹在 `[0.5, 3]`。条目可带 `tokens` 覆盖估算（用于基准/单测）。

## 可审计字段

- `manifest.trimLog[]`：每一步 `{kind, reason:'max-count'|'ladder', fromCount, toCount, freedTokens}`；
- `manifest.budget.lines[]`：每段 target/min/actual/ratio/count；
- `manifest.memoryDegraded/memoryModel`：记忆官降级时置 true；此时没有 constraint 段；
- `manifest.constraintBundleHash`：约束包哈希（若有）。

## 已知边界

- 约束包内部字段（`mustNot`/时间线 vs `recentEvents`）的裁剪归 S2-AI-06；
  AI-05 v1 把整段视为受保护，若其本身超预算则 `E_CONTEXT_OVERFLOW`；
- 可裁段的最小保护值目前由阶梯条数表达（12→6→3、3→2→1、8→5），
  不再按 token 下限二次截断；如后续要严格按 1k/2k 下限，需在 `assembler.ts`
  的 `applyReduction` 里加 token 检查。
