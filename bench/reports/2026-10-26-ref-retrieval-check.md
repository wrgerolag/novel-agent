# 参考书库向量化与检索验收 · 2026-10-26

## 1. 语料与完整性

| 项 | 结果 |
|---|---|
| 导入目录 | `D:/番茄`、`D:/小说/写作/参考`、`D:/code/SF/novel-downloader/downloads` |
| 扫描 / 唯一 | 87 个 txt / **84 本**（3 个内容哈希重复） |
| 字数 / 分块 | 19.2M 字 / **50,952 块** |
| 向量 | **50,952 条**（84 本全覆盖，0 本缺向量） |
| 维度 / 索引 | 2560（halfvec）/ `chunk_vec_hnsw` |
| 状态 | 84 本全部 `ready`；嵌入失败 0 |
| 挂载 | 10 本挂到《灯塔守夜人》，74 本留在共享素材池 |

全量嵌入耗时 **14,401.8s**（约 4 小时，50,714 块；每本 0 失败），后两台验证：

```sql
SELECT count(*) FROM ref_chunks;                          -- 50952
SELECT count(*) FROM chunk_vec WHERE scope='ref';         -- 50952
SELECT count(DISTINCT scope_id) FROM chunk_vec WHERE scope='ref'; -- 84
```

逐本缺向量查询（`chunks <> vectors`）返回 0 行。

## 2. 15 条人工查询质量

```bash
pnpm bench:rerank --queries=bench/queries/nibingjiao-15.json \
  --ref=a1436f1a-f6fd-4e50-82bd-d3cc0c1dac0b
```

| 指标 | 实测 | 通过线 | 结论 |
|---|---|---|---|
| 基线 hit@12 | **66.7%** | ≥60.0% | pass |
| 基线 MRR | **0.446** | ≥0.35 | pass |
| 15 条总耗时 | 3.9s（约 0.26s/查询） | — | — |

未传 `--rerank-url`，只测真实召回链路（真嵌入 + 粗召回 + 三路融合）；重排未参与本次验收。

## 3. 跨书 /search 冒烟

首轮随机取 12 字片段：3/5 命中；检查查询后发现 `自己的！傍晚的时候`、`哪怕稍微牵扯到创口` 这类跨书通用短语，属测试设计噪声。

改为 36 字、裁掉首尾标点，随机抽 5 本已挂载书：

| 项 | 结果 |
|---|---|
| 命中 | **5/5** |
| 单次耗时 | 268–457ms |
| 判定 | pass |

跨书结果只覆盖已挂载的 10 本；74 本库内书已向量化，但当前没有“从素材池挂载已有书”的 UI/API，不会出现在作品参考书面板。

## 4. 结论

**pass（工程与检索质量）**：84 本 / 50,952 块向量完整，15 条查询 hit@12 66.7% / MRR 0.446，跨书 5/5 命中，查询 P50 约 0.3s。

保留项：

- 74 本未挂载（PRD 每作品 10 本上限）；需要时可加“素材池挂载”入口或调整上限。
- 少数书章标题不规范，切章偏少（例如 27 万字/4 章），但分块与检索正常。
- 重排层未参与本次验收；需要时单独启动 8090 重排服务再跑 A/B。

## 5. 复现命令

```bash
pnpm refs:import -- --work-id=<uuid> --dir="D:/番茄" --dir="D:/小说/写作/参考" \
  --dir="D:/code/SF/novel-downloader/downloads" --attach=10
pnpm ops:embed-all-refs --batch=16 --concurrency=4
pnpm bench:rerank --queries=bench/queries/nibingjiao-15.json --ref=<refId>
```
