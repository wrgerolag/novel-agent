# 调研报告：AI 文风检测技术与融合方案

| 项目 | 内容 |
|---|---|
| 调研目的 | 调研公开 AI 文本检测项目（含腾讯朱雀），判断哪些能力可借鉴，用于「写作 skill 优化、自动化测试、自动审查」三处 |
| 调研范围 | 零样本统计检测、监督分类器、风格计量、水印/溯源、LLM-as-judge、多类边界检测；中文基准与创作场景 |
| 日期 | 2026-10-22 |
| 证据分级 | A=同行评议/ACL/Nature；B=arXiv 预印本/官方技术报告/官方文档；C=独立评估/开源基准；D=第三方经验文章（仅作线索） |
| 结论状态 | 建议立项 P0；**不做「AI 署名判定」，做「AI 文风风险分 + 证据 + 闭环」** |

> 落地状态（2026-10-22）：本方案已并入 **PRD v1.4 FR-23**、**架构 v1.6 ADR-23**、**任务分解 v1.7 S3-AI-01~03**、**QA-02 §9** 与 PRD 附录 H.7；需求真源以 PRD / 架构 / 任务分解为准。

## 0. 一页结论

**外部检测器已经能很好地识别「未经修改的整段 AI 文本」，但无法可靠回答「这段文字是不是 AI 写的」，更不适合作为验收或处罚依据。我们真正需要、也真正能做好的是另一件事：判断一段中文小说文本在节奏、用词、结构、叙事上是否呈现「模型常见模式」，并给出可执行的修改证据。**

五条关键判断：

1. **路线选择：以可解释的风格特征 + 人类基线校准为主，神经分类器/零样本/LLM 评审为辅。** 纯困惑度、爆发度单指标很弱；单一监督分类器跨模型、跨领域衰减严重；把多种弱信号做校准集成，比追求一个「最强检测器」更稳。
2. **分数语义：输出「AI 文风风险分（0–100）+ 分档 + 置信度 + 证据」，不输出「AI 生成概率」。** 分档阈值锚定在**我们自己的人类文本**上（例如人类文本前 5%/2%/0.5% 对应 45/55/80），而不是模型自报概率。
3. **评测口径：只用 AUC、TPR@FPR=1%/5%、ECE、人工一致率，不用 accuracy。** RAID 证明检测器在低误报率与改写攻击下会大幅失效；OpenAI 旧分类器 26% TPR / 9% FPR 后下线，是反面教材。
4. **最大盲区是「混合文本」：AI 初稿人工改、人工初稿 AI 润色、风格模仿。** Beemo 发现专家编辑能规避检测；C-HAT-Bench 发现协作文本上检测器 AUROC 平均下降 12%，最大下降 44.4%；Epoch AI 独立测试发现风格模仿可让漏报升到约 13%（科学写作约 26%）。这恰好是我们的真实工作流，必须单独建标签与测试集。
5. **三处落地：写作 skill 用「证据 → 定向修订 → 盲评 A/B」闭环；自动化测试用固定语料 + 回归门禁（先 observe）；自动审查用非阻断的段落级 findings + 忽略回流。** 绝不让检测器直接决定章节是否通过。

**建议的 P0（5–8 人日）**：纯 TypeScript 特征提取（复用现有 `computeStyleMetrics`，新增 `Intl.Segmenter` 词级特征与套话/结构特征）→ 300–500 段人类 + 300–500 段 AI 的自建语料 → 人类基线分档 + 离线评测报告。P0 不引入 Python、不引入大模型、不改数据库。

## 1. 问题定义：三个目标对应三种不同问题

### 1.1 目标拆解

| 目标 | 真正要回答的问题 | 合适的技术 | 不应该做的 |
|---|---|---|---|
| 辅助优化写作 skill | 「这段文字哪里像模型？改成什么样会更好？改完真的更好吗？」 | 可解释特征 + 证据定位 + 定向修订 + 真人盲评 A/B | 用一个 AI 概率驱动提示词自动优化 |
| 开发期自动化测试 | 「换模型/换提示词/换版本后，文风是变好还是变坏？」 | 固定语料 + 回归指标 + 对抗测试 + 置信区间 | 把绝对 AI 分数当质量门禁 |
| 融入自动审查 | 「哪些段落值得作者看一眼？依据是什么？」 | 段落级风险分 + 引用证据 + 建议 + 忽略回流 | 自动拒稿、自动判定作者作弊 |

三个目标共享同一个底层能力，但**消费方式不同**：skill 优化消费「特征归因」，测试消费「稳定指标」，审查消费「段落证据」。如果只做一个全局 AI 概率，三者都做不好。

### 1.2 三个必须分开的概念

| 概念 | 问题 | 可靠性 | 对我们的价值 |
|---|---|---|---|
| 署名检测（authorship detection） | 这段文本由人还是模型生成？ | 低，尤其对编辑/混合/风格模仿文本 | 低：我们自己知道生成来源，不需要猜 |
| 文风风险（style risk） | 这段文本在哪些维度上呈现模型常见模式？ | 中高，可校准、可解释 | **高：直接用于质量改进与审查** |
| 溯源/水印（provenance） | 这段文本是否来自某个可控生成过程？ | 可控生成下很高；第三方 API 不可用 | 中：导出/对外发布时可做，内部非必需 |

**关键洞察**：我们是一个自己调用模型写作的系统，`generations`、`prompt_versions_json`、`constraint_bundle_hash` 已经记录了来源。再训练一个分类器去「猜来源」是重复劳动；真正缺的是「文风质量仪表」和「混合文本质量评估」。

### 1.3 与既有评审口径的关系

`docs/调研-评审标准与指标口径-v1.md` 已明确：

- AI 检测器不可靠，不用于验收；
- 真人感只能用盲评（n≥100、点估计 ≥60%、Wilson 下限 ≥50%、重测 κ≥0.6）。

本报告不推翻这个结论，而是补充一个定位：

- **验收/质量结论**仍然只由真人盲评与人工抽查决定；
- **AI 文风风险分**只作为过程指标、诊断工具、回归信号；
- 任何对外表述都不使用「AI 生成率」这种容易被误解为 authorship 的措辞。

## 2. 公开项目与技术路线

### 2.1 路线 A：统计零样本检测（training-free）

**原理**：用参考语言模型计算文本的似然/困惑度/曲率，假设「模型生成的文本对模型来说更可预测」。

| 方法 | 核心信号 | 代表实现 | 优点 | 缺点 |
|---|---|---|---|---|
| 困惑度 / Log-Likelihood | 参考模型下的平均负对数似然 | GPTZero 早期、GLTR、LRR | 简单、无需训练 | 对正式写作、短文本、非母语文本误判高；依赖参考模型 |
| 爆发度（Burstiness） | 句长/困惑度的波动 | GPTZero 早期 | 直观、可解释 | 单指标很弱；人类正式写作也可能均匀 |
| DetectGPT | 扰动前后对数似然的曲率 | `eric-mitchell/detect-gpt` | 零样本、模型无关 | 需多次扰动，计算昂贵 |
| Fast-DetectGPT | 条件概率曲率，用采样替代扰动 | `baoguangsheng/fast-detect-gpt` | 相对 DetectGPT 约 +75%，快约 340 倍 | 仍需白盒/对数概率；跨模型衰减 |
| Binoculars | 观察者模型困惑度 / 交叉困惑度比值 | `ahans30/Binoculars` | 在 0.01% FPR 下对 ChatGPT 等 >90% 检出；跨模型较强 | 需两个本地模型；记忆化文本（如《宪法》）可能被误判；阈值需校准 |
| DetectLLM / DNA-GPT 等 | Log-Rank、NPR、片段补全一致性 | 多个开源实现 | 提供不同视角 | 同样受分布漂移与改写影响 |

**结论**：这类方法适合做「原始 AI 文本」的快速筛查，不适合作为我们日常质量指标的主信号。若 P2 引入，优先考虑 Binoculars 的「比值」思想（用两个相关模型做归一化），而不是裸困惑度。

### 2.2 路线 B：监督分类器

**原理**：在人类文本与多个模型的生成文本上微调 Transformer（RoBERTa/DeBERTa 等），或训练多任务分类头。

代表项目：

- **OpenAI Detector**（`openai-community/roberta-base-openai-detector`）：GPT-2 时代 RoBERTa 分类器；2023 年因准确率低下线。
- **GPTZero**：从困惑度+爆发度起步，后转为深度学习分层多任务架构；宣称 99% 准确率/1% FPR；2026 年 GPTZero 4o 宣称在学生写作语料上 10,402 篇仅 1 篇误报，重点处理混合/改写文本（厂商自测）。
- **Pangram 4**：MoE 骨干 + 多任务头（segment 15 分类、mixed 二分类、humanizer 检测、token 级溯源）；厂商报告 AUROC 0.9916、FPR 0.0041%、FNR 0.3396%（520k 生成样本、26 个模型）；宣称对 humanizer 文本 97.67% 检出（厂商自测）。
- **RADAR**：对抗训练的分类器，对某些攻击更稳。
- **Desklib DeBERTa**：304M 参数 DeBERTa-v3-large，被多个开源项目作为逐句检测器。
- **Hello-SimpleAI / chatgpt-detector-roberta**：中英文 RoBERTa 检测器，配套 HC3 语料。
- **C-ReD 微调模型**：中文多生成器、多领域基准；微调后在未见模型与外部中文数据上有明显提升。

**共同优点**：在训练分布内准确率高、推理快、可做段落/句子级输出。

**共同缺点**：

1. 跨模型、跨领域、跨解码策略衰减严重（RAID 的核心发现）；
2. 训练数据里的模型版本会过时；
3. 对人工编辑、混合文本、风格模仿不敏感（Beemo、C-HAT-Bench）；
4. 黑盒、难以解释，误报时无法给出可执行修改建议；
5. 需要持续标注与再训练，维护成本高。

### 2.3 路线 C：风格计量与可解释集成

**原理**：抽取句长、词频、功能词分布、标点、词汇多样性、套话密度等风格特征，用统计距离或浅层分类器判别。

代表：

- **Burrows' Delta**：用 100 个高频功能词的 z-score 距离衡量作者风格相似度；Nature 2025 的创作写作研究发现，人类短篇形成更宽、更异质的聚类，LLM 文本则按模型紧密聚类，GPT-4 比 GPT-3.5 更内部一致。
- **Ghostbuster**：n-gram、困惑度、LLM 提示特征 + 逻辑回归；对 ChatGPT 有效，但对 LLaMA 等泛化差。
- **SlopTotal**：23 个引擎（DeBERTa/RoBERTa、Binoculars、Fast-DetectGPT、GLTR、困惑度、结构/套话启发式）→ 非负权重逻辑回归集成 → 人类文本锚定分档；SlopBench 上 AUC 0.942，人类文本「Likely AI」1.7%（55+）、3.9%（45+）；明确承认中文暂不可靠、humanizer 约一半能抓到。
- **本项目现有 `computeStyleMetrics`**：句长、句长 CV、对话占比、4-gram 重复率、负面清单命中；代码注释已明确「这是文风护栏，不是 AI 内容检测器（burstiness 单指标实测很弱）」。

**优点**：

- 可解释、可定位到具体证据；
- 小数据可用、CPU 可跑、无外部依赖；
- 对模型版本变化比监督分类器更稳；
- 直接对应「怎么改」：句长、过渡词、段尾总结、对话标签等。

**缺点**：

- 单特征弱（SlopTotal 的词汇丰富度 AUC 0.583、burstiness 0.582、情感/对冲 0.522）；
- 受题材、作者、时代影响大；
- 可被有意规避；
- 需要人类基线校准，不能拍脑袋定阈值。

**结论**：这是我们 P0 的主路线。不是因为它「最准」，而是因为它**最可解释、最可维护、最能把分数变成修改动作**。

### 2.4 路线 D：水印与溯源

**原理**：在生成采样时嵌入统计信号（green-red list、SynthID-Text 的 tournament sampling），检测时无需原模型即可验证；或在文件层加 C2PA/内容凭证。

- **SynthID-Text**（Nature 2024）：只修改采样过程，检测高效、无需原模型；在近 2000 万条 Gemini 回复的线上实验中未发现质量下降。
- **Kirchenbauer 等** green-red 水印：对 token 采样加偏置，检测需要密钥。
- **C2PA**：文件级来源元数据，适合图片/音视频，文本较弱。

**对我们的适用性**：

- 我们调用第三方模型 API，通常拿不到 logits，**无法嵌入采样水印**；
- 内部生成内容已有 `generations` 元数据，**不需要水印来证明来源**；
- 导出/对外发布时，可考虑附加「生成信息清单」或 C2PA 风格元数据，但这不是质量检测；
- 水印对改写、翻译、重排的鲁棒性有限，不能替代文风评估。

**结论**：不作为 P0/P1 重点；在「导出与发布」场景做可选 provenance，而不是把水印当成检测器。

### 2.5 路线 E：LLM-as-judge 与多类边界检测

**原理**：让 LLM 按 rubric 判断文本来源/文风，或做多类分类（human / AI / humanized AI / AI-polished human / mixed）。

代表：

- **SemEval-2024 Task 8**：二分类、来源多分类、人机切换点检测；参赛规模 126/59/70/30；**所有子任务的最佳系统都使用了 LLM**。
- **C-ReD 的 LLM 检测实验**：LLM 零样本判断普遍失败（甚至判断自己生成的文本也失败），但给出领域上下文或风格描述后明显提升。
- **LLM-DetectAIve**：四类（人类、机器生成、机器生成后人类化、人类写作后机器润色）。
- **Beemo**：人类 / 10 个 LLM / 专家编辑的 AI 文本，共 6.5k，另有 13.1k 机器生成与 LLM 编辑文本；33 种检测器配置；专家编辑能规避检测，LLM 编辑文本不太会被判为人类。
- **C-HAT-Bench**：5,000 篇人类源文本、>240,000 个变体、6 个模型、3 种协作模式、21 个检测器；协作模式上 AUROC 平均下降 12%，最大下降 44.4%。

**优点**：灵活、能理解语义和上下文、能给出自然语言解释；适合做「修订建议」而不是最终分数。

**缺点**：零样本校准差、提示词敏感、成本/延迟高、可能与生成模型同族导致自偏好；不适合做可复现的回归指标。

**结论**：P2 可选，作为「解释与建议层」，不作为分数主信号；使用时必须换模型家族，并记录 prompt 版本与成本。

### 2.6 中文与创作场景专项

#### 腾讯朱雀（闭源商业服务）

**官方可确认的事实**（腾讯云文档）：

- 文本 AI 生成识别，单次检查上限 2,000 字，建议 350–2,000 字；批量最多 20 项；
- 输出 AI 生成概率与 Block / Review / Pass 三档；
- 支持中英文文本与图像检测；提供 API。

**第三方经验文章的说法**（只能当线索，不能当官方实现）：

- 七维度：困惑度、句长/结构变化、语义连贯性、修辞丰富度、术语规范性、情感基调、整体风格匹配；
- 「语义指纹」、12 维特征、按领域动态阈值、段落级定位、每日更新训练数据；
- 宣称 95%+ 准确率。

这些说法没有官方技术文档或论文支撑，且文章常夹带「降 AI 率」工具推广，**不能作为实现依据**。可以借用它的产品形态：段落级高亮、概率分档、Review 工作流、持续数据更新；不能借用其未公开的算法或「AI 率」话术。

#### 中文公开语料/基准

| 资源 | 规模/内容 | 局限 | 对我们的用途 |
|---|---|---|---|
| HC3 | 数万组人类-ChatGPT 对比回答，中英文，开放域/金融/医疗/法律/心理 | 单一 QA 格式，仅 ChatGPT | 特征 sanity check，不做训练主集 |
| CHEAT | 35,304 篇 ChatGPT 生成摘要，含 Generation/Polish/Mix | 学术摘要，非小说 | 验证「Polish/Mix 更难检」 |
| C-ReD | 128,610 篇（12,997 人类 + 115,613 AI），5 领域、9 个 LLM（含 DeepSeek-V3/R1、Qwen、豆包） | 新闻/QA/影评/作文/学术，不是网文 | 中文跨模型泛化的外部参照 |
| C-HAT-Bench | 5,000 人类源文本 + 24 万变体，6 模型，3 种协作模式 | 非长篇网文 | 混合文本测试设计参考 |
| Beemo | 6.5k 人类/10 LLM/专家编辑 + 13.1k 机器/LLM 编辑 | 英文为主 | 多类标签设计参考 |
| Nature 2025 风格计量 | 人类与 GPT-3.5/GPT-4/Llama 70b 短篇 | 英文、短篇、语料级 | 证明风格聚类可行，但不能做个体裁决 |

**关键空白**：公开中文基准没有覆盖「长篇网文/连载小说」的文体惯例、人物腔调、章节节奏与长程一致性。网文本身高度程式化（升级、打脸、 cliffhanger、章末钩子），人类文本也可能「很像 AI」。因此**必须自建以本项目题材与作者声音为中心的语料**，不能直接拿 C-ReD/HC3 的阈值。

### 2.7 项目清单与可借鉴度

| 项目 | 类型 | 核心方法 | 优点 | 主要局限 | 可借鉴 |
|---|---|---|---|---|---|
| [DetectGPT](https://github.com/eric-mitchell/detect-gpt) | 开源/论文 | 扰动 + 对数似然曲率 | 零样本、可解释 | 计算贵、跨模型弱 | 曲率思想（P2 可选） |
| [Fast-DetectGPT](https://github.com/baoguangsheng/fast-detect-gpt) | 开源/论文 | 条件概率曲率 + 采样 | 快 340×、相对 +75% | 需对数概率、分布漂移 | P2 可选 |
| [Binoculars](https://github.com/ahans30/Binoculars) | 开源/论文 | 观察者/表演者困惑度比值 | 低 FPR 强、跨模型较好 | 需两个本地模型、记忆文本误判 | 比值归一化思想 |
| [Ghostbuster](https://github.com/vivek3141/ghostbuster) | 开源/论文 | n-gram + 困惑度 + LLM 特征 + LR | 可解释、轻量 | 对 LLaMA 等泛化差 | 特征拼接 + 浅层分类器 |
| [RADAR](https://github.com/TrustSafeAI/RADAR-Vicuna-7B) | 开源/论文 | 对抗训练分类器 | 对部分攻击更稳 | 训练分布依赖 | 对抗训练测试思路 |
| [OpenAI Detector](https://huggingface.co/openai-community/roberta-base-openai-detector) | 开源模型 | RoBERTa 二分类 | 简单、快 | 旧模型、已下线 | 反面教材 |
| [Hello-SimpleAI](https://github.com/hello-simpleai/chatgpt-comparison-detection) | 开源 | RoBERTa/困惑度 + HC3 | 中英文、语料开放 | 旧模型、QA 域 | 中文基线/语料 |
| [C-ReD](https://github.com/HeraldofLight/C-ReD) | 开源基准 | 中文多模型多领域 | 规模大、含国产模型 | 非小说、预印本 | 语料设计/跨模型测试 |
| [RAID](https://github.com/liamdugan/raid) | 开源基准 | 600 万+ 生成、11 攻击 | 鲁棒性评测标准 | 英文、非小说 | 固定 FPR + 攻击矩阵 |
| [Beemo](https://github.com/Toloka/beemo) | 开源基准 | 人/LLM/专家编辑多类 | 贴近真实编辑流程 | 英文为主 | 多类标签 |
| [LLM-DetectAIve](https://github.com/mbzuai-nlp/LLM-DetectAIve) | 开源系统 | 四类细粒度检测 | 覆盖 humanized/polished | 仍需领域校准 | 四类标签 |
| [SlopTotal](https://github.com/pablocaeg/sloptotal) | 开源工程 | 23 引擎 + 校准集成 | 可解释、CPU、人类锚定分档 | 中文不可靠、启发式弱 | **工程架构重点参考** |
| [ai-detect](https://github.com/houtini-ai/ai-detect) | 开源工程 | DeBERTa 逐句检测 | 本地、逐句 | 单模型、英文为主 | 逐句 UX |
| [GPTZero](https://gptzero.me) | 商业 | 分层多任务深度学习 | 产品成熟、混合文本 | 闭源、厂商自测 | 产品形态/混合文本 |
| [Pangram](https://www.pangram.com) | 商业 | MoE + 多任务/segment | 低 FPR、humanizer | 闭源、厂商自测 | 分段/多任务架构 |
| [朱雀](https://matrix.tencent.com/ai-detect/) | 商业 | 未公开 | 中文、产品化、API | 闭源、字数限制、概率语义 | 段落级 UX/分档 |
| [SynthID-Text](https://www.nature.com/articles/s41586-024-08025-4) | 论文/生产 | 采样水印 | 可控生成下可靠 | 第三方 API 不可用 | 导出溯源（可选） |

## 3. 技术原理拆解

### 3.1 统计信号为什么有效、又为什么不够

**困惑度**：参考模型对文本的平均「意外程度」。模型生成的文本通常更符合模型自己的分布，困惑度更低。问题是：正式写作、翻译腔、非母语写作、模板化公文也可能低困惑度；而创意写作中的故意破格、方言、诗歌又可能高困惑度。**低困惑度 ≠ AI**。

**爆发度**：句长/困惑度的波动。人类写作常长短交错，模型倾向均匀。但「均匀」也可能是成熟的商业类型文风；单指标 AUC 在 SlopTotal 只有 0.582。

**曲率**：DetectGPT 假设机器文本位于模型对数似然函数的局部最大值附近，扰动后似然下降更快；Fast-DetectGPT 用条件概率曲率替代扰动。它比裸困惑度更稳，但仍依赖参考模型与文本分布。

**Binoculars 比值**：用观察者模型计算文本困惑度，再用表演者模型的预测计算交叉困惑度，取比值。比值把「这段文本本身难不难」归一化掉，所以在低 FPR 下表现突出；但它需要两个本地模型，且对训练语料中反复出现的文本（如《宪法》）会误判。

**对我们的含义**：这些信号可以作为 P2 的辅助证据，但不能成为 P0 的主分数。P0 先用确定性风格特征，原因是可解释、可落地、无需模型。

### 3.2 监督分类器：强在分布内，弱在分布外

监督分类器的有效性来自三点：

1. **数据覆盖**：训练集包含多个模型、多个领域、多种解码策略；
2. **合成镜像**：把人类文本用 LLM 重写成同主题的 AI 文本（Pangram 的 synthetic mirroring），迫使模型学「怎么写」而不是「写什么」；
3. **难负样本**：主动挖掘被误判为 AI 的人类文本，加入训练（hard negative mining）。

Pangram 4 的架构还提供了两个可借鉴点：

- **分段 + 多任务**：512 token 窗口、segment 15 分类、mixed 二分类、humanizer 检测、token 级溯源；
- **后处理**：token 级与 segment 级信号联合解码，按字符比例输出 human / AI-assisted / AI-generated，而不是只给文档一个标签。

但 RAID 的结论同样明确：在固定 5% FPR 下，换生成模型、加 repetition penalty、做同义词替换/改写，检测器会大幅掉点；有些检测器在低 FPR 下几乎不可用。**监督分类器的强是「在它见过的世界里强」，不是「在任何文本上强」。**

### 3.3 风格计量：最适合「可执行的修改」

Burrows' Delta 用高频功能词的分布距离衡量作者风格。Nature 2025 的研究发现：

- 人类短篇的聚类更宽、更异质；
- LLM 文本按模型紧密聚类；
- GPT-4 比 GPT-3.5 更内部一致；
- 但作者明确警告：**语料级可区分，不等于可以拿单个文本做学术诚信裁决**。

这正好支撑我们的用法：不判断「是不是 AI」，而是判断「这段文字离我们的人类基线有多远、主要在哪些维度上偏离」。偏离可能是模型造成，也可能是题材、情绪、视角造成；所以必须给证据，而不是给判决。

### 3.4 水印：只在可控生成时成立

SynthID-Text 的关键限制是「modifies only the sampling procedure」：它要求生成方控制采样。我们通过第三方 API 写作，通常没有 logits，也没有采样控制，因此无法给模型输出打水印。内部溯源可以靠 `generations` 元数据；对外发布可以附加生成信息清单，但不能把「无水印」当成「人类写作」。

### 3.5 朱雀：能确认什么、不能确认什么

| 层面 | 可确认 | 不可确认 |
|---|---|---|
| 产品 | 中英文文本/图像检测、API、2,000 字上限、350–2,000 字建议、Block/Review/Pass + 概率 | 具体模型、训练数据、特征维度、阈值 |
| 算法 | 官方未公开；第三方文章称七维/十二维/语义指纹 | 这些说法没有官方或论文依据，不能作为实现规格 |
| 准确率 | 第三方文章称 95%+ | 无公开测试集、无 FPR/TPR 口径、无独立复现 |
| 可借鉴 | 段落级定位、概率分档、Review 工作流、持续更新 | 不能借鉴其闭源模型或「AI 率」话术 |

**合理推测**（明确标注为推测）：朱雀大概率是「中文语料上训练的监督模型 + 多维度语义/统计特征 + 领域阈值 + 持续数据更新」的组合。它对我们最有价值的不是算法，而是产品化方式：**把检测结果变成段落级、可复核的证据**。

## 4. 公开证据与指标口径

### 4.1 关键数据

| 来源 | 测试设置 | 关键结果 | 对我们的含义 |
|---|---|---|---|
| OpenAI 2023 | 英文挑战集 | 26% TPR @ 9% FPR；2023-07-20 下线；<1,000 字符不可靠；非英文更差；OOD 校准差 | 二分类「AI 概率」不能作为真值 |
| RAID 2024 (ACL) | 600 万+ 生成、11 模型、8 领域、11 攻击、4 解码、12 检测器 | 固定 5% FPR；repetition penalty 最多掉 38 分；同义词替换让 Binoculars 掉 36.1%；低 FPR 下多数检测器失效；作者反对惩罚性使用 | 必须固定低 FPR + 攻击矩阵；不能只看 accuracy |
| Binoculars 2024 | 零样本、Falcon 双模型 | 多领域 >90% 检出 @ 0.01% FPR；创意写作也在内 | 比值思想值得借鉴（P2） |
| Fast-DetectGPT 2024 | 零样本曲率 | 相对 DetectGPT +75%，快 340× | 若做零样本，优先它 |
| C-ReD 2026 | 中文 128,610 篇、5 领域、9 LLM | DeepSeek-R1 最难检；LLM 零样本判断失败；给上下文/风格描述后提升；微调可改善 OOD | 中文推理模型与小说需自建数据；LLM judge 不能裸用 |
| C-HAT-Bench 2026 | 5,000 人类源 + 24 万协作变体、21 检测器 | 协作模式 AUROC -12%，最大 -44.4%；跨协作模式不可迁移 | 混合文本必须单独测试 |
| Beemo 2025 (NAACL) | 6.5k 人/10 LLM/专家编辑 + 13.1k 机器/LLM 编辑；33 配置 | 专家编辑能规避检测；LLM 编辑文本不太会被判为人类 | 「AI 初稿 + 人工改」是最大盲区 |
| Pangram 4 2026（厂商） | 520k 输出、26 模型 | AUROC 0.9916、FPR 0.0041%、FNR 0.3396%；humanizer 97.67% 检出 | 监督 SOTA 可以很强，但这是厂商自测 |
| Epoch AI 2026-07（独立，二手转述） | 495 篇纯人类文章；锁定 2026-06 版本；风格模仿攻击 | 风格模仿下漏报约 13%，科学写作约 26%；495 篇人类文章未见 Pangram 误报 | 人类文本低误报可以做到，但「模仿风格」能绕过；不能当署名证明 |
| GPTZero 4o 2026（厂商） | 学生写作语料 | 10,402 篇 1 篇误报；主打 mixed/modified；对标 1% FPR | 商业产品在低 FPR 上进步明显，但仍需独立验证 |
| SlopTotal 2026（开源） | SlopBench：1,626 人类 + 1,626 AI、15 文体、14 模型 | 集成 AUC 0.942；人类「Likely AI」1.7%（55+）、3.9%（45+）；历史文学 0/87；非母语 15%；humanizer 约一半；中文暂不可靠；RAID 头部模型在当代模型上 AUC 掉到 0.75 | 校准集成 + 人类锚定分档可行；中文必须自建；启发式单独很弱 |
| Nature 2025 风格计量 | 人类与 GPT-3.5/GPT-4/Llama 70b 短篇 | 人类聚类宽、LLM 按模型紧密聚类；语料级可区分，不可个体裁决 | 风格特征可作为主信号，但必须给证据/边界 |

### 4.2 为什么不能看 accuracy

1. **类别比例会骗人**：人类/AI 各 50% 的平衡集上 95% accuracy，放到「99% 人类」的真实场景，误报会被放大。
2. **低 FPR 才是关键**：我们的审查场景里，误伤人类文本的代价高；RAID 显示很多检测器在 FPR<1% 时几乎不可用。
3. **文档级与段落级不同**：整章聚合会稀释段落级问题；朱雀/Pangram 都做段落级，就是因为文档级太粗。
4. **厂商自测 ≠ 独立评估**：Pangram 4 的 0.0041% FPR 与 Epoch 的 13%/26% 漏报并不矛盾，前者是自建分布，后者是风格模仿/独立样本。
5. **混合文本没有「正确标签」**：AI 初稿 + 人工改 30%，到底算人还是 AI？必须用多类标签和比例，而不是二分类。

### 4.3 能力边界（必须写进产品文案）

- 能做好：**原始 AI 文本筛查、同一作品内的相对比较、文风漂移监测、段落级修改提示、回归测试**。
- 做不好：** authorship 证明、跨模型/跨领域的绝对判定、短文本（<350 中文字）、强改写/翻译/风格模仿、对正式/非母语/翻译腔文本的低误报**。
- 不做：**自动拒稿、对外指控、学术诚信裁决、把分数当质量验收**。

## 5. 可借鉴与不借鉴

### 5.1 值得借鉴的 9 项能力

| # | 能力 | 来源 | 怎么用 |
|---|---|---|---|
| 1 | 人类文本锚定分档 | SlopTotal | 用我们自己的 300–500 段人类文本定 45/55/80 分位，不用模型自报概率 |
| 2 | 段落级证据 | 朱雀、Pangram | 每章拆段，输出风险最高段 + 引用 + 特征 |
| 3 | 可解释特征 | Ghostbuster、Burrows' Delta | 句长/节奏/功能词/套话/结构，直接映射修改建议 |
| 4 | 非负权重校准集成 | SlopTotal | 多信号逻辑回归，权重可审计，弱信号只在独立时加分 |
| 5 | 多类/边界标签 | Beemo、LLM-DetectAIve、C-HAT | human / AI / humanized / AI-polished / mixed，单独测试 |
| 6 | 合成镜像与难负样本 | Pangram | 同主题 AI 改写人类文本；主动收集被误判的人类文本 |
| 7 | 对抗/红队测试 | RAID、Pangram | 改写、同义词、humanizer、翻译回译、混合插入 |
| 8 | 反馈/主动学习 | SlopTotal、朱雀 | 用户忽略/确认 → 校准集 → 重新拟合 |
| 9 | 置信度与短文本抑制 | SlopTotal、OpenAI | <350 字降置信度，35–65 分标「不确定」 |

### 5.2 不应照搬的 6 个做法

1. **把「AI 生成概率」当事实**：概率不是作者使用了多少 AI 的比例；Pangram 自己也解释过「96% AI」不是 96% 内容由 AI 写。
2. **用 accuracy 做验收**：必须固定 FPR，报告 TPR/CI。
3. **用单一监督分类器打天下**：跨模型/跨领域会崩；必须有规则与人类基线兜底。
4. **只用困惑度/爆发度**：单指标 AUC 接近抛硬币；对正式写作误伤大。
5. **把外部 API 当生产依赖**：隐私、字数限制、成本、服务变更、不可复现；只做小样本 sanity check。
6. **让生成器直接优化检测分数**：会走向「反检测」而不是「写好」，导致同质化、腔调扁平；必须以盲评为目标。

### 5.3 三个目标的映射

| 目标 | 使用哪个输出 | 成功标准 | 禁止 |
|---|---|---|---|
| 写作 skill 优化 | 特征画像 + 证据 + 修订前后差值 | 盲评真人感提升、修改率下降、风格漂移受控 | 只看分数下降就上线 prompt |
| 自动化测试 | AUC/TPR@FPR/ECE + 分片回归 | 新模型/prompt 不显著退化；人类误报预算不超标 | 用绝对分数卡门禁 |
| 自动审查 | 段落 band + 证据 + 建议 | 作者能快速定位并决定是否修订；误报可忽略 | 自动拒稿/指控 |

## 6. 建议方案：AI 文风风险分 v1

### 6.1 产品语义

**名称**：AI 文风风险（AI Style Risk），不叫「AI 检测率」。

**输出**：

```json
{
  "version": "ai-style-v1",
  "score": 62.4,
  "band": "high",
  "confidence": "medium",
  "calibration": {
    "humanBaseline": "author-baseline-v1",
    "method": "percentile-band-v1",
    "corpusHash": "sha256:9f2c4d"
  },
  "profile": {
    "rhythm": 0.71,
    "lexicon": 0.58,
    "structure": 0.66,
    "narrative": 0.49,
    "fingerprint": 0.55,
    "voiceDrift": 0.63
  },
  "evidence": [
    {
      "kind": "sentence_uniformity",
      "span": [120, 386],
      "quote": "……",
      "observed": "连续 7 句句长 14–18 字",
      "baseline": "作者人类文本 P50=0.57",
      "suggestion": "拆出 1–2 个短句，避免连续同长句"
    }
  ],
  "warnings": ["text_length_short", "genre_ood"]
}
```

**分档**（示例，需用自建人类语料拟合）：

| 分数 | 档位 | 含义 | 产品动作 |
|---|---|---|---|
| 0–44 | low | 与作者人类基线接近 | 不提示 |
| 45–54 | watch | 人类文本前 5%–2% 区间 | 统计页观察，不打断 |
| 55–79 | high | 人类文本前 2%–0.5% 区间 | 审查面板提示 + 证据 |
| 80–100 | very_high | 人类文本前 0.5% 以外 | 建议定向修订，仍不阻断 |

**置信度**：

- 文本 <350 中文字 → low，分数向中性收缩；
- 分数在 35–65 → medium，避免「差一分就变脸」；
- 作品没有人类基线 / 题材 OOD → low，并显示 warning；
- 只有长度足够、基线匹配、分数远离边界时才给 high。

### 6.2 分层架构（F0–F4）

| 层 | 内容 | 阶段 | 依赖 | 作用 |
|---|---|---|---|---|
| F0 | 确定性风格特征 + 人类基线分档 | P0 | 纯 TS | 主分数、证据、可解释 |
| F1 | 浅层逻辑回归（非负权重） | P1 | 自建标注 | 学习特征组合，仍可解释 |
| F2 | 中文 Transformer 分类器（ONNX） | P2 可选 | 训练数据/模型 | 提升分布内精度 |
| F3 | 零样本困惑度/曲率/比值 | P2 可选 | 本地小模型/日志概率 | 独立信号 |
| F4 | LLM judge（rubric/证据/建议） | P2 可选 | 不同模型家族 | 解释与修订建议，不做主分数 |

**集成原则**：

- F0 是必选底座；F1 只有在交叉验证显著优于 F0 时才启用；
- F2/F3/F4 是可选增强，失败只降级，不影响主流程；
- 所有层输出统一到 `AiStyleReport`，保留 `version` 与 `calibration`；
- 权重非负，便于解释「为什么加分」；弱信号只有提供独立信息时才获得权重（参考 SlopTotal：23 个引擎里只有 8 个在英文上获得权重）。

### 6.3 特征体系（中文小说）

现有 `computeStyleMetrics` 已有 7 个指标，建议在其上扩展为 6 个画像维度。**不引入 zhparser、不引入 Python**；词级特征用 Node 内置 `Intl.Segmenter('zh', { granularity: 'word' })`，其余用字符 n-gram 与正则。

| 维度 | 特征示例 | 为什么与 AI 文风相关 | 现有基础 |
|---|---|---|---|
| 节奏 rhythm | 句长均值/CV/熵、连续同长句数、段落长度 CV、对话占比、段落长短交替 | 模型倾向均匀；人类长短交错 | 已有句长/CV/对话占比 |
| 用词 lexicon | TTR/MTLD、hapax 比例、功能词分布、抽象情绪词密度、感官动词比例、成语/套话密度 | 模型偏爱高频平滑词、抽象情绪、现成比喻 | 已有 4-gram 重复/负面清单 |
| 结构 structure | 过渡词密度（然而/因此/此外/与此同时/就在这时）、段尾总结句比例、三段式排比、首句主语重复 | 模型爱「承上启下」、总结升华、整齐排比 | 负面清单部分覆盖 |
| 叙事 narrative | 解释性旁白比例、潜台词说破、对话标签多样性、完整句对话比例、视角一致性 | 模型爱把潜台词说透、对话过于完整 | 需新增 |
| 指纹 fingerprint | 模型高频 n-gram、标点习惯（破折号/省略号/感叹号）、特定句式（不是…而是…/既…又…） | 模型/版本留下的统计痕迹 | 4-gram 可扩展 |
| 声音偏离 voiceDrift | 与作者人类基线的 z-score/百分位距离（句长、对话、TTR、标点、节奏） | 换模型/漂移时最敏感；比绝对 AI 分更贴近「像不像你」 | 需新增 |

**注意**：

- 不把「成语多」「句子短」「对话多」直接等同于 AI；网文本身就有这些特征。所有特征都要**相对作者基线**，而不是绝对阈值。
- 负面清单（L5）是提示词资产，不是检测词典。检测词典应单独维护、版本化，并且只收「在 AI 语料高频、在人类语料低频」的短语；不要为了检测把 L5 无限扩长。
- 句长 CV 已经在现有黄金测试中固定口径（总体标准差/均值，按 CJK 字数），扩展特征必须保持同口径，避免统计页与检测页两套数。

### 6.4 评分与校准

**P0：百分位分档**

1. 对每个人类基线文本计算特征向量；
2. 对每个特征取作者人类语料的经验分布，得到当前文本的百分位；
3. 按维度聚合（加权平均或取最大偏离），得到 0–100 风险分；
4. 用人类语料的分位数锚定 45/55/80：45=前 5%，55=前 2%，80=前 0.5%；
5. 输出 top-k 贡献特征作为证据。

优点：无需标签、可解释、稳定；缺点：权重需要人工设定，可能漏掉特征交互。

**P1：逻辑回归**

- 输入：标准化后的特征（相对人类基线的 z-score 或百分位）；
- 模型：L2 正则逻辑回归，非负权重（或允许负权重但强制解释）；
- 训练：按作品分组交叉验证（GroupKFold by work），避免同作品段落泄漏；
- 校准：Platt scaling 或等渗回归；用人类语料固定分档；
- 输出：概率 → 风险分；保留特征贡献（权重 × 标准化值）；
- 门槛：交叉验证 AUC 比 P0 提升 ≥0.03 才启用；否则保留 P0，避免为复杂而复杂。

**禁止**：

- 用测试集调阈值；
- 用同一作品的人类文本同时做训练和测试；
- 用生成模型自己当 judge（自偏好）；
- 把 `score` 解释为「AI 生成概率」。

### 6.5 语料与标注

#### 人类文本（negative / baseline）

优先顺序：

1. 作者自己在 AI 辅助之前写的章节（最匹配声音）；
2. 作者授权/自存的其它人类稿件；
3. 公版中文小说（民国/古代）——只做鲁棒性压力测试，不做主基线（时代/文体差异大）；
4. 参考书——**只能作为风格模仿来源，不能同时做人类基线/测试集**，否则泄漏。

#### AI 文本（positive）

覆盖矩阵：

- 每个已配置模型/路由（主笔、备用、不同厂商）；
- 每个提示词版本（L1–L7）、仿写强度（轻/中/重）；
- 温度（0.3/0.7/0.9）、是否注入 L3 样本；
- 降级模式（记忆官/巡检官关闭）；
- 章节类型（对话、动作、氛围、转场、章末钩子）；
- 对抗变体（改写、同义词替换、翻译回译、humanizer、错字/大小写扰动）。

#### 混合文本（boundary）

- AI 初稿 → 人工编辑（模拟真实流程；至少 100 段）；
- 人工初稿 → AI 润色（至少 100 段）；
- AI 段落插入人类章节 / 人类段落插入 AI 章节；
- 风格模仿：给模型 2–5 段作者样本，要求模仿（这是 Epoch 证明的最强规避方式）。

#### 标签

| 标签 | 来源 | 用途 |
|---|---|---|
| provenance | 生成记录/作者确认 | 训练主标签 |
| AI-likeness 1–5 | 作者盲评（随机打乱、去来源） | 校准分档、计算 κ |
| multi-class | human / AI / AI-humanized / AI-polished / mixed | 边界测试 |
| slice | 模型、prompt 版本、题材、长度、对话占比 | 分片评测 |

#### 规模与切分

- P0：人类 300–500 段、AI 300–500 段、混合 100–200 段；每段 200–600 中文字；
- P1：每类 ≥1,000 段，才能稳定报告分子组指标；
- 盲评校准：至少 200 条配对标注（参考既有 κ 口径），目标 κ≥0.6；
- 切分：**按作品/书切分**，不是按段落随机；留出一个模型、一个题材做 OOD；时间上「早期章节训练、后期章节测试」；
- 去重：MinHash/SimHash 近似去重；检查训练/测试无重复文本；剥离标题、元数据、prompt 回显；
- 版本：`corpus-v1` manifest 记录来源、哈希、模型版本、prompt 版本、生成日期；原始文本若含版权内容放 `data/`（gitignore），仓库只提交 manifest 与派生特征。

### 6.6 评测协议

#### 主指标

| 指标 | 口径 | P0 目标（建议） |
|---|---|---|
| AUC | 人类 vs AI 段落排序 | ≥0.75（低于 0.70 不做审查集成） |
| TPR@FPR=5% | 固定人类误报 5% | ≥0.50 |
| TPR@FPR=1% | 固定人类误报 1% | ≥0.30（观察） |
| 人类高分段比例 | 作者人类文本落入 high/very_high 的比例 | high ≤5%（基线约 2%，5% 为验收上限），very_high ≤1% |
| ECE | 10 箱校准误差 | ≤0.10 |
| 人工一致率 | 检测 band vs 作者 1–5 分（二值化） | κ≥0.5（P1） |
| 稳定性 | 改写前后分数排名相关 | Spearman ≥0.7（观察） |

#### 分片

- 模型（主笔/备用/不同厂商）；
- prompt 版本、仿写强度；
- 题材/章节类型；
- 长度（350–800 / 800–2,000 / 2,000+ 字）；
- 对话占比（低/中/高）；
- 人类 vs AI vs mixed vs humanized；
- 作者（如果有多部作品）。

#### 统计规则（与 `packages/eval/src/stats.ts` 对齐）

- 比例指标：Wilson 95% CI；
- 连续指标/差值：bootstrap 2,000 次，seed=42；
- 同一批样本的 A/B：McNemar 精确检验；
- 样本不足（n<100）→ 结论只能写 `observe`；
- 多重比较：预先声明主指标，分片结果标 exploratory。

#### 门禁

- **P0：只生成报告，不进 CI 门禁**；
- **P1：回归门禁**（不是绝对质量门禁）：
  - 新 prompt/模型不得让作者人类文本 high 比例上升 >2pp；
  - 不得让 TPR@FPR=5% 下降 >5pp（bootstrap CI 支持）；
  - 不得让 ECE 恶化 >0.05；
  - 违反 → 报告 fail，要求人工复核，不自动回滚。
- **永远不设**「AI 分数低于 X 才能发布」这类门禁。

#### 对抗测试

固定测试集 + 变换脚本：

- LLM 改写（同义/句式重组）；
- 同义词替换、homoglyph/错字、标点扰动；
- 翻译回译（中→英→中）；
- humanizer 工具/提示词；
- 段落重排、截断；
- 风格模仿（给 2–5 段作者样本）；
- 混合插入（AI 段落插入人类章节，反之）。

报告「分数变化分布 + 排名相关 + 漏报率」，不要求每次都不掉点；目标是把退化曲线纳入置信度与产品提示。

### 6.7 与写作 skill 的闭环

**不要**把检测器当成新的「提示词裁判」。P1 起的闭环：

```
生成章节
  → F0 计算风险分/画像/证据（纯 TS，毫秒级）
  → 写入 style_reports（P1 接入生成链路；P0 仅离线计算）
  → 若 high/very_high 且有具体证据：
       L6 定向修订（只改语言，不改剧情）
       → plot-invariant-v1 校验
       → 生成 pending 版本 + 行级 diff
       → 作者确认/拒绝
       → style_revisions 记录 before/after
  → 记录生成模型/prompt 版本/分数
  → 与人工修改率、盲评结果关联
```

**对 L1–L7 的具体反哺**：

| 层 | 反哺方式 | 注意 |
|---|---|---|
| L1 系统提示 | 只加「避免机械节奏/抽象情绪/段尾总结」等少量硬规则 | 不要把检测词典倒进 L1，避免提示词膨胀 |
| L2 风格档案 | 用作者人类基线生成目标区间（句长 CV、对话占比、TTR、标点密度） | 区间而非单点；允许题材/情绪例外 |
| L3 样本注入 | 选「像作者且分数不异常」的样本；不要选「分数最低」的样本 | 防止样本把腔调拉向检测器偏好 |
| L4 任务模板 | 在修订模板中加入「证据驱动」的具体指令 | 不写空泛的「去 AI 味」 |
| L5 负面清单 | 只把「AI 高频、人类低频、且不误伤作者」的短语加入；保持 10–15 条 | 需要 A/B 验证；不要无限扩表 |
| L6 检测修订 | 用 top 证据触发定向修订；改后复算；剧情不变式 | 只改语言；diff 可拒绝 |
| L7 评测版本 | AI 风格分作为二级指标；主指标仍是盲评与修改率 | 不让代理指标替代真人感 |

**防同质化**：

- 不以「分数最低」为目标，而以「盲评通过率最高 + 风格多样性不下降」为目标；
- 监控作者声音指标（句长分布、对话占比、用词偏好）随章节的漂移；
- 每季度做一次「盲评 + 分数」双轴对比；若分数下降但盲评不变，说明在优化代理指标，应停止。

### 6.8 自动化测试接入

#### 测试分层

| 层级 | 内容 | 运行时机 | 是否阻断 |
|---|---|---|---|
| 单元 | 分词/切句/特征/词典/分档/短文本收缩/JSON schema | 每次 PR | 是 |
| 黄金 | 固定文本 → 固定特征/分数（独立实现对照，参考 `fixtures/style`） | 每次 PR | 是 |
| 语料评测 | AUC/TPR@FPR/ECE/分片报告 | 每晚/手动 | 否（P0）；P1 仅回归门禁 |
| 对抗 | 改写/humanizer/混合/风格模仿 | 每周/版本前 | 否，生成报告 |
| 回归 | prompt/模型 A/B | 版本前 | 条件阻断（见 6.6） |

#### 命令建议

```bash
pnpm style:check --file=fixtures/style/golden-01.txt   # 单文本诊断
pnpm eval:style --corpus=bench/style/corpus-v1          # 全量评测 + 报告
pnpm test -- packages/ai-engine/src/style packages/eval # 单元/黄金
```

报告输出：

- `bench/reports/YYYY-MM-DD-ai-style-v1.md`：汇总表 + 分片表 + 失败样例；
- `bench/reports/YYYY-MM-DD-ai-style-v1.json`：机器可读，含每个样本的分数/标签/特征；
- 不提交原始版权文本，只提交报告与 manifest。

#### 测试数据纪律

- 固定 seed、固定版本；
- 训练/测试按作品切分；
- 每次新增样本只追加，不修改旧 id；改口径升 `v2`；
- 新增模型/prompt 必须重新生成 AI 侧语料，否则报告标注「语料过期」。

### 6.9 自动审查接入

#### 定位

不是「AI 检测报告」，而是「文风审查建议」：

- 段落级；
- 只提示，不阻断；
- 有引用、有指标、有建议；
- 作者可忽略，忽略原因回流校准。

#### 审查输出

| 字段 | 说明 |
|---|---|
| `kind` | `sentence_uniformity` / `cliche_density` / `abstract_emotion` / `summary_ending` / `transition_density` / `dialogue_flatness` / `voice_drift` / `model_fingerprint` |
| `severity` | `hint` / `warn`（默认 hint；warn 也不阻断） |
| `span` | 段落/句子在正文中的位置 |
| `quote` | 原文摘录（≤300 字） |
| `metric` | 观测值、基线、百分位 |
| `suggestion` | 具体可执行建议（拆句/删总结/换动作/增加感官/调整对话标签） |
| `confidence` | 低/中/高 |
| `status` | open / ignored / resolved |
| `feedback` | 作者确认为 TP/FP/unsure |

#### 审查流程

1. 章节生成完成 → 后台异步计算（不阻塞 SSE done 帧）；
2. `style_reports` 写入 `aiStyle`；
3. 如果 high/very_high，生成 `style_findings`（P2）；
4. 章节审查页显示「文风风险」卡片：band、雷达、top 3 证据、建议；
5. 作者可「忽略」并选择原因（题材需要/角色声音/误报/稍后处理）；
6. 作者可「生成修订」→ 复用 `POST /chapters/:id/style-revisions`；
7. 修订前后分数、diff、剧情不变式结果一起展示；
8. 反馈进入校准集（P2），每月重拟合一次。

#### 铁律

- 检测/LLM judge 失败 → `skipped`/降级，**绝不让章节 failed**（与记忆官/巡检官一致）；
- 不自动覆盖正文；修订稿是 pending，必须作者确认；
- 不在 UI 使用「AI 生成率」「AI 抄袭」等词；
- 不对外发送用户正文到第三方检测 API（默认本地）。

### 6.10 数据模型与接口

#### P0：复用 `style_reports`（不改表）

现有 `style_reports` 已有 `chapter_id`、`version_id`、`metrics_json`、`hits_json`、`detector_version`，足够存离线结果（P0 不接生成链路）：

```json
{
  "metrics": {
    "charCount": 3210,
    "sentenceCv": 0.57,
    "dialogueRatio": 0.31,
    "gram4Repeat": 0.0042,
    "negativeHits": 6
  },
  "hits": [{ "phrase": "空气仿佛凝固", "count": 1 }],
  "aiStyle": {
    "version": "ai-style-v1",
    "score": 62.4,
    "band": "high",
    "confidence": "medium",
    "profile": {
      "rhythm": 0.68,
      "lexicon": 0.52,
      "structure": 0.71,
      "narrative": 0.44,
      "fingerprint": 0.49,
      "voiceDrift": 0.61
    },
    "evidence": [{ "kind": "sentence_uniformity", "span": [412, 688] }],
    "calibration": {
      "humanBaseline": "author-baseline-v1",
      "method": "percentile-band-v1",
      "corpusHash": "sha256:9f2c"
    }
  }
}
```

- `detector_version = 'ai-style-v1'`；
- 统计页现有「套话密度」查询继续读 `negativeHits/charCount`，新增键不破坏；
- P1 需要新增 `ChapterStore` 的写入方法（当前只有测试里手工 INSERT，生成链路尚未写 `style_reports`）。

#### P2：新增 `style_findings`（迁移 0016，不改 0001）

不建议复用 `consistency_issues`：它的 `dimension` CHECK 只有 char/timeline/foreshadow/outline，`detector` 也只有 rule/llm/fullbook_llm；把文风塞进去会污染一致性语义，且需要改已有 CHECK。新增表更干净：

```sql
CREATE TABLE IF NOT EXISTS style_findings (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_id          uuid NOT NULL REFERENCES works (id) ON DELETE CASCADE,
  chapter_id       uuid NOT NULL REFERENCES chapters (id) ON DELETE CASCADE,
  version_id       uuid REFERENCES chapter_versions (id) ON DELETE CASCADE,
  kind             text NOT NULL,
  severity         text NOT NULL DEFAULT 'hint' CHECK (severity IN ('hint', 'warn')),
  span_start       integer,
  span_end         integer,
  quote            text,
  evidence_json    jsonb,
  metric_json      jsonb,
  score            numeric,
  band             text,
  confidence       text,
  detector_version text NOT NULL,
  issue_key        text NOT NULL,
  status           text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'ignored', 'resolved')),
  ignore_reason    text,
  feedback_label   text CHECK (feedback_label IN ('tp', 'fp', 'unsure')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (work_id, detector_version, issue_key)
);
```

索引：`(work_id, status)`、`(chapter_id, status)`、`(detector_version, created_at DESC)`。

`issue_key` 取 `sha256(chapter_id|version_id|detector_version|kind|span_start|span_end)` 前 32 位；重算同一版本不会重复插入（与 `consistency_issues.issue_key` 的做法一致）。

#### API 草案

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/chapters/:id/ai-style-check` | 计算并持久化（幂等：同 version 同文本不重复插入） |
| GET | `/chapters/:id/ai-style` | 最新报告 |
| GET | `/works/:id/ai-style-trend` | 按章/按模型/prompt 版本的趋势 |
| GET | `/works/:id/style-findings?status=open` | 审查列表（P2） |
| POST | `/style-findings/:id/ignore` | 忽略 + 原因（P2） |
| POST | `/style-findings/:id/resolve` | 标记已处理（P2） |
| POST | `/chapters/:id/style-revisions` | 复用现有修订接口（S2-AI-04） |

## 7. 分阶段落地

### P0：可解释特征 + 人类基线 + 离线报告（5–8 人日）

| 工作 | 产出 | 验收 |
|---|---|---|
| 扩展 `ai-engine/src/style` | `ai-style/features.ts`、`lexicon.ts`、`band.ts` | 单元测试 + 黄金值；现有 `computeStyleMetrics` 不变 |
| 建语料 | 人类 300–500 段、AI 300–500 段、混合 100–200 段 + manifest | 按作品切分、无重复、标签可追溯 |
| 校准 | 人类基线分位表 + 45/55/80 分档 | 作者人类文本 high ≤5%（基线约 2%）、very_high ≤1% |
| 离线评测 | `pnpm eval:style` → Markdown/JSON | AUC、TPR@FPR、ECE、分片；不接 CI 门禁 |
| 文档 | 本报告 + 使用说明 | 组内可复现 |

**P0 不做什么**：不新增迁移/表、不加 UI、不接生成链路、不引模型、不做 LLM judge。

### P1：接入生成与审查（8–12 人日）

| 工作 | 产出 | 验收 |
|---|---|---|
| 逻辑回归 | 校准模型 JSON + 交叉验证 | AUC 比 P0 提升 ≥0.03 才启用 |
| 持久化 | 生成后写 `style_reports.aiStyle` | 幂等、失败不影响章节 |
| 审查面板 | 只读卡片 + 证据 + 建议 | 作者可用；默认不阻断 |
| Skill A/B | 与 `prompt_ab_tests`、盲评、修改率关联 | 能回答「哪个 prompt 更不像 AI 且更好看」 |
| 回归测试 | `pnpm eval:style` 进 CI（observe → 条件门禁） | 人类误报预算 + AUC 稳定性 |
| 对抗集 | 改写/humanizer/混合/风格模仿 | 报告退化曲线 |

### P2：反馈闭环与可选增强（10–15 人日）

| 工作 | 产出 | 验收 |
|---|---|---|
| `style_findings` | 迁移 0016 + API + 忽略/反馈 | 误报可回流；校准可更新 |
| 可选神经分类器 | ONNX 中文模型（本地 CPU） | 只在显著提升时启用；不阻塞桌面打包 |
| 可选零样本 | 本地小模型/日志概率 | 作为独立信号，权重可关 |
| LLM judge | 不同模型家族 + rubric | 只做解释/建议；成本可控 |
| 分题材校准 | 题材/视角/长度分片 | 网文/文学/对话体不互相误伤 |
| 导出 provenance | 生成信息清单/元数据 | 不做强水印承诺 |

### 止损线

- P0 AUC <0.70，或作者人类文本 high 比例 >5% → **不进入审查集成**，只保留实验仪表盘；
- 逻辑回归相对 P0 AUC 提升 <0.03 → 保留 P0 规则，不引入模型复杂度；
- 人工一致率 κ<0.4 → 先修特征/评分细则，不上 UI；
- 任何阶段出现「分数下降但盲评不变」→ 停止用分数驱动 prompt 优化，回到盲评。

## 8. 风险与边界

| 风险 | 表现 | 应对 |
|---|---|---|
| 误伤人类文本 | 正式、翻译腔、非母语、成熟类型文被高分 | 人类基线分档；置信度；短文本收缩；人工忽略；定期误报审计 |
| 题材/作者偏差 | 网文程式化被当成 AI；作者个人风格被当成异常 | 题材/作者分片校准；voiceDrift 与 AI 分分开 |
| 对抗漂移 | humanizer、改写、翻译、风格模仿绕过 | 对抗测试；不承诺绝对检测；置信度；人工复核 |
| 模型版本漂移 | 新模型分布变化，旧语料失效 | 语料季度更新；版本化 manifest；OOD 留出模型 |
| 数据泄漏 | 参考书同时做模仿源与测试集；同作品段落跨集 | 按作品/书切分；去重；manifest 审计 |
| 同质化 | 为降分而写，腔调变平、角色差异消失 | 不以最低分为目标；盲评为主；风格多样性监控 |
| 隐私/版权 | 正文上传第三方检测；语料含版权文本 | 默认本地；不接外部 API；原始语料 gitignore，只提交 manifest |
| 成本/延迟 | 神经/LLM judge 拖慢生成 | P0 纯 TS；P2 异步/可选；失败降级 |
| 语义误导 | 「AI 率 96%」被理解为 96% 由 AI 写 | 产品文案禁用「AI 率」；只显示风险分档与证据 |
| 指标滥用 | 用分数做绩效/处罚 | 明确内部创作辅助定位；不做署名裁决 |

## 9. 来源

### A. 同行评议/会议

1. Dugan et al. RAID: A Shared Benchmark for Robust Evaluation of Machine-Generated Text Detectors. ACL 2024. https://aclanthology.org/2024.acl-long.674.pdf
2. Wang et al. SemEval-2024 Task 8: Multidomain, Multimodel and Multilingual Machine-Generated Text Detection. ACL 2024. https://aclanthology.org/2024.semeval-1.279/
3. Artemova et al. Beemo: Benchmark of Expert-edited Machine-generated Outputs. NAACL 2025. https://aclanthology.org/2025.naacl-long.357.pdf
4. O'Sullivan. Stylometric comparisons of human versus AI-generated creative writing. Humanities and Social Sciences Communications, 2025. https://www.nature.com/articles/s41599-025-05986-3
5. Dathathri et al. Scalable watermarking for identifying large language model outputs (SynthID-Text). Nature, 2024. https://www.nature.com/articles/s41586-024-08025-4

### B. 预印本/官方技术报告/官方文档

6. Mitchell et al. DetectGPT: Zero-Shot Machine-Generated Text Detection using Probability Curvature. arXiv:2301.11305. https://arxiv.org/abs/2301.11305
7. Bao et al. Fast-DetectGPT: Efficient Zero-Shot Detection of Machine-Generated Text via Conditional Probability Curvature. ICLR 2024. https://arxiv.org/abs/2310.05130
8. Hans et al. Spotting LLMs With Binoculars: Zero-Shot Detection of Machine-Generated Text. arXiv:2401.12070. https://arxiv.org/abs/2401.12070
9. C-ReD: A Comprehensive Chinese Benchmark for AI-Generated Text Detection Derived from Real-World Prompts. arXiv:2604.11796. https://arxiv.org/html/2604.11796v1
10. C-HAT-Bench: Benchmarking Chinese AI-Text Detection Beyond Fully Generated Text. arXiv:2609.32770. https://arxiv.org/abs/2609.32770
11. LLM-DetectAIve. arXiv:2408.04284. https://arxiv.org/abs/2408.04284
12. CHEAT: A Large-scale Dataset for Detecting ChatGPT-writtEn AbsTracts. arXiv:2304.12008. https://arxiv.org/abs/2304.12008
13. HC3: Human ChatGPT Comparison Corpus. arXiv:2301.07597. https://arxiv.org/abs/2301.07597
14. GPTZero Technical Report. arXiv:2602.13042. https://arxiv.org/abs/2602.13042
15. Pangram 4 Technical Report. arXiv:2607.27183. https://arxiv.org/html/2607.27183v1
16. OpenAI. New AI classifier for indicating AI-written text. 2023-01-31. https://openai.com/index/new-ai-classifier-for-indicating-ai-written-text/
17. 腾讯云. 文本 AI 生成识别服务. https://cloud.tencent.com/document/product/1124/118694
18. 腾讯朱雀 AI 检测. https://matrix.tencent.com/ai-detect/

### C. 独立评估/开源基准

19. Epoch AI. AI detectors rarely flag human writing, but sometimes miss machine text. 2026-07. https://epoch.ai/data-insights/ai-detectors-false-negatives
20. SlopTotal. Open-source AI text detector: 23 engines, calibrated score. https://github.com/pablocaeg/sloptotal
21. RAID dataset/code. https://github.com/liamdugan/raid
22. Binoculars code. https://github.com/ahans30/Binoculars
23. Fast-DetectGPT code. https://github.com/baoguangsheng/fast-detect-gpt
24. DetectGPT code. https://github.com/eric-mitchell/detect-gpt
25. Hello-SimpleAI/chatgpt-comparison-detection. https://github.com/hello-simpleai/chatgpt-comparison-detection
26. C-ReD code. https://github.com/HeraldofLight/C-ReD
27. Beemo code. https://github.com/Toloka/beemo
28. LLM-DetectAIve code. https://github.com/mbzuai-nlp/LLM-DetectAIve
29. ai-detect (local per-sentence detector). https://github.com/houtini-ai/ai-detect
30. GPTZero 4o announcement. https://gptzero.me/news/introducing-gptzero-4o/
31. Pangram. https://www.pangram.com

### D. 第三方经验文章（仅作线索）

32. 腾讯云开发者社区. 朱雀 AI 人工特征解析：检测逻辑与内容优化方向. 2026-06-21. https://developer.cloud.tencent.com/article/2694507
33. 腾讯云开发者社区. 朱雀 AI 检测原理深度解析——一个资深用户的技术经验分享. 2026-06-27. https://cloud.tencent.com/developer/article/2699425
34. 科技日报. AI 与人｜AI 坐上文本裁判席，真的靠谱吗. 2026-09-08. https://www.stdaily.com/web/gjxw/2026-09/08/content_576708.html
35. 钛媒体. AI 检测器挡不住 26% 的 AI 伪装. 2026-07-18. https://www.tmtpost.com/agent/ai-article?id=19197

> 说明：厂商自测数据（GPTZero、Pangram、朱雀第三方文章）与独立评估（RAID、Epoch、C-HAT、Beemo）必须分开看；本报告不把厂商准确率当作可复现结论。朱雀的算法细节没有官方披露，第三方「七维/十二维」仅作特征线索。

## 附录 A：P0 特征清单（建议）

| 特征 ID | 口径 | 维度 | 备注 |
|---|---|---|---|
| `sentence_len_mean` | 句长均值（CJK 字数） | rhythm | 复用现有 |
| `sentence_cv` | 句长总体标准差/均值 | rhythm | 复用现有 |
| `sentence_len_entropy` | 句长分箱熵 | rhythm | 新增 |
| `same_len_run_max` | 连续句长差 ≤2 字的最长连跑 | rhythm | 新增 |
| `paragraph_cv` | 段落长度 CV | rhythm | 新增 |
| `dialogue_ratio` | 引号内 CJK/全文 CJK | rhythm | 复用现有 |
| `dialogue_tag_diversity` | 对话标签去重数/对话段数 | narrative | 需词典 |
| `dialogue_full_sentence_ratio` | 对话内完整句比例 | narrative | 新增 |
| `ttr` | 词种/词数（`Intl.Segmenter`） | lexicon | 新增 |
| `mattr` / `msttr` | 滑动窗口 TTR | lexicon | 新增 |
| `hapax_ratio` | 只出现一次的词比例 | lexicon | 新增 |
| `function_word_profile` | 的/了/着/是/在/和/就/都/也/不/我/他/她 等分布 | lexicon | 新增 |
| `abstract_emotion_density` | 抽象情绪词/千字 | lexicon | 词典 |
| `sensory_ratio` | 听/嗅/触/味动词占比 vs 视觉 | narrative | 词典 |
| `cliche_density` | 套话短语/千字 | lexicon | 复用/扩展 |
| `gram4_repeat` | 4-gram 重复率 | lexicon | 复用现有 |
| `transition_density` | 然而/因此/此外/与此同时/就在这时 等/千字 | structure | 新增 |
| `summary_ending_ratio` | 段尾总结句/段数 | structure | 规则 |
| `triad_ratio` | 三段式排比/并列句比例 | structure | 规则 |
| `subject_repeat_run` | 连续同主语开头段数 | structure | 规则 |
| `punctuation_profile` | 逗号/句号、省略号、破折号、感叹号密度 | fingerprint | 新增 |
| `model_ngram_hits` | 高 lift n-gram 命中/千字 | fingerprint | 语料学习 |
| `voice_drift_z` | 与作者基线的多维 z-score 距离 | voiceDrift | 新增 |
| `length_bucket` | 350–800/800–2,000/2,000+ | 控制变量 | 置信度用 |

> 说明：`Intl.Segmenter` 是 Node 内置能力，不需要 zhparser；中文分词结果在不同 ICU 版本可能有细微差异，黄金测试需固定 Node 版本或在测试中做归一化。

## 附录 B：输出 JSON 示例

```json
{
  "version": "ai-style-v1",
  "score": 57.8,
  "band": "high",
  "confidence": "medium",
  "calibration": {
    "humanBaseline": "author-baseline-v1",
    "method": "percentile-band-v1",
    "corpusHash": "sha256:9f2c4d"
  },
  "profile": {
    "rhythm": 0.68,
    "lexicon": 0.52,
    "structure": 0.71,
    "narrative": 0.44,
    "fingerprint": 0.49,
    "voiceDrift": 0.61
  },
  "evidence": [
    {
      "kind": "sentence_uniformity",
      "span": [412, 688],
      "quote": "她没有说话，只是看着窗外的雨。雨声很轻，像是从很远的地方传来。",
      "metric": { "observed": 0.41, "baselineP50": 0.57, "percentile": 92 },
      "suggestion": "连续 6 句落在 14–18 字，建议插入 1 个短句或一个动作停顿。"
    },
    {
      "kind": "summary_ending",
      "span": [690, 742],
      "quote": "她知道，从这一刻起，一切都不同了。",
      "metric": { "observed": 1, "baselineRate": 0.08, "percentile": 96 },
      "suggestion": "删去段尾总结，改用具体动作或未说出口的细节收束。"
    }
  ],
  "warnings": ["text_length_short", "genre_ood"]
}
```

## 附录 C：与本项目现有能力的衔接点

| 现有能力 | 位置 | 本方案怎么用 |
|---|---|---|
| 文风指标 | `packages/ai-engine/src/style/metrics.ts` | 保留为 F0 基础特征；不改变既有口径 |
| 负面清单 | `packages/prompt-kit/src/templates/negative-list.ts` | 提示词资产；检测词典独立维护，避免混用 |
| 文风修订 | `packages/ai-engine/src/style/revise.ts`、`server/src/chapter/runtime.ts` | 高分段落触发定向修订；plot-invariant + diff + 作者确认 |
| 单章语义校验 | `packages/ai-engine/src/check/llm-checker.ts` | 文风 findings 不塞进一致性 issues；保持语义分离 |
| 全书巡检 | `packages/ai-engine/src/pipeline/audit.ts` | 文风审查作为独立、非阻断的后处理；失败降级 |
| 评测统计 | `packages/eval/src/stats.ts` | 复用 Wilson/McNemar/bootstrap；新增 AUC/TPR@FPR/ECE |
| 评测命令 | `ops/eval.ts`、`bench/eval/README.md` | 新增 `pnpm eval:style`；沿用「只追加、升版本」纪律 |
| 样式报告表 | `packages/storage/src/migrations/0001_schema_v1.sql` | P0 写 `metrics_json.aiStyle`；P2 新增 `style_findings`（0016） |
| 统计页 | `packages/server/src/chapter/stats`、`packages/ui/src/pages/WorkspaceStatsPages.tsx` | 增加「AI 文风风险」趋势；保留套话密度口径 |
| 盲评 | `packages/eval/src/qa04-prepare.ts` | 用 band 分层抽样；盲评仍是主指标 |
| 提示词 A/B | `prompt_ab_tests`、`docs/S2-AI-02` | 分数作为二级指标；主看盲评与修改率 |

> 本报告只做调研与方案，不包含代码实现；P0 开工前建议先确认「人类基线语料来源与版权边界」和「审查面板是否 P1 就要」两个产品决策。
