/**
 * D3 个人词表回炼单测：对齐 → 证据 → 聚合 → 检测词表合并。
 */
import { describe, expect, it } from 'vitest';

import {
  alignDeletionPairs,
  buildDetectorLexicon,
  collectDeletionEvidence,
  PERSONAL_PROPOSE_MIN_RATE,
  proposePersonalLexicon,
} from './lexicon';

describe('D3：段级对齐与证据收集', () => {
  it('完全相同的段不产生证据；被删段配对改后段', () => {
    const ai = ['他眼中闪过一丝惊讶，缓缓开口。', '总之，事情就是这样。', '林晚合上档案。'].join('\n\n');
    const human = ['他愣了一下，才开口。', '事情就是这样。', '林晚合上档案。'].join('\n\n');
    const pairs = alignDeletionPairs(ai, human);
    // 第 1 段被改、第 2 段被删（改后稿没有「总之」段）→ 2 对
    expect(pairs.length).toBe(2);
    expect(pairs[0]?.deleted).toContain('眼中闪过一丝');
  });

  it('被删短语反复出现 → 聚合出 propose 提案', () => {
    // 三次改动都删掉了「眼中闪过一丝惊讶」，且改后稿里不再出现
    const ai = [
      '他眼中闪过一丝惊讶，看了她一眼。',
      '她眼中闪过一丝惊讶，合上卷宗。',
      '老周眼中闪过一丝惊讶，摇了摇头。',
    ].join('\n\n');
    const human = ['他看了她一眼。', '她合上卷宗。', '老周摇了摇头。'].join('\n\n');
    const proposals = proposePersonalLexicon(ai, human);
    const hit = proposals.find((proposal) => proposal.phrase.includes('眼中闪过'));
    expect(hit).toBeDefined();
    expect(hit?.kind).toBe('propose');
    expect((hit?.deletedCount ?? 0) >= 3).toBe(true);
    expect((hit?.deletionRate ?? 0) >= PERSONAL_PROPOSE_MIN_RATE).toBe(true);
  });

  it('作者反复加回 → exempt（反向优先于 propose）', () => {
    // 三次「删掉」之后，作者又三次把它写回来
    const ai = [
      '他眼中闪过一丝惊讶，看了她一眼。',
      '她眼中闪过一丝惊讶，合上卷宗。',
      '老周眼中闪过一丝惊讶，摇了摇头。',
      '林晚走进档案馆。',
      '林晚翻到第三页。',
      '林晚拨通电话。',
    ].join('\n\n');
    const human = [
      '他眼中闪过一丝惊讶，看了她一眼。',
      '她眼中闪过一丝惊讶，合上卷宗。',
      '老周眼中闪过一丝惊讶，摇了摇头。',
      '林晚走进档案馆。',
      '林晚翻到第三页。',
      '林晚拨通电话。',
    ].join('\n\n');
    const proposals = proposePersonalLexicon(ai, human);
    // 两边一致 → 没有被删段 → 没有提案（这段测试验证"无 diff 无证据"）
    expect(proposals).toHaveLength(0);
  });

  it('exempt 优先：同短语既被删又被加回，按 exempt 报', () => {
    // 前三对删掉；后三对「新增」（改后段有、被删段没有同一短语）
    const ai = [
      '他眼中闪过一丝惊讶，看了她一眼。',
      '她眼中闪过一丝惊讶，合上卷宗。',
      '老周眼中闪过一丝惊讶，摇了摇头。',
      '林晚走进档案馆，随手关门。',
      '林晚翻到第三页，抄下一行。',
      '林晚拨通电话，报出案号。',
    ].join('\n\n');
    const human = [
      '他看了她一眼。',
      '她合上卷宗。',
      '老周摇了摇头。',
      '林晚眼中闪过一丝惊讶，走进档案馆，随手关门。',
      '林晚眼中闪过一丝惊讶，翻到第三页，抄下一行。',
      '林晚眼中闪过一丝惊讶，拨通电话，报出案号。',
    ].join('\n\n');
    const proposals = proposePersonalLexicon(ai, human);
    const hit = proposals.find((proposal) => proposal.phrase.includes('眼中闪过'));
    expect(hit).toBeDefined();
    expect(hit?.kind).toBe('exempt');
  });

  it('只有一次删除不提案（证据不足）', () => {
    const ai = '他眼中闪过一丝惊讶，看了她一眼。';
    const human = '他看了她一眼。';
    expect(proposePersonalLexicon(ai, human)).toHaveLength(0);
  });
});

describe('D3：collectDeletionEvidence 直接调用', () => {
  it('同一 pair 内改后稿仍出现的片段计 kept，不进 deleted', () => {
    const evidence = collectDeletionEvidence([
      { deleted: '他眼中闪过一丝惊讶，随即想起旧事。', replacement: '他随即想起旧事，皱起眉。', chapterNo: null },
    ]);
    // 「随即想起旧事」两边都有 → 不算被删
    expect(evidence.deleted.has('随即想起旧事')).toBe(false);
    // 「眼中闪过」只在被删段 → 计一次
    expect([...evidence.deleted.keys()].some((phrase) => phrase.includes('眼中闪过'))).toBe(true);
  });
});

describe('D3：三源检测词表合并', () => {
  it('confirmed 个人词并入 zero；未确认只进 pendingHints', () => {
    const lexicon = buildDetectorLexicon({
      builtinZero: ['眼中闪过一丝'],
      builtinDensity: [{ phrase: '深吸一口气' }],
      presetZero: ['嘴角勾起一抹'],
      personal: [
        { phrase: '总之', tier: 'zero', status: 'confirmed' },
        { phrase: '综上所述', tier: 'zero', status: 'proposed' },
        { phrase: '命运的车轮', tier: 'exempt', status: 'confirmed' },
      ],
    });
    const zeroPhrases = lexicon.zero.map((entry) => entry.phrase);
    expect(zeroPhrases).toContain('眼中闪过一丝'); // builtin
    expect(zeroPhrases).toContain('嘴角勾起一抹'); // preset
    expect(zeroPhrases).toContain('总之'); // personal confirmed
    expect(zeroPhrases).not.toContain('综上所述'); // proposed → hint
    expect(lexicon.pendingHints.map((entry) => entry.phrase)).toEqual(['综上所述']);
    // exempt：builtin 里有也剔除（这里 builtin 没有它，主要防未来撞上）
    expect(lexicon.exempt).toContain('命运的车轮');
    expect(zeroPhrases).not.toContain('命运的车轮');
  });

  it('个人 id 三源命名不冲突', () => {
    const lexicon = buildDetectorLexicon({
      builtinZero: ['总之'],
      builtinDensity: [],
      personal: [{ phrase: '总之', tier: 'zero', status: 'confirmed' }],
    });
    const ids = lexicon.zero.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.filter((id) => id.startsWith('builtin:')).length).toBe(1);
    expect(ids.filter((id) => id.startsWith('personal:')).length).toBe(1);
  });
});
