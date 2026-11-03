/**
 * 档案 JSON 解析与省略号修补的单测：
 * ① 合法输入不受修补路径影响；
 * ② 模型偷懒写的占位行被剔除后整章可 salvage；
 * ③ **假阳性防护**：数组里合法的整行字符串（style.samples）绝不能被当占位删掉；
 * ④ 真坏的 JSON 仍然失败，并且回报的是原始错误（修补不吞异常）。
 */
import { describe, expect, it } from 'vitest';
import { parseArchiveJson, repairElisions } from './parse';

describe('① 合法输入', () => {
  it('结构完整时按原样解析，修补路径不介入', () => {
    const text =
      '{"plotSummary":"梗概","characters":[{"name":"林晚","aliases":["晚丫头"],"confidence":0.9}],' +
      '"relations":[],"world":[],"style":{"pov":"第三人称","samples":["句子一。","句子二。"]}}';
    const parsed = parseArchiveJson(text, 1);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.characters[0]?.aliases).toEqual(['晚丫头']);
    expect(parsed.value.style?.samples).toEqual(['句子一。', '句子二。']);
  });

  it('repairElisions 对合法 JSON 是恒等变换', () => {
    const text = [
      '{',
      '  "characters": [',
      '    {"name": "林晚", "aliases": ["晚丫头"]}',
      '  ],',
      '  "style": {',
      '    "samples": [',
      '      "甲段原文。",',
      '      "乙段原文。"',
      '    ]',
      '  }',
      '}',
    ].join('\n');
    expect(repairElisions(text)).toBe(text);
  });
});

describe('② 省略号占位的修补', () => {
  it('对象里裸占位行被剔除，其余字段照常入库（实测 ch14 的形状）', () => {
    const text = [
      '{',
      '  "plotSummary": "陈斌带澹台月回家",',
      '  "characters": [',
      '    {',
      '      "name": "李青",',
      '      "aliases": ["李叔叔", "爸"],',
      '      "..."',
      '    }',
      '  ],',
      '  "relations": [],',
      '  "world": []',
      '}',
    ].join('\n');
    const parsed = parseArchiveJson(text, 14);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.plotSummary).toBe('陈斌带澹台月回家');
    expect(parsed.value.characters[0]?.name).toBe('李青');
    expect(parsed.value.characters[0]?.aliases).toEqual(['李叔叔', '爸']);
  });

  it('各种占位写法都能识别：省略号、中文省略、etc', () => {
    for (const placeholder of ['"..."', '"…"', '"等等"', '"其余略"', '"etc."', '"省略若干"']) {
      const text = `{\n  "plotSummary": "x",\n  "characters": [],\n  "relations": [],\n  "world": [],\n  ${placeholder}\n}`;
      const parsed = parseArchiveJson(text, 1);
      expect(parsed.ok, `占位写法 ${placeholder} 应被修补`).toBe(true);
    }
  });
});

describe('③ 假阳性防护', () => {
  it('数组里合法的整行字符串不被删（样本段每行一条原文）', () => {
    const text = [
      '{',
      '  "characters": [],',
      '  "relations": [],',
      '  "world": [],',
      '  "style": {',
      '    "samples": [',
      '      "林晚推开档案馆的门。",',
      '      "沈鸦站在窗边。"',
      '    ]',
      '  }',
      '}',
    ].join('\n');
    const parsed = parseArchiveJson(text, 1);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.style?.samples).toEqual(['林晚推开档案馆的门。', '沈鸦站在窗边。']);
  });

  it('带冒号的正常字段行不受影响（哪怕值里全是点）', () => {
    const parsed = parseArchiveJson('{"characters":[],"relations":[],"world":[],"plotSummary":"..."}', 1);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.plotSummary).toBe('...');
  });
});

describe('④ 真坏 JSON 不硬救', () => {
  it('缺冒号的语法错误修补不掉 → 仍失败，且回报原始错误', () => {
    const parsed = parseArchiveJson('{"name" "林晚", "aliases": [}', 1);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.reason).toContain('json:');
  });

  it('没有 JSON 对象时直接判 no-json-object', () => {
    expect(parseArchiveJson('抱歉，我无法抽取。', 1)).toEqual({ ok: false, reason: 'no-json-object' });
  });
});
