# 参考书向量化后检索验收报告 · 2026-10-26

> 本文件是 2026-10-26 的**第二次独立验收（run2）**，在 16:31:08 检测到全量向量写完后执行。
> 同日更早一次验收的已提交报告在 `bench/reports/2026-10-26-ref-retrieval-check.md`（commit `4b0721a`），本次**未覆盖**该文件。
> 两次独立结论一致：完整性 0 缺陷、15 条基线 66.7% / 0.446 逐位相同；差异只在跨书冒烟的抽样口径（见第四节）。

- 验收对象：84 本参考书全量嵌入 `chunk_vec`（scope='ref'，qwen3-embedding:4b，2560 维）
- 数据库：`novel_agent @ 127.0.0.1:5432`（仅本库；全程只读 SQL + 只读 HTTP，未改代码、未重嵌、未删数据）
- 最终结论：**pass**（四项门槛全过；另有 3 项 observe，不构成失败）
- 执行者：检索验收代理（Qoder），会话开始 13:25，向量化完成检测 16:31:08

## 一、等待向量化

| 项 | 值 |
| --- | --- |
| 监视起点 | 2026-10-26 13:30:54（`vectors=12,622`） |
| 完成检测 | 2026-10-26 16:31:08（`vectors=50,952`） |
| 等待耗时 | **180 分钟**（8 小时预算内，余量 5 小时） |
| 平均吞吐 | ≈ 213 块/分钟（3.6 块/秒） |
| 停滞事件 | 0 次（37 次轮询每次净增 827–1,765 块，未触发补跑条件） |
| 是否启动 embed-all-refs | **否**（原进程持续写入，按红线不并发第二个） |

轮询日志：`bench/reports/2026-10-26-ref-retrieval-wait.log`（37 次轮询 + 1 行 DONE，逐 5 分钟一条）。
完成判定条件：`vectors(chunks scope='ref') = count(ref_chunks)` 且 `refs_without_vectors = 0`，两者同时满足。

## 二、完整性检查（全部只读 SQL）

| 检查 | 期望 | 实测 | 结果 |
| --- | --- | --- | --- |
| 逐本 `chunks <> vectors` 差异行 | 0 行 | **0 行** | ✓ |
| `count(*) FROM refs` | 84 | **84** | ✓ |
| `count(*) FROM refs WHERE status <> 'ready'` | 0 | **0** | ✓ |
| `vector_dims(embedding)`（DISTINCT，scope='ref'） | 2560 | **2560**（唯一值，无混合维度） | ✓ |
| `chunk_vec` 中 scope='ref' 向量数 | = 50,952 | **50,952** | ✓ |
| `ref_chunks` 总数 | 50,952（与本次预期一致） | **50,952** | ✓ |
| 孤儿向量（`chunk_vec` 有、`ref_chunks` 无） | 0 | **0** | ✓ |
| `embedding IS NULL` | 0 | **0** | ✓ |
| HNSW 索引存在 | `chunk_vec_hnsw` | **存在**，`USING hnsw (embedding halfvec_cosine_ops) WITH (m='16', ef_construction='128')` | ✓ |
| 索引/表体积 | — | HNSW 398 MB，`chunk_vec` 合计 694 MB | 记录 |
| `chunk_vec` 按 scope 分布 | — | ref 50,952 / work 12 | 记录 |

## 三、真实检索质量（15 条人工查询）

- 目标书：`偶遇女病娇，变成宠物猫 - 岳林一墨` = `a1436f1a-f6fd-4e50-82bd-d3cc0c1dac0b`（78 正文章 / 362 块）
- 命令（只跑基线，未传 `--rerank-url`，不依赖 8090 重排服务）：

```bash
pnpm bench:rerank --queries=bench/queries/nibingjiao-15.json --ref=a1436f1a-f6fd-4e50-82bd-d3cc0c1dac0b
```

| 指标 | 通过线 | 首跑 | 复跑 | 结论 |
| --- | --- | --- | --- | --- |
| 基线 hit@12 | ≥ 60.0% | **66.7%** | **66.7%** | ✓ 达标 |
| 基线 MRR | ≥ 0.35 | **0.446** | **0.446** | ✓ 达标 |
| 15 条总耗时 | — | 4.0s | 6.6s | 无瓶颈 |

- 两次运行指标逐位一致，说明结果可复现（模型常驻时更快，仅耗时不同）。
- 与历史参考（`docs/向量库与嵌入升级-实施方案-v1.md:63`：66.7% / 0.413）对比：**hit@12 持平，MRR +0.033**。在全库从单本扩到 84 本 50,952 块之后指标未衰减。
- 原始输出留档：`bench/reports/2026-10-26-ref-retrieval-bench15.log`、`bench/reports/2026-10-26-ref-retrieval-bench15-rerun.log`。
- observe：15 条样本的置信区间很宽（文档记 ±15pp 量级），hit@12=66.7% 即 10/15 命中，绝对值只可作趋势，不可当质量门禁；要下结论需扩到 50–100 条人工查询。

## 四、跨书冒烟（已挂载 10 本中的随机 5 条）

抽样 SQL 按提示词原样执行（`work_id = 1115b8d8-5682-4d58-88c5-36785ea3478d`，`substring(c.body from 100 for 12)`），得到 5 行、覆盖 4 本不同的书（`6670d67b` 被抽中两次）。未挂载的 74 本未经 `/search` 暴露，也**没有为测试擅自挂载**。

| # | query（12 字段片段） | 期望 refId | 实际 top5 refId（前 8 位） | 命中 | time_total |
| --- | --- | --- | --- | --- | --- |
| 1 | `和了啊。少年声线婉转` | `820526be` 惹上女魔头 | 46ceaab2, 202460a9×4 | **MISS** | 0.677s |
| 2 | `但他明白，就自己这身姿色` | `14536105` 我可不是什么魔教妖女 | **820526be, 14536105(第2)**, 14536105, 6670d67b, 46ceaab2 | HIT rank2 | 0.450s |
| 3 | `大家羡慕嫉妒恨的榜首。` | `6670d67b` 女尊：冷漠杀手 | 202460a9, **6670d67b(第2)**, 202460a9×3 | HIT rank2 | 0.422s |
| 4 | `反而出现了一个问题。` | `202460a9` 变妹后 | 202460a9×5 | HIT rank1 | 0.443s |
| 5 | `，程青怀被塞进一顶仅容一` | `6670d67b` | 6670d67b×5 | HIT rank1 | 0.418s |

- 命中 **4/5 ≥ 4/5** → 判 **pass**（`degraded=false` 全部 5 条，向量路与词法路都真实生效）。
- 命中路别证据（完整响应见 `bench/reports/2026-10-26-ref-retrieval-crossbook-responses.txt`）：4 条命中的查询里，源书块既出现在 `routes=["vector"]`，也出现在 `routes=["trigram"]`（如第 2 条 `14536105` 的 chunkIdx=126 由 trigram 路命中）；而唯一未命中的第 1 条，top5 **全部只有 `routes=["vector"]`、无一条 trigram 命中**——与下面的抽样口径问题吻合。
- 第 1 条未命中的根因（只读查证，非向量缺失）：原文切片实际是 `违和了啊。\n\n少年声线婉转而`，即该 12 字切片**跨了段落分隔符**；按行解析时去掉换行后，查询串 `和了啊。少年声线婉转` 在库里并不逐字存在（全库含该词的块仅 1 块，属于被抽中的那一本），词法路无法锁定，只靠向量路时其它书排到了前面。属抽样口径产物，不是检索能力问题；未通过改抽样口径把数字做高，保留 4/5 为正式结果。

## 五、性能

对 5 条 `/search` 用 `curl -w "%{time_total}"` 计时（模型已常驻，冷加载另计）：

| min | avg | max | 阈值 |
| --- | --- | --- | --- |
| **0.418s** | **0.482s** | **0.677s** | 单次 >3s 记 warn |

- 全部远低于 3s，**无 warn**。
- 参考书嵌入冷加载一次约 10.7s（ollama 首次拉起 qwen3-embedding:4b），只影响首条请求，不计入上表（上表已取模型常驻后的正式轮次）。
- `bench:rerank` 端到端 15 条查询 4.0–6.6s，约 0.3–0.4s/查询。

## 六、过程中的两次环境事件（已解决，未触碰数据）

1. **ollama 于 16:33 前后自行退出**（13:25 起一直可用，向量化在其存活期间完成）。首轮 5 条 `/search` 因此全部返回 `E_MODEL_5XX / 模型服务不可达：fetch failed`（不是检索失败）。按红线命令重启：
   `env -u HTTP_PROXY -u HTTPS_PROXY -u http_proxy -u https_proxy OLLAMA_NO_CLOUD=1 ollama serve`，未杀任何既有进程，`/api/tags` 复现 `qwen3-embedding:4b` 后重跑冒烟。
2. **Windows 下 curl 通过 argv 传中文会发出 GBK 字节**（控制台代码页所致），导致一次假阴性 0/5。证据（同一条查询两种写法抓包的请求行）：
   - argv：`q=%b7%b4%b6%f8%b3%f6%cf%d6…`（GBK）
   - 文件：`q=%e5%8f%8d%e8%80%8c%e5%87%ba…`（UTF-8，正确）
   正式口径改用 `--data-urlencode "q@<utf8-file>"`，并用 node 直发同一批查询做交叉验证，两者结果一致（同为 4/5）。同理 psql 的中文条件也改为写入 UTF-8 文件后 `psql -f` 执行。

另记：7801 在我准备启动前被一个外部进程（PID 276）短暂占用，其自行退出后端口空闲，我才 `pnpm dev` 启动自己的服务；收尾只关我自己起的进程。

## 七、结论与复现

| 门槛 | 判定 |
| --- | --- |
| 完整性（逐本 chunks=vectors、refs=84、无 not-ready、维度 2560、HNSW 存在） | **pass** |
| 15 条真实检索（hit@12 66.7% ≥ 60%，MRR 0.446 ≥ 0.35） | **pass** |
| 跨书冒烟（4/5 ≥ 4/5，degraded=false） | **pass** |
| 性能（0.418/0.482/0.677s，全部 <3s） | **pass（无 warn）** |
| 最终 | **pass**，退出码 0 |

observe（不阻断，建议后续处理）：
1. 15 条人工查询样本太小，建议扩到 50–100 条再谈绝对质量；当前只可看趋势。
2. `/search` 只覆盖已挂载的 10 本书，其余 74 本的检索路径尚未被在线接口验证；跨书冒烟的抽样口径建议改为“整段内取连续片段”（现口径会取到跨段落切片，制造词法必不命中的假阴性）。同日 run1 独立遇到同一现象并给出相同判断（12 字片段里混入`自己的！傍晚的时候`这类跨书通用短语，run1 记 3/5 为“测试设计噪声”，改用 36 字后 5/5）——两次跑对照表明 12 字口径本身不稳定，不是向量质量信号。
3. 运行时体检有两条非阻断降级：`redis:degraded`（EX-23 设计内）、`key:missing`（KeyVault 未初始化，不影响本次嵌入解析出的模型）。

复现命令（全部只读）：

```bash
# 1) 完整性
PGCLIENTENCODING=UTF8 PGPASSWORD=1234 "C:/Program Files/PostgreSQL/16/bin/psql.exe" \
  -U postgres -h 127.0.0.1 -p 5432 -d novel_agent -tAc \
  "SELECT (SELECT count(*) FROM chunk_vec WHERE scope='ref'), (SELECT count(*) FROM ref_chunks), (SELECT count(*) FROM refs);"

# 2) 15 条基线（勿传 --rerank-url）
pnpm bench:rerank --queries=bench/queries/nibingjiao-15.json --ref=a1436f1a-f6fd-4e50-82bd-d3cc0c1dac0b

# 3) 跨书冒烟（中文查询必须走 UTF-8 文件，不能用 argv 直传）
printf '%s' '反而出现了一个问题。' > /tmp/q.txt
curl -s -G "http://127.0.0.1:7801/api/v1/search" \
  --data-urlencode "work_id=1115b8d8-5682-4d58-88c5-36785ea3478d" \
  --data-urlencode "q@/tmp/q.txt" --data-urlencode "kinds=ref" --data-urlencode "k=5" \
  -w "%{time_total}\n"
```

本次验收未修改任何业务代码与数据：无 `db:restore` / DROP / TRUNCATE / delete-refs / `--force` 重嵌，未新增挂载关系，`chunk_vec` 只做了 count/维度/索引元数据读取。

## 八、留档文件与收尾状态

| 文件 | 内容 |
| --- | --- |
| `bench/reports/2026-10-26-ref-retrieval-check-run2.md` | 本报告（run2） |
| `bench/reports/2026-10-26-ref-retrieval-check.md` | 同日 run1 报告（commit `4b0721a`，本次未改动） |
| `bench/reports/2026-10-26-ref-retrieval-wait.log` | 37 次 5 分钟轮询的 vectors/chunks/refs/无向量书数 |
| `bench/reports/2026-10-26-ref-retrieval-bench15.log` | 15 条基线首跑原始输出（66.7% / 0.446） |
| `bench/reports/2026-10-26-ref-retrieval-bench15-rerun.log` | 复跑原始输出（指标逐位一致） |
| `bench/reports/2026-10-26-ref-retrieval-crossbook-queries.tsv` | 5 条抽样查询原文（refId / 书名 / 片段） |
| `bench/reports/2026-10-26-ref-retrieval-crossbook-responses.txt` | 5 条 `/search` 的 top5 明细（refId、章/块号、score、routes、摘要） |
| `bench/reports/2026-10-26-ref-retrieval-server.log` | 7801 服务日志：端口被外部 PID 占用而 listen 失败一次，及我自起服务的启动/请求日志 |

收尾：
- 我自己启动的 7801 `pnpm dev` 已在验收结束后关闭；外部进程（曾占用 7801 的 PID 276）我未触碰，其自行退出。
- 我自己启动的 `ollama serve` **保持运行**（11434 上原进程在 16:33 自行退出后，按红线命令重启；其运行日志已移出仓库，落在 `D:\tmp_ollama_run2.log`）。qwen3-embedding:4b 已常驻，后续检索可直接使用。
- 中间产物（临时 SQL / 单条响应 JSON / 预热文件 / 轮询脚本）已全部删除，`bench/reports/` 下只剩上表 7 个验收留档文件。
