/**
 * 半成品导入的一致性体检（FR-12.3 / S1-API-03）。
 *
 * 这是**确定性规则层**，不做语义推断：把「同一主体同一属性出现两个不同取值」
 * 视为矛盾，并保留首次/冲突两处原文与章节定位。它服务于导入后的自动体检，
 * 不替代 S2-AI-03 的 LLM 校验。
 */
'use strict';

export type ManuscriptDimension = 'char' | 'timeline' | 'foreshadow' | 'outline';

export interface ManuscriptChapterInput {
  readonly chapterNo: number;
  readonly title: string;
  readonly body: string;
}

export interface ManuscriptIssueEvidence {
  readonly firstChapterNo: number;
  readonly firstQuote: string;
  readonly firstValue: string;
  readonly laterChapterNo: number;
  readonly laterQuote: string;
  readonly laterValue: string;
  readonly subject: string;
  readonly attribute: string;
}

export interface ManuscriptIssue {
  readonly chapterNo: number;
  readonly dimension: ManuscriptDimension;
  readonly code: string;
  readonly message: string;
  readonly quote: string;
  readonly spanStart: number;
  readonly spanEnd: number;
  readonly evidence: ManuscriptIssueEvidence;
}

interface Occurrence {
  readonly chapterNo: number;
  readonly quote: string;
  readonly value: string;
  readonly spanStart: number;
}

const ATTRIBUTES = [
  '头发',
  '眼睛',
  '左眼',
  '右眼',
  '左手',
  '右手',
  '左手背',
  '右手背',
  '职业',
  '身份',
  '出生地',
  '故乡',
  '年龄',
  '身高',
  '戒指',
  '信封',
  '颜色',
] as const;

const ATTRIBUTE_PATTERN = ATTRIBUTES.join('|');
const RELATIONS = ['妹妹', '姐姐', '哥哥', '弟弟', '妻子', '丈夫', '母亲', '父亲', '朋友', '同事', '上司', '下属'];

function normalizeValue(raw: string): string {
  return raw
    .replace(/[。！？!?；;，,、\s]/gu, '')
    .replace(/^是/gu, '')
    .replace(/的$/gu, '');
}

function dimensionOf(attribute: string): ManuscriptDimension {
  if (attribute === '年龄') return 'timeline';
  return 'char';
}

function sentenceAt(body: string, index: number): { text: string; start: number } {
  let start = index;
  while (start > 0 && !/[。！？!?\n]/u.test(body[start - 1] ?? '')) start -= 1;
  let end = index;
  while (end < body.length && !/[。！？!?]/u.test(body[end] ?? '')) end += 1;
  if (end < body.length) end += 1;
  return { text: body.slice(start, end), start };
}

function makeIssue(
  attribute: string,
  subject: string,
  first: Occurrence,
  later: Occurrence,
): ManuscriptIssue {
  const death = attribute === '存活';
  return {
    chapterNo: later.chapterNo,
    dimension: death ? 'foreshadow' : dimensionOf(attribute),
    code: death ? 'FORESHADOW_UNRESOLVED' : 'CHARACTER_ATTRIBUTE_CONFLICT',
    message: death
      ? `${subject} 已在前文死亡，后续章节再次出场`
      : `${subject} 的${attribute}前后矛盾：${first.value} vs ${later.value}`,
    quote: later.quote,
    spanStart: later.spanStart,
    spanEnd: later.spanStart + later.quote.length,
    evidence: {
      firstChapterNo: first.chapterNo,
      firstQuote: first.quote,
      firstValue: first.value,
      laterChapterNo: later.chapterNo,
      laterQuote: later.quote,
      laterValue: later.value,
      subject,
      attribute,
    },
  };
}

/**
 * 扫描章节并返回矛盾列表（同一主体同一属性第二次出现不同取值）。
 * 死亡后出场只在该主体首次死亡之后检查，避免把回忆/比喻当矛盾。
 */
export function detectManuscriptContradictions(
  chapters: readonly ManuscriptChapterInput[],
): ManuscriptIssue[] {
  const firstByKey = new Map<string, Occurrence>();
  const issues: ManuscriptIssue[] = [];
  const deadSubjects = new Map<string, Occurrence>();
  const seenLaterDeath = new Set<string>();

  const record = (
    key: string,
    attribute: string,
    subject: string,
    occurrence: Occurrence,
  ): void => {
    const first = firstByKey.get(key);
    if (first === undefined) {
      firstByKey.set(key, occurrence);
      return;
    }
    if (normalizeValue(first.value) === normalizeValue(occurrence.value)) return;
    issues.push(makeIssue(attribute, subject, first, occurrence));
  };

  for (const chapter of chapters) {
    const body = chapter.body;

    for (const match of body.matchAll(
      new RegExp(`([\\u4e00-\\u9fa5]{2,6})的(${ATTRIBUTE_PATTERN})(?:是|为)([^。！？\\n]{1,24})`, 'gu'),
    )) {
      const subject = match[1] ?? '';
      const attribute = match[2] ?? '';
      const value = normalizeValue(match[3] ?? '');
      if (subject === '' || attribute === '' || value === '') continue;
      const quote = match[0];
      record(`${subject}|${attribute}`, attribute, subject, {
        chapterNo: chapter.chapterNo,
        quote,
        value,
        spanStart: match.index ?? 0,
      });
    }

    for (const match of body.matchAll(
      /([\u4e00-\u9fa5]{2,4})今年([0-9零〇一二三四五六七八九十百两]{1,6})岁/gu,
    )) {
      const subject = match[1] ?? '';
      const value = `${match[2] ?? ''}岁`;
      record(`${subject}|年龄`, '年龄', subject, {
        chapterNo: chapter.chapterNo,
        quote: match[0],
        value,
        spanStart: match.index ?? 0,
      });
    }

    for (const match of body.matchAll(
      /([\u4e00-\u9fa5]{2,4})身高([0-9零〇一二三四五六七八九十百两米公分.]{2,12})/gu,
    )) {
      const subject = match[1] ?? '';
      const value = match[2] ?? '';
      record(`${subject}|身高`, '身高', subject, {
        chapterNo: chapter.chapterNo,
        quote: match[0],
        value,
        spanStart: match.index ?? 0,
      });
    }

    for (const match of body.matchAll(
      new RegExp(
        `([\\u4e00-\\u9fa5]{2,4})是([\\u4e00-\\u9fa5]{2,4})的(${RELATIONS.join('|')})`,
        'gu',
      ),
    )) {
      const subject = match[1] ?? '';
      const other = match[2] ?? '';
      const relation = match[3] ?? '';
      record(`${subject}|关系|${other}`, '关系', subject, {
        chapterNo: chapter.chapterNo,
        quote: match[0],
        value: relation,
        spanStart: match.index ?? 0,
      });
    }

    for (const match of body.matchAll(
      /([\u4e00-\u9fa5]{2,8})(藏在|放在|埋在)([^。！？\n]{1,24})/gu,
    )) {
      const subject = match[1] ?? '';
      const verb = match[2] ?? '';
      const value = normalizeValue(match[3] ?? '');
      if (subject === '' || value === '') continue;
      record(`${subject}|位置`, '位置', subject, {
        chapterNo: chapter.chapterNo,
        quote: match[0],
        value: `${verb}${value}`,
        spanStart: match.index ?? 0,
      });
    }

    for (const match of body.matchAll(/([\u4e00-\u9fa5]{2,4})死了/gu)) {
      const subject = match[1] ?? '';
      if (subject === '' || deadSubjects.has(subject)) continue;
      deadSubjects.set(subject, {
        chapterNo: chapter.chapterNo,
        quote: match[0],
        value: '死亡',
        spanStart: match.index ?? 0,
      });
    }
    for (const [subject, death] of deadSubjects) {
      if (death.chapterNo === chapter.chapterNo || seenLaterDeath.has(subject)) continue;
      const mention = new RegExp(`${subject}(推门|走进|说道|笑道|站起|看向|回头|点头)`, 'u').exec(body);
      if (mention === null) continue;
      seenLaterDeath.add(subject);
      const sentence = sentenceAt(body, mention.index);
      issues.push(
        makeIssue('存活', subject, death, {
          chapterNo: chapter.chapterNo,
          quote: sentence.text,
          value: '再次出场',
          spanStart: sentence.start,
        }),
      );
    }
  }

  return issues.sort((a, b) => a.chapterNo - b.chapterNo || a.spanStart - b.spanStart);
}
