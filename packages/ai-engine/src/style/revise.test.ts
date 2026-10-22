/**
 * 文风修订单测（S2-AI-04）：修订稿 + diff + 剧情不变式（plot_changed）。
 */
import { describe, expect, it } from 'vitest';
import { createFakeGateway } from '../gateway/fake-provider';
import { checkPlotInvariant, extractPlotFacts, runStyleRevision } from './revise';

const BEFORE = [
  '林晚走进档案馆。总之，她今天必须找到那封信。',
  '综上所述，沈鸦一定来过这里。命运的车轮开始转动。',
  '她打开抽屉，不禁感叹：毫无疑问，这是一场骗局。',
].join('\n\n');

const AFTER = [
  '林晚走进档案馆。她今天必须找到那封信。',
  '沈鸦一定来过这里。',
  '她打开抽屉，心里一沉：这是一场骗局。',
].join('\n\n');

const NEGATIVE = ['总之', '综上所述', '命运的车轮', '不禁感叹', '毫无疑问'];

function gatewayOf(text: string) {
  return createFakeGateway([{ text, tokensIn: 800, tokensOut: 900 }]);
}

describe('文风修订：剧情不变式', () => {
  it('人物/事件/数字抽取稳定；只改语言时不变式为真', () => {
    const before = extractPlotFacts(BEFORE, ['林晚', '沈鸦']);
    const after = extractPlotFacts(AFTER, ['林晚', '沈鸦']);
    expect(before.characters).toEqual(['林晚', '沈鸦']);
    expect(after.characters).toEqual(before.characters);
    expect(before.numbers).toEqual([]);
    expect(checkPlotInvariant(BEFORE, AFTER, ['林晚', '沈鸦']).ok).toBe(true);
  });

  it('命中 5 处套话 → 修订稿 + diff，且不变式通过', async () => {
    const outcome = await runStyleRevision({
      gateway: gatewayOf(AFTER),
      text: BEFORE,
      negativePhrases: NEGATIVE,
      characterNames: ['林晚', '沈鸦'],
    });
    expect(outcome.status).toBe('completed');
    expect(outcome.revisedText).toBe(AFTER);
    expect(NEGATIVE.every((phrase) => !(outcome.revisedText ?? '').includes(phrase))).toBe(true);
    expect(outcome.diff?.changedLines).toBeGreaterThan(0);
    expect(outcome.invariant?.ok).toBe(true);
  });

  it('故意改剧情（动作/人物）→ rejected + E_PLOT_CHANGED', async () => {
    const plotChanged = AFTER.replace('沈鸦一定来过这里。', '沈鸦杀死了一只猫。');
    const outcome = await runStyleRevision({
      gateway: gatewayOf(plotChanged),
      text: BEFORE,
      negativePhrases: NEGATIVE,
      characterNames: ['林晚', '沈鸦'],
    });
    expect(outcome.status).toBe('rejected');
    expect(outcome.errorCode).toBe('E_PLOT_CHANGED');
    expect(outcome.invariant?.changed.eventsAdded.length).toBeGreaterThan(0);
  });

  it('改数字/日期 → rejected', async () => {
    const withNumber = BEFORE.replace('那封信', '那封信（第 3 封）');
    const outcome = await runStyleRevision({
      gateway: gatewayOf(AFTER),
      text: withNumber,
      negativePhrases: [],
      characterNames: ['林晚', '沈鸦'],
    });
    expect(outcome.status).toBe('rejected');
    expect(outcome.invariant?.changed.numbersRemoved.length).toBeGreaterThan(0);
  });

  it('模型报错 → skipped（不抛）', async () => {
    const outcome = await runStyleRevision({
      gateway: createFakeGateway([{ text: '', error: 'E_MODEL_TIMEOUT' }]),
      text: BEFORE,
      negativePhrases: NEGATIVE,
      characterNames: ['林晚'],
    });
    expect(outcome.status).toBe('skipped');
    expect(outcome.errorCode).toBe('E_REVISE_FAILED');
  });
});
