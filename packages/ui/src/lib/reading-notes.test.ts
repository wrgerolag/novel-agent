// @vitest-environment node
/**
 * 批注段落定位（7.2 补漏）：对不上就 null，不按比例猜。
 */
import { describe, expect, it } from 'vitest';

import { locateParagraph, splitReadingParagraphs } from './reading-notes';

const BODY = '第一段：雨落在瓦上。\n\n第二段：她推开档案馆的门。\n\n第三段：抽屉里只有一封信。';

describe('locateParagraph', () => {
  it('找到引文所在段落（0 起）', () => {
    expect(locateParagraph(BODY, '她推开档案馆的门')).toBe(1);
    expect(locateParagraph(BODY, '只有一封信')).toBe(2);
  });

  it('空引文/找不到时返回 null', () => {
    expect(locateParagraph(BODY, '   ')).toBeNull();
    expect(locateParagraph(BODY, '海面上的雾')).toBeNull();
  });

  it('段落切分与阅读页渲染同口径（空行、前后空白）', () => {
    expect(splitReadingParagraphs('  A  \n\n\n B \n')).toEqual(['A', 'B']);
  });
});
