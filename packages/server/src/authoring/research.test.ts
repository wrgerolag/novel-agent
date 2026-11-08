/**
 * 查资料纯函数单测（FR-24；设计 §3 清单）。不读库、不调模型、0 网络。
 */
import { describe, expect, it } from 'vitest';
import {
  buildBrief,
  buildDistillUser,
  buildQueryDerivationUser,
  buildSuggestedQueries,
  buildVerifyExtractUser,
  buildVerifyJudgeUser,
  capResearchBlock,
  dedupeByUrl,
  mergeResearchQueries,
  parseResearchBrief,
  parseResearchQueries,
  parseVerificationAssertions,
  parseVerificationFindings,
  renderResearchBrief,
  researchFingerprint,
  sanitizeQuery,
  validateBrief,
} from './research';
import type { ResearchBrief } from '@novel/shared-types';

describe('sanitizeQuery', () => {
  it('折叠空白、去控制字符、截断 60 字', () => {
    expect(sanitizeQuery('  宋代\n 夜市\t  ')).toBe('宋代 夜市');
    expect(sanitizeQuery('a'.repeat(80))).toHaveLength(60);
    expect(sanitizeQuery(null)).toBe('');
    expect(sanitizeQuery('   ')).toBe('');
  });
});

describe('mergeResearchQueries', () => {
  it('手写优先、跨来源去重、合并上限 5', () => {
    const merged = mergeResearchQueries(['甲', '乙', '丙', '丁', '戊'], ['手写一', '甲']);
    expect(merged).toEqual(['手写一', '甲', '乙', '丙', '丁']);
    expect(merged).toHaveLength(5);
  });

  it('推导最多 4 条（即使总数未满 5）', () => {
    const merged = mergeResearchQueries(['a', 'b', 'c', 'd', 'e', 'f'], []);
    expect(merged).toEqual(['a', 'b', 'c', 'd']);
  });

  it('大小写去重、空串剔除', () => {
    expect(mergeResearchQueries(['Song', 'song', ''], ['SONG'])).toEqual(['SONG']);
  });
});

describe('dedupeByUrl', () => {
  it('跨查询去重，归一化片段与末尾斜杠', () => {
    const hits = dedupeByUrl([
      { title: 'A', url: 'https://x.com/a', snippet: 's1' },
      { title: 'A2', url: 'https://x.com/a#frag', snippet: 's2' },
      { title: 'B', url: 'https://x.com/b/', snippet: 's3' },
      { title: 'B2', url: 'https://x.com/b', snippet: 's4' },
    ]);
    expect(hits.map((h) => h.title)).toEqual(['A', 'B']);
  });
});

describe('parseResearchQueries', () => {
  it('容忍围栏、sanitize、限 4 条', () => {
    const text = '```json\n{"queries":["  宋代 夜市 ","汴京 饮食","a","b","c","d"]}\n```';
    expect(parseResearchQueries(text)).toEqual(['宋代 夜市', '汴京 饮食', 'a', 'b']);
  });

  it('非 JSON / 缺 queries → 空数组', () => {
    expect(parseResearchQueries('不是 json')).toEqual([]);
    expect(parseResearchQueries('{"x":1}')).toEqual([]);
  });
});

describe('parseResearchBrief / validateBrief', () => {
  const brief = parseResearchBrief(
    '{"topics":[{"topic":"宋代饮食","facts":[{"fact":"夜市兴盛","sourceIdx":[0,1]},{"fact":"有争议","sourceIdx":[2],"contested":true}]}]}',
  );

  it('解析主题/事实/引用/争议标记', () => {
    expect(brief?.topics).toHaveLength(1);
    expect(brief?.topics[0]?.facts[0]?.sourceIdx).toEqual([0, 1]);
    expect(brief?.topics[0]?.facts[1]?.contested).toBe(true);
  });

  it('validateBrief：合格返回 null', () => {
    expect(validateBrief(brief as ResearchBrief, 3)).toBeNull();
  });

  it('validateBrief：空主题 / 无引用 / 越界序号都报错', () => {
    expect(validateBrief({ topics: [] }, 3)).toMatch(/没有任何主题/);
    expect(validateBrief({ topics: [{ topic: 't', facts: [{ fact: 'f', sourceIdx: [] }] }] }, 3)).toMatch(/没有引用/);
    expect(
      validateBrief({ topics: [{ topic: 't', facts: [{ fact: 'f', sourceIdx: [9] }] }] }, 3),
    ).toMatch(/不存在的来源序号 9/);
  });

  it('parseResearchBrief：缺 topics → null；空 fact 剔除', () => {
    expect(parseResearchBrief('{}')).toBeNull();
    const parsed = parseResearchBrief('{"topics":[{"topic":"t","facts":[{"fact":"","sourceIdx":[0]},{"fact":"ok","sourceIdx":[0]}]}]}');
    expect(parsed?.topics[0]?.facts).toHaveLength(1);
  });
});

describe('buildBrief（采纳时按 kept 重建）', () => {
  const brief: ResearchBrief = {
    topics: [
      {
        topic: 't1',
        facts: [
          { fact: 'f1', sourceIdx: [0, 1] },
          { fact: 'f2', sourceIdx: [2], contested: true },
        ],
      },
      { topic: 't2', facts: [{ fact: 'f3', sourceIdx: [3] }] },
    ],
  };

  it('只留仍有 kept 来源的 fact，过滤 sourceIdx，丢空主题', () => {
    const built = buildBrief(brief, new Set([0, 2]));
    expect(built.topics).toHaveLength(1);
    expect(built.topics[0]?.topic).toBe('t1');
    expect(built.topics[0]?.facts[0]).toEqual({ fact: 'f1', sourceIdx: [0] });
    expect(built.topics[0]?.facts[1]).toEqual({ fact: 'f2', sourceIdx: [2], contested: true });
  });

  it('全部 discard → 空简报', () => {
    expect(buildBrief(brief, new Set()).topics).toEqual([]);
  });
});

describe('researchFingerprint', () => {
  const base = { prompt: '写宋代悬疑', genre: '悬疑', parentOutlineId: 'p1', queries: ['b', 'a'], provider: 'bing-html' as const };

  it('查询顺序无关、稳定', () => {
    expect(researchFingerprint(base)).toBe(researchFingerprint({ ...base, queries: ['a', 'b'] }));
  });

  it('provider / prompt 改变则指纹不同', () => {
    expect(researchFingerprint({ ...base, provider: 'baidu-html' })).not.toBe(researchFingerprint(base));
    expect(researchFingerprint({ ...base, prompt: '别的' })).not.toBe(researchFingerprint(base));
  });
});

describe('renderResearchBrief / capResearchBlock', () => {
  const brief: ResearchBrief = {
    topics: [{ topic: '宋代饮食', facts: [{ fact: '夜市兴盛', sourceIdx: [0], contested: true }] }],
  };
  const sources = [{ idx: 0, title: '东京梦华录', url: 'https://x.com/a' }];

  it('空简报返回空串（大纲链逐字不变）', () => {
    expect(renderResearchBrief(null, sources)).toBe('');
    expect(renderResearchBrief({ topics: [] }, sources)).toBe('');
  });

  it('渲染主题/事实/争议标记/来源', () => {
    const block = renderResearchBrief(brief, sources);
    expect(block).toContain('宋代饮食');
    expect(block).toContain('夜市兴盛[1]（有争议）');
    expect(block).toContain('[1] 东京梦华录 https://x.com/a');
    expect(block).toContain('不得照抄摘要措辞');
  });

  it('capResearchBlock：上限内不裁、超限裁剪', () => {
    expect(capResearchBlock('短块', 1800).truncated).toBe(false);
    const long = '查资料'.repeat(2_000);
    const capped = capResearchBlock(long, 100);
    expect(capped.truncated).toBe(true);
    expect(capped.tokens).toBeLessThanOrEqual(100);
  });
});

describe('提示词构造', () => {
  it('查询推导 user 带题材/需求/实体', () => {
    const user = buildQueryDerivationUser({ genre: '悬疑', prompt: '宋代背景', entities: ['汴京', '档案员'] });
    expect(user).toContain('悬疑');
    expect(user).toContain('宋代背景');
    expect(user).toContain('汴京、档案员');
  });

  it('蒸馏 user 编号摘要', () => {
    const user = buildDistillUser([{ idx: 0, title: 'T', url: 'https://x', snippet: '摘要' }]);
    expect(user).toContain('[0] 《T》 https://x');
    expect(user).toContain('摘要');
  });
});

describe('大纲核实（FR-24.1）', () => {
  const assertions = [
    { id: 'a0', text: '唐代长安城实行坊市分离' },
    { id: 'a1', text: '宋代已有交子纸币' },
  ];
  const items = [
    { idx: 0, title: 'T1', url: 'https://x/1', snippet: '坊市分离…' },
    { idx: 1, title: 'T2', url: 'https://x/2', snippet: '交子出现于北宋…' },
  ];

  it('断言解析：sanitize、重编号 a0..aN、限 12 条', () => {
    const parsed = parseVerificationAssertions(
      '```json\n{"assertions":["唐代长安城实行坊市分离","","宋代已有交子纸币"]}\n```',
    );
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toEqual({ id: 'a0', text: '唐代长安城实行坊市分离' });
    expect(parsed[1]?.id).toBe('a1');
    expect(parseVerificationAssertions('不是 JSON')).toEqual([]);
  });

  it('发现解析：id/verdict/来源序号全部合法才通过', () => {
    const good = JSON.stringify({
      findings: [
        { assertionId: 'a0', verdict: 'consistent', evidence: '摘要支持坊市分离', sourceIdx: [0] },
        { assertionId: 'a1', verdict: 'unclear', evidence: '摘要未覆盖', sourceIdx: [0, 1] },
      ],
    });
    expect(parseVerificationFindings(good, assertions, items.length)).not.toBeNull();

    // 引用不存在的断言 id → null
    expect(
      parseVerificationFindings(
        JSON.stringify({ findings: [{ assertionId: 'a9', verdict: 'consistent', evidence: 'x', sourceIdx: [0] }] }),
        assertions,
        items.length,
      ),
    ).toBeNull();
    // 引用越界来源序号 → null
    expect(
      parseVerificationFindings(
        JSON.stringify({ findings: [{ assertionId: 'a0', verdict: 'consistent', evidence: 'x', sourceIdx: [5] }] }),
        assertions,
        items.length,
      ),
    ).toBeNull();
    // verdict 非法 → null；缺 evidence → null
    expect(
      parseVerificationFindings(
        JSON.stringify({ findings: [{ assertionId: 'a0', verdict: 'true', evidence: 'x', sourceIdx: [0] }] }),
        assertions,
        items.length,
      ),
    ).toBeNull();
    expect(
      parseVerificationFindings(
        JSON.stringify({ findings: [{ assertionId: 'a0', verdict: 'consistent', evidence: '', sourceIdx: [0] }] }),
        assertions,
        items.length,
      ),
    ).toBeNull();
    // 没覆盖全部断言 → null（缺一条就静默少核一条）
    expect(
      parseVerificationFindings(
        JSON.stringify({ findings: [{ assertionId: 'a0', verdict: 'consistent', evidence: 'x', sourceIdx: [0] }] }),
        assertions,
        items.length,
      ),
    ).toBeNull();
  });

  it('buildVerifyJudgeUser 编号断言与摘要；buildVerifyExtractUser 带章纲', () => {
    const judgeUser = buildVerifyJudgeUser(assertions, items);
    expect(judgeUser).toContain('a0: 唐代长安城实行坊市分离');
    expect(judgeUser).toContain('[1] 《T2》 https://x/2');
    expect(buildVerifyExtractUser('第1章 汴京档案')).toContain('第1章 汴京档案');
  });

  it('bible 建议查询：题材优先、实体补足、去重、上限 8', () => {
    expect(buildSuggestedQueries(['汴京', '档案员', '汴京'], '悬疑')).toEqual(['悬疑', '汴京', '档案员']);
    expect(buildSuggestedQueries([], null)).toEqual([]);
  });
});