# S1-AI-03 检索基准报告 — 2026-10-21 (03be35b)

门禁：**12/12 通过**

## 环境

- Node：v22.19.0（win32/x64）
- CPU：AMD Ryzen 7 7435H                              / 内存 15.7GB
- PostgreSQL：PostgreSQL 16.10
- pgvector：0.8.0
- 库内（POC 隔离前）：ref_chunks 51353 行 / chunk_vec 51353 行；POC 隔离后向量 1353 行

## 数据集

- 5 万块延迟集：50000 块 / 50000 向量（固定 seed）；HNSW 索引 401.2MB，构建 78450ms；灌入总计 121874ms（门 ≤180000ms）
- POC-01：521369 字 / 200 章 / 1353 块；query 50 条（2-common 17 / 2-rare 17 / ≥3 字 16）；标注见 `fixtures/bench/poc-queries.json`

## 5 万块延迟（n=200，≥3 字；cold 1 + 预热 3）

| 路径 | cold | P50 | P95 | P99 | max | mean |
|---|---|---|---|---|---|---|
| 混合（向量+trgm+实体+RRF） | 122.3ms | 26.6ms | **33.9ms** | 36.1ms | 39.9ms | 27.3ms |
| 仅向量 HNSW | 31.1ms | 29.8ms | 34.8ms | 36.2ms | 37.1ms | 29.7ms |

2 字查询在 5 万块上只观察（ADR-05 的结构性慢路径，门在 POC 集）：P50=2966.3ms / P95=3008.0ms / n=3。

> 5 万块作品上的 2 字查询是 `work` 范围全扫描（~2.8s），这是 ADR-05 已知的结构性弱点；门禁按 ADR 放在 POC 集（1353 块）并通过。若产品要求 5 万块作品上的 2 字查询也 <150ms，应启用 ADR-05 备选② bigram 数组 GIN（当前未启用，5 万块约 +150MB 索引）。

## 跨作品共享大索引（观察项，不设门）

POC 的 3 条 query 在 51k 向量的大索引上执行（本书只占 2.6%）：P50=67.9ms / P95=72.7ms / n=3。

`iterative_scan=relaxed_order` 已生效（返回行数 == k，未触发 `E_RETRIEVAL_SHORTFALL`），但窄 `work_id` 过滤会让 HNSW 扫更多候选。这不是 POC-01 的语料问题，而是「多作品共享单一大索引」的独立性能问题；下面 POC-01 在隔离索引上测量，避免把两件事混成一个数字。

## POC-01 四列报告

> POC-01 在**删除 5 万块延迟集后、仅保留本书 1353 向量的索引**上测量（单本 50 万字实验）；跨作品过滤开销见上一节。

| 组 | recall@5 | MRR | 整体 P95 | 2 字 recall@5 | 2 字 P95 | 稀有 2 字 recall@5 | 零命中 query |
|---|---|---|---|---|---|---|---|
| (a) 仅向量 HNSW | 0.472 | 0.419 | 18.6ms | 0.518 | 19.6ms（n=136） | 0.118 | 25 |
| (b) 向量+trgm+RRF | 0.992 | 0.850 | 55.2ms | 0.988 | 56.4ms（n=136） | 1.000 | 0 |
| (c) (b)+摘要粗召回 | 1.000 | 1.000 | 30.8ms | 1.000 | 32.5ms（n=136） | 1.000 | 0 |

口径：`recall@5 = |top5∩gold| / min(5,|gold|)`；gold = 语料中包含查询串的所有块（不含检索结果回流）。

## 执行计划

- HNSW：indexes=[chunk_vec_hnsw,ref_chunks_pkey,ref_chapters_pkey]，seqScan=[]，GUC={"efSearch":40,"iterativeScan":"relaxed_order","exact":false}
- 精确：indexes=[]，seqScan=[ref_chunks,chunk_vec,ref_chapters]
- 精确 vs HNSW top-8 平均重叠率：0.922（门 ≥0.9）
- 大索引（50k+POC）重建：49700ms，valid=true，definition=`CREATE INDEX chunk_vec_hnsw ON public.chunk_vec USING hnsw (embedding vector_cosine_ops) WITH (m='16', ef_construction='64')`
- POC 隔离索引重建：485ms，valid=true，definition=`CREATE INDEX chunk_vec_hnsw ON public.chunk_vec USING hnsw (embedding vector_cosine_ops) WITH (m='16', ef_construction='64')`

## 门禁逐条

| # | 门禁 | 结果 | 证据 |
|---|---|---|---|
| A11 | 5 万块灌入 ≤180s 且行数精确 | PASS | chunks=50000 vectors=50000 load=121874ms index=78450ms 401.2MB |
| A8 | 50 万字嵌入+落库 ≤120s（哈希提供者机械路径） | PASS | 521369 字 / 1353 块，嵌入+落库 980ms（导入 473ms） |
| A2 | 5 万块带 work 过滤命中 HNSW（不是 Seq Scan） | PASS | indexes=[chunk_vec_hnsw,ref_chunks_pkey,ref_chapters_pkey] seqScan=[] |
| A7 | 关索引三件套后确实是 Seq Scan（对拍不假绿） | PASS | indexes=[] seqScan=[ref_chunks,chunk_vec,ref_chapters] |
| A3 | HNSW GUC 同连接 SET + SHOW 自证 | PASS | ef_search=40 iterative_scan=relaxed_order |
| A1 | 5 万块混合检索 P95 ≤100ms（n=200） | PASS | P50=26.6ms P95=33.9ms P99=36.1ms cold=122.3ms；向量路 P95=34.8ms |
| A6 | 精确扫描 vs HNSW top-8 重叠率 ≥0.9（150 字块前缀，ef_search=100） | PASS | 8 条 query，平均重叠率 0.922 |
| A12 | HNSW 索引可重入重建且 valid | PASS | rebuild=49700ms valid=true |
| A4 | POC-01 (b) recall@5 ≥0.70、MRR ≥0.5、P95 ≤100ms | PASS | recall@5=0.992 MRR=0.850 P95=55.2ms |
| A5 | 2 字子集 recall@5 ≥0.60 且 P95 ≤150ms（n≥50） | PASS | recall@5=0.988 P95=56.4ms n=136；稀有 2 字 recall@5=1.000 |
| A9 | embedding=none 显式降级（degraded=true 且词法/实体仍可命中） | PASS | degraded=true hits=8 vector=0 |
| A10 | vector_dim 不一致时显式报错（不静默） | PASS | schema_meta=1536 vs 列/嵌入 1024 → E_VECTOR_DIM_MISMATCH |

> 注意：基准使用**确定性 hash(text) 嵌入（词法，不是语义模型）**，只能证明 HNSW/trgm/RRF 的工程正确性与延迟；
> 真实 API 嵌入的语义召回（如同义改写）必须用 BYOK 配置复测，本报告不据此宣称语义质量。
> 真实 API 嵌入的 50 万字 ≤2min 门禁未测（本机无 Key）；表中 A8 是「嵌入+落库」机械路径的实测。
> 多作品共享一个大 HNSW 索引、且单作品占比很低时，窄 `work_id` 过滤会增加扫描（本报告单列观察）；
> 若要把它压到 100ms 以内，需要在 ADR-05 层面评估分区/按作品建索引，而不是调 `ef_search`。
> 2 字词法路按 UUID 均匀取样 100 个候选后重排（**不是按 idx 前 20**），避免早期章节偏置并压低 P95；稀有 2 字（1–4 块）不会被截掉。
> A6 对拍 query 是 150 字块前缀（自然密文）；5 万块延迟 query 是每块唯一 8 字标记。唯一标记落在稀疏区，ANN 对拍本身不稳定，因此只用于延迟，不用于召回对拍。

