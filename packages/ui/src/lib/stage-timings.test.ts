/** P0-C：阶段耗时纯函数（顺序、占比、最慢段、未登记键）。 */
import { describe, expect, it } from 'vitest';
import { STAGE_LABELS, formatMs, summarizeStages } from './stage-timings';

describe('summarizeStages', () => {
  it('按链路顺序输出并算占比，最慢一段标出', () => {
    const summary = summarizeStages({ writerMs: 60_000, memoryMs: 5_000, auditMs: 5_000 });
    expect(summary.rows.map((row) => row.key)).toEqual(['memoryMs', 'writerMs', 'auditMs']);
    expect(summary.totalMs).toBe(70_000);
    expect(summary.rows[1]?.share).toBeCloseTo(60 / 70, 4);
    expect(summary.rows[1]?.slowest).toBe(true);
    expect(summary.rows[1]?.dominant).toBe(true);
    expect(summary.rows[0]?.dominant).toBe(false);
  });

  it('单段不标 dominant（只有一个阶段时「占 100%」没有信息量）', () => {
    const summary = summarizeStages({ writerMs: 2_000 });
    expect(summary.rows[0]?.share).toBe(1);
    expect(summary.rows[0]?.dominant).toBe(false);
  });

  it('空/缺省/非法值都不产出假数据', () => {
    expect(summarizeStages(null).rows).toEqual([]);
    expect(summarizeStages(undefined).totalMs).toBe(0);
    expect(summarizeStages({ writerMs: 0, memoryMs: Number.NaN }).rows).toEqual([]);
    expect(summarizeStages({ writerMs: -5 }).rows).toEqual([]);
  });

  it('未登记的键单独回报，不静默丢失', () => {
    const summary = summarizeStages({ writerMs: 1_000, mysteryMs: 500 });
    expect(summary.unknownKeys).toEqual(['mysteryMs']);
    expect(summary.rows).toHaveLength(1);
  });

  it('每个已知键都有中文标签', () => {
    for (const [key, label] of Object.entries(STAGE_LABELS)) {
      expect(label.length, key).toBeGreaterThan(0);
      expect(label, `${key} 的标签不该是键名本身`).not.toBe(key);
    }
  });

  it('formatMs：不足 1 秒用毫秒，超过用一位小数秒', () => {
    expect(formatMs(800)).toBe('800ms');
    expect(formatMs(12_340)).toBe('12.3s');
    expect(formatMs(0)).toBe('0');
  });
});
