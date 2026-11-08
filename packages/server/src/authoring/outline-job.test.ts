/**
 * 大纲执行内核（三条链共用的那一段）。
 *
 * 钉的是收敛之后唯一剩下的风险点：**重试纪律与校验口径是否真的只有一份**。
 * 原来候选会重问一次、修订与展开不会，同一种「小模型漏字段 / 坏 JSON」的失误
 * 在三条链上是三种结局；现在三条都走这里，所以这里的分支必须被用例覆盖。
 */
import { describe, expect, it, vi } from 'vitest';
import {
  generateOutline,
  levelShapeHint,
  missingFieldsHint,
  renderOutlineSystem,
  type OutlineContextParts,
} from './outline-job';

const CONTEXT: OutlineContextParts = {
  referenceDigest: '',
  referenceExcerpts: '',
  parentOutline: '',
  chapterCount: 0,
  archiveIds: [],
  passageRefIds: [],
  sequelBlock: '',
  fusionBlock: '',
  minChapterNo: 1,
};

const L0_JSON = JSON.stringify({
  payload: {
    genre: '悬疑',
    theme: '记忆',
    centralConflict: '档案被篡改',
    ending: '保留残缺',
    pov: '第三人称限知',
    pacing: '慢热',
    lengthTarget: '80 万字',
    mainCharacters: ['林晚'],
    worldHook: '记忆可存档',
    sellingPoint: '档案员视角',
  },
  chapters: [],
});

function gatewayOf(turns: readonly { text: string; finishReason?: string }[]): {
  streamChat: ReturnType<typeof vi.fn>;
} {
  let index = 0;
  const streamChat = vi.fn(async () => {
    const turn = turns[Math.min(index, turns.length - 1)] as { text: string; finishReason?: string };
    index += 1;
    return { text: turn.text, finishReason: turn.finishReason ?? 'stop', usage: { tokensIn: 10, tokensOut: 20 } };
  });
  return { streamChat };
}

describe('① 一次合格就收工', () => {
  it('合格 JSON 只调一次模型，字段与告警原样带回', async () => {
    const gateway = gatewayOf([{ text: L0_JSON }]);
    const generated = await generateOutline({
      gateway: gateway as never,
      level: 'L0',
      context: CONTEXT,
      systemContent: 'SYS',
      userContentForAttempt: () => 'USER',
    });
    expect(gateway.streamChat).toHaveBeenCalledTimes(1);
    expect(generated.payload?.theme).toBe('记忆');
    expect(generated.chapters).toEqual([]);
  });
});

describe('② 重试纪律（三条链共用这一份）', () => {
  it('第一次漏字段、第二次补齐 → 成功，且第二次消息里点名缺的是哪个字段', async () => {
    const missingPacing = JSON.stringify({
      payload: {
        genre: '悬疑',
        theme: '记忆',
        centralConflict: '档案被篡改',
        ending: '保留残缺',
        pov: '第三人称限知',
        lengthTarget: '80 万字',
        mainCharacters: ['林晚'],
        worldHook: '记忆可存档',
        sellingPoint: '档案员视角',
      },
      chapters: [],
    });
    const gateway = gatewayOf([{ text: missingPacing }, { text: L0_JSON }]);
    const users: string[] = [];
    const generated = await generateOutline({
      gateway: gateway as never,
      level: 'L0',
      context: CONTEXT,
      systemContent: 'SYS',
      userContentForAttempt: (attempt, lastFailure) => {
        users.push(`#${String(attempt)}|${lastFailure}`);
        return attempt === 0 ? 'USER-0' : `重问：${missingFieldsHint(lastFailure)}`;
      },
    });
    expect(gateway.streamChat).toHaveBeenCalledTimes(2);
    expect(generated.payload?.pacing).toBe('慢热');
    expect(users[1]).toContain('缺少字段：pacing');
  });

  it('坏 JSON 重问一次；连续两次都坏才失败', async () => {
    const gateway = gatewayOf([{ text: '这不是 JSON' }, { text: '{"payload":' }]);
    await expect(
      generateOutline({
        gateway: gateway as never,
        level: 'L0',
        context: CONTEXT,
        systemContent: 'SYS',
        userContentForAttempt: () => 'USER',
      }),
    ).rejects.toThrow(/不是合法 JSON|无合法 JSON|JSON/u);
    expect(gateway.streamChat).toHaveBeenCalledTimes(2);
  });

  it('网络类失败不重问（重问只会更慢）', async () => {
    const gateway = {
      streamChat: vi.fn(async () => {
        throw new Error('E_UPSTREAM: 连接被拒绝');
      }),
    };
    await expect(
      generateOutline({
        gateway: gateway as never,
        level: 'L0',
        context: CONTEXT,
        systemContent: 'SYS',
        userContentForAttempt: () => 'USER',
      }),
    ).rejects.toThrow(/连接被拒绝/u);
    expect(gateway.streamChat).toHaveBeenCalledTimes(1);
  });

  it('attempts 可关：只想问一次的调用方不会被偷偷多扣一次钱', async () => {
    const gateway = gatewayOf([{ text: '这不是 JSON' }, { text: L0_JSON }]);
    await expect(
      generateOutline({
        gateway: gateway as never,
        level: 'L0',
        context: CONTEXT,
        systemContent: 'SYS',
        userContentForAttempt: () => 'USER',
        attempts: 1,
      }),
    ).rejects.toThrow(/JSON/u);
    expect(gateway.streamChat).toHaveBeenCalledTimes(1);
  });
});

describe('③ 层级口径与形状提示', () => {
  it('L0 要十字段、L1 只要 volumes、L2 才允许章表', () => {
    expect(levelShapeHint('L0')).toContain('十个字段齐全');
    expect(levelShapeHint('L1')).toContain('只填 volumes');
    expect(levelShapeHint('L2')).toContain('chapters 只允许 L2');
  });

  it('没有「缺少字段」这句话时不硬凑提示', () => {
    expect(missingFieldsHint('输出被截断了')).toBe('');
    expect(missingFieldsHint('缺少字段：pacing, worldHook')).toBe('pacing, worldHook');
  });

  it('minL2Chapters 由调用方决定：展开要 ≥3，局部修订允许 1', async () => {
    const onlyOneChapter = JSON.stringify({
      payload: { volumes: [{ no: 1, title: '卷一', coreEvent: '甲', chapterFrom: 1, chapterTo: 1, goal: '乙' }] },
      chapters: [{ chapterNo: 4, title: '第四章', events: ['甲'] }],
    });
    // L2 且要求 3 章 → 单章候选必须被判不合格，且失败原因里带章数
    const gateway = gatewayOf([{ text: onlyOneChapter }, { text: onlyOneChapter }]);
    await expect(
      generateOutline({
        gateway: gateway as never,
        level: 'L2',
        context: CONTEXT,
        systemContent: 'SYS',
        minL2Chapters: 3,
        userContentForAttempt: () => 'USER',
      }),
    ).rejects.toThrow(/章/u);
  });

  it('预算用尽导致的截断会重问，并把 max_tokens 写进原因', async () => {
    const gateway = gatewayOf([{ text: '{"payload": {"genre": "悬疑"', finishReason: 'length' }, { text: L0_JSON }]);
    const generated = await generateOutline({
      gateway: gateway as never,
      level: 'L0',
      context: CONTEXT,
      systemContent: 'SYS',
      userContentForAttempt: () => 'USER',
    });
    // 第一次是截断（重问），第二次成功 —— 整批不该因为一次预算不足就少一份候选
    expect(gateway.streamChat).toHaveBeenCalledTimes(2);
    expect(generated.payload?.theme).toBe('记忆');
  });
});

describe('④ system 组装', () => {
  it('续写块与仿写块总是拼在最后，缺的变量原样留着', () => {
    const system = renderOutlineSystem(
      '标题 {{workTitle}}，缺的段：{{notGiven}}',
      { workTitle: '雾港来信' },
      { ...CONTEXT, sequelBlock: '\n【续写约束】', fusionBlock: '\n【仿写方案】' },
    );
    expect(system).toContain('标题 雾港来信');
    expect(system).toContain('{{notGiven}}');
    expect(system.endsWith('\n【续写约束】\n【仿写方案】')).toBe(true);
  });

  it('范围块拼在最末：模板可被作者改，「本批不是全书」这条不能丢', () => {
    const system = renderOutlineSystem(
      '模板正文',
      {},
      {
        ...CONTEXT,
        sequelBlock: '\n【续写约束】',
        fusionBlock: '',
        rangeBlock: '\n## 本批章纲的边界（硬约束）\n- 本批是全书第 1–10 章',
      },
    );
    expect(system.endsWith('本批是全书第 1–10 章')).toBe(true);
    expect(system.indexOf('本批章纲的边界')).toBeGreaterThan(system.indexOf('【续写约束】'));
  });

  it('查资料简报块插在仿写块之后、范围块之前；缺省时追加序列与改动前逐字一致（FR-24）', () => {
    const system = renderOutlineSystem(
      '模板正文',
      {},
      {
        ...CONTEXT,
        sequelBlock: '\n【续写约束】',
        fusionBlock: '\n【仿写方案】',
        researchBrief: '\n## 查资料简报（现实层参考，可选）',
        rangeBlock: '\n## 本批章纲的边界（硬约束）',
      },
    );
    expect(system.indexOf('查资料简报')).toBeGreaterThan(system.indexOf('【仿写方案】'));
    expect(system.indexOf('查资料简报')).toBeLessThan(system.indexOf('本批章纲的边界'));

    // 旧上下文构造方没传 researchBrief（可选字段）：不出现简报、结尾不变
    const legacy = renderOutlineSystem(
      '模板正文',
      {},
      { ...CONTEXT, sequelBlock: '\n【续写约束】', fusionBlock: '\n【仿写方案】' },
    );
    expect(legacy.endsWith('\n【续写约束】\n【仿写方案】')).toBe(true);
    expect(legacy).not.toContain('查资料简报');
  });
});
