/**
 * 融合方案生效点的纯函数口径（批次 E）。
 *
 * 这几条错了不会报错，只会让"选方案"变成心理安慰：
 * ① 没选方案时每一处都必须与改动前逐字一致（新书路径不能莫名多出指令）；
 * ② `avoid` 的书要整本退出，但"全被标成 avoid"不能把参考段清空（那是方案写歪，不是作者诉求）；
 * ③ 权重只能微调排序（≤ +25%），不许推翻检索与重排已经挣到的顺序；
 * ④ 方案里写了但已不在参与集合的书要忽略，否则等于绕过 PRD 的 10 本硬上限。
 */
import { describe, expect, it } from 'vitest';

import type { ArchiveRecord, FusionPlanItem } from '@novel/storage';
import {
  FUSION_WEIGHT_BOOST_MAX,
  computeFusionEffect,
  describeRoles,
  fusionMultiplier,
  orderArchivesForSamples,
  orderByFusionWeight,
  sampleRefOrder,
} from './fusion-effect';

const A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const C = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

function archive(id: string, refId: string | null, version = 1): ArchiveRecord {
  return {
    id,
    workId: 'w',
    refId,
    version,
    sourceKind: refId === null ? 'own_manuscript' : 'reference',
    status: 'draft',
    plotSummary: null,
    rowVersion: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    characters: [],
    relations: [],
    world: [],
    style: null,
  };
}

function planOf(roles: FusionPlanItem['roles'], overrides: Partial<FusionPlanItem> = {}): FusionPlanItem {
  return {
    ordinal: 1,
    orientation: 'style',
    name: 'n',
    oneLiner: '一句话',
    roles,
    keep: [],
    avoid: [],
    transplant: { genre: null, worldRules: [], characterFunctions: [] },
    readerPromise: '',
    differentiators: [],
    recommendedStrength: 'medium',
    riskNotes: [],
    ...overrides,
  };
}

const PASSAGES = [
  { id: 'p-a', refId: A, score: 0.90, body: '甲一' },
  { id: 'p-b', refId: B, score: 0.88, body: '乙一' },
  { id: 'p-c', refId: C, score: 0.10, body: '丙一' },
];

describe('① 没选方案时逐字不变', () => {
  it('null 方案 → 参与集合原样、权重表空、锚为 null', () => {
    const effect = computeFusionEffect(null, [A, B]);
    expect(effect.plan).toBeNull();
    expect(effect.referenceRefIds).toEqual([A, B]);
    expect(effect.styleAnchorRefId).toBeNull();
    expect(effect.weightByRefId.size).toBe(0);
    expect(effect.avoidedRefIds).toEqual([]);
  });

  it('批次存在但没选定 ordinal → 同样不生效', () => {
    const effect = computeFusionEffect({ plans: [planOf([{ refId: A, refTitle: '甲', role: 'style', weight: 90 }])], selectedOrdinal: null }, [A]);
    expect(effect.plan).toBeNull();
  });

  it('排序与取样顺序都是原样', () => {
    const effect = computeFusionEffect(null, [A, B]);
    expect(orderByFusionWeight(PASSAGES, effect, 12).map((item) => item.id)).toEqual(['p-a', 'p-b', 'p-c']);
    expect(sampleRefOrder(effect, [A, B])).toEqual([A, B]);
  });
});

describe('② avoid 的角色', () => {
  it('avoid 的书退出检索集合，并单独列出来（不能静默少一本）', () => {
    const effect = computeFusionEffect(
      {
        plans: [
          planOf([
            { refId: A, refTitle: '甲', role: 'style', weight: 90 },
            { refId: C, refTitle: '丙', role: 'avoid', weight: 20 },
          ]),
        ],
        selectedOrdinal: 1,
      },
      [A, B, C],
    );
    expect(effect.referenceRefIds).toEqual([A, B]);
    expect(effect.avoidedRefIds).toEqual([C]);
  });

  it('全是 avoid 时退回完整集合：那是方案写歪了，不该把参考片段整段关掉', () => {
    const effect = computeFusionEffect(
      {
        plans: [
          planOf([
            { refId: A, refTitle: '甲', role: 'avoid', weight: 10 },
            { refId: B, refTitle: '乙', role: 'avoid', weight: 10 },
          ]),
        ],
        selectedOrdinal: 1,
      },
      [A, B],
    );
    expect(effect.referenceRefIds).toEqual([A, B]);
  });

  it('方案里写了但已不参与的书被忽略（不得借方案绕过 10 本硬上限）', () => {
    const effect = computeFusionEffect(
      { plans: [planOf([{ refId: C, refTitle: '丙', role: 'style', weight: 99 }])], selectedOrdinal: 1 },
      [A, B],
    );
    expect(effect.styleAnchorRefId).toBeNull();
    expect(effect.weightByRefId.size).toBe(0);
    expect(effect.referenceRefIds).toEqual([A, B]);
  });

  it('多本 style 时取权重最高的那本（旧数据/手改兜底）', () => {
    const effect = computeFusionEffect(
      {
        plans: [
          planOf([
            { refId: A, refTitle: '甲', role: 'style', weight: 40 },
            { refId: B, refTitle: '乙', role: 'style', weight: 90 },
          ]),
        ],
        selectedOrdinal: 1,
      },
      [A, B],
    );
    expect(effect.styleAnchorRefId).toBe(B);
  });
});

describe('③ 权重只能微调', () => {
  it('乘数 0→1.00、100→1+上限、越界夹住、未提及→1.00', () => {
    expect(fusionMultiplier(undefined)).toBe(1);
    expect(fusionMultiplier(0)).toBe(1);
    expect(fusionMultiplier(-50)).toBe(1);
    expect(fusionMultiplier(500)).toBeCloseTo(1 + FUSION_WEIGHT_BOOST_MAX, 6);
    expect(fusionMultiplier(100)).toBeCloseTo(1.25, 6);
  });

  it('高权重书能把"分差在加成范围内"的对手顶上去，但顶不动明显更强的', () => {
    const effect = computeFusionEffect(
      {
        plans: [
          planOf([
            { refId: B, refTitle: '乙', role: 'structure', weight: 100 },
            { refId: A, refTitle: '甲', role: 'tone', weight: 0 },
          ]),
        ],
        selectedOrdinal: 1,
      },
      [A, B],
    );
    // 0.88 * 1.25 = 1.10 > 0.90 → 乙超过甲
    expect(orderByFusionWeight(PASSAGES, effect, 12).map((item) => item.id)).toEqual(['p-b', 'p-a', 'p-c']);
    // 0.10 的丙无论怎么加权都不会越过 0.90：检索质量不被方案推翻
    const weak = { ...effect, weightByRefId: new Map([[C, 100]]) };
    expect(orderByFusionWeight(PASSAGES, weak, 12).map((item) => item.id)).toEqual(['p-a', 'p-b', 'p-c']);
  });

  it('降级路径（score 缺失）不改顺序；limit 一律生效', () => {
    const effect = computeFusionEffect(
      { plans: [planOf([{ refId: C, refTitle: '丙', role: 'style', weight: 100 }])], selectedOrdinal: 1 },
      [A, B, C],
    );
    const unscored = [{ id: 'p-a', refId: A }, { id: 'p-c', refId: C }];
    expect(orderByFusionWeight(unscored, effect, 12).map((item) => item.id)).toEqual(['p-a', 'p-c']);
    expect(orderByFusionWeight(PASSAGES, effect, 2)).toHaveLength(2);
  });

  it('同分时保持原顺序（可复现，不让 uuid 决定注入次序）', () => {
    const effect = computeFusionEffect(
      {
        plans: [
          planOf([
            { refId: A, refTitle: '甲', role: 'tone', weight: 50 },
            { refId: B, refTitle: '乙', role: 'tone', weight: 50 },
          ]),
        ],
        selectedOrdinal: 1,
      },
      [A, B],
    );
    const tied = [
      { id: 'p-a', refId: A, score: 0.5 },
      { id: 'p-b', refId: B, score: 0.5 },
    ];
    expect(orderByFusionWeight(tied, effect, 12).map((item) => item.id)).toEqual(['p-a', 'p-b']);
  });
});

describe('④ 样本取用顺序', () => {
  const archives = [archive('arc-b', B), archive('arc-own', null), archive('arc-a', A), archive('arc-x', C)];

  it('文风锚第一，其余按导入顺序，未参与的档案不丢也不插队', () => {
    const effect = computeFusionEffect(
      { plans: [planOf([{ refId: A, refTitle: '甲', role: 'style', weight: 90 }])], selectedOrdinal: 1 },
      [B, A],
    );
    // arc-x 属于「没参与」的书（C 不在参与集合里）→ 与改动前一样被丢掉，
    // 不能因为"库里还有这份档案"就绕过 ref_count 硬上限回到样本段
    expect(orderArchivesForSamples(archives, [B, A], effect).map((item) => item.id)).toEqual([
      'arc-a',
      'arc-b',
      'arc-own',
    ]);
  });

  it('无方案时保持导入顺序（与改动前一致）', () => {
    const effect = computeFusionEffect(null, [B, A]);
    expect(orderArchivesForSamples(archives, [B, A], effect).map((item) => item.id)).toEqual([
      'arc-b',
      'arc-a',
      'arc-own',
    ]);
  });

  it('被标成 avoid 的书整本退出样本段（样本是声线锚点，不能一手避开一手喂句子）', () => {
    const effect = computeFusionEffect(
      {
        plans: [
          planOf([
            { refId: A, refTitle: '甲', role: 'style', weight: 90 },
            { refId: C, refTitle: '丙', role: 'avoid', weight: 20 },
          ]),
        ],
        selectedOrdinal: 1,
      },
      [A, B, C],
    );
    expect(orderArchivesForSamples(archives, [A, B, C], effect).map((item) => item.id)).toEqual([
      'arc-a',
      'arc-b',
      'arc-own',
    ]);
  });

  it('全被标成 avoid 时不剔除：宁可方案不生效，也别把文风锚点清空', () => {
    const effect = computeFusionEffect(
      {
        plans: [
          planOf([
            { refId: A, refTitle: '甲', role: 'avoid', weight: 10 },
            { refId: B, refTitle: '乙', role: 'avoid', weight: 10 },
          ]),
        ],
        selectedOrdinal: 1,
      },
      [A, B],
    );
    expect(orderArchivesForSamples(archives, [A, B], effect).map((item) => item.id)).toEqual([
      'arc-a',
      'arc-b',
      'arc-own',
    ]);
  });
});

describe('P1-5 avoid 全 avoid 显式标记（不再静默兜底）', () => {
  it('全部参与书都被标成 avoid → avoidCollapsed=true，但仍退回完整集合（不剔除）', () => {
    const effect = computeFusionEffect(
      {
        plans: [
          planOf([
            { refId: A, refTitle: '甲', role: 'avoid', weight: 10 },
            { refId: B, refTitle: '乙', role: 'avoid', weight: 10 },
          ]),
        ],
        selectedOrdinal: 1,
      },
      [A, B],
    );
    expect(effect.avoidCollapsed).toBe(true);
    expect(effect.referenceRefIds).toEqual([A, B]);
    expect(effect.avoidedRefIds).toEqual([A, B]);
  });

  it('只有部分 avoid → avoidCollapsed=false，被标书退出检索集合', () => {
    const effect = computeFusionEffect(
      {
        plans: [
          planOf([
            { refId: A, refTitle: '甲', role: 'style', weight: 90 },
            { refId: C, refTitle: '丙', role: 'avoid', weight: 20 },
          ]),
        ],
        selectedOrdinal: 1,
      },
      [A, B, C],
    );
    expect(effect.avoidCollapsed).toBe(false);
    expect(effect.referenceRefIds).toEqual([A, B]);
    expect(effect.avoidedRefIds).toEqual([C]);
  });

  it('无方案 → avoidCollapsed=false', () => {
    const effect = computeFusionEffect(null, [A, B]);
    expect(effect.avoidCollapsed).toBe(false);
  });
});

describe('⑤ 说明文字', () => {
  it('角色按权重降序，空方案给"未启用"', () => {
    expect(describeRoles(null)).toContain('未启用');
    expect(
      describeRoles(
        planOf([
          { refId: B, refTitle: '乙', role: 'structure', weight: 60 },
          { refId: A, refTitle: '甲', role: 'style', weight: 95 },
        ]),
      ),
    ).toBe('甲=文风(95)，乙=结构(60)');
  });
});
