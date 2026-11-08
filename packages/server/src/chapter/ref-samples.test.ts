/**
 * L3 样本「无档案」来源的回归锁（A 层）。
 *
 * 两条不能破的口径：
 * ① 只切在句末——半句样本会教出半截话的节奏，而这正是「AI 味」的病灶之一；
 * ② 多本书轮流取——第一本书吃满额度就等于「仿写强度」只对着那一本生效。
 */
import { describe, expect, it } from 'vitest';

import {
  buildStyleSamples,
  shapeStyleSample,
  STYLE_SAMPLE_MAX_CHARS,
  STYLE_SAMPLE_MIN_CHARS,
} from './ref-samples';

function sentence(length: number): string {
  return `${'雨'.repeat(length)}。`;
}

describe('shapeStyleSample', () => {
  it('短于上限时原样返回（只做空白规整）', () => {
    const text = `${sentence(95)}他把信压在砚台下。\r\n\r\n\r\n窗外起了风，檐角的铃一直没有停。`;
    const sample = shapeStyleSample(text);
    expect(sample).toBe(`${sentence(95)}他把信压在砚台下。\n\n窗外起了风，檐角的铃一直没有停。`);
  });

  it('超过上限时切在句末，不留半句', () => {
    const long = `${sentence(120)}${sentence(120)}${sentence(120)}${sentence(120)}`;
    const sample = shapeStyleSample(long);
    expect(sample).not.toBeNull();
    expect((sample as string).length).toBeLessThanOrEqual(STYLE_SAMPLE_MAX_CHARS);
    expect((sample as string).endsWith('。')).toBe(true);
  });

  it('句末后面跟着收尾引号时一起切（不把右引号丢给下一段）', () => {
    const long = `他说：“${'灯'.repeat(230)}。”${sentence(120)}${sentence(120)}`;
    const sample = shapeStyleSample(long) as string;
    expect(sample.endsWith('。”')).toBe(true);
  });

  it('太短的块直接丢弃，不拿一句话充样本', () => {
    expect(shapeStyleSample('灯灭了。')).toBeNull();
    expect(shapeStyleSample('')).toBeNull();
    expect(shapeStyleSample('　'.repeat(STYLE_SAMPLE_MIN_CHARS))).toBeNull();
  });

  it('块首的章标题行被剥掉（标题不是文风，是结构）', () => {
    const sample = shapeStyleSample(`第三章 归途\n${sentence(60)}${sentence(60)}`);
    expect(sample).not.toBeNull();
    expect(sample?.startsWith('第三章')).toBe(false);
  });
});

describe('buildStyleSamples', () => {
  // 每块开头各不相同（真实书里两块不会共享 48 字开头），判重不该把它们误杀
  const blocks = {
    a: [1, 2, 3].map((index) => ({
      refId: 'ref-a',
      chunkId: `a-${String(index)}`,
      body: `甲书第 ${String(index)} 段开头。${sentence(60)}${sentence(60)}`,
    })),
    b: [1, 2].map((index) => ({
      refId: 'ref-b',
      chunkId: `b-${String(index)}`,
      body: `乙书第 ${String(index)} 段开头。${sentence(60)}${sentence(60)}`,
    })),
  };

  it('按本轮流取：3 段额度在两本书之间交替，不让第一本吃满', () => {
    const samples = buildStyleSamples([...blocks.a, ...blocks.b], { limit: 3 });
    expect(samples).toHaveLength(3);
    expect(samples[0]).toContain('甲书第 1 段');
    expect(samples[1]).toContain('乙书第 1 段');
    expect(samples[2]).toContain('甲书第 2 段');
  });

  it('额度为 0 时不取样（轻档之外也用得上这条短路）', () => {
    expect(buildStyleSamples([...blocks.a], { limit: 0 })).toEqual([]);
  });

  it('块不够时能给多少给多少，不报错也不重复', () => {
    const samples = buildStyleSamples(blocks.b, { limit: 5 });
    expect(samples).toHaveLength(2);
    expect(new Set(samples).size).toBe(2);
  });

  it('相邻块的 80 字重叠不会产出两条几乎一样的样本', () => {
    // 真重叠的样子：后一块的开头 = 前一块的结尾（切块 500/80 的产物）
    const tail = `${sentence(70)}同一段结尾。`;
    const first = `${sentence(80)}${tail}`;
    const second = `${tail}${sentence(80)}`;
    const samples = buildStyleSamples(
      [
        { refId: 'ref-a', chunkId: 'x1', body: first },
        { refId: 'ref-a', chunkId: 'x2', body: second },
      ],
      { limit: 2 },
    );
    expect(samples).toHaveLength(1);
  });

  it('太短的块被跳过，额度让给后面能用的块', () => {
    const samples = buildStyleSamples(
      [
        { refId: 'ref-a', chunkId: 'tiny', body: '灯灭了。' },
        { refId: 'ref-a', chunkId: 'ok', body: `${sentence(60)}可用的一段。${sentence(60)}` },
      ],
      { limit: 1 },
    );
    expect(samples).toHaveLength(1);
    expect(samples[0]).toContain('可用的一段');
  });
});
