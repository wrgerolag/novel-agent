# 本机主笔模型 A/B 实测（2026-10-28）

结论、口径与限制见 `docs/调研-多模型配合选型-v1.md` §8.2–§8.5，这里只放原始数据与成稿。

## 三个全量运行

| 运行 | 模型 / 配置 | TTFT | 预填充 | 解码 | 正文字数 | 结束原因 |
| --- | --- | --- | --- | --- | --- | --- |
| `qwen38-27b` | Qwen3.8-27B UD-Q4_K_XL，默认（思考开） | 202.52s | 97.2 tok/s | 2.22 tok/s | 466 | `length` |
| `glm47-cpu` | GLM-4.7-Flash UD-Q4_K_XL，`--device none -ngl 0` | >1200s | 15.4–20.8 tok/s | 1.22 tok/s | 0 | `length` |
| `qwen38-27b-nothink` | Qwen3.8-27B + `--reasoning off` | 460.33s | 42.7（冷缓存）/复测 75.8 | 2.13 tok/s | 2713 | `stop` |
| `qwen36-35b-a3b-pass1` | Qwen3.6-35B-A3B UD-Q3_K_XL + `--cpu-moe --reasoning off` | 130.5s | 150.6 tok/s | **17.30 tok/s** | 3470 | `stop` |
| `qwen36-35b-a3b-pass2` | 同上（第二遍，取热缓存数） | 128.73s | 152.7 tok/s | **17.19 tok/s** | 3838 | `stop` |
| `qwen38-prefill-recheck` | Qwen3.8-27B + `--reasoning off`，只生成 64 token | 259.23s | 75.8 tok/s | 2.29 tok/s | 109 | `length`（设计如此） |

文风可核验指标（同一算法；原作取第 10–12 章尾部 10234 字）：

| 分 | 中文字 | 句均长 | 对话句占比 | AI 高频词/千字 | 段均长 |
| --- | --- | --- | --- | --- | --- |
| 原作 | 10234 | 29.5 | 22.8% | 5.1 | 36.0 |
| 27B 关思考 | 2299 | 26.0 | 12.5% | 8.7 | 47.9 |
| 35B-A3B pass1 | 2771 | 22.1 | 33.1% | 6.5 | 32.2 |
| 35B-A3B pass2 | 3179 | 21.2 | 23.0% | 6.6 | 26.1 |

同配置另测 `deepseek-r1:8b` 作基线：100% GPU 解码 33–36 tok/s、预填充 66→1196 tok/s；`num_gpu:0` 纯 CPU 解码 6.6–9.7、预填充 41–49。
llama.cpp `llama-bench` 对同一只 8B：`-ngl 99` → pp2048 680.49 / tg128 41.46（2026-10-27 夜）与 pp2048 696.74 / tg128 44.26（2026-10-28 复测，用于排除降频）；
`-ngl 0` → pp2048 405.52（且线程 1→4 仅 377→400，说明权重留内存、矩阵乘仍由 GPU 执行）。

## 素材与复现方式

`ab-prompt.txt` = 参考书库《身处末世，我不想沦为她的宠物_日升之时》（1,013,557 字 / 476 章）第 1–12 章原文 31345 字符（约 19652 token），
要求"接着第 12 章末句续写约 3000 字，只输出正文"。取数只读，走 `psql` + `PGCLIENTENCODING=UTF8`，SQL 里不放中文字面量。

```
python bench/local-writer-ab.py --gguf D:/models/llm/Qwen3.8-27B-UD-Q4_K_XL.gguf \
  --name qwen38-27b-nothink --prompt-file D:/models/llm/ab-prompt.txt \
  --max-tokens 3000 --ctx 24576 --port 8153 --flag=--reasoning --flag=off --out D:/models/llm/ab
```

服务端口径：`llama-server --device Vulkan0 -fa on --jinja -c 24576 -ctk q8_0 -ctv q8_0 --no-webui`，
**不要写 `-ngl 99`**（会让 auto-fit 拒绝让步并在 KV 分配时 `ErrorOutOfDeviceMemory` 退出，见文档 §8.4 坑 1）。

## 结论与未完成项

**本机主笔首选 `Qwen3.6-35B-A3B` + `--cpu-moe --reasoning off`**：4.3–4.5 分钟一章、解码 17.2–17.3 tok/s、正文完整，且三项文风指标比 27B dense 更贴原作；短板是句均长偏短（21–22 对 29.5）。

- 未测：`--reasoning off` 之外的第三个开关 `--no-reasoning-preserve`（启动日志提示的默认行为）；35B-A3B 用 `--cpu-moe` 与 auto-fit 两种专家放置的差异。
- 未做：与现有 API 主笔（GLM-5.3 / DeepSeek-V3.2）的同 prompt 对照——要花 API 额度，没主动开工；`bench/golden/` 里只有 README，项目自带的文风黄金值基线尚未落到可跑脚本，所以本节的四项指标是我临时定的口径，若要与 QA-05 对齐需另建。
- 本目录文件为一次性实验产物，未提交 git。

