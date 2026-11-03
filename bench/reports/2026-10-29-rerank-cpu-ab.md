# 本机重排 CPU A/B（2026-10-29）

> 起因：选型文档 §4.4 写着「Qwen3-Reranker 本机 CPU 可选 0.6B，约 180ms/对」，
> 而 `packages/shared-types` 的超时推导是「约 1 秒/条」。两个数字差 5 倍，
> 决定「本机换 Qwen3-Reranker 能否提速」这条建议能不能成立，所以实测一次。

## 环境与方法

| 项 | 值 |
| --- | --- |
| 机器 | AMD Ryzen 7 7435H（8C/16T）+ 32GB，torch 2.14.1+**cpu**（无 CUDA，本机 AMD 显卡走 torch 不可用） |
| 运行时 | `ops/rerank-server.py` 同一套：`sentence_transformers 6.2.0` 的 `CrossEncoder(device="cpu")`，`batch_size=8` |
| 线程 | `torch.set_num_threads(16)`（= 逻辑核数） |
| 语料 | 本仓文档正文切片，查询 200 字、每块 500 字（与 `DEFAULT_CHUNK_SIZE=500` 同量级） |
| 口径 | 每对 `(query, document)` 的毫秒数——应用侧超时正是按「1.5 秒/条」推导的 |
| 纪律 | 测速期间不与全量回归并行（抢核会让数字失真）；每档独立进程加载 |

## 结果

| 模型 | dtype | `max_length` | 加载 | **ms/对** | 50 条换算 | 30 条换算 |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| BAAI/bge-reranker-v2-m3（现状默认） | fp32 | 512 | 8.7s | **991** | 49.6s | 29.7s |
| BAAI/bge-reranker-v2-m3 | fp32 | 256 | 5.0s | **470** | 23.5s | 14.1s |
| Qwen/Qwen3-Reranker-0.6B | bfloat16（默认） | 512 | 238.4s | 8822 | 441s | 265s |
| Qwen/Qwen3-Reranker-0.6B | **float32** | 512 | 3.2s | **1634** | **81.7s** | 49.0s |

分数区间（同批候选，只说明量纲不同，不影响排序）：bge 是 0.006–0.96 的 sigmoid；Qwen3 是 −7.16–6.0 的 `yes−no` logit 差。应用侧 `parseRerankResponse` 只按分数降序取 `index`，两种量纲都能直接用。

## 结论

1. **「本机 CPU 180ms/对」不成立，Qwen3-Reranker 也不能当提速手段。**
   同量级（0.6B/568M）下，Qwen3 的最优档 fp32 是 **1.63 秒/对，比现状的 0.99 秒/对还慢 1.65 倍**。
   因果式重排每对都要跑一遍完整指令模板 + 文档的自回归前向，且只取最后一个 token 的 logit，编码器（双向、一次前向、池化）在这条路径上没有便宜可占。
2. **更要命的是它会撞自己的超时。** 应用按 `候选数 × 1.5 秒` 推导超时（50 条 → 75 秒，上限 120 秒），
   而 Qwen3@fp32 跑 50 条要 **81.7 秒** → **必然超时**，触发的是「重排失败静默回落 RRF」那条路，
   表现就是配了更强的模型反而好像没生效。
3. **bf16 在 CPU 上是个陷阱。** 默认按权重声明加载成 bfloat16 时是 8.8 秒/对（慢 5.4 倍），
   torch 自己给了警告。真要在这台机器上用 Qwen3-Reranker，必须显式 `model_kwargs={"dtype": torch.float32}`。
4. **本机唯一实测有效的提速是降 `max_length`：991 → 470 ms/对（2.1 倍）**，50 条从 49.6 秒降到 23.5 秒。
   代价是 500 字的块尾部不再参与打分；排序质量是否受影响，要用 `pnpm bench:rerank` 的固定查询集对拍，不能只看速度。
5. **想同时拿到 Qwen3 的中文质量和本机没有的延迟，只能走 API**：
   硅基流动 `/v1/rerank`（协议与本项目客户端一致，零改造）、百炼 qwen3-rerank `0.5 元/百万 token`（端点拼接已于本次改动支持 `/reranks`）。
   按 50 条 × 500 字 ≈ 1.5–2.6 万 token/章计，整本（100 章）约 **0.2–1.3 元**。

## 复现

```bash
HF_HUB_OFFLINE=1 python .tmp/rerank-ab.py    # 第一轮：现状默认 + Qwen3 默认（bf16）
HF_HUB_OFFLINE=1 python .tmp/rerank-ab2.py   # 第二轮：Qwen3 强制 fp32 + bge max_length=256
```

脚本放在 gitignored 的 `.tmp/` 下（本机取证用，不进仓），只依赖 `ops/rerank-server.py` 同一套
`CrossEncoder(device="cpu")` 装配方式；`HF_HUB_OFFLINE=1` 是为了避开 `huggingface.co` 连接超时——
不带它时，已缓存的 bge 权重也会先花几十秒去探测远端 `modules.json`。
冒烟另附：`--dtype float32` 通路已用 8155 端口起服务实测（`/health` 加载 3.3s、`/rerank` 返回按分数降序的 `[{index,score}]`），测完即停，未触碰 8080 上别人的进程。
