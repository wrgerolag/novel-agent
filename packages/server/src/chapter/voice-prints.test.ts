import { describe, expect, it } from 'vitest';

import { VOICE_MIN_SAMPLES } from '@novel/ai-engine';
import { buildVoiceCardBlock, buildVoicePrints, voiceFromRecord } from './voice-prints';
import type { BibleCharacterRecord } from '@novel/storage';

function character(overrides: Partial<BibleCharacterRecord> & { name: string }): BibleCharacterRecord {
  return {
    id: `id-${overrides.name}`,
    role: null,
    appearance: null,
    identity: null,
    ability: null,
    traits: null,
    speech: null,
    firstChapterNo: null,
    status: 'active',
    notes: null,
    voice: null,
    ...overrides,
  };
}

const VOICE = {
  version: 'character-voice-v1',
  sampleCount: 18,
  avgSentenceLen: 9.2,
  sentenceLenStdDev: 4.1,
  questionRate: 0.32,
  exclaimRate: 0.05,
  ellipsisRate: 0.03,
  dashRate: 0.01,
  catchphrases: ['行吧'],
  formalShare: 0.12,
  builtAt: '2026-11-11T00:00:00.000Z',
  fromChapterTo: 12,
};

describe('voiceFromRecord', () => {
  it('字段齐全才还原成卡片', () => {
    const voice = voiceFromRecord(VOICE);
    expect(voice?.sampleCount).toBe(18);
    expect(voice?.catchphrases).toEqual(['行吧']);
  });

  it('缺字段或类型不对一律当没有卡', () => {
    expect(voiceFromRecord(null)).toBeNull();
    expect(voiceFromRecord({ ...VOICE, avgSentenceLen: '9.2' })).toBeNull();
    expect(voiceFromRecord({ ...VOICE, version: undefined })).toBeNull();
  });
});

describe('buildVoiceCardBlock', () => {
  it('有指纹按指纹写，没指纹按人物卡上的说话方式补一行', () => {
    const block = buildVoiceCardBlock([
      character({ name: '林昭', voice: VOICE }),
      character({ name: '老周', speech: '话少，爱用反问' }),
    ]);
    expect(block).toContain('本章对话声音卡');
    expect(block).toContain('林昭：平均 9 字');
    expect(block).toContain('口头禅「行吧」');
    expect(block).toContain('老周：话少，爱用反问。');
  });

  it('样本不够阈值的旧卡不拿来写提示词', () => {
    const block = buildVoiceCardBlock([
      character({ name: '林昭', voice: { ...VOICE, sampleCount: VOICE_MIN_SAMPLES - 1 } }),
    ]);
    expect(block).toBe('');
  });

  it('什么都没有时不产出空标题', () => {
    expect(buildVoiceCardBlock([])).toBe('');
    expect(buildVoiceCardBlock([character({ name: '路人' })])).toBe('');
  });
});

describe('buildVoicePrints', () => {
  it('只扫最近若干章，台词不足的人物写 null 清卡', async () => {
    const texts = new Map<number, string>([
      [1, '林昭说：“行吧。”\n林昭说：“走不走？”\n林昭说：“行吧。”\n林昭说：“真的？”\n林昭说：“行吧，走吧。”\n林昭说：“去哪儿？”'],
      [2, '老周说：“嗯。”'],
    ]);
    const result = await buildVoicePrints({
      workId: 'w1',
      characters: [character({ name: '林昭' }), character({ name: '老周' })],
      store: {
        listChapters: async () => ({
          items: [
            { chapterNo: 1, currentVersionId: 'v1' },
            { chapterNo: 2, currentVersionId: 'v2' },
            { chapterNo: 3, currentVersionId: null },
          ],
        }),
        getChapterBodyByNo: async (_workId, chapterNo) => {
          const body = texts.get(chapterNo);
          return body === undefined ? null : { body };
        },
      },
    });
    expect(result.result.scannedChapters).toBe(2);
    expect(result.result.reason).toBe('ok');
    const lin = result.updates.find((item) => item.characterId === 'id-林昭');
    const zhou = result.updates.find((item) => item.characterId === 'id-老周');
    expect(lin?.voice?.sampleCount).toBeGreaterThanOrEqual(VOICE_MIN_SAMPLES);
    expect(zhou?.voice).toBeNull();
  });

  it('一章正文都没有时说清原因，并把所有卡清空', async () => {
    const result = await buildVoicePrints({
      workId: 'w1',
      characters: [character({ name: '林昭', voice: VOICE })],
      store: {
        listChapters: async () => ({ items: [] }),
        getChapterBodyByNo: async () => null,
      },
    });
    expect(result.result.reason).toBe('no_chapters');
    expect(result.updates).toEqual([{ characterId: 'id-林昭', voice: null }]);
  });
});
