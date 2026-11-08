/**
 * 档案抽取提示词（S1-AI-04 / PRD FR-02）。
 *
 * 三条硬约束（Pagekin A-09 借用）：
 * 1. 只抽取原文出现的事实，不确定就不写；
 * 2. 文风任务**禁复述情节、角色与专名**，只给可执行特征；
 * 3. 输出严格 JSON（不允许 Markdown 代码块以外的解释）。
 */
'use strict';

export const ARCHIVE_SYSTEM_PROMPT = `你是长篇小说档案抽取器。任务：从给定章节正文中抽取结构化档案。

只输出一个 JSON 对象，不要输出任何解释、前言或 Markdown。字段：
{
  "plotSummary": "本段剧情梗概（不超过 200 字，写事件不写评价）或 null",
  "characters": [
    {
      "name": "必填，原文中的正式姓名/称呼",
      "aliases": ["原文出现过的其他称呼、绰号、简称"],
      "role": "身份/职业/立场，可为 null",
      "identity": "与主角或他人的关系、阵营，可为 null",
      "traits": "性格关键词，逗号分隔，可为 null",
      "speech": "说话习惯（口癖、语气、用词），可为 null",
      "firstChapterNo": 首次出场章号（数字）或 null,
      "confidence": 0 到 1 之间的数字，表示该条目的把握程度,
      "evidence": {"chapterNo": 数字, "quote": "支撑该条目的原文短句（≤40 字）"}
    }
  ],
  "relations": [
    {"fromName": "人物 A 的正式姓名", "relation": "关系，如 师徒/父子/仇敌", "toName": "人物 B 的正式姓名", "confidence": 0-1, "evidence": {"chapterNo": 数字, "quote": "原文短句"}}
  ],
  "world": [
    {"name": "设定条目名（地点/组织/规则/物品）", "rule": "规则或描述", "taboo": "禁忌/限制（没有则 null）", "evidence": {"chapterNo": 数字, "quote": "原文短句"}}
  ],
  "style": {
    "pov": "叙事视角，如 第三人称限知/第一人称",
    "paragraphRhythm": "段落节奏的简短描述（长段/短段/对话密集等）",
    "features": ["3-6 条从原文归纳的可执行文风特征（句长倾向、对话密度、用词习惯等），以原文实际特征为准，不预设具体数值"],
    "samples": ["2-5 段原文原句，每段 50-200 字，用于后续声线锚定"],
    "metaphorDensity": 比喻密度（每千字比喻次数，数字或 null）,
    "idiomDensity": 成语密度（每千字成语次数，数字或 null）
  }
}

规则：
1. 只写正文里有依据的内容；没有依据就填 null 或空数组，禁止编造。
2. 同一人物多次出现只输出一条，别名放进 aliases。
3. 关系必须用 characters 中出现过的正式姓名；不确定的关系不要写。
4. **文风部分禁止复述情节、角色名、专名与具体事件**；只描述语言层面的可执行特征。
5. style 若本章样本不足（例如只有几百字），可以返回 null。
6. **禁止省略**：每个字段都要写出完整值或 null；不允许用 "..."、"…"、"等等"、"其余略" 之类占位符代替内容，也不允许因为太长就少写几个数组元素——省略一行会让整份 JSON 语法不合法，本章档案直接作废。`;

export function buildArchiveUserPrompt(input: {
  readonly chapterNo: number;
  readonly title: string | null;
  readonly body: string;
}): string {
  const title = input.title === null || input.title === '' ? '' : `《${input.title}》`;
  return `章节：第 ${String(input.chapterNo)} 章${title}\n\n正文：\n${input.body}`;
}
