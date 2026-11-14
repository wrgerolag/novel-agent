import { describe, expect, it } from 'vitest';

import {
  CHARACTER_VOICE_VERSION,
  VOICE_MIN_SAMPLES,
  attributeDialogues,
  describeVoice,
  dialogueVoiceSeparation,
  extractCharacterVoices,
  renderVoiceCards,
} from './voice';

const SHORT_SPEAKER = [
  '林昭说：“行吧。”',
  '林昭说：“走不走？”',
  '林昭说：“行吧，你说了算。”',
  '林昭说：“真的？”',
  '林昭说：“行吧。”',
  '林昭说：“去哪儿？”',
].join('\n');

const LONG_SPEAKER = [
  '老周说：“这条路我走过很多回，前面那座桥下有个废弃的渡口，我们从那儿绕过去。”',
  '老周说：“你别急着下结论，等天黑了再说，那时候风向会变，船才走得稳。”',
  '老周说：“我年轻的时候也想过离开这里，后来才知道外面的世界未必比这里更宽。”',
  '老周说：“你听，水声变了，这说明上游在放闸，我们得在天亮之前离开。”',
  '老周说：“行李少带一点，路上不会有人帮我们抬。”',
].join('\n');

describe('attributeDialogues', () => {
  it('前置标签优先：引号后紧跟着下一个说话人时不会归错', () => {
    const text = '林昭说：“行吧。” 老周摇了摇头：“你懂什么。”';
    const samples = attributeDialogues(text, ['林昭', '老周']);
    expect(samples.map((sample) => sample.speaker)).toEqual(['林昭', '老周']);
  });

  it('后置标签只在紧跟说话动词时才采用', () => {
    const tagged = attributeDialogues('“行吧。”林昭说。', ['林昭', '老周']);
    expect(tagged.map((sample) => sample.speaker)).toEqual(['林昭']);
    // 「老周摇了摇头」不是说话动词：判不出来就丢弃，绝不猜
    const action = attributeDialogues('“行吧。”老周摇了摇头。', ['林昭', '老周']);
    expect(action).toEqual([]);
  });

  it('「对林昭说」里的宾语不算说话人', () => {
    const samples = attributeDialogues('老周对林昭说：“走吧。”', ['林昭', '老周']);
    expect(samples.map((sample) => sample.speaker)).toEqual(['老周']);
  });

  it('没有人物名时一句都不归属', () => {
    expect(attributeDialogues('林昭说：“行吧。”', [])).toEqual([]);
  });
});

describe('extractCharacterVoices', () => {
  const voices = extractCharacterVoices(`${SHORT_SPEAKER}\n${LONG_SPEAKER}`, ['林昭', '老周'], {
    builtAt: '2026-11-11T00:00:00.000Z',
    fromChapterTo: 40,
  });

  it('只给台词够数的人建卡', () => {
    expect(voices.size).toBe(2);
    expect(voices.get('林昭')?.version).toBe(CHARACTER_VOICE_VERSION);
    expect(voices.get('林昭')?.sampleCount).toBeGreaterThanOrEqual(VOICE_MIN_SAMPLES);
    expect(voices.get('林昭')?.fromChapterTo).toBe(40);
  });

  it('短句人物与长句人物的句长特征分开', () => {
    const short = voices.get('林昭');
    const long = voices.get('老周');
    if (short === undefined || long === undefined) throw new Error('两人都该有卡');
    expect(short.avgSentenceLen).toBeLessThan(long.avgSentenceLen);
    expect(short.questionRate).toBeGreaterThan(0.3);
    expect(long.questionRate).toBe(0);
  });

  it('口头禅只记本人口中足够集中的短语', () => {
    expect(voices.get('林昭')?.catchphrases).toContain('行吧');
    expect(voices.get('老周')?.catchphrases ?? []).not.toContain('行吧');
  });

  it('台词不足 5 句不建卡', () => {
    const few = extractCharacterVoices('林昭说：“行吧。”\n林昭说：“好。”', ['林昭']);
    expect(few.size).toBe(0);
  });
});

describe('dialogueVoiceSeparation', () => {
  it('长短反差大的两人距离明显高于同质对话', () => {
    const separated = dialogueVoiceSeparation(`${SHORT_SPEAKER}\n${LONG_SPEAKER}`, ['林昭', '老周']);
    expect(separated.value).toBeDefined();
    expect(separated.value ?? 0).toBeGreaterThan(0.3);
    expect(separated.pairs).toHaveLength(1);
    expect(separated.pairs[0]?.a).toBe('林昭');

    // 两个人说同样长度的句子：距离应接近 0（不能因为「都没口头禅」而虚高）
    const flat = [
      ...Array.from({ length: 6 }, () => '林昭说：“今天天气不错。”'),
      ...Array.from({ length: 6 }, () => '老周说：“今天天气真好。”'),
    ].join('\n');
    const same = dialogueVoiceSeparation(flat, ['林昭', '老周']);
    expect(same.value ?? 1).toBeLessThan(0.15);
  });

  it('可用人物不足两人时不给值', () => {
    expect(dialogueVoiceSeparation(SHORT_SPEAKER, ['林昭', '老周']).value).toBeUndefined();
  });
});

describe('renderVoiceCards', () => {
  it('卡片写的是可执行的落点而不是形容词', () => {
    const voices = extractCharacterVoices(`${SHORT_SPEAKER}\n${LONG_SPEAKER}`, ['林昭', '老周']);
    const text = renderVoiceCards(voices);
    expect(text).toContain('本章对话声音卡');
    expect(text).toContain('林昭：平均');
    expect(text).toContain('口头禅「行吧」');
    expect(text).not.toContain('有辨识度');
  });

  it('空指纹不产出空标题', () => {
    expect(renderVoiceCards(new Map())).toBe('');
  });

  it('单行描述包含句长与提问习惯', () => {
    const voice = extractCharacterVoices(`${SHORT_SPEAKER}\n${LONG_SPEAKER}`, ['林昭', '老周']).get('老周');
    if (voice === undefined) throw new Error('老周应该有卡');
    const line = describeVoice('老周', voice).line;
    expect(line.startsWith('老周：平均')).toBe(true);
    expect(line).toContain('从不发问');
  });
});
