/**
 * 确定性校对层（批次 6.1）：不花 token 的四类检查。
 *
 * 1) 错字/别字：内置高置信度词表，只收「几乎不可能是刻意用法」的条目；
 * 2) 相邻重复：「他他」「走了进来走了进来」这类复制粘贴痕迹；
 * 3) 重复标点：「。。」「！！！！」；
 * 4) 个人口头禅：**从作者自己的历史稿件学**，不用通用词库——通用库会把作家的风格判成毛病。
 *
 * 全部纯函数、确定性输出；误报用 severity=hint，让作者用「忽略」回流，不做拦截。
 */
'use strict';

export type ProofreadKind = 'typo' | 'adjacent_repeat' | 'punctuation_repeat' | 'pet_phrase';

export interface ProofreadIssue {
  readonly kind: ProofreadKind;
  readonly severity: 'hint' | 'warn';
  readonly spanStart: number;
  readonly spanEnd: number;
  readonly quote: string;
  /** 错字给正确写法；其它类为 null。 */
  readonly suggestion: string | null;
  readonly evidence: Record<string, unknown>;
}

/** 高置信度错字表：只收「错写法基本不成立」的条目，宁少勿滥。 */
export const TYPO_PAIRS: ReadonlyArray<{ readonly wrong: string; readonly right: string }> = [
  { wrong: '按耐不住', right: '按捺不住' },
  { wrong: '迫不急待', right: '迫不及待' },
  { wrong: '一如继往', right: '一如既往' },
  { wrong: '变本加利', right: '变本加厉' },
  { wrong: '再接再励', right: '再接再厉' },
  { wrong: '谈笑风声', right: '谈笑风生' },
  { wrong: '人才倍出', right: '人才辈出' },
  { wrong: '甘败下风', right: '甘拜下风' },
  { wrong: '自抱自弃', right: '自暴自弃' },
  { wrong: '走头无路', right: '走投无路' },
  { wrong: '默守成规', right: '墨守成规' },
  { wrong: '委屈求全', right: '委曲求全' },
  { wrong: '脍灸人口', right: '脍炙人口' },
  { wrong: '声名雀起', right: '声名鹊起' },
  { wrong: '再所不惜', right: '在所不惜' },
  { wrong: '一言九顶', right: '一言九鼎' },
  { wrong: '出奇不意', right: '出其不意' },
  { wrong: '不径而走', right: '不胫而走' },
  { wrong: '病入膏盲', right: '病入膏肓' },
  { wrong: '望而怯步', right: '望而却步' },
  { wrong: '察颜观色', right: '察言观色' },
  { wrong: '相形见拙', right: '相形见绌' },
  { wrong: '一愁莫展', right: '一筹莫展' },
  { wrong: '记忆尤新', right: '记忆犹新' },
  { wrong: '犹豫不绝', right: '犹豫不决' },
  { wrong: '心无旁鹜', right: '心无旁骛' },
  { wrong: '淋漓尽至', right: '淋漓尽致' },
  { wrong: '寒喧', right: '寒暄' },
  { wrong: '严竣', right: '严峻' },
  { wrong: '雾蔼', right: '雾霭' },
];

/** 口头禅学习时要跳过的功能词：它们高频是汉语常态，不是毛病。 */
const STOP_NGRAMS = new Set([
  '的', '了', '是', '在', '和', '就', '也', '不', '有', '他', '她', '它', '我', '你',
  '一个', '自己', '什么', '没有', '知道', '时候', '这样', '那样', '因为', '所以',
  '但是', '如果', '已经', '还是', '可以', '这个', '那个', '我们', '他们', '她们',
  '起来', '出来', '下来', '过去', '过来', '一样', '不是', '就是', '只是', '然后',
]);

function collectMatches(
  text: string,
  pattern: RegExp,
  build: (match: RegExpExecArray) => ProofreadIssue | null,
): ProofreadIssue[] {
  const out: ProofreadIssue[] = [];
  // 每条规则独立克隆，避免 g 正则 lastIndex 串味
  const regex = new RegExp(pattern.source, pattern.flags);
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const issue = build(match);
    if (issue !== null) out.push(issue);
    if (match[0].length === 0) regex.lastIndex += 1;
  }
  return out;
}

/** 从作者自己的稿件里学口头禅：跨 ≥2 章、总量 ≥8 次的 2–4 字片段。 */
export function learnPetPhrases(bodies: readonly string[], limit = 12): string[] {
  const counts = new Map<string, { total: number; chapters: Set<number> }>();
  bodies.forEach((body, chapterIndex) => {
    // 只保留汉字，避免标点把同一短语切碎
    const clean = body.replace(/[^\u4e00-\u9fa5]/gu, '');
    for (let size = 2; size <= 4; size += 1) {
      for (let i = 0; i + size <= clean.length; i += 1) {
        const gram = clean.slice(i, i + size);
        if (STOP_NGRAMS.has(gram)) continue;
        const entry = counts.get(gram) ?? { total: 0, chapters: new Set<number>() };
        entry.total += 1;
        entry.chapters.add(chapterIndex);
        counts.set(gram, entry);
      }
    }
  });

  const ranked = [...counts.entries()]
    .filter(([gram, entry]) => entry.total >= 8 && entry.chapters.size >= 2 && !STOP_NGRAMS.has(gram))
    .sort((a, b) => (b[1].total - a[1].total) || (b[0].length - a[0].length));

  // 长片段优先，去掉被更长片段完全覆盖的短片段（避免「说道」和「说道说道」同时报）
  const picked: string[] = [];
  for (const [gram] of ranked) {
    if (picked.some((existing) => existing.includes(gram))) continue;
    picked.push(gram);
    if (picked.length >= limit) break;
  }
  return picked;
}

export interface ProofreadOptions {
  /** 从作者历史稿件学到的口头禅；不传则跳过该类检查。 */
  readonly petPhrases?: readonly string[];
}

export function detectProofreadIssues(body: string, options: ProofreadOptions = {}): ProofreadIssue[] {
  const issues: ProofreadIssue[] = [];

  // 1) 错字
  for (const pair of TYPO_PAIRS) {
    let from = 0;
    for (;;) {
      const index = body.indexOf(pair.wrong, from);
      if (index < 0) break;
      issues.push({
        kind: 'typo',
        severity: 'warn',
        spanStart: index,
        spanEnd: index + pair.wrong.length,
        quote: pair.wrong,
        suggestion: pair.right,
        evidence: { rule: 'typo-dictionary', wrong: pair.wrong, right: pair.right },
      });
      from = index + pair.wrong.length;
    }
  }

  // 2) 相邻重复：≥3 字片段重复一次（「他走进来他走进来」）；1 字只抓人称代词与「的」
  issues.push(...collectMatches(body, /([\u4e00-\u9fa5]{3,6})\1/gu, (match) => ({
    kind: 'adjacent_repeat',
    severity: 'warn',
    spanStart: match.index,
    spanEnd: match.index + match[0].length,
    quote: match[0],
    suggestion: match[1] ?? null,
    evidence: { rule: 'duplicated-phrase', unit: match[1] ?? '' },
  })));
  issues.push(...collectMatches(body, /(我|你|他|她|它|的)\1/gu, (match) => ({
    kind: 'adjacent_repeat',
    severity: 'hint',
    spanStart: match.index,
    spanEnd: match.index + match[0].length,
    quote: match[0],
    suggestion: match[1] ?? null,
    evidence: { rule: 'duplicated-char', unit: match[1] ?? '' },
  })));

  // 3) 重复标点（只报 3 个以上，两个句号可能是稿子习惯）
  issues.push(...collectMatches(body, /([，。！？；：、])\1{2,}/gu, (match) => ({
    kind: 'punctuation_repeat',
    severity: 'hint',
    spanStart: match.index,
    spanEnd: match.index + match[0].length,
    quote: match[0],
    suggestion: null,
    evidence: { rule: 'punctuation-run', char: match[1] ?? '', count: match[0].length },
  })));

  // 4) 个人口头禅：本章出现次数明显高于「每 2000 字 3 次」才报，避免短章误伤
  const chars = Math.max(1, body.replace(/\s+/gu, '').length);
  const threshold = Math.max(3, Math.ceil((chars / 2000) * 3));
  for (const phrase of options.petPhrases ?? []) {
    if (phrase.trim() === '') continue;
    let from = 0;
    let count = 0;
    let firstStart = -1;
    let firstEnd = -1;
    for (;;) {
      const index = body.indexOf(phrase, from);
      if (index < 0) break;
      if (firstStart < 0) {
        firstStart = index;
        firstEnd = index + phrase.length;
      }
      count += 1;
      from = index + phrase.length;
    }
    if (count >= threshold && firstStart >= 0) {
      issues.push({
        kind: 'pet_phrase',
        severity: 'hint',
        spanStart: firstStart,
        spanEnd: firstEnd,
        quote: phrase,
        suggestion: null,
        evidence: { rule: 'pet-phrase', phrase, count, chars, threshold },
      });
    }
  }

  return issues.sort((a, b) => a.spanStart - b.spanStart);
}
