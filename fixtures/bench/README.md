# 检索基准数据集（S1-AI-03 / QA-04 ③⑦ 补齐部分）

## 1. 5 万块延迟集（不落文件）

- 生成命令：`pnpm fixtures:load --target=test`
- 内容：固定 seed（`20261021`）的 50,000 个 500 字块，`hash(text)` 1024 维确定性嵌入；
- 用途：HNSW 延迟 P95、执行计划断言、精确扫描 vs HNSW 对拍；
- 体积：块正文约 25MB，向量约 500MB 文本入参，HNSW 索引约数百 MB；
- 可重复：是（`benchBodyAt(index)` 为 O(1) 的纯函数）；
- 只写 `novel_agent_test`（脚本内硬拒绝其它 target）。

装载流程严格为：`DROP INDEX chunk_vec_hnsw` → 多值 INSERT（事务内 `synchronous_commit=off`）
→ `CREATE INDEX CONCURRENTLY`，脚本断言 ≤180s 与行数精确。

## 2. POC-01 标注集（`poc-queries.json`）

- 生成命令：`pnpm fixtures:bench --target=test`
- 语料：`fixtures/bench/poc-book.txt`，由 `generatePocBook()` 以固定 seed 生成——
  200 章约 52 万字的专用小说（不落库，可复现）。**为什么不用 `fixtures/refs/ref-a-50w.txt`**：
  那本是模板语料，干净的 3-gram 几乎全是高频句，无法标出「稀有短语」，标注集会注水；
  专用小说在生成时就植入了受控稀有词。
- 查询：50 条，分档
  - 17 个 2 字常见词（每个 ≥20 块）；
  - 17 个 2 字稀有名字（每个全语料只出现 1 次；质量门要求 1–4）；
  - 16 个 ≥3 字唯一短语（每个只出现 1 次；质量门要求 1–3）。
- 金标准：**包含该字符串的所有块**，由语料直接计算，不调用检索实现；
  稀有词命中数超出质量门时脚本直接失败，不允许标注集注水。
- 指标口径：`recall@5 = |top5 ∩ gold| / min(5, |gold|)`，MRR 取首个命中的名次；
- 可重复：是（同 seed + 同实现 → 同语料、同查询集）。

> 重要：POC-01 使用确定性 hash(text) 嵌入（词法特征哈希），不是语义模型。
> 它验证的是 HNSW/trgm/RRF 的工程正确性与延迟；语义召回（同义改写等）必须用
> 真实 API 嵌入（BYOK）复测。报告不会用哈希嵌入的 recall 宣称语义质量。

## 3. 结果归档

`pnpm bench:retrieval --target=test` 输出到 `bench/reports/{date}-{gitSha}.md`（并更新 `latest.md`）。
报告包含环境、数据集、5 万块延迟、POC-01 四列、执行计划、门禁逐条结果与限制说明。
