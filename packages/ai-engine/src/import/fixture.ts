/**
 * QA-04 ⑤ 半成品导入数据集（固定 seed、可复现）：20 章 / 约 15 万字 / 12 处人工植入矛盾。
 *
 * 供 `ops/fixtures-import.ts` 落盘与 S1-API-03 集成测试复用；不写死文件路径。
 */
'use strict';

import { countWords } from '../refs/text';

export interface PlantedContradiction {
  readonly id: string;
  readonly subject: string;
  readonly attribute: string;
  readonly dimension: 'char' | 'timeline' | 'foreshadow' | 'outline';
  readonly first: { readonly chapterNo: number; readonly quote: string };
  readonly later: { readonly chapterNo: number; readonly quote: string };
}

export interface ManuscriptChapterFixture {
  readonly chapterNo: number;
  readonly title: string;
  readonly body: string;
}

export interface ManuscriptFixture {
  readonly text: string;
  readonly chapters: readonly ManuscriptChapterFixture[];
  readonly gold: {
    readonly chapterCount: number;
    readonly wordCount: number;
    readonly contradictions: readonly PlantedContradiction[];
  };
}

const FILLER =
  '风从山谷吹来，带着潮湿的草木气息。众人沿着石阶缓缓前行，谁也没有说话。远处钟声响起，惊起一群灰鸟。';

const TITLES = [
  '雨停之后',
  '匿名档案',
  '钟楼的回声',
  '修复师的手记',
  '北川来信',
  '旧疤',
  '同一屋檐',
  '红色信封',
  '银白清晨',
  '灰蓝色的眼睛',
  '第三十一页',
  '一米七五',
  '保安的夜班',
  '临江旧事',
  '光滑的手背',
  '妻子',
  '蓝色的信',
  '深黑的瞳孔',
  '钟楼台阶',
  '最后一封信',
];

const PLANTED: readonly (PlantedContradiction & {
  readonly firstText: string;
  readonly laterText: string;
})[] = [
  {
    id: 'hair-color',
    subject: '林晚',
    attribute: '头发',
    dimension: 'char',
    first: { chapterNo: 1, quote: '林晚的头发是黑色。' },
    later: { chapterNo: 9, quote: '林晚的头发是银白色。' },
    firstText: '林晚的头发是黑色。',
    laterText: '林晚的头发是银白色。',
  },
  {
    id: 'age',
    subject: '林晚',
    attribute: '年龄',
    dimension: 'timeline',
    first: { chapterNo: 2, quote: '林晚今年二十七岁。' },
    later: { chapterNo: 11, quote: '林晚今年三十一岁。' },
    firstText: '林晚今年二十七岁。',
    laterText: '林晚今年三十一岁。',
  },
  {
    id: 'height',
    subject: '周沉',
    attribute: '身高',
    dimension: 'char',
    first: { chapterNo: 3, quote: '周沉身高一米八二。' },
    later: { chapterNo: 12, quote: '周沉身高一米七五。' },
    firstText: '周沉身高一米八二。',
    laterText: '周沉身高一米七五。',
  },
  {
    id: 'profession',
    subject: '周沉',
    attribute: '职业',
    dimension: 'char',
    first: { chapterNo: 4, quote: '周沉的职业是修复师。' },
    later: { chapterNo: 13, quote: '周沉的职业是保安。' },
    firstText: '周沉的职业是修复师。',
    laterText: '周沉的职业是保安。',
  },
  {
    id: 'birthplace',
    subject: '林晚',
    attribute: '出生地',
    dimension: 'char',
    first: { chapterNo: 5, quote: '林晚的出生地是临江。' },
    later: { chapterNo: 14, quote: '林晚的出生地是北川。' },
    firstText: '林晚的出生地是临江。',
    laterText: '林晚的出生地是北川。',
  },
  {
    id: 'scar',
    subject: '林晚',
    attribute: '左手背',
    dimension: 'char',
    first: { chapterNo: 6, quote: '林晚的左手背是光滑的。' },
    later: { chapterNo: 15, quote: '林晚的左手背是凹凸不平的。' },
    firstText: '林晚的左手背是光滑的。',
    laterText: '林晚的左手背是凹凸不平的。',
  },
  {
    id: 'relation',
    subject: '林晚',
    attribute: '关系',
    dimension: 'char',
    first: { chapterNo: 7, quote: '林晚是周沉的妹妹。' },
    later: { chapterNo: 16, quote: '林晚是周沉的妻子。' },
    firstText: '林晚是周沉的妹妹。',
    laterText: '林晚是周沉的妻子。',
  },
  {
    id: 'envelope-color',
    subject: '信封',
    attribute: '颜色',
    dimension: 'char',
    first: { chapterNo: 8, quote: '信封的颜色是红色。' },
    later: { chapterNo: 17, quote: '信封的颜色是蓝色。' },
    firstText: '信封的颜色是红色。',
    laterText: '信封的颜色是蓝色。',
  },
  {
    id: 'eye-color',
    subject: '林晚',
    attribute: '眼睛',
    dimension: 'char',
    first: { chapterNo: 10, quote: '林晚的眼睛是灰蓝色。' },
    later: { chapterNo: 18, quote: '林晚的眼睛是深黑色。' },
    firstText: '林晚的眼睛是灰蓝色。',
    laterText: '林晚的眼睛是深黑色。',
  },
  {
    id: 'key-location',
    subject: '青铜钥匙',
    attribute: '位置',
    dimension: 'char',
    first: { chapterNo: 1, quote: '青铜钥匙藏在钟楼第三级台阶下。' },
    later: { chapterNo: 19, quote: '青铜钥匙藏在图书馆地下室。' },
    firstText: '青铜钥匙藏在钟楼第三级台阶下。',
    laterText: '青铜钥匙藏在图书馆地下室。',
  },
  {
    id: 'ring-material',
    subject: '林晚',
    attribute: '戒指',
    dimension: 'char',
    first: { chapterNo: 3, quote: '林晚的戒指是银的。' },
    later: { chapterNo: 19, quote: '林晚的戒指是铜的。' },
    firstText: '林晚的戒指是银的。',
    laterText: '林晚的戒指是铜的。',
  },
  {
    id: 'dead-reappears',
    subject: '周沉',
    attribute: '存活',
    dimension: 'foreshadow',
    first: { chapterNo: 19, quote: '周沉死了。' },
    later: { chapterNo: 20, quote: '周沉推门走进档案馆。' },
    firstText: '周沉死了。',
    laterText: '周沉推门走进档案馆。',
  },
];

export interface GenerateManuscriptOptions {
  readonly chapters?: number;
  readonly charsPerChapter?: number;
  readonly withHeadings?: boolean;
}

/** 生成固定正文（填充段落无人物/属性词，避免触发规则误报）。 */
export function generateManuscriptFixture(
  options: GenerateManuscriptOptions = {},
): ManuscriptFixture {
  const chapterCount = options.chapters ?? 20;
  const charsPerChapter = options.charsPerChapter ?? 8600;
  const withHeadings = options.withHeadings !== false;
  if (chapterCount < 20) throw new Error('至少需要 20 章才能覆盖 12 处矛盾');

  const inserts = new Map<number, string[]>();
  for (const item of PLANTED) {
    const first = inserts.get(item.first.chapterNo) ?? [];
    first.push(item.firstText);
    inserts.set(item.first.chapterNo, first);
    const later = inserts.get(item.later.chapterNo) ?? [];
    later.push(item.laterText);
    inserts.set(item.later.chapterNo, later);
  }

  const chapters: ManuscriptChapterFixture[] = [];
  for (let chapterNo = 1; chapterNo <= chapterCount; chapterNo += 1) {
    const title = TITLES[chapterNo - 1] ?? `第${String(chapterNo)}卷`;
    const planted = inserts.get(chapterNo) ?? [];
    const plantedText = planted.join('');
    const fillerLength = Math.max(0, charsPerChapter - plantedText.length);
    const filler = FILLER.repeat(Math.ceil(fillerLength / FILLER.length)).slice(0, fillerLength);
    const body = `${plantedText}${filler}`;
    chapters.push({ chapterNo, title, body });
  }

  const text = chapters
    .map((chapter) =>
      withHeadings
        ? `第${String(chapter.chapterNo)}章 ${chapter.title}\n\n${chapter.body}`
        : chapter.body,
    )
    .join('\n\n');

  return {
    text,
    chapters,
    gold: {
      chapterCount,
      wordCount: countWords(text),
      contradictions: PLANTED.map(
        (item): PlantedContradiction => ({
          id: item.id,
          subject: item.subject,
          attribute: item.attribute,
          dimension: item.dimension,
          first: item.first,
          later: item.later,
        }),
      ),
    },
  };
}
