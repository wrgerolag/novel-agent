/**
 * 参考书「抽样快速建档」（2026-11-06）。
 *
 * 背景：逐章抽取是**每章一次模型调用**（本机 40–100 秒/章，单批上限 200 章），
 * 一本几百章的书要跑几小时；而新建向导第 3 步只是「有个档案打底」，
 * 作者往往在等档案时就被锁死在这一步。
 *
 * 抽样模式只读画像原料（书名 + 按位置均匀抽的章节标题 ≤40 条 + 5 段正文节选 ≤400 字/段，
 * 约 3000 字，与 `ref_profiles` 同源），一次调用产出人物/关系/世界观草案：
 * - 快：本机 9B 一次 1–3 分钟，整本从「小时级」降到「分钟级」；
 * - 诚实：抽样看不到首次出场章号与原文出处，`evidence` 一律清空、`confidence` 封顶 0.6，
 *   不让草案冒充逐章证据；要更完整再走「逐章精抽」。
 *
 * 输出字段与逐章抽取（`parse.ts`）保持一致，直接复用 `parseArchiveJson`；
 * 差别只在提示词来源与后处理（`sampledExtraction`）。
 */
'use strict';

import type { ArchiveExtraction } from './types';

/** 抽样草案的把握上限：没有逐章证据，不允许给高置信度。 */
export const QUICK_ARCHIVE_CONFIDENCE_CAP = 0.6;

export const QUICK_ARCHIVE_SYSTEM_PROMPT = `你是长篇小说档案抽取器（抽样模式）。输入不是全书正文，而是「书名 + 按位置均匀抽样的章节标题 + 若干段正文节选」。任务：据此归纳主要人物、人物关系与世界观条目，给作者一份写作前的档案草案。

只输出一个 JSON 对象，不要输出任何解释、前言或 Markdown 围栏。字段：
{
  "plotSummary": "全书主线梗概（不超过 200 字，写事件不写评价）或 null",
  "characters": [
    {
      "name": "必填，原文中的正式姓名/称呼",
      "aliases": ["原文出现过的其他称呼、绰号、简称"],
      "role": "身份/职业/立场，可为 null",
      "identity": "与主角或他人的关系、阵营，可为 null",
      "traits": "性格关键词，逗号分隔，可为 null",
      "speech": "说话习惯（口癖、语气、用词），可为 null"
    }
  ],
  "relations": [
    {"fromName": "人物 A 的正式姓名", "relation": "关系，如 师徒/父子/仇敌", "toName": "人物 B 的正式姓名"}
  ],
  "world": [
    {"name": "设定条目名（地点/组织/规则/物品/境界体系）", "rule": "规则或描述", "taboo": "禁忌/限制（没有则 null）"}
  ]
}

规则：
1. 只写抽样材料里有依据的内容；没有依据就填 null 或空数组，禁止编造。
2. 人物只保留反复出现或推动主线的主要角色（最多 12 条），同一人物只输出一条，别名放进 aliases。
3. 关系必须用 characters 中出现过的正式姓名；不确定的关系不要写（最多 15 条）。
4. 世界观条目最多 12 条，优先写影响剧情走向的规则与限制。
5. 抽样材料看不到首次出场章号与原文出处：不要输出 firstChapterNo 与 evidence 字段（输出也会被清空）。
6. 不要输出 style 字段——几条节选不足以估计文风密度。
7. 禁止省略：每个字段都要写出完整值或 null；不允许用 "..."、"…"、"等等"、"其余略" 占位。`;

/**
 * 拼装抽样建档的用户消息：书名 → 章节标题 → 正文节选。
 * 标题与节选都是「按位置均匀抽」的，开头/中段/结尾都有代表，
 * 而不是只喂前几章（那会把全书画像压成开篇画像）。
 */
export function buildQuickArchiveUserPrompt(source: {
  readonly title: string;
  readonly chapterTitles: readonly string[];
  readonly excerpts: readonly string[];
}): string {
  const lines: string[] = [`《${source.title.trim() === '' ? '未命名' : source.title.trim()}》`];
  const titles = source.chapterTitles.map((item) => item.trim()).filter((item) => item !== '');
  if (titles.length > 0) {
    lines.push('', `章节标题（按位置抽样，共 ${String(titles.length)} 条）：`);
    titles.forEach((title, index) => {
      lines.push(`${String(index + 1)}. ${title.slice(0, 60)}`);
    });
  }
  const excerpts = source.excerpts.map((item) => item.trim()).filter((item) => item !== '');
  if (excerpts.length > 0) {
    lines.push('', `正文节选（按位置抽样，共 ${String(excerpts.length)} 段）：`);
    excerpts.forEach((excerpt, index) => {
      lines.push(`【节选 ${String(index + 1)}】`, excerpt.slice(0, 600), '----');
    });
  }
  lines.push('', '请按系统提示的 JSON 结构输出这份抽样档案。');
  return lines.join('\n');
}

/**
 * 抽样后处理：清空逐章证据、置信度封顶。
 *
 * 不这么做的话，模型会照着逐章提示词的惯性编 `chapterNo` 与 `quote`——
 * 抽样根本没读那一章，编出来的出处比没有出处更危险（作者会拿它去核对原文）。
 */
export function sampledExtraction(extraction: ArchiveExtraction): ArchiveExtraction {
  const cap = (value: number | null): number | null =>
    value === null ? null : Math.min(value, QUICK_ARCHIVE_CONFIDENCE_CAP);
  return {
    plotSummary: extraction.plotSummary,
    characters: extraction.characters.map((character) => ({
      ...character,
      confidence: cap(character.confidence),
      evidence: null,
    })),
    relations: extraction.relations.map((relation) => ({
      ...relation,
      confidence: cap(relation.confidence),
      evidence: null,
    })),
    world: extraction.world.map((item) => ({ ...item, evidence: null })),
    // 抽样不产文风（几条节选估不出密度）；即使模型硬写也丢掉
    style: null,
  };
}
