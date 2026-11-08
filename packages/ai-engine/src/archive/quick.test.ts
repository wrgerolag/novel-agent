/**
 * 抽样快速建档：提示词拼装与后处理（纯逻辑，不碰模型）。
 *
 * 两条纪律用测试钉住：
 * ① 抽样材料必须带书名、章节标题与节选（否则模型只能瞎猜题材）；
 * ② 抽样没有逐章证据：`evidence` 必须清空、`confidence` 封顶 0.6、`style` 丢弃。
 */
import { describe, expect, it } from 'vitest';
import {
  buildQuickArchiveUserPrompt,
  QUICK_ARCHIVE_CONFIDENCE_CAP,
  QUICK_ARCHIVE_SYSTEM_PROMPT,
  sampledExtraction,
} from './quick';
import type { ArchiveExtraction } from './types';

describe('buildQuickArchiveUserPrompt', () => {
  it('把书名、章名与节选按顺序拼进用户消息', () => {
    const prompt = buildQuickArchiveUserPrompt({
      title: '女尊高武：系统叫我投元即可',
      chapterTitles: ['开局躺平', '第一次投元', '宗门大比'],
      excerpts: ['第一节选正文', '第二节选正文'],
    });
    expect(prompt.startsWith('《女尊高武：系统叫我投元即可》')).toBe(true);
    expect(prompt).toContain('1. 开局躺平');
    expect(prompt).toContain('3. 宗门大比');
    expect(prompt).toContain('【节选 1】');
    expect(prompt).toContain('第二节选正文');
  });

  it('没有章名/节选时也要能出消息（不产出空片段）', () => {
    const prompt = buildQuickArchiveUserPrompt({ title: '', chapterTitles: [], excerpts: [] });
    expect(prompt).toContain('《未命名》');
    expect(prompt).not.toContain('章节标题');
    expect(prompt).not.toContain('正文节选');
  });
});

describe('QUICK_ARCHIVE_SYSTEM_PROMPT', () => {
  it('明确要求只输出 JSON、禁止编造与省略', () => {
    expect(QUICK_ARCHIVE_SYSTEM_PROMPT).toContain('只输出一个 JSON 对象');
    expect(QUICK_ARCHIVE_SYSTEM_PROMPT).toContain('禁止编造');
    expect(QUICK_ARCHIVE_SYSTEM_PROMPT).toContain('不要输出 style');
  });
});

describe('sampledExtraction', () => {
  const extraction: ArchiveExtraction = {
    plotSummary: '主角在女尊世界隐忍求生。',
    characters: [
      {
        name: '沈砚',
        aliases: ['阿砚'],
        role: '青楼客',
        identity: null,
        traits: '隐忍',
        speech: null,
        firstChapterNo: 3,
        confidence: 0.95,
        evidence: { chapterNo: 3, quote: '原文短句' },
      },
    ],
    relations: [
      {
        fromName: '沈砚',
        relation: '主仆',
        toName: '柳娘',
        confidence: 0.9,
        evidence: { chapterNo: 3 },
      },
    ],
    world: [{ name: '女尊', rule: '女性掌权', taboo: null, evidence: { chapterNo: 5 } }],
    style: { pov: '第一人称', paragraphRhythm: null, features: [], samples: [], metaphorDensity: null, idiomDensity: null },
  };

  it('清空逐章证据：抽样没读那一章，编出来的出处比没有更危险', () => {
    const sampled = sampledExtraction(extraction);
    expect(sampled.characters[0]?.evidence).toBeNull();
    expect(sampled.relations[0]?.evidence).toBeNull();
    expect(sampled.world[0]?.evidence).toBeNull();
  });

  it('置信度封顶 0.6（草案不许冒充高把握）', () => {
    const sampled = sampledExtraction(extraction);
    expect(sampled.characters[0]?.confidence).toBe(QUICK_ARCHIVE_CONFIDENCE_CAP);
    expect(sampled.relations[0]?.confidence).toBe(QUICK_ARCHIVE_CONFIDENCE_CAP);
  });

  it('丢弃 style：几条节选估不出文风密度', () => {
    expect(sampledExtraction(extraction).style).toBeNull();
  });
});
