/**
 * 题材模板清单的口径测试：
 * 条数与字段完整性——模板是向导预填的唯一来源，缺字段会让预填静默少填；
 * 类型候选必须由模板派生（增删模板时「类型」候选自动跟着变）。
 */
'use strict';

import { describe, expect, it } from 'vitest';
import { GENRE_TEMPLATES, TEMPLATE_GENRES } from './index';

describe('GENRE_TEMPLATES', () => {
  it('18 条：原有 13 条 + 女尊 / 武侠 / 高武 + 性转 / 变身', () => {
    expect(GENRE_TEMPLATES).toHaveLength(18);
    const ids = GENRE_TEMPLATES.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(
      expect.arrayContaining(['matriarchy', 'wuxia', 'gaowu', 'genderswap', 'transformation']),
    );
  });

  it('每条字段齐全、篇幅为正、仿写强度只在三档内', () => {
    for (const template of GENRE_TEMPLATES) {
      expect(template.id).not.toBe('');
      expect(template.label.trim()).not.toBe('');
      expect(template.genre.trim()).not.toBe('');
      expect(template.pov.trim()).not.toBe('');
      expect(template.audience.trim()).not.toBe('');
      expect(template.taboos.trim()).not.toBe('');
      expect(Number.isInteger(template.lengthTarget) && template.lengthTarget > 0).toBe(true);
      expect(['light', 'medium', 'heavy']).toContain(template.imitationStrength);
    }
  });

  it('类型候选由模板派生：去重且包含历史新增与本次新增题材', () => {
    expect(new Set(TEMPLATE_GENRES).size).toBe(TEMPLATE_GENRES.length);
    expect(TEMPLATE_GENRES).toEqual(expect.arrayContaining(['女尊', '武侠', '高武', '性转', '变身']));
  });
});
