/**
 * 续写的书名怎么定（PRD FR-12 命名口径）。
 *
 * 续写的正文本来就来自一本有书名的书，逼作者再编一个名字是多余劳动；
 * 但一律沿用原名又会让作品库出现两本同名、界面分不清「哪本是我接着写的」。
 * 所以给三个确定选项：沿用原名、原名 + 续写、自己起。
 *
 * 定不出名字时返回**空串**并由界面提示，不塞「未命名作品」这类占位名：
 * 占位名会一路留在作品库里，作者事后想不起来改。
 */

export type SequelTitleMode = 'origin' | 'originSuffix' | 'custom';

/** 续写本与原书同名时加在书名后面的标记。两处界面共用，不各写一份。 */
export const SEQUEL_TITLE_SUFFIX = ' · 续写';

export const SEQUEL_TITLE_MODES: readonly SequelTitleMode[] = ['origin', 'originSuffix', 'custom'];

const SEQUEL_TITLE_LABELS: Readonly<Record<SequelTitleMode, string>> = {
  origin: '沿用原名',
  originSuffix: '原名 + 续写',
  custom: '自己起',
};

export function sequelTitleLabel(mode: SequelTitleMode): string {
  return SEQUEL_TITLE_LABELS[mode];
}

/** 前两种定法要先知到源书书名才定得出来；`custom` 不依赖源书。 */
export function sequelTitleNeedsSource(mode: SequelTitleMode): boolean {
  return mode !== 'custom';
}

export function resolveSequelTitle(input: {
  readonly mode: SequelTitleMode;
  readonly sourceTitle?: string | null;
  readonly custom?: string;
}): string {
  if (input.mode === 'custom') return (input.custom ?? '').trim();
  const source = (input.sourceTitle ?? '').trim();
  if (source === '') return '';
  // 源书自己就叫「X · 续写」时不再叠第二层后缀，否则改名一次多一层。
  const base = source.endsWith(SEQUEL_TITLE_SUFFIX)
    ? source.slice(0, -SEQUEL_TITLE_SUFFIX.length).trim()
    : source;
  return input.mode === 'origin' ? base : `${base}${SEQUEL_TITLE_SUFFIX}`;
}
