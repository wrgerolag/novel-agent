/**
 * QA-04 抽样准备单测：固定 seed 可复现、50+50 抽样、盲评表不泄露来源、复判 30 段、输入不足告警。
 */
import { describe, expect, it } from 'vitest';
import { countChars, prepareQa04, type RawSegment } from './qa04-prepare';

function pool(source: 'ai' | 'human', count: number, chars = 2_000): RawSegment[] {
  return Array.from({ length: count }, (_, index) => ({
    source,
    name: `${source}-${String(index + 1).padStart(3, '0')}.txt`,
    text: `第${String(index)}段。`.repeat(Math.ceil(chars / 5)),
  }));
}

describe('QA-04 抽样准备', () => {
  it('同 seed 完全可复现；不同 seed 打乱结果不同', () => {
    const inputs = [...pool('ai', 60), ...pool('human', 60)];
    const first = prepareQa04(inputs, { seed: 20261022 });
    const second = prepareQa04(inputs, { seed: 20261022 });
    const other = prepareQa04(inputs, { seed: 7 });
    expect(first.worksheetCsv).toBe(second.worksheetCsv);
    expect(first.answerKeyJson).toBe(second.answerKeyJson);
    expect(first.retestCsv).toBe(second.retestCsv);
    expect(other.worksheetCsv).not.toBe(first.worksheetCsv);
  });

  it('抽 50 AI + 50 本人，ID 连续，工作表不泄露来源', () => {
    const prepared = prepareQa04([...pool('ai', 60), ...pool('human', 60)], { seed: 20261022 });
    expect(prepared.segments).toHaveLength(100);
    expect(prepared.segments.filter((segment) => segment.source === 'ai')).toHaveLength(50);
    expect(prepared.segments.filter((segment) => segment.source === 'human')).toHaveLength(50);
    expect(prepared.segments[0]?.id).toBe('S001');
    expect(prepared.segments[99]?.id).toBe('S100');
    expect(new Set(prepared.segments.map((segment) => segment.id)).size).toBe(100);

    const firstLine = prepared.worksheetCsv.split('\n')[0];
    expect(firstLine).toBe('segment_id,chars,verdict,notes');
    expect(prepared.worksheetCsv).not.toContain('human');
    expect(prepared.worksheetCsv).not.toContain('source');

    const key = JSON.parse(prepared.answerKeyJson) as {
      seed: number;
      segments: { id: string; source: string; originalName: string }[];
    };
    expect(key.seed).toBe(20261022);
    expect(key.segments).toHaveLength(100);
    expect(key.segments[0]?.originalName).toMatch(/^(ai|human)-/u);
  });

  it('复判表固定抽 30 段、去重且按 ID 排序', () => {
    const prepared = prepareQa04([...pool('ai', 50), ...pool('human', 50)], { seed: 20261022 });
    const lines = prepared.retestCsv.trim().split('\n');
    expect(lines[0]).toBe('segment_id,round2');
    const ids = lines.slice(1).map((line) => line.split(',')[0] as string);
    expect(ids).toHaveLength(30);
    expect(new Set(ids).size).toBe(30);
    expect([...ids].sort()).toEqual(ids);
    const all = new Set(prepared.segments.map((segment) => segment.id));
    expect(ids.every((id) => all.has(id))).toBe(true);
  });

  it('输入不足时全部使用并告警；字数偏离也告警', () => {
    const prepared = prepareQa04([...pool('ai', 10, 1_000), ...pool('human', 8, 4_000)], { seed: 20261022 });
    expect(prepared.segments).toHaveLength(18);
    expect(prepared.warnings.some((warning) => warning.includes('AI 段不足'))).toBe(true);
    expect(prepared.warnings.some((warning) => warning.includes('本人段不足'))).toBe(true);
    expect(prepared.warnings.some((warning) => warning.includes('字数区间偏离'))).toBe(true);
  });

  it('重复文本给出告警，避免同一段被双份计入', () => {
    const duplicated: RawSegment = { source: 'human', name: 'human-copy.txt', text: '相同的段落。'.repeat(500) };
    const prepared = prepareQa04([...pool('ai', 2), ...pool('human', 2), duplicated, { ...duplicated, name: 'human-copy-2.txt' }], {
      seed: 1,
    });
    expect(prepared.warnings.some((warning) => warning.includes('重复文本'))).toBe(true);
  });

  it('字符数口径：去空白、保留标点', () => {
    expect(countChars('你 好\n世界。')).toBe(5);
  });
});
