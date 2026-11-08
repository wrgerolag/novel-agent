/**
 * 续写书名的纯规则（PRD FR-12 命名口径）。
 *
 * 钉三件事：①两种自动定法在没选源书时定不出名字（返回空串，由界面提示），
 * ②「原名 + 续写」的后缀只有一层，③改回「沿用原名」能把后缀去掉。
 */
import { describe, expect, it } from 'vitest';

import {
  SEQUEL_TITLE_MODES,
  resolveSequelTitle,
  sequelTitleLabel,
  sequelTitleNeedsSource,
} from './sequel-title';

describe('续写书名定法', () => {
  it('沿用原名与「原名 + 续写」都跟着源书走', () => {
    expect(resolveSequelTitle({ mode: 'origin', sourceTitle: ' 御兽契约录 ' })).toBe('御兽契约录');
    expect(resolveSequelTitle({ mode: 'originSuffix', sourceTitle: '御兽契约录' })).toBe('御兽契约录 · 续写');
  });

  it('没选源书时定不出名字：返回空串，不塞占位名', () => {
    for (const mode of ['origin', 'originSuffix'] as const) {
      expect(resolveSequelTitle({ mode, sourceTitle: '   ' })).toBe('');
      expect(resolveSequelTitle({ mode, sourceTitle: null })).toBe('');
    }
    // 只有「自己起」不依赖源书
    expect(sequelTitleNeedsSource('custom')).toBe(false);
    expect(resolveSequelTitle({ mode: 'custom', sourceTitle: null, custom: ' 归墟 ' })).toBe('归墟');
  });

  it('后缀不叠加：拿「X · 续写」当源书再点一次「原名 + 续写」仍是原名那一层', () => {
    expect(resolveSequelTitle({ mode: 'originSuffix', sourceTitle: '御兽契约录 · 续写' })).toBe('御兽契约录 · 续写');
    // 去掉后缀回到原名，作者能在两种定法之间来回切而不变成长串
    expect(resolveSequelTitle({ mode: 'origin', sourceTitle: '御兽契约录 · 续写' })).toBe('御兽契约录');
  });

  it('三种定法各有中文名，且顺序固定（界面按这个顺序排）', () => {
    expect(SEQUEL_TITLE_MODES).toEqual(['origin', 'originSuffix', 'custom']);
    expect(SEQUEL_TITLE_MODES.map(sequelTitleLabel)).toEqual(['沿用原名', '原名 + 续写', '自己起']);
  });
});
