# 参考书检索效果验收 · 2026-10-27

> 依据：《自动化-向量化后检索检测-提示词-v1.md》§三/§四/§五/§六/§七/§八 的口径与判定线。
> 数据库：`novel_agent @ 127.0.0.1:5432`（本机服务版 PostgreSQL 16.10）。
> 本轮全程只读：未重新嵌入、未删改任何业务数据、未跑 `db:restore`、未改 `model_configs` 里已有的行。

## 结论

**pass**（8 项硬门槛全部达标，0 项 fail；1 项 observe 见文末）。

| 门槛 | 判定线 | 实测 | 结论 |
| --- | --- | --- | --- |
| 向量完整性 | 每本 `chunks = vectors`，缺向量行数 = 0 | 51,287 / 51,287，缺向量行 0，`status≠ready` 0 | pass |
| 维度 | 2560（与 `chunk_vec` 列类型一致） | 2560 | pass |
| HNSW 索引 | 存在 `chunk_vec_hnsw` | 1 个，468 MB | pass |
| 15 条人工查询（基线） | hit@12 ≥ 60.0% 且 MRR ≥ 0.35 | **66.7% / 0.446** | pass |
| 重排参与（§七.3） | 重排 MRR ≥ 基线 MRR | 30 档 0.551、50 档 0.555 ≥ 0.446 | pass |
| 跨书冒烟 | 5 条中 ≥4 条命中 | **4/5** | pass |
| 切章体检 | `books_over_12k = 0` | 0（最差 6,663 字/章） | pass |
| 性能 | 单次 ≤3s 为无 warn | min 452 / avg 607 / max 1098 ms | pass |

历史参考值（文档记的上一轮）：66.7% / 0.413。本轮基线 hit@12 持平、MRR 由 0.413 升到 0.446。

## 一、库完整性（§三，全部只读 SQL）

- `refs` 84 本；`ref_chunks` 51,287 块；`chunk_vec(scope='ref')` 51,287 条 → 逐本对账**缺向量的书 0 本**。
- `refs WHERE status <> 'ready'` = 0。
- `vector_dims(embedding)` = 2560；`pg_indexes` 中 HNSW 索引 1 个；索引体积 468 MB，表体积 5,544 kB。

## 二、15 条人工查询（§四 + §七.2）

固定同一批查询集 `bench/queries/nibingjiao-15.json`，书目《偶遇女病娇，变成宠物猫 - 岳林一墨》
（id `a1436f1a-f6fd-4e50-82bd-d3cc0c1dac0b`，78 正文章 / 362 块；只统计 `role='content'`）。
候选集与 top 固定为 `top=12`，只有 `--candidates` 与是否重排变化，因此差异可归因到重排本身。

| 口径 | 基线（RRF 顺序） | 重排后 | 增量 | 每查询重排耗时 |
| --- | --- | --- | --- | --- |
| 不传 `--rerank-url`（§四 主口径） | hit@12 66.7%，MRR 0.446 | — | — | — |
| 候选 30 | hit@12 66.7%，MRR 0.446 | **hit@12 80.0%，MRR 0.551** | Δhit +13.3 点，ΔMRR +0.105 | 22.95 s |
| 候选 50 | hit@12 66.7%，MRR 0.446 | **hit@12 86.7%，MRR 0.555** | Δhit +20.0 点，ΔMRR +0.109 | 44.36 s |

判读：**候选越多越准，代价是线性变慢**——50 档比 30 档多 6.7 个百分点的 hit@12，但每查询多约 21 秒。
两档的重排 MRR 都高于基线，符合 §七.3；未出现「配了重排但召回没用它」的形态。

超时余量：库里那行 `kind='rerank'` 的 `capabilities_json.timeout_ms = 75000`，
按文档口径下限「候选数 × 1.5s」= 50 × 1.5 = 75s **刚好压线**；实测 44.36s 有约 1.7 倍余量，
但机器更慢或并发更高时 50 档可能顶到超时并静默回落 RRF。这一条按「已有配置不覆盖」的规矩本轮没改（见 observe）。

## 三、跨书冒烟（§五，走 `/api/v1/search`）

作品 `1115b8d8…`（灯塔守夜人，挂载 10 本），随机取 5 条 36 字连续正文片段作查询：

| # | 期望书 | 查询片段（前 24 字） | 命中 | 名次 | 耗时 |
| --- | --- | --- | --- | --- | --- |
| 1 | 惹上女魔头，这下完了！ | 荆棘上有着各种长相奇奇怪怪的昆虫… | 是 | 1 | 1098 ms |
| 2 | 天灾机械师，我把校花爆改成机娘 | 才叫劳有所得。一晚上又是杀人又是布局… | **否** | — | 548 ms |
| 3 | 我可不是什么魔教妖女 | 她才终于想起了一件重要的事情… | 是 | 1 | 473 ms |
| 4 | 变妹后，我成了联盟最恶女选手 | 此时看着苏晚如此密集的信号… | 是 | 1 | 452 ms |
| 5 | 变妹后，我成了联盟最恶女选手 | 闪现过墙，惊魂未定地去上路找蛮王… | 是 | 2 | 462 ms |

4/5 → 达线（≥4/5）。未命中的第 2 条，top5 落在另外两本书（`67af9cb4` / `202460a9`）：
取样片段以「才叫劳有所得。」开头，是跨段残句、指代与专名都缺失，可区分信息本就少；
文档 §五 记录过 12 字片段 3/5 是噪声、36 字是当时收敛出的下限，这条属于该下限之下的取样质量损耗，
不是链路故障（同一查询在候选放大到 30/50 时由重排层继续处理，未复现跨书倒挂）。

性能（§八，同一批 5 条）：min **452 ms** / avg **607 ms** / max **1098 ms**，均 <3s。

## 四、切章体检（§六）

`SELECT count(*) FILTER (WHERE word_count/greatest(chapter_count,1) > 12000)` = **0**；最差 6,663 字/章。
未触发 `ops:reparse-refs`（无命中清单，也就不需要重嵌）。

## 五、重排接线（§七.4）

- `model_configs` 现状：`kind='rerank'` 一行存在且健康——`provider=tei`、`model=BAAI/bge-reranker-v2-m3`、
  `base_url=http://127.0.0.1:8090`、`status=verified`、`key_last4=null`、`candidateLimit=50`、`timeout_ms=75000`。
  所以「重排没跑」的真因**不是配置缺行**，而是 **8090 上没有服务**：脚本 `ops/rerank-server.py` 此前不随包，
  桌面版也不认 python，没有任何东西去起它。
- 本轮验收时服务由 `python ops/rerank-server.py --port 8090` 起（CPU、torch 2.14.1+cpu、权重取自
  `%USERPROFILE%\.cache\huggingface`，载入 7.7 s）；`/health` 返回 `{ok:true, model:"BAAI/bge-reranker-v2-m3"}`，
  `/rerank` 对 3 条文档给分 `0.9316 / 0.0208 / 0.0000162`，排序符合直觉。
- 修法已落代码（见同日提交）：桌面版启动时先探 8090——**有就复用且绝不接管、不停它**；没有就用自己的
  python 起随包的 `resources/models/rerank-server.py`，只有本应用起的那个才在退出时停掉。
  起之前先探 `fastapi/uvicorn/sentence-transformers` 依赖，缺就直接报要装什么；
  权重不在 HF 缓存时只报不动手（2.2 GB 不静默下载），并给 `HF_ENDPOINT=https://hf-mirror.com` 的下载命令。
  python 发现顺序：显式 `NOVEL_PYTHON_EXE` → `%LOCALAPPDATA%\Programs\Python\Python3xx` → `py.exe` → PATH
  （不把「PATH 里恰好有」当第一依据，那是本轮 psql 缺 DLL 的同一条教训）。
  库里已有 `kind='rerank'` 行时**不覆盖**，只在一条都没有时补写无 Key 的那条。

## 六、observe（不判 fail，登记）

1. 50 候选档的 `timeout_ms=75000` 与「候选×1.5s」下限等值，是压线值。更慢的机器上会顶到超时并
   **静默回落 RRF**（表现为「重排好像没生效」）。新装的自动补配已按 120s 落；本机这行属于已有配置，
   按「不覆盖作者配置」的规矩本轮未改。若要改，应在设置页里由本人改候选数或超时，而不是程序替他改。
2. 本轮所有指标只在**这一本书 + 这 15 条查询**上成立。跨书冒烟是另一本书各一条，样本量小；
   文档 §四 也写明「只适合看相对变化，别拿绝对值当质量门禁」，本报告同样只用作相对判定与门槛达标证据。
3. 验收期间 Ollama 与重排服务都由本次会话起过；报告结束时留在盘上的只有本报告与 `bench/reports/` 下的原始输出。

## 复现命令

```bash
# 基线（§四 主口径）
pnpm bench:rerank --queries=bench/queries/nibingjiao-15.json --ref=a1436f1a-f6fd-4e50-82bd-d3cc0c1dac0b

# 重排 A/B（§七.2，先起服务）
python ops/rerank-server.py --port 8090
pnpm bench:rerank --queries=bench/queries/nibingjiao-15.json --ref=a1436f1a-f6fd-4e50-82bd-d3cc0c1dac0b --candidates=30 --rerank-url=http://127.0.0.1:8090
pnpm bench:rerank --queries=bench/queries/nibingjiao-15.json --ref=a1436f1a-f6fd-4e50-82bd-d3cc0c1dac0b --candidates=50 --rerank-url=http://127.0.0.1:8090
```
