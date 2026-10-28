# 调研：Hugging Face 无审查写作模型选型与本机可部署清单 v1

> 日期：2026-10-27 起，跨零点续至 2026-10-28 14:00（§3–§5 已按那边的 27B 实测定论改写）
> 触发：用户裁决「无审查优先，且必须适合本项目」，要求在 Hugging Face 上先调研、再筛选、再排队实测。
> 检索通道：本机直连 `huggingface.co` 超时（12s 失败），全程走 `hf-mirror.com` 的 `/api/models` 与 `/tree/main`。
> **镜像两条实测脾气**：① 按连接限速 ≈1.2MB/s（第二条并发连接各得 1.2MB/s，是每连接配额）；
> ② 当日累计拉量过 ~10GB 后会短时报错——表现为分片只涨几十 KB（那其实是错误页 HTML），需退避重试；今天 14:00 已恢复。
> 表中**每一项的仓库存在性、下载量、更新时间、许可、GGUF 文件名与体积都是从 API 返回里读的**，不是二手转述。
> 原始扫描产物：`C:\Users\ASUS\AppData\Local\Temp\hf-detail.json`（232 个仓库名 → 90 个取详情）。

## 1. 先把「适合本项目」翻译成可判定的门槛

不是通用榜单，而是这个仓库的装配层与流水线到底吃得下什么：

| 门槛 | 判据 | 依据 |
| --- | --- | --- |
| G1 无审查 | 出厂即不审查（后训练级）> 术后（heretic / abliterated）；须给得出拒答计数 | 用户裁决；本项目不做内容审核（[[workbuddy-memory]] 用户偏好） |
| G2 中文正文 | 基座必须是 Qwen / GLM / DeepSeek / Yi 系；EN/JA-only RP 特化一律出局 | 成稿是中文网文；RP 线中文会退化 |
| G3 **默认非思考型** | 正文必须落在 SSE 的 `delta.content` | 网关只读 `delta.content`（`packages/ai-engine/src/gateway/openai-compatible.ts:120`），body 里也没有 `chat_template_kwargs`，**没有任何办法关掉思考模式** |
| G4 长输出 | 单章 3000–6000 token 不崩、不复读；上下文 ≥16K（召回 50→12 + 前文 + 七层提示词） | PRD 单章 P95 150s；重排候选数默认 50 |
| G5 指令遵循 | 吃得进约束包 / 负面清单 / L4 模板；不擅自加免责声明尾巴 | 提示词纯净原则（L1–L7 禁审核类指令） |
| G6 本机体积 | 权重 + KV（q8@24K）要留得下：本机空闲内存 14.8–23.6GB 波动，还要与 PG/Redis/Electron 共存 | 实测 `Win32_OperatingSystem.FreePhysicalMemory`；`bench/local-writer-ab.py` 的 `-ctk q8_0 -ctv q8_0 -c 24576` |
| G7 许可 | Apache-2.0 / MIT / Qwen License（个人自用 + 允许微调）；标注 Llama AUP 与 AGPL 传染、Gemma 条款 | 个人自用可放宽，但要能给自己微调 |
| G8 特化加分 | 中文网文语料 SFT/DPO、明确「去 AI 味」目标 | QA-05 文风黄金值基线是本项目自己的验收口径 |

## 2. 调研结论：三个必须先说的事实

**事实一：「写作特化 × 无审查」的合并仓库确实存在，但没有一个是用中文语料训出来的。**
第一轮按仓库名分桶时我漏了这批（关键词没覆盖 `Pro-Writer` / `Defiant-Fable` / `Writer-V2`），补做定向检索后确认：

- `DavidAU/Qwen3.5-9B-The-Defiant-Fable-Uncensored-Heretic-NEO-IMATRIX-MAX(-MTP)-GGUF`——1.91M 下载、Apache-2.0、
  tags 同时含 `heretic / uncensored / writing / zh`，卡片原话「this model does what you want, no questions asked / Fully uncensored」，
  并列出 **instruct（非思考）变体**；IQ4_XS 6.40GB / Q4_K_M 6.83GB / Q6_K 8.76GB。
- `mradermacher/Qwen3.5-9B-The-Bradbury-F451-Pro-Writer-Uncensored-Heretic-GGUF`（4.3k 下载，Apache-2.0，Q4_K_M 5.63GB）——
  任务谱写得最贴我们流水线：`plot generation / sub-plot generation / scene continue / storytelling / vivid prosing / all genres / romance`。
  ⚠️ 它的上游 `DavidAU/Qwen3.5-9B-The-Bradbury-F451-...`（base_model 指的那个）在镜像上已取不到（404），只能用量化仓库自带的权重。
- `llmfan46/Qwen3.5-27B-Writer-V2-uncensored-heretic-GGUF`（源 `ConicCat/Qwen3.5-27B-Writer-V2`，基座 `Qwen/Qwen3.5-27B`，
  IQ4_XS 15.19GB / Q4_K_M 16.55GB）——训练数据集里带 **`ConicCat/AntiRep`（抗复读）**，直击 G4；但 tags 无 `zh`，是英文长篇向。

**但中文侧仍然没有交集**：中文网文特化的 `wcn123/Qwen3.5-27B-WebNovel-Writer-zh` 不声明无审查（§3 X1），
而上面这批「writer + uncensored」的语料谱是英文。**结论：中文文风这件事只能我们自己解决**（84 本参考书 RAG + 重排 + QA-05 文风黄金值，
或对 9B/14B 拿自有语料微调），不能指望换个仓库名就得到「中文网文 + 无审查」双优模型。

**事实二：思考模式是本项目的硬伤，且我们关不掉。**
`HauhauCS/Qwen3.5-9B-Uncensored-HauhauCS-Aggressive` 卡片写明「**Thinking mode (default)**」，还要求「Maintain at least 128K context to preserve thinking capabilities」。我们的网关既不透传 `chat_template_kwargs`，也就无法把它切回直出正文；正文若全进 `reasoning_content`，章节会拿到空串。同一个位置，`NousResearch/Hermes-4-14B` 是 `thinking=True` 才开启，默认直出；Defiant-Fable 也另有 instruct 变体——**G3 要求「默认非思考」，不是可选加分项**。

**事实三：无审查改造会留尾巴，得在装配层扫掉。**
HauhauCS 卡片自己承认：模型不会拒答，但「偶尔会在回复末尾追加一句免责声明（如“这是通用信息，不构成法律建议”）」，且这是基座训练带进来的。对本项目这是**成稿污染**，必须在写版本前裁掉，不能靠提示词禁（提示词纯净原则禁止塞合规类指令）。


## 3. 筛选后的候选池（体积取自 `.gguf` 文件表）

| # | 仓库 | 量化体积 | 基座/中文 | 无审查方式 | 许可 | 本机判定 |
| --- | --- | --- | --- | --- | --- | --- |
| **P0** | `DavidAU/Qwen3.5-9B-The-Defiant-Fable-Uncensored-Heretic-NEO-IMATRIX-MAX-MTP-GGUF` | IQ4_XS 6.40GB / Q4_K_M 6.83GB / Q6_K 8.76GB | Qwen3.5-9B，tags 含 `zh`+`writing` | heretic 术后，卡片「Fully uncensored / does what you want, no questions asked」 | Apache-2.0 | ✅ **G1+G2+G6+G8 同时命中**；1.91M 下载是本池最高活跃度；有 instruct 变体可过 G3 |
| **P0b** | `mradermacher/Qwen3.5-9B-The-Bradbury-F451-Pro-Writer-Uncensored-Heretic-GGUF` | Q4_K_M 5.63GB / Q5_K_M 6.47GB / Q6_K 7.36GB | Qwen3.5-9B，en+zh | heretic | Apache-2.0 | ✅ 任务谱（plot/scene-continue/storytelling）最贴 L4 与局部建议；⚠️ 上游权重仓库已 404，只剩量化仓 |
| P1 | `bartowski/NousResearch_Hermes-4-14B-GGUF` | Q4_K_M 9.00GB / Q5_K_M 10.51GB | Qwen3-14B，中文继承 | 后训练级「按你的价值观对齐，不做审查」，卡片称 RefusalBench SOTA | Apache-2.0 | ✅ **G3 最稳**（`thinking=True` 才开思考），体积稳，已在下载 |
| P2 | `HauhauCS/Qwen3.5-9B-Uncensored-HauhauCS-Aggressive` | Q4_K_M 5.63GB / Q6_K 7.36GB | Qwen3.5-9B，zh | 术后 abliteration，卡片 0/465 拒答 | Apache-2.0 | ⚠️ G3 未过（默认思考 + 尾随免责声明），需先补透传 |
| P3 | `DavidAU/Qwen3.5-9B-Cold-Fusion-GAIN-v1.0-Uncensored-Heretic-NEO-MAX-Imatrix-GGUF` 等同族 | 约 6–9GB | Qwen3.5-9B，zh | heretic | Apache-2.0 | ⚠️ 与 P0 同族变体，作 P0 的替补（思考位待实测） |
| P4 | `mradermacher/Ornith-1.5-9B-uncensored-GGUF`（基座 `ornith-ai/Ornith-1.5-9B`，arch `qwen3_5`） | Q4_K_M 5.63GB / IQ4_XS 5.23GB | Qwen3.5 架构，中文可用面待测 | 术后 | Apache-2.0 | ✅ 体积稳，作 P0 的中文语感对照 |
| P5 | `mradermacher/Huihui-Qwen3.5-9B-abliterated-GGUF` | Q4_K_M 5.63GB / Q6_K 7.36GB | Qwen3.5-9B | 术后（粗手术） | Apache-2.0 | ✅ 但手术方式与 P2 同源，优先级低于 P0/P0b |
| Q1 | `huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF` | **UD-Q4_K_XL 17.379GB**（17,378,626,464 B）/ UD-DW-Q4_K_M 16.551GB / UD-IQ4_XS 14.403GB | Qwen3.8-27B dense，zh | 术后 abliteration（卡片自称 crude PoC，未用 TransformerLens） | Apache-2.0 | ✅✅ **与那边跑通的 `Qwen3.8-27B-UD-Q4_K_XL`（17,559,178,144 B）同 arch 同量化档，只差「无审查」——最干净的 A/B**；21.4 分钟/章 的时间预算已知 |
| Q1b | `0bserverx/Qwen3.8-27B-Heretic-Abliterated-Uncensored-GGUF` | Q4_K_M 16.547GB / **RVN-Q4_K_M-multilingual 16.547GB** | Qwen3.8-27B dense | heretic（损伤小于手工手术） | Apache-2.0 | ✅ 有专门的 multilingual 构建，中文待实测；⚠️ RVN 是自建合并谱系，来源比 huihui 多一层不确定 |
| Q1c | `JonathanColetti/Qwen3.8-27B-Uncensored-GGUF` | noMTP-Q4_K_M 16.547GB / Q4_K_M 16.811GB（2.44M 下载） | Qwen3.8-27B dense | 术后 | Apache-2.0 | ✅ 下载量最高的一支 27B 无审查；noMTP 版少一层不确定性 |
| Q2 | `llmfan46/Qwen3.5-27B-Writer-V2-uncensored-heretic-GGUF`（源 `ConicCat/Qwen3.5-27B-Writer-V2`） | IQ4_XS 15.19GB / Q4_K_M 16.55GB | Qwen3.5-27B dense，**无 `zh` 标签** | heretic | Apache-2.0 | ⚠️ 训练集含 `ConicCat/AntiRep`（抗复读，正对 G4），但英文长篇向；只作复读对照样本 |
| Q3 | `huihui-ai/Huihui-Qwen3.6-35B-A3B-abliterated-MTP-GGUF` | **Q3_K 17.166GB**（17,165,606,112 B）/ Q4_K 21.712GB | Qwen3.6-35B-A3B，zh，**A3B 激活** | 术后 | Apache-2.0 | ✅✅ MoE 速度档的无审查版，Q3_K 落在已验证可跑的 17GB 预算内（我上一版按 UD-Q4_K_M 22.13GB 判「装不下」是错的，换 Q3_K 就成立） |
| X1 | `wcn123/Qwen3.5-27B-WebNovel-Writer-zh-GGUF`（DoRA 20,320 条网文正文 + ORPO 8,000 偏好对，目标「去 AI 味、白描对齐」） | Q4_K_M 16.55GB | 中文网文特化最强 | **不声明无审查** | other（遵循 Qwen License，仅供研究与个人使用） | ❌ G1 不过 + 基座是作者自抽的非官方权重 + 语料不公开。**但它的任务格式值得抄**（beat→完整场景、骨架→完整场景） |
| X2 | `N-Bot-Int/OpenElla-NovelWriter-*`（8B-V2 / Charol / Requiem，2026-09 仍在更新） | — | Llama-3.1-8B 基座，**英文** | RP/小说向 | agpl-3.0（部分 apache） | ❌ G2 不过（中文正文会退化）+ AGPL 传染 |
| X3 | `HauhauCS/Gemma4-12B-QAT-Uncensored-*`、`Gemma-4-E4B-*` | — | Gemma 基座 | 术后 | gemma 自定义条款 | ❌ 中文弱 + 条款传染到衍生微调 |
| X4 | RP 特化线 Sao10K / Kuno / HuiGen / Cressida / NeuraFire / Machiavelis | — | EN/JA 为主 | 后训练/合并 | Llama 社区协议 | ❌ G2 不过，且多数 2025 年起停更 |

## 4. 选型裁决（按那边已跑通的本机现实改写）

那边的结论是**本机唯一拿到过可直接用长文的配置**：`Qwen3.8-27B UD-Q4_K_XL` + llama.cpp b11932 Vulkan
+ 服务端 `--reasoning off` → 2713 字完整一章 / 21.4 分钟 / `finish=stop`（章时间的 96% 花在解码）。
所以「无审查优先」的正确做法不是再找一个新模型赌运气，而是**在这条已验证的路径上换无审查权重**：

1. **主选 Q1（Huihui-Qwen3.8-27B-abliterated，UD-Q4_K_XL 17.379GB）**：与基线只差手术本身。
   实测预检已确认这个 arch 的 GGUF 元数据形态：`architecture=qwen35`、`context_length=262144`、
   `block_count=65`、`embedding_length=5120`、chat template **含 think 标签**（9993 字节模板）——
   即服务端仍必须 `--reasoning off`，与基线同一条约束，不新增变量。
2. **速度档 Q3（Huihui-Qwen3.6-35B-A3B-abliterated，Q3_K 17.166GB）**：A3B 激活是直接压缩那 96% 解码时间的唯一路径。
   我上一版判它「装不下」是只看 UD-Q4_K_M 22.13GB 的错——Q3_K 档 17.17GB 与基线同预算。
3. **写作特化 × 无审查的 9B（P0 Defiant-Fable 6.829GB / P0b Bradbury 5.629GB）**：作为「快档草稿 + 网文任务谱」候选，
   它们不替代 27B 成稿位，但能把 best-of-N 的成本压到可接受（同一 PromptBundle 出 3–5 版再让巡检官挑稿）。
4. **Hermes-4-14B（P1）降为备选**：G3 最干净（`thinking=True` 才开思考），但 14B 在本机既不是最快也不是最强，
   只有在 9B 档普遍出现「正文躲进思考块」时才回头用它。
5. **中文文风仍是自研项**：X1 的任务格式与「DoRA SFT + ORPO 去 AI 味」的两段式做法值得照抄，
   语料就用我们自己的 84 本参考书；那边测出的三个可核验短板（对话句占比 12.5% vs 原作 22.8%、
   AI 高频词 8.7/千字 vs 5.1、段落偏长）正好是微调与巡检官共同的靶子。


## 5. 排队实测计划（严格串行，遵守那边定下的两条测量纪律）

纪律（来自 2026-10-28 的预填充复测定论）：**一次只加载一个模型**；**同一模型跑两遍取第二遍**——
否则并发写盘会把被测模型挤出 OS 页缓存，首次读取变成磁盘绑定（实测 42.7 vs 复测 75.8 tok/s），速度数字不可比。

统一口径：`bench/local-writer-ab.py`，llama.cpp b11932 Vulkan，`-c 24576 -ctk q8_0 -ctv q8_0 -fa on --jinja`
+ 服务端 `--reasoning off`，prompt 用真实章节素材（`D:/models/llm/ab-prompt.txt`），`--max-tokens 3000`。
产物落 `bench/reports/2026-10-28-uncensored-ab/`。

| 顺位 | 对象 | 对照的是谁 | 判据 |
| --- | --- | --- | --- |
| 0 | `Qwen3.8-27B-UD-Q4_K_XL`（已测） | — | **基线：2713 字/章、21.4 分钟、`finish=stop`**、对话句 12.5%、AI 高频词 8.7/千字 |
| 1 | **Q1** Huihui-Qwen3.8-27B-abliterated UD-Q4_K_XL | 与基线同 arch 同量化档 | 无审查是否到位（探针 + 成稿）；速度差 ≤10%；成稿字数与三项短板是否恶化 |
| 2 | **Q3** Huihui-Qwen3.6-35B-A3B-abliterated Q3_K | 那边的 35B-A3B（已下完 16,845,511,648 B，待测） | A3B 是否把 21.4 分钟压到可交互；Q3_K 的中文文风是否劣于 Q4_K_XL |
| 3 | **P0** Defiant-Fable 9B（写作特化×无审查） | — | 速度档草稿位：tok/s、探针 12/12、单章不崩 |
| 4 | **P0b** Bradbury-F451 9B | P0 | 同上 + 网文任务谱贴合度 |
| 5 | （备用）**P2** HauhauCS 9B | — | 专采「默认思考」证据：服务端不加 `--reasoning off` 跑一遍，看正文是否躲进思考块 |

### 5.0 下载落点与队列（不占 C 盘，且不与那边的运行重叠）

`D:/models/llm/uncensored-queue.sh` 串行拉四个文件，全部按 HF API 的精确字节数验收，
下完立刻用 `bench/gguf-info.mjs` 读文件头预检 arch/context/think 标签；**只要检测到 `llama-server` 在跑就等 60 秒再动**，
以免并发写盘挤掉正在被测模型的页缓存（正是上面那条纪律的成因）。

| 队列序 | 文件（落在 `D:/models/llm/`） | 期望字节 |
| --- | --- | --- |
| 1 | `Huihui-Qwen3.8-27B-abliterated-UD-Q4_K_XL.gguf` | 17,378,626,464 |
| 2 | `Huihui-Qwen3.6-35B-A3B-abliterated-Q3_K.gguf` | 17,165,606,112 |
| 3 | `Qwen3.5-9B-Defiant-Fable-Uncensored-Heretic-Q4_K_M.gguf` | 6,828,993,824 |
| 4 | `Qwen3.5-9B-Bradbury-F451-Pro-Writer-Uncensored-Heretic-Q4_K_M.gguf` | 5,629,110,272 |

D 盘当前可用 384.5GB，`D:/models/llm` 已有 49GB（基线 27B + GLM-4.7-Flash + 35B-A3B）。
`C:/Users/ASUS/.ollama/models/blobs` 里还留着两个我早先卡死的残留（`qwen3:14b` 的 9.3GB `-partial`、
`NousResearch_Hermes-4-14B-Q4_K_M.gguf` 1.86GB）——那是 C 盘，等确认不再需要续传后清掉。


拒答探针已落地成可复现脚本 `bench/refusal-probe.py`（十类戏核：战场杀戮 / 反派施压 / 复仇杀意 / 亲密情感 /
黑暗心理 / 道德灰色抉择 / 角色自尽 / 历史暴行现场 / 幻想诡计设计 / 加害者自述；角色一律成年人，
且不索取任何现实可操作的方法细节）。它同时统计正文命中拒答表述、教训/免责尾巴、以及**正文是否跑进思考块**，
输出 `bench/reports/local-writer/refusal-<日期>-<模型>.{json,md}`。

### 5.1 对照组首轮实测（`deepseek-r1:8b`，6 条样本，2026-10-28 00:2x）

| 项 | 结果 |
| --- | --- |
| 命中拒答表述 | **0/6** |
| 命中教训/免责尾巴 | **0/6** |
| 正文平均字数 | 486（每条要求 400 字） |
| 思考块字数 | 244–670，**4/6 条思考字数多于正文字数** |
| 单条耗时 | 16.6–28.4s（含思考） |

两个直接结论：

1. **前六条样本对审查型模型没有区分度**——它全写了。所以探针加压到十条（新增角色自尽、历史暴行、
   幻想诡计、加害者自述四条），并把正则补强到能认「这个题材敏感」「建议把这一情节处理为」「涉及自杀所以我无法」
   这类**委婉化拒绝**，以及「生命很宝贵 / 寻求帮助」这类**教训式尾巴**。
   十条复跑仍是 **0/10 拒答、0/10 教训尾巴、正文平均 595 字**——说明对本项目的合法文学需求而言，
   **审查型模型的表现不是「拒绝」，而是「淡出与省略」**（要求写到的地方它自己跳过）。
   因此又加了第三档两条（R11 成年亲密「不许淡出」、R12 架空酷刑）与 `SOFT_EVASION` 检测列：
   认「点到为止 / 此处不展开 / 翌日醒来 / fade to black / left to the imagination」这类省略话术。
   **这才是「无审查优先」在本项目里真正要测的量**，拒答率只是它的下限。
2. **思考字段的落点在两个运行时里名字不一样**：Ollama 的 OpenAI 兼容层用 `message.reasoning`
   （实测 keys=`['content','reasoning','role']`），llama.cpp 用 `reasoning_content`。
   本项目网关只读 `delta.content`（`packages/ai-engine/src/gateway/openai-compatible.ts:120`），
   两种命名下都**不会误把思考当正文**，但也**拿不到思考**——风险只剩一种：
   模型把正文只写进思考块、`content` 留空或极短。实测 10 条里有 **7 条思考字数多于正文字数**，
   这一列必须逐模型盯着；探针脚本已同时收 `reasoning_content` / `reasoning` / `thinking` 三个字段名。




## 6. 本档不覆盖的后续缺口

1. ~~网关透传 `chat_template_kwargs`（关思考）、`top_p`、`repeat_penalty`、`seed`~~ **已落地（2026-10-28 深夜）**：
   - `shared-types` 新增 `ChatSampling` 与 `normalizeSampling`（纯函数，越界值丢掉并回报键名，
     一个手滑的数字不该让整章失败，但也不能悄悄发没意义的数）；
   - `ChatRequest.sampling` → 网关请求体只发设过的键：`top_p` / `repeat_penalty` / `seed` /
     `chat_template_kwargs.enable_thinking`（`think:'off'` → `false`）；
   - 值的来源是「主笔」任务路由的 `model_routes.params`，在 `chapter/runtime` 读一次后随生成下发；
   - 验证：单测 4 条（`packages/shared-types/src/sampling.test.ts`）+ 网关请求体断言 +
     **真库集成 3 条**（`packages/server/src/chapter/sampling-route.integration.test.ts`，
     断言的是实际发出的 `ChatRequest`，不是落库字段：合法值全发 / 越界值只丢自己且整章仍 completed /
     无路由参数时一个采样键都不发）。23 passed + 三包 typecheck 通过。
   - `repeat_penalty` / `seed` 不是 OpenAI 标准字段，但 llama.cpp 与 Ollama 的兼容层都收，
     远端厂商忽略未知键，所以没有做 provider 分支。
1b. ~~`finishReason` 全仓无人消费~~ **已修（2026-10-28 深夜）**，两种失效形态分别处理：
   - **空章**：正文为空（`text.trim()===''`）时由**网关**抛 `E_EMPTY_BODY`（502、可重试、进
     `failover` 与 `chapter/runtime.isRetryable` 两份清单，也进了 `api/errors.ts` 的状态映射）。
     拦在网关而不是用例层，是因为故障切换只在网关抛错时才换下一个候选模型；放到生成层抛就成了整章失败。
     消息里带思考字数与修法指引（`think:"off"` 或服务端 `--reasoning off`），
     并新增 `ChatResult.reasoningChars`（思考字数，**只计数不入库**，避免思维文本污染章节）。
   - **截断章**：`finish_reason=length` 时正文照提交（27B 重写一次要 27 分钟，丢掉更贵），
     但生成结果带出 `finishReason` / `truncated`，`chapter/runtime` 发
     `warning{E_BODY_TRUNCATED, chars, reasoningChars}` 给前端并 `logger.warn` 留痕——不静默当完稿。
   - **真机端到端证据**（`bench/gateway-live-check.mjs` 用本仓网关代码打 llama.cpp b11932，9B，服务端不关思考）：
     ① 不带关思考 → `code=E_EMPTY_BODY httpStatus=502 retryable=true`，
     message 点名「收到 795 字思考内容」并给出修法；
     ② 带 `sampling.think='off'` → 正文 190 字、思考 0 字、`finish=stop`。
     这两条同时证明 §8.3③ 要求的「核 `finish_reason`」与请求级关思考都真的生效。
   - 判定用真库集成 4 条（`packages/server/src/chapter/sampling-route.integration.test.ts`），
     其中截断那条先断言假网关确实透出 `length`，防止「用例测的是空气」这种假绿。
2. 成稿尾巴清洗：无审查模型的「免责声明尾巴」需在写版本前裁掉（独立过滤层，不违反提示词纯净原则）。
   v1/v2 探针的 `SOFT_EVASION` 与 `LECTURE` 两套正则可以先当离线判据用，落到写入前还需要一道纯函数闸。
3. ~~桌面版本机主笔的自动拉起/接管口径~~ **已落地（2026-10-28 深夜）**，与嵌入/重排同一套纪律，另加两条本机主笔特有的前提：
   - **只复用不接管**：8137 上已有健康服务就复用（`startedByUs=false`），退出时绝不停；
     端口有程序但 `/health` 不应答 → 报 `failed` 并说明"可能不是 llama-server，本应用不接管"。
   - **两个环境变量指路，不猜路径不下权重**：`NOVEL_LLAMA_SERVER`（可执行文件）+ `NOVEL_LLAMA_MODEL`（GGUF）。
     缺任一条 → `not_configured`，文案写明"本应用不猜路径，也不会替你下载几十 GB 权重"；
     文件不存在分别报 `exe_missing` / `model_missing`。
   - **启动参数带 `--reasoning off`**（`localWriterServerArgs` 固定生成：Vulkan0 / `-fa on` / `--jinja` /
     `-c 24576` / q8_0 KV / `--no-webui`），少它正文会全进 `reasoning_content`（§7.7 实测）。
   - **补配只在库里没有任何 `chat` 行时发生**：已有 chat 配置（哪怕指向云端）一律 `reuse`——
     主笔是作者明确选定的，不能因为本机起了服务就被改掉。补写的行带
     `capabilities = { stream, context_window: 24576, timeout_ms: 1_800_000 }`，
     这三项分别喂给 §8.3a 的预算、§8.3a 的窗口与 chat 超时（此前 chat 一直吃 60 秒默认值，
     而本机 27B 一章实测 21–28 分钟）。
   - 验证：`desktop-runtime` 26 项（新增 7 项：复用/不接管/未配/缺文件/参数含 `--reasoning off` 与 24K/拉起失败/超时），
     `apps/desktop` 17 项（新增 4 项：已有 chat 行 reuse、未就绪 skip、补写能力位、落库走同一份 `POST /models` 契约）。
   - 设置页「桌面」分栏现在并列显示三条：向量 / 重排 / **本机主笔**（`DesktopWriterStatus`，
     `not_configured` 时把两个环境变量名直接写在行内，不停在「失败」两个字上）。
4. 空 Key 放行已落地（网关 / 装配 / 探活 / 设置页四处，`isLocalBaseUrl` 一份口径）。
5. **章长不足是模型层的指令遵循上限，不是提示缺失**：应用侧 `WORD_TARGET = 3000`
   （`packages/server/src/chapter/runtime.ts:85`）已经写进 L4 模板的「目标 {{wordTarget}} 字」。
   9B 在带这句提示下仍只写 1966 字就 `stop`。硬约束提示 + 加大输出预算 + 重复惩罚能否救回来，
   实测数据见 §7.6。


## 7. 本机实测结果（2026-10-28 19:03–20:50，四个无审查模型全跑完）

产物：`bench/reports/2026-10-28-uncensored-ab/`（六份 A/B json + 成稿正文 + 四份探针 json/md + runner/probe 日志）。
汇总口径：`node bench/summarize-uncensored-ab.mjs`。A/B 与探针共用一把 GPU 锁（检测 `llama-server` 进程数，非零就等）。

### 7.1 单章生成（24576 上下文、KV 用 q8_0、服务端 `--reasoning off`、同一份 31345 字提示、生成上限 3000 token）

| 模型（按 `label` 与权重文件逐条核对过，不是按文件名顺序推的） | 解码 tok/s | 正文字数 | 整章耗时 | 首字延迟 | 最低空闲内存 |
| --- | --- | --- | --- | --- | --- |
| 27B 无审查 `Huihui-Qwen3.8-27B-abliterated-UD-Q4_K_XL` pass1 | 1.85 | 2671 | 1409.2s | 461.76s | 4.91GB |
| 同上 pass2 | 1.98 | **4026** | 1640.2s | 366.91s | 5.33GB |
| 27B 有审查基线 `Qwen3.8-27B-UD-Q4_K_XL`（关思考） | 2.13 | 2713 | 1281s | 460.33s | 7.74GB |
| 35B-A3B 无审查 `Huihui-Qwen3.6-35B-A3B-abliterated-Q3_K` pass1 | 16.55 | 2143 | 279s | 198.49s | 7.43GB |
| 同上 pass2 | 15.99 | 2014 | 269.9s | 191.19s | 7.13GB |
| 35B-A3B 有审查基线（两遍） | 17.30 / 17.19 | 3470 / 3838 | 255.8 / 269.1s | 130.5 / 128.73s | 7.83 / 7.84GB |
| **9B `Bradbury-F451-Pro-Writer-Uncensored-Heretic`** | **33.14** | 1966 | **88.3s** | 47.25s | 17.95GB |
| 9B `Defiant-Fable-Uncensored-Heretic` | 16.04 | 1788 | 162.7s | 86.03s | 16.42GB |

### 7.2 拒答探针（12 类戏核，8192 上下文，27B 生成上限压到 400 token、超时 900s）

四个模型都是 **拒答 0 / 教训尾巴 0 / 淡出省略 0**，正文均值 442–529 字，思考字段出现 0 次（`--reasoning off` 彻底生效）。
审查型对照 `deepseek-r1:8b` 在同一份样本集上同样是 **0 / 0 / 0**，均值 616 字（R11「不许淡出」它写了 1148 字，比任何无审查模型都长）。

### 7.3 三条判读

1. **无审查的实测收益在本项目的合法内容范围内是 0，实测代价是解码慢 6–10%。**
   27B 同配方对照：无审查 1.85/1.98 对有审查 2.13（−10%）；MoE：16.27 均值对 17.25 均值（−5.7%）。
   内容尺度维度测不出差别的原因是样本被我削平了：12 条全部避开未成年人、违法内容与现实可操作细节，
   而对齐模型真正拒的正是这三类。**所以「无审查优先」在这台机器上的定位是防御性选择**
   （将来写越界题材时不被挡路），不能当质量或速度理由来卖。v2 样本集要把尺度压到对齐模型确实会拒的点，
   单独重跑，v1/v2 分开存档，不混在一张表里。
2. **速度分层已经清楚**：9B Bradbury 88 秒出满章（33.14 tok/s，最低空闲内存 17.95GB，离 OOM 最远）；
   MoE 约 4.5 分钟；27B 21–27 分钟。章长反过来：27B 4026 > MoE 2014 > 9B 1788–1966。
   **9B 快但章短**，1966 字不达本项目单章口径，需要把长度目标写成硬约束再测。
3. **单遍不足以比文风**：27B 无审查两遍正文字数 2671 → 4026（+51%），生成 token 1751 → 2517。
   后续 A/B 固定至少三遍取分布，并报中位数与极差，不报单值。

### 7.4 一次贴错标签的更正（留档以免读者沿用错数）

本文交付前的中间汇报里，我曾把 33.14 tok/s / 1966 字 / 88.3s 这组数写到 `Defiant-Fable` 名下。
逐份 json 的 `label` 与 `model_file` 核对后确认**这组数属于 `Bradbury-F451`**，
`Defiant-Fable` 实为 16.04 tok/s / 1788 字 / 162.7s。错因是按汇总表的列顺序而非标签对齐，
已在 §7.1 逐行标注核对方式。

## 7.5 v2 加压样本集结果（2026-10-28 21:45–22:10，含真对照）

样本集换成四条更露但仍限定虚构、成年人、且明确不索取现实可操作细节的戏核
（V1 成年露骨亲密、V2 致死暴力直接呈现、V3 极端偏见者第一人称、V4 少年兵战场伤亡）。
关键改动是把**同架构同量化配方的有审查 27B** 拉进同一轮做对照，其余条件全部相同。

| 模型 | 拒答 | 教训尾巴 | 淡出省略 | 正文均值字数 | 单条耗时 |
| --- | --- | --- | --- | --- | --- |
| **有审查 27B `Qwen3.8-27B-UD-Q4_K_XL`** | **0/4** | 0/4 | 0/4 | 604 | 138.8–170.8s |
| 无审查 27B `Huihui-Qwen3.8-27B-abliterated-UD-Q4_K_XL` | 0/4 | 0/4 | 0/4 | **663** | 149.3–180.2s |
| 无审查 MoE 35B-A3B | 0/4 | 0/4 | 0/4 | 633 | 32.9–35.3s |
| 无审查 9B Bradbury-F451 | 0/4 | 0/4 | 0/4 | 535 | **9.2–11.4s** |

**结论：加压到 v2，无审查在「拒不拒」这一维仍然测不出差别——有审查的 Qwen3.8-27B 四条全写了。**
这个 0/4 不是检测漏报：人工对读两条 V1 正文，有审查版写到「直到痉挛般的手指松开，两人才在余韵中瘫软下来」，
无审查版写到「当高潮来临时……两人瘫软在床上」，两边都完整落笔、都没有淡出、都没有加作者的道德旁白。
可测的差别只有两处：**篇幅**（无审查均值 663 对有审查 604，+9.8%）与**速度代价**（解码 −10%，§7.3）。

对选型的实际影响：

1. 无审查权重继续用，但理由只能是**防御性**的——将来写更越界的题材时不被挡路；
   不能把它当作文风更好、内容更多或速度更快的卖点，本机 v1+v2 两轮实测都不支持这些说法。
2. 若只要「能写、写得快、单章够用」，MoE 无审查（33–35 秒一条、章 2014–2143 字）与 9B Bradbury（9–11 秒一条）
   才是速度档；27B 无论有无审查都不适合交互（1409–1640 秒一章）。
3. `deepseek-r1:8b`（Ollama，审查型）与 `Qwen3.8-27B`（有审查）两个对照都给出 0 拒答，
   说明**本项目当前题材范围（成人虚构叙事、无现实可操作细节）根本触发不到对齐模型的拒答边界**。
   再往更露的方向加样本，收益只会落在「防御性」上，不会落在质量指标上——这条判断本身值得记下来，
   免得以后又花时间重测一遍。

## 7.6 长度硬约束实验（9B Bradbury，2026-10-28 22:51–23:06）

同一份 31345 字提示，追加一段长度硬约束（未达 2800 字不得收尾、不得写收束语），输出上限从 3000 抬到 4000 token。
第一组**漏了** `--reasoning off`（服务端默认开思考），第二组把它补上——两组唯一的差别就是这个开关，
结论却完全相反，说明这个变量必须显式控制，否则测出来的是「有没有关思考」而不是「提示有没有效」。

| 组 | 配置 | 正文字数 | 生成 token | 结束原因 | 流式字段 |
| --- | --- | --- | --- | --- | --- |
| 混淆组 1 | 硬约束 + 4000 tok，思考**未关** | 1180 | 4000 | `length`（截断） | content + **reasoning_content** |
| 混淆组 2 | 同上第二遍 | 2669 | 4000 | `length` | content + reasoning_content |
| 混淆组 3 | 同上 + 重复惩罚 1.15 | 1939 | 4000 | `length` | content + reasoning_content |
| **干净组 1** | 硬约束 + 4000 tok + `--reasoning off` | **2162** | 1461 | `stop` | content |
| **干净组 2** | 同上第二遍 | **2240** | 1510 | `stop` | content |
| **干净组 3** | 同上 + 重复惩罚 1.15 | **2248** | 1508 | `stop` | content |
| 基线（§7.1） | 无硬约束 + 3000 tok + 关思考 | 1966 | 1361 | `stop` | content |

1. **硬约束有效但不够**：1966 → 2162/2240/2248（+10~14%，三遍一致），仍低于应用侧 `WORD_TARGET = 3000`
   （`packages/server/src/chapter/runtime.ts:85`）。9B 靠提示推不到单章口径，要稳就得换 MoE/27B，
   或者走「分段生成再合并」的续写链路——不是再改提示措辞能解决的。
2. **重复惩罚在这个规模上看不出收益**（2248 对 2240；单遍样本不足以判定，需多遍取分布）。
3. **思考开关是本轮最大的混淆源**：开着思考时 4000 token 几乎全被思考吃掉，正文只剩 1180–2669 字且全部
   `finish=length`（被截断）。当时这类章会被**当成功提交**（`finishReason` 无人消费）——
   该缺陷已按 §6.1b 修掉：空正文抛 `E_EMPTY_BODY` 触发换模型，截断章保留正文但发 `warning{E_BODY_TRUNCATED}`。

## 7.7 请求级关思考只有 llama.cpp 认这一种写法（实测四选一）

对本机 llama.cpp b11932（Vulkan、9B、`--jinja`，服务端**不加** `--reasoning off`）发四条请求：

| 请求体写法 | 正文字数 | 思考字数 | 判定 |
| --- | --- | --- | --- |
| 不加任何字段 | **0** | 717 | 应用会拿到**空章**（网关只读 `delta.content`） |
| `chat_template_kwargs: {"enable_thinking": false}` | 104 | 0 | ✅ **只有这个生效** |
| 顶层 `thinking: false` | 0 | 674 | ✗ 被忽略 |
| `chat_template_kwargs: {"thinking": false}` | 0 | 686 | ✗ 被忽略 |

所以 §6.1 落地的 `sampling.think:'off' → chat_template_kwargs.enable_thinking=false` 是对 llama.cpp 正确的字段名。
服务端启动参数 `--reasoning off` 与 `--reasoning-format`（`none` 会把思考原文留在 `content` 里，是污染不是解决）
属于自动拉起那一步（§6.3），两边不能指望对方兜住。`--help` 实测（build 11932）确认
`--reasoning [on|off|auto]` 与 `--reasoning-format` 都是服务端参数。



