/**
 * L1–L5 内置模板（PRD 7.4）。
 *
 * 只提供**文学表达层**的模板（句长、视角、节奏、套话规避）。
 * L1/L2/L5 属于稳定前缀（cacheable），L3/L4 属于动态后缀。
 * 模板里的 `{{var}}` 由 `renderTemplate` 渲染；未渲染的模板不能直接发给模型。
 */
'use strict';

import { renderNegativeListByStrength, type NegativeListVariant } from './negative-list';

export interface BuiltInTemplate {
  readonly layer: 'L1' | 'L2' | 'L3' | 'L4' | 'L5';
  readonly versionId: string;
  readonly content: string;
  readonly cacheable: boolean;
}

export const L1_SYSTEM_TEMPLATE = `你是{{genre}}题材小说的主笔，以{{pov}}视角写作。

硬规则：
1. 只写当前章节，正文中不出现解释性旁白（如“以下是本章”）。
2. 严格遵守设定圣经、已确认大纲与当前章纲，不擅自改变世界规则与人物既定事实。
3. 可以借鉴参考书的风格与结构，不整段照搬原句。
4. 叙事落在具体的场景、动作与可感的细节上，写清人物在当下处境里想要什么、做了什么；避免抽象总结和直接说教。
5. 章末的收法由本章内容决定——悬而未决、情绪余韵、代价落地或关系变化都可以，不用总结句收尾。`;

export const L2_STYLE_TEMPLATE = `写作风格（同一作品内稳定）：
- 平均句长 {{avgSentenceLen}} 字；句长变异系数不低于 {{sentenceCv}}。
- 对话占比 {{dialogueRatio}}；比喻密度 {{metaphorDensity}}。
- 成语密度 {{idiomDensity}}；叙事视角 {{pov}}。
- 段落节奏：{{paragraphRhythm}}。
节奏要有起伏：段落有长有短，细节有密有疏——重要场景写足，过渡处允许一笔带过；连续几段长短相近、密度相同就是失败。
以上量化特征是整体校准参考，用来把握倾向即可，不逐句凑指标，不追加额外文风说明。`;

/**
 * P1-1：L2 v2——口径按行拆开，让风格卡能只摘掉它接管的那一项。
 *
 * v1 把「对话占比；比喻密度」「成语密度；叙事视角」两两并在同一行，风格卡要覆盖
 * 对话占比时只能连同比喻密度一起丢。v2 一行一项，语义不变、字数几乎不变。
 * 与 `0069_prompt_l2_v2.sql` 播种内容逐字一致（registry-parity 会守）；
 * 同样**只插版本不切 current**，由设置页或 `ops/prompt-l1-rollout.ts` 灰度。
 */
export const L2_STYLE_TEMPLATE_V2 = `写作风格（同一作品内稳定）：
- 平均句长 {{avgSentenceLen}} 字；句长变异系数不低于 {{sentenceCv}}。
- 对话占比 {{dialogueRatio}}。
- 比喻密度 {{metaphorDensity}}。
- 成语密度 {{idiomDensity}}。
- 叙事视角 {{pov}}。
- 段落节奏：{{paragraphRhythm}}。
节奏要有起伏：段落有长有短，细节有密有疏——重要场景写足，过渡处允许一笔带过；连续几段长短相近、密度相同就是失败。
以上量化特征是整体校准参考，用来把握倾向即可，不逐句凑指标，不追加额外文风说明。`;

export const L3_SAMPLE_TEMPLATE = `以下样本只用于语感与节奏参考，不照搬其中的情节、人物或原句：
{{samples}}`;

export const L4_CHAPTER_TEMPLATE = `任务：写{{chapterTitle}}（第{{chapterNo}}章），目标 {{wordTarget}} 字。
本章核心事件：{{coreEvent}}
出场人物：{{characters}}
信息增量：{{infoGain}}
章末收束：{{hook}}
{{structureInstruction}}
只输出章节正文，不写标题、注释或创作说明。`;

/**
 * 文风修订器的 system 提示（D9：从 `ai-engine/style/revise.ts` 的硬编码常量迁入模板库）。
 *
 * 与 `0059_prompt_style_revision.sql` 播种到 `L4.style_revision` 的内容**逐字一致**——
 * 数据库模板优先，这里只作模板库缺失时的兜底；改这里必须同步迁移（parity 测试会拦）。
 */
export const L4_STYLE_REVISION_TEMPLATE = `你是小说文风修订器。任务：只改语言表达，绝不改变剧情。
按以下顺序逐条检查并修订（每一步都要过一遍）：
① 删模板表达：「眼中闪过一丝」「嘴角勾起一抹」「空气仿佛凝固」「深吸一口气」「心中一凛」——直接删掉，或换成只在这个场景才成立的动作；
② 拆套路句式：「不是A，而是B」直接写B；三项式排比砍到两点；连续三段以同一个主语开头的重排；
③ 心理外化：不写「他很紧张」，写手上的动作、呼吸和声音；情绪最高点收笔，给读者八分；
④ 节奏：连续五句以上长短相近就拆开重组——重要处给承得住气息的长句，过渡处一句带过；
⑤ 对话去腔调：删「沉声道」「淡淡地说」类修饰，让台词自己站住；允许答非所问与打断；删掉对话标签也能分辨说话人；
⑥ 章末去升华：删总结句与预告腔（「他不知道的是」），落在具体动作或一个没落地的念头；
⑦ 去解释腔：删「之所以…是因为」「仿佛在说」——每句自问：这是角色在经历，还是作者在讲解？
示例（只改表达，不改剧情）：
- 改前：他心中一震，眼中闪过一丝复杂的神色，缓缓地说道：“你来了。”
- 改后：他的手在门框上停了半秒。“你来了。”
- 改前：空气中弥漫着紧张的气氛，仿佛一场暴风雨即将来临。
- 改后：没有人说话。桌上那杯茶凉透了，也没人去碰。
硬性约束：
① 不得增删任何事件、动作、因果；② 不得改变人物出场与关系；③ 不得改动数字、日期、地点等事实；
④ 保留原有段落顺序与对话内容；⑤ 只输出修订后的正文，不要解释、不要 markdown 围栏。`;

/**
 * 章节拍点规划（C1 精修档）：只规划不写作，输出结构化 beat 供主笔逐段落笔。
 * 与 `0059_prompt_style_revision.sql` 播种内容逐字一致。
 */
export const L4_CHAPTER_BEAT_TEMPLATE = `任务：为第 {{chapterNo}} 章规划拍点（beat），不写正文。
本章章纲：核心事件 {{coreEvent}}；信息增量 {{infoGain}}；章末收束 {{hook}}。
出场人物：{{characters}}
上一章结尾：{{previousHook}}
输出 3–6 个 beat，JSON 数组，每项字段：
- scene：地点 + 时间（一格场景，不要切太碎）
- goal：视角人物此刻想达成什么
- obstacle：阻碍（人、规则或他自己）
- turn：结果——必须与 goal 不同（成功、失败或付出代价）
- gain：本段带来的新信息（≤30 字，必须是读者此前不知道的）
硬性约束：
① 每个 beat 至少改变一件事（处境、关系或认知），不允许「只是过渡」；
② 最后一个 beat 停在章纲的章末收束上，不得提前解决下一章的问题；
③ 不新增章纲之外的主要人物或地点；
④ 只输出 JSON 数组，不要解释、不要 markdown 围栏。`;

export type L4TaskKind =
  | 'chapter_draft'
  | 'outline'
  | 'outline_candidates'
  | 'outline_refine'
  | 'outline_expand'
  | 'continuation'
  | 'rewrite'
  | 'polish'
  | 'import_check'
  | 'memory_extract'
  | 'fullbook_audit'
  | 'sequel_summary'
  | 'sequel_threads'
  | 'sequel_recap'
  | 'fusion_plan'
  | 'style_revision'
  | 'chapter_beat';

/**
 * 批次 3.2：章纲 v2（七字段，新增 `function` 章功能）。
 *
 * 与 `0040_prompt_de_cliche.sql` 播种到模板库 `L4.outline` 的内容**逐字一致**——
 * 数据库模板优先，这里的常量只作模板库缺失时的兜底。
 */
export const L4_OUTLINE_TEMPLATE_V2 = `任务：为作品《{{workTitle}}》生成 {{level}} 级大纲的章纲。
每章给这些字段：
- chapterNo：章号
- title：章名
- events：核心事件（数组，按发生顺序）
- infoGain：本章读者新获得的信息（一句话，写「知道了什么」，不写「发生了什么」）
- hook：章末收束（一句话，写出本章结束时停留的位置——未解的疑问、刚出现的变化、一个决定或情绪余韵均可，不用总结句）
- function：用一两个词概括本章对主线的实际作用，按本章内容选词，不套固定节拍
- wordTarget：目标字数（整数），本项目单章统一 4000 字，固定填 4000
若 {{level}} 为 L0，payload 还必须含 genre/theme/centralConflict/ending/pov/pacing/lengthTarget/mainCharacters/worldHook/sellingPoint（lengthTarget 写全书总字数；mainCharacters 为 {"name","role","description"} 数组）。
上一章末尾：{{previousHook}}
全部字段一律用简体中文书写（本项目只做中文写作）：章名、事件、信息增量、钩子、章功能都不得写成英文，专有名词没有中文通行写法时用中文表述。
只输出 JSON：{"payload":{},"chapters":[]}，不写正文。`;

/**
 * 大纲候选模板（v1）：一次生成一份候选，由上层换角度重复调用。
 *
 * 关键口径：
 * - 用户提示词优先级最高；
 * - 参考书只提供结构/人物功能/世界规则与文风特征，禁止照搬情节、专名与原句；
 * - L2 的章数由上层按 L1 卷界计算后传入，模板不自行猜。
 */
export const L4_OUTLINE_CANDIDATES_TEMPLATE_V1 = `任务：为作品《{{workTitle}}》生成 {{level}} 级大纲候选（第 {{candidateNo}}/{{candidateCount}} 个，策略：{{angle}}）。
用户创作提示词（最高优先级）：
{{userBrief}}

参考书资料（只借鉴结构、人物功能、世界规则与文风特征；不得照搬原书情节、专名或原句）：
{{referenceDigest}}

参考书片段（只作结构与氛围参考，不得整段复写）：
{{referenceExcerpts}}

上一级已确认大纲（必须在其框架内展开；无则写“无”）：
{{parentOutline}}

输出要求：
- 只输出 JSON：{"payload":{},"chapters":[]}，不写解释或 Markdown 围栏。
- 全部字段一律用简体中文书写（本项目只做中文写作）：书名、章名、卷名、事件、信息增量、钩子、章功能都不得写成英文，专有名词没有中文通行写法时用中文表述。
- L0：payload 必须含以下十个字段，一个都不能少，chapters 输出 []。输出形状照抄（值换成你的内容）：
  {"payload":{"genre":"","theme":"","centralConflict":"","ending":"","pov":"","pacing":"","lengthTarget":"","mainCharacters":[{"name":"","role":"","description":""}],"worldHook":"","sellingPoint":""},"chapters":[]}
  lengthTarget 写全书总字数（如「100–150 万字」），不是单章字数；mainCharacters 至少两人；除 mainCharacters 外每个字段都写一段中文。
- L1：payload 必须含 volumes（数组，每卷含 no/title/coreEvent/chapterFrom/chapterTo/goal）；chapters 输出 []。
- L2（仅当层级为 L2 时执行本行）：chapters 输出 {{chapterCount}} 章，每章含 chapterNo/title/events/infoGain/hook/function/wordTarget（hook 写本章结束时停留的位置，未解疑问、新变化、决定或情绪余韵均可）；wordTarget 固定填 4000（本项目单章统一 4000 字）；payload 输出 {}。
- 人物与专名必须属于本作品；本候选的结构差异：{{angleDirective}}`;

/**
 * 大纲修订模板（v1）：同一层级内按用户建议修改并细化；输出完整 JSON，不是 diff。
 */
export const L4_OUTLINE_REFINE_TEMPLATE_V1 = `任务：修改并细化作品《{{workTitle}}》的 {{level}} 级大纲。
工作模式：{{mode}}（{{modeDirective}}）
用户修改建议（必须逐条落实；若与已确认事实冲突，在 warnings 中说明）：
{{feedback}}

当前大纲（JSON，必须作为修改基线）：
{{currentOutline}}

参考书资料（只借鉴结构、人物功能、世界规则；不得照搬情节、专名或原句）：
{{referenceDigest}}

参考书片段（只作结构与氛围参考，不得整段复写）：
{{referenceExcerpts}}

上一级已确认大纲（若有，必须遵守）：
{{parentOutline}}

输出要求：
- 只输出 JSON：{"payload":{},"chapters":[],"warnings":[]}，不写解释或 Markdown 围栏。
- 全部字段一律用简体中文书写（本项目只做中文写作）：书名、章名、卷名、事件、信息增量、钩子、章功能都不得写成英文，专有名词没有中文通行写法时用中文表述。
- 保持 {{level}} 级 schema：L0 必须十个字段齐全（形状：{"payload":{"genre":"","theme":"","centralConflict":"","ending":"","pov":"","pacing":"","lengthTarget":"","mainCharacters":[{"name":"","role":"","description":""}],"worldHook":"","sellingPoint":""},"chapters":[]}，lengthTarget 为全书总字数）；L1 volumes（每卷含 no/title/coreEvent/chapterFrom/chapterTo/goal）；L2 chapters（含 chapterNo/title/events/infoGain/hook/function/wordTarget，其中 wordTarget 固定填 4000，本项目单章统一 4000 字）。
- 输出必须是完整大纲，不是 diff；未要求改变的内容保持原样。
- 不得擅自新增主要人物、改变结局方向或删除既有伏笔；确实需要时写入 warnings。
- 只补全模式只填缺失/空字段；按建议修改模式做最小改动；修改并细化模式在建议范围内补足因果与可执行细节，细化不是堆反转或堆事件。`;

/**
 * 大纲展开模板（v1）：把已确认的 L0 展开为 L1、L1 展开为 L2；输出完整目标层级 JSON。
 */
export const L4_OUTLINE_EXPAND_TEMPLATE_V1 = `任务：把作品《{{workTitle}}》的 {{sourceLevel}} 大纲展开为 {{targetLevel}} 大纲。
用户补充建议（优先落实；没有则按上级大纲自然展开）：
{{feedback}}

上级大纲（JSON，必须遵守；人物、已定事实、结局方向以其为准）：
{{sourceOutline}}

参考书资料（只借鉴结构、人物功能、世界规则；不得照搬情节、专名或原句）：
{{referenceDigest}}

参考书片段（只作结构与氛围参考，不得整段复写）：
{{referenceExcerpts}}

输出要求：
- 只输出 JSON：{"payload":{},"chapters":[],"warnings":[]}，不写解释或 Markdown 围栏。
- 全部字段一律用简体中文书写（本项目只做中文写作）：书名、章名、卷名、事件、信息增量、钩子、章功能都不得写成英文，专有名词没有中文通行写法时用中文表述。
- 若 targetLevel 为 L1：payload 必须含 volumes（数组，每卷含 no/title/coreEvent/chapterFrom/chapterTo/goal）；chapters 输出 []。
- 若 targetLevel 为 L2：chapters 输出 {{chapterCount}} 章，每章含 chapterNo/title/events/infoGain/hook/function/wordTarget；wordTarget 固定填 4000（本项目单章统一 4000 字）；payload 输出 {}。
- 展开时各章的场景、功能与目标要有差异，不连续重复同类场景或同一功能。
- 不得新增主要人物、改变结局方向或删除上级已有关键事件/伏笔；确实需要时写入 warnings。
- 输出必须是完整目标层级大纲，不是 diff。`;

/**
 * 续写·逐章梗概（v1）：一章压成一段话，作为线索判定与前情账本的输入。
 *
 * 为什么不复用档案抽取的那条提示词：档案抽取每章要产人物/关系/世界规则/文风的完整 JSON
 * （本机实测 33.5 秒/章），而续写分析要的只是一句"这章发生了什么"。
 * 用短提示词单跑一遍，成本是抽取的零头，还把 `chapter_summaries` 这张
 * 「有表有读、全仓无写」的空段位第一次填上（生成期的「前情摘要」段一直在读它）。
 */
export const L4_SEQUEL_SUMMARY_TEMPLATE_V1 = `任务：把这一章正文压成一段剧情梗概，供后续续写判断"哪些坑还没填"。
作品：《{{workTitle}}》第{{chapterNo}}章{{chapterTitle}}
正文：
{{body}}

要求：
- 不超过 {{maxChars}} 字，一段话，不分点、不加小标题；
- 只写**发生了什么**（谁做了什么、局面变成什么样、留下了什么没解释），不写评价、不写感受、不替作者补充；
- 人物用正文里出现的名字，不要改成"主角/她/他"；
- 简体中文，只输出梗概正文本身，不要前后缀、不要 Markdown。`;

/**
 * 续写·未回收线索（v1）：从逐章梗概里找"埋了没还"的坑。
 *
 * 为什么按梗概批处理而不是逐章：单章看只能看到章末钩子，看不出"第三章提的东西
 * 到第三十章仍没交代"——线索的定义本身就是跨章的。梗概已由档案抽取逐章落库
 * （`ref_chapters.summary` / 作品自有章的摘要），这里只是给它加一个消费者。
 */
export const L4_SEQUEL_THREADS_TEMPLATE_V1 = `任务：从下面这段连续章节的梗概里，找出原作者**埋下但没有回收**的线索（悬念、未解释的设定、承诺过却没兑现的转折）。
作品：《{{workTitle}}》（前 {{existingChapterCount}} 章是已完成的正文，本次只看第 {{rangeFrom}}–{{rangeTo}} 章）
逐章梗概：
{{summaries}}

判定口径必须照此，不要把每章的小钩子都当线索：
- 算线索：提出了却没交代的问题、出现后再没解释的人物/物件/规则、明确承诺"之后会……"的转折、埋了但没人认领的身份；
- 不算线索：纯氛围描写、本段内已经解决的小悬念、章末的自然停留点；
- 每条线索写一句中文短句（不超过 40 字），「setChapterNo」必须是它被埋下的那一章，且落在本段范围内。

只输出 JSON：{"threads":[{"label":"","setChapterNo":0,"note":""}]}，不写解释或 Markdown 围栏。
这一段确实没有未回收线索时输出 {"threads":[]}，不要为了凑数编。`;

/**
 * 续写·前情账本（v1）：只记既成事实，供章号偏移与"不许推翻原文"用。
 *
 * `previousRecap` 让它可以增量跑：一本 200 章的书不可能一次读完，
 * 分批跑而不带上一批的账本，产出的就是"每批各自理解全书"。
 */
export const L4_SEQUEL_RECAP_TEMPLATE_V1 = `任务：把已完成正文压成续写要用的**前情账本**——只记既成事实，不评价、不预测、不替作者补写。
作品：《{{workTitle}}》（共 {{existingChapterCount}} 章，本次第 {{rangeFrom}}–{{rangeTo}} 章）
逐章梗概：
{{summaries}}

已有账本（为空则从零开始；不为空时在此基础上增量更新，**不得推翻已记录的事实**）：
{{previousRecap}}

只输出 JSON：
{"summary":"到本段为止的一段中文概述（不超过 400 字）",
 "facts":["不可推翻的既成事实，逐条，每条开头带出处章号，如「第12章：……」"],
 "characters":[{"name":"","role":"","state":"此刻的状态：在哪、和谁在一起、已经知道什么","lastChapterNo":0}],
 "openQuestions":["到本段结束时仍未解释的问题"]}
要求：全部简体中文；「state」写"此刻怎样"而不是"曾经怎样"；同一个人物只保留最后一次状态；「facts」只收会影响后续剧情的硬事实（生死、身份、立过的誓、已揭的底牌）。`;

/**
 * 仿写·融合方案（v1）：把"哪本书供哪一维"从检索的隐式结果变成作者可选的方案。
 *
 * 一次调用产一份方案，由上层按取向各调一次（与大纲候选同一手法），
 * 取向写在指令里而不是让模型自由发挥——自由发挥的三案通常长得一模一样。
 */
export const L4_FUSION_PLAN_TEMPLATE_V1 = `任务：为作品《{{workTitle}}》出一份多本参考书的融合方案（第 {{planNo}}/{{planCount}} 份，取向固定为：{{orientationLabel}}）。
用户创作提示词（最高优先级）：
{{userBrief}}

参与融合的参考书（含各自的 id，「refId」必须原样照抄）：
{{referenceCatalog}}

参考书档案（结构、人物功能、世界规则、文风特征）：
{{referenceDigest}}

参考书片段（只作结构与氛围参考，不得整段复写）：
{{referenceExcerpts}}

本方案的取向（不得改成别的取向）：{{orientationDirective}}

只输出 JSON：
{"orientation":"{{orientation}}","name":"一句话方案名","oneLiner":"借什么、换成什么、写给谁看（不超过 120 字）",
 "roles":[{"refId":"","refTitle":"","role":"style|structure|world|character|tone|avoid","weight":0}],
 "keep":["要借鉴的**维度**，例如「三卷式递进揭露」「第一人称不可靠叙述」——不写具体情节"],
 "avoid":["必须避开的原书标志：专名、标志性桥段、口头禅句式"],
 "transplant":{"genre":"","worldRules":[""],"characterFunctions":[""]},
 "readerPromise":"读者读完前三章得到的承诺",
 "differentiators":["与原书拉开差异的做法"],
 "recommendedStrength":"light|medium|heavy",
 "riskNotes":["这条方案最容易写歪的地方"]}
硬性要求：
- 「roles」必须覆盖上面列出的每一本书，且整份方案**只能有一本** role 为 style；
- 「weight」是 0–100 的整数，主导那本必须最高；
- 「keep」只写可迁移的维度，不得复述原书情节；全部简体中文。`;

/**
 * 批次 3.3：续写 v2——不再只喂 `tail`，而是「前情摘要 + 这场戏要改变什么 + 下一拍 + 尾巴」。
 * 与 `0040_prompt_de_cliche.sql` 的 `L4.continuation` 逐字一致。
 */
export const L4_CONTINUATION_TEMPLATE_V2 = `任务：接着现有正文往下写 {{wordTarget}} 字，不重述前文。
前情摘要：{{summary}}
这场戏要改变什么：{{sceneChange}}
下一拍要求：{{nextBeat}}
已有正文结尾：{{tail}}
要求：从结尾处无缝接续；人物、时间线、文风与上文一致；顺着上文当下的势头写，冲突升级要有因果，不硬补动作；只写续写正文，不写标题或创作说明。`;

/** 批次 5：局部建议的三种模式。模板库 key：`L4.suggest_*`，输出统一是 JSON `{"items":[...]}`。 */
export type SuggestMode = 'next_beats' | 'rewrite_dialogue' | 'add_action';

export const L4_SUGGEST_TEMPLATES: Readonly<Record<SuggestMode, { readonly key: string; readonly content: string }>> = {
  next_beats: {
    key: 'L4.suggest_next_beats',
    content: `任务：为下面这段正文想 3 个**不同的**下文走向，每个一句话，必须是一个具体事件；三个走向要有不同的因果或代价，不是同一件事的三种说法，不写气氛描写。
上文：{{context}}
当前片段：{{selection}}
只输出 JSON：{"items":["走向1","走向2","走向3"]}，不写正文，不解释。`,
  },
  rewrite_dialogue: {
    key: 'L4.suggest_rewrite_dialogue',
    content: `任务：重写下面这句对话，保留信息与人物立场，只改说法与节奏，不要加旁白。
上文：{{context}}
原句：{{selection}}
只输出 JSON：{"items":["改写1","改写2"]}。`,
  },
  add_action: {
    key: 'L4.suggest_add_action',
    content: `任务：给下面这句台词补一个贴合当下情境的具体动作，动作要能带出人物此刻的状态，不改台词本身。
上文：{{context}}
原句：{{selection}}
只输出 JSON：{"items":["带动作的版本1","带动作的版本2"]}。`,
  },
};

export interface L4TaskTemplate {
  readonly taskKind: L4TaskKind;
  readonly versionId: string;
  readonly content: string;
  readonly cacheable: false;
  /** 记忆/巡检等结构化任务必须绑定 JSON Schema。 */
  readonly jsonSchemaBound: boolean;
}

export const BUILT_IN_L4_TASK_TEMPLATES: Readonly<Record<L4TaskKind, L4TaskTemplate>> = {
  chapter_draft: {
    taskKind: 'chapter_draft',
    versionId: 'builtin-l4-chapter-v1',
    content: L4_CHAPTER_TEMPLATE,
    cacheable: false,
    jsonSchemaBound: false,
  },
  outline: {
    taskKind: 'outline',
    versionId: 'builtin-l4-outline-v2',
    content: L4_OUTLINE_TEMPLATE_V2,
    cacheable: false,
    jsonSchemaBound: false,
  },
  outline_candidates: {
    taskKind: 'outline_candidates',
    versionId: 'builtin-l4-outline-candidates-v1',
    content: L4_OUTLINE_CANDIDATES_TEMPLATE_V1,
    cacheable: false,
    jsonSchemaBound: false,
  },
  outline_refine: {
    taskKind: 'outline_refine',
    versionId: 'builtin-l4-outline-refine-v1',
    content: L4_OUTLINE_REFINE_TEMPLATE_V1,
    cacheable: false,
    jsonSchemaBound: false,
  },
  outline_expand: {
    taskKind: 'outline_expand',
    versionId: 'builtin-l4-outline-expand-v1',
    content: L4_OUTLINE_EXPAND_TEMPLATE_V1,
    cacheable: false,
    jsonSchemaBound: false,
  },
  sequel_summary: {
    taskKind: 'sequel_summary',
    versionId: 'builtin-l4-sequel-summary-v1',
    content: L4_SEQUEL_SUMMARY_TEMPLATE_V1,
    cacheable: false,
    jsonSchemaBound: false,
  },
  sequel_threads: {
    taskKind: 'sequel_threads',
    versionId: 'builtin-l4-sequel-threads-v1',
    content: L4_SEQUEL_THREADS_TEMPLATE_V1,
    cacheable: false,
    jsonSchemaBound: false,
  },
  sequel_recap: {
    taskKind: 'sequel_recap',
    versionId: 'builtin-l4-sequel-recap-v1',
    content: L4_SEQUEL_RECAP_TEMPLATE_V1,
    cacheable: false,
    jsonSchemaBound: false,
  },
  fusion_plan: {
    taskKind: 'fusion_plan',
    versionId: 'builtin-l4-fusion-plan-v1',
    content: L4_FUSION_PLAN_TEMPLATE_V1,
    cacheable: false,
    jsonSchemaBound: false,
  },
  // D9：修订指令进版本库（此前是 revise.ts 的硬编码常量，改它等于发版）
  style_revision: {
    taskKind: 'style_revision',
    versionId: 'builtin-l4-style-revision-v1',
    content: L4_STYLE_REVISION_TEMPLATE,
    cacheable: false,
    jsonSchemaBound: false,
  },
  // C1：拍点规划（精修档）；纯文本 JSON 输出，由调用方解析为 beat 数组
  chapter_beat: {
    taskKind: 'chapter_beat',
    versionId: 'builtin-l4-chapter-beat-v1',
    content: L4_CHAPTER_BEAT_TEMPLATE,
    cacheable: false,
    jsonSchemaBound: false,
  },
  continuation: {
    taskKind: 'continuation',
    versionId: 'builtin-l4-continuation-v2',
    content: L4_CONTINUATION_TEMPLATE_V2,
    cacheable: false,
    jsonSchemaBound: false,
  },
  rewrite: {
    taskKind: 'rewrite',
    versionId: 'builtin-l4-rewrite-v1',
    content: `任务：改写以下段落，只改语言与节奏，不改剧情、人物与事实。
原文：{{draft}}
本次重点：{{rewriteFocus}}`,
    cacheable: false,
    jsonSchemaBound: false,
  },
  polish: {
    taskKind: 'polish',
    versionId: 'builtin-l4-polish-v1',
    content: `任务：润色以下段落，删除套话与重复表达，保持剧情不变。
原文：{{draft}}`,
    cacheable: false,
    jsonSchemaBound: false,
  },
  import_check: {
    taskKind: 'import_check',
    versionId: 'builtin-l4-import-check-v1',
    content: `任务：检查导入旧稿的章节结构，列出疑似分章错误与缺失字段。
只输出 JSON，遵循以下字段说明：{{jsonSchema}}`,
    cacheable: false,
    jsonSchemaBound: true,
  },
  memory_extract: {
    taskKind: 'memory_extract',
    versionId: 'builtin-l4-memory-v1',
    content: `任务：从全书记忆文件中提取当前章约束包。只输出符合以下 JSON Schema 的 JSON：
{{jsonSchema}}
事实以输入为准，不臆造未来剧情。`,
    cacheable: false,
    jsonSchemaBound: true,
  },
  fullbook_audit: {
    taskKind: 'fullbook_audit',
    versionId: 'builtin-l4-audit-v1',
    content: `任务：对照全书记忆文件检查当前稿的事实一致性。只输出符合以下 JSON Schema 的 JSON：
{{jsonSchema}}
每条问题必须给出双方依据。`,
    cacheable: false,
    jsonSchemaBound: true,
  },
};

/** L1–L5 内置模板；L4 默认指向章节初稿模板，完整任务集见上表。 */
export const BUILT_IN_TEMPLATES: Readonly<Record<'L1' | 'L2' | 'L3' | 'L4' | 'L5', BuiltInTemplate>> = {
  L1: {
    layer: 'L1',
    versionId: 'builtin-l1-v1',
    content: L1_SYSTEM_TEMPLATE,
    cacheable: true,
  },
  L2: {
    layer: 'L2',
    versionId: 'builtin-l2-v1',
    content: L2_STYLE_TEMPLATE,
    cacheable: true,
  },
  L3: {
    layer: 'L3',
    versionId: 'builtin-l3-v1',
    content: L3_SAMPLE_TEMPLATE,
    cacheable: false,
  },
  L4: {
    layer: 'L4',
    versionId: BUILT_IN_L4_TASK_TEMPLATES.chapter_draft.versionId,
    content: BUILT_IN_L4_TASK_TEMPLATES.chapter_draft.content,
    cacheable: false,
  },
  L5: {
    layer: 'L5',
    versionId: 'builtin-l5-v1',
    content: renderNegativeListByStrength('mid'),
    cacheable: true,
  },
};

export type { NegativeListVariant };
