# 参考书检索验收 · 重排层参与（2026-10-26）

| 项 | 值 |
|---|---|
| 目标库 | `novel_agent @ 127.0.0.1:5432`（本机开发库，未触碰其它库） |
| 语料 | 库内 84 本参考书；本轮验收书《偶遇女病娇，变成宠物猫 - 岳林一墨》（78 正文章 / 362 块） |
| 嵌入 | Ollama `qwen3-embedding:4b`，`halfvec(2560)` + HNSW |
| 重排 | 本地 `ops/rerank-server.py`（TEI 兼容 `/rerank`）+ `BAAI/bge-reranker-v2-m3`，`max_length=512`，CPU |
| 查询集 | `bench/queries/nibingjiao-15.json`（15 条人工同义改写，正例=目标章块） |
| 口径 | 固定候选集 A/B：同一批候选只换排序，指标差异归因到重排本身 |
| 机器状态 | 重排 A/B 期间无其它 CPU 任务（重灌已先跑完），避免超时回落导致的假阴性 |

## 一、结论

重排层真实生效，且收益比上一轮记录的更大：

| 口径 | hit@12（前 12 命中率） | MRR（平均倒数排名） | 每查询耗时 |
|---|---|---|---|
| 基线（无重排，候选 12 直接返回） | 66.7% | 0.446 | 6.3s |
| 候选 30 → 重排 → top-12 | 80.0%（+13.3pp） | 0.551（+0.105） | 31.78s |
| 候选 50 → 重排 → top-12 | **86.7%（+20.0pp）** | **0.555（+0.109）** | 49.38s |

默认档定 **50 候选**（用户口径：质量优先、可容忍更慢）。每章生成多付约 43 秒（49.38 − 6.3）；要压到约 25 秒就把设置页「召回候选数」改成 30，代价是 hit@12 少 6.7 个百分点、MRR 几乎不变（−0.004）。

## 二、为什么比上一轮记录的提升更多

上一轮（`docs/向量库与嵌入升级-实施方案-v1.md`）记的是「73.3% / 0.550，+6.7pp」。那次「50 候选」实际只送到 20 条：
粗召回把每路候选数写死在 `perRouteLimit=20`，请求参数没接进去——重排拿到的候选集被悄悄截断，
所以量出的收益只有一部分。修掉候选数接线（`ref-recall.ts` 把 `candidateLimit` 传给 `perRouteLimit`）
后，50 条候选真正进入打分，收益从 +6.7pp 涨到 +20.0pp。

MRR 两次数值接近（0.550 / 0.555）是同一件事的另一面：重排的主要作用是把第 4–8 位的正例提到前 3，
候选集变大后「能捞的正例」变多，于是 hit@12 拉开而 MRR 头部变化小。

## 三、接线证据（不是只跑脚本）

```
POST /api/v1/models  kind=rerank  →  id=4ae21084… status=verified
capabilities_json = {"timeout_ms": 75000, "candidateLimit": 50}
POST /api/v1/models/4ae21084…/test → 200，latencyMs=182（本地服务不需 Key）
装配：resolveRerank → candidateLimit=50
生成期召回同一条查询「女主暴露出极强的占有欲」：
  无重排前 5 块：a0b6e49f 818bc0aa 04b46b1e bd943536 e549be78
  有重排前 5 块：98344d2a 818bc0aa d5d59a8c 979392a0 ff91c635
  顺序改变：true｜rerankCandidates=50｜degraded=false
```

超时口径：`rerankTimeoutMs(候选数) = 1.5s × 候选数`（下限 20s、上限 120s），与配置里的 75s 取大者。
固定 15s 会把默认 50 条（实测约 49s）判成超时并静默回落 RRF（倒数融合），那才是「重排好像没生效」的根因。

## 四、同轮附带的数据侧修复（影响验收口径，须一并记录）

1. **切章漏判**：库内 84 本按「单章 >12000 字」口径实测命中 16 本 / 90 个正文章，最坏一章 112706 字。
   第一轮（按错误的「平均每章」口径）已重灌 13 本、0 失败、耗时 7407 秒，例如
   《完全固定调教测试》73 → 216 章、《SM系列》25 → 138 章、《坠落女王·第二卷》4 → 42 章、《无间炼狱》1 → 11 章。
   口径修正后第二轮 14 本 / 8683 块在灌（本报告发布时仍在跑）。
2. **素材池挂载入口**：`GET /works/:id/ref-library`、`POST /works/:id/refs/attach`、
   `POST /works/:id/refs/:refId/detach`（只解挂载，保留库中书与向量）+ 档案页面板。
3. **嵌入单次超时**：原写死 60s，本地一批 32 块实测 60–120s → 现按 `capabilities_json.timeout_ms`
   读取，缺省本地 300s / 远端 60s；设置页新增「嵌入超时（秒）」。

## 五、局限（别把这份当门禁）

- 15 条查询的置信区间很宽（±15pp 量级），**只看趋势**；要下结论需把人工查询集扩到 50–100 条。
- 只在**一本书**上量了 A/B。其余 73 本未挂载，收益是否同幅需在挂载后另测（挂载入口本轮已具备）。
- 重排耗时随候选数线性上升且吃满 CPU：单机同时跑重灌与重排会让重排顶到超时并回落，
  所以两者必须排队，这也是本轮把 A/B 放在重灌之后的原因。

## 六、复现

```bash
# 1) 起本地重排服务（权重已缓存，离线加载）
HF_HUB_OFFLINE=1 python ops/rerank-server.py --port 8090

# 2) 固定候选集 A/B（50 与 30 各一次）
pnpm bench:rerank --queries=bench/queries/nibingjiao-15.json \
  --ref=a1436f1a-f6fd-4e50-82bd-d3cc0c1dac0b --candidates=50 --rerank-url=http://127.0.0.1:8090
pnpm bench:rerank --queries=bench/queries/nibingjiao-15.json \
  --ref=a1436f1a-f6fd-4e50-82bd-d3cc0c1dac0b --candidates=30 --rerank-url=http://127.0.0.1:8090

# 3) 接线核对（装配 + 顺序改变）
npx tsx .tmp/live-rerank-wiring.ts
```

原始输出：`.tmp/ab-c50.log`、`.tmp/ab-c30.log`、`.tmp/reparse.log`（第一轮 13 本）、`.tmp/reparse2.log`（第二轮）。
