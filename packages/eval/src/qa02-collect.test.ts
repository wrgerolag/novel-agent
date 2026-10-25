/**
 * QA-02 结果收集器单测：CSV 解析、盲评/重测/一致性/校准/档案/大纲指标与空数据行为。
 */
import { describe, expect, it } from 'vitest';
import { judgeMetric, renderQa02Report } from './qa02';
import {
  buildArchiveMetrics,
  buildBlindReviewMetric,
  buildCalibrationMetrics,
  buildConsistencyMetrics,
  buildRetestKappaMetric,
  collectQa02Input,
  parseCsvTable,
} from './qa02-collect';

function csv(header: readonly string[], rows: readonly (readonly (string | number)[])[]): string {
  return [header.join(','), ...rows.map((row) => row.join(','))].join('\n') + '\n';
}

function answerKey(aiCount: number, humanCount: number): string {
  return JSON.stringify({
    seed: 20261022,
    segments: [
      ...Array.from({ length: aiCount }, (_, index) => ({ id: `S${String(index + 1).padStart(3, '0')}`, source: 'ai' })),
      ...Array.from({ length: humanCount }, (_, index) => ({
        id: `S${String(aiCount + index + 1).padStart(3, '0')}`,
        source: 'human',
      })),
    ],
  });
}

describe('CSV 解析', () => {
  it('处理 BOM、引号逗号、转义双引号与 CRLF', () => {
    const text = '\uFEFFsegment_id,verdict,notes\r\nS001,是,"含,逗号"\r\nS002,否,"他说""好"""\r\n';
    const rows = parseCsvTable(text, ['segment_id', 'verdict', 'notes'], '测试表');
    expect(rows).toEqual([
      { segment_id: 'S001', verdict: '是', notes: '含,逗号' },
      { segment_id: 'S002', verdict: '否', notes: '他说"好"' },
    ]);
  });

  it('缺少列直接抛错，不静默当 0', () => {
    expect(() => parseCsvTable('segment_id,verdict\nS001,是\n', ['segment_id', 'source'], '测试表')).toThrow(
      '缺少列：source',
    );
  });
});

describe('QA-04 盲评与重测', () => {
  it('通过率只统计 AI 段；35/50 点估计与 CI 都过线 → pass', () => {
    const verdicts = [...Array.from({ length: 35 }, () => '是'), ...Array.from({ length: 15 }, () => '否')];
    const review = csv(
      ['segment_id', 'verdict'],
      verdicts.map((verdict, index) => [`S${String(index + 1).padStart(3, '0')}`, verdict]),
    );
    const metric = buildBlindReviewMetric(review, answerKey(50, 0));
    expect(metric.value).toBe(0.7);
    expect(metric.n).toBe(50);
    expect(metric.note).toContain('本人段判为「是」0/0');
    expect(judgeMetric(metric).conclusion).toBe('pass');
  });

  it('30/50：点估计 0.60 但 Wilson 下限 <0.50 → observe', () => {
    const verdicts = [...Array.from({ length: 30 }, () => '是'), ...Array.from({ length: 20 }, () => '否')];
    const review = csv(
      ['segment_id', 'verdict'],
      verdicts.map((verdict, index) => [`S${String(index + 1).padStart(3, '0')}`, verdict]),
    );
    const metric = buildBlindReviewMetric(review, answerKey(50, 0));
    expect(metric.value).toBe(0.6);
    expect(judgeMetric(metric).conclusion).toBe('observe');
  });

  it('未填/不确定不计入分母；本人段只进对照', () => {
    const review = csv(
      ['segment_id', 'verdict'],
      [
        ['S001', '是'],
        ['S002', ''],
        ['S003', '不确定'],
        ['S004', '否'],
        ['S005', '是'],
      ],
    );
    const metric = buildBlindReviewMetric(review, answerKey(3, 2));
    expect(metric.n).toBe(1);
    expect(metric.successes).toBe(1);
    expect(metric.note).toContain('已判 1/3 AI 段、2/2 本人段');
  });

  it('重测 κ 固定 seed 可复现；n=30 时 CI 过宽 → observe', () => {
    const mainRows = Array.from({ length: 30 }, (_, index) => [`S${String(index + 1).padStart(3, '0')}`, index % 2 === 0 ? '是' : '否']);
    const retestRows = mainRows.map(([id, verdict], index) => [id as string, index < 26 ? (verdict as string) : verdict === '是' ? '否' : '是']);
    const review = csv(['segment_id', 'verdict'], mainRows);
    const retest = csv(['segment_id', 'round2'], retestRows);
    const first = buildRetestKappaMetric(retest, review);
    const second = buildRetestKappaMetric(retest, review);
    expect(first.value).not.toBeNull();
    expect(first.ci).toEqual(second.ci);
    expect(first.n).toBe(30);
    expect(judgeMetric(first).conclusion).toBe('observe');
    expect(judgeMetric(first).reason).toContain('宽度');
  });
});

describe('QA-05 一致性与校准', () => {
  const chapterNos = [...Array.from({ length: 10 }, (_, index) => index + 1), ...Array.from({ length: 10 }, (_, index) => index + 21), ...Array.from({ length: 10 }, (_, index) => index + 41)];

  it('30 章密度 0.33 处/万字、斜率 2.0 → 两项 pass', () => {
    const rows = chapterNos.map((chapterNo) => [
      chapterNo,
      3000,
      chapterNo === 10 ? 1 : 0,
      0,
      chapterNo === 50 ? 2 : 0,
      0,
    ]);
    const { density, slope } = buildConsistencyMetrics(
      csv(['chapter_no', 'words', 'character_issues', 'timeline_issues', 'foreshadow_issues', 'outline_issues'], rows),
    );
    expect(density.value).toBeCloseTo(0.3333, 4);
    expect(density.n).toBe(30);
    expect(slope.value).toBe(2);
    expect(judgeMetric(density).conclusion).toBe('pass');
    expect(judgeMetric(slope).conclusion).toBe('pass');
  });

  it('预填表（矛盾数四列全空）不报错，只给 observe —— qa:sample 的产物要能直接跑收集器', () => {
    const rows = chapterNos.map((chapterNo) => [chapterNo, 3000, '', '', '', '']);
    const { density, slope } = buildConsistencyMetrics(
      csv(
        ['chapter_no', 'words', 'character_issues', 'timeline_issues', 'foreshadow_issues', 'outline_issues'],
        rows,
      ),
    );
    expect(density.value).toBeNull();
    expect(density.n).toBe(0);
    expect(judgeMetric(density).conclusion).toBe('observe');
    expect(slope.value).toBeNull();
  });

  it('只填了一部分矛盾列 → 仍按漏填报错（不能静默少算）', () => {
    expect(() =>
      buildConsistencyMetrics(
        csv(
          ['chapter_no', 'words', 'character_issues', 'timeline_issues', 'foreshadow_issues', 'outline_issues'],
          [[1, 3000, 1, '', '', '']],
        ),
      ),
    ).toThrow();
  });

  it('未覆盖第 50 章 → 斜率不可判定 observe', () => {
    const rows = chapterNos
      .filter((chapterNo) => chapterNo !== 50)
      .map((chapterNo) => [chapterNo, 3000, chapterNo === 10 ? 1 : 0, 0, 0, 0]);
    const { slope } = buildConsistencyMetrics(
      csv(['chapter_no', 'words', 'character_issues', 'timeline_issues', 'foreshadow_issues', 'outline_issues'], rows),
    );
    expect(slope.value).toBeNull();
    expect(judgeMetric(slope).conclusion).toBe('observe');
    expect(judgeMetric(slope).metric.note).toContain('第 50 章');
  });

  it('校准：一致率 + 总体 κ + 最低类别 κ 三项', () => {
    const rows = Array.from({ length: 120 }, (_, index) => {
      const category = index % 3 === 0 ? '人物属性' : index % 3 === 1 ? '时间线' : '伏笔';
      const human = index % 10 === 0 ? 0 : 1;
      const model = index % 13 === 0 ? 1 - human : human;
      return [`I${String(index + 1)}`, category, human, model];
    });
    const metrics = buildCalibrationMetrics(
      csv(['issue_id', 'category', 'human_label', 'model_label'], rows),
    );
    expect(metrics).toHaveLength(3);
    expect(metrics[0]?.id).toBe('validator-agreement');
    expect(metrics[0]?.n).toBe(120);
    expect(metrics[1]?.id).toBe('validator-kappa');
    expect(metrics[1]?.value).not.toBeNull();
    expect(metrics[2]?.id).toBe('validator-kappa-min-category');
    expect(metrics[2]?.note).toContain('人物属性');
  });
});

describe('QA-06 档案与大纲', () => {
  it('28/30 人物全对 → pass；43/50 关系 → pass；19/30 大纲可用 → pass', () => {
    const characters = csv(
      ['character_id', 'name', 'identity_ok', 'relation_ok', 'first_seen_ok'],
      Array.from({ length: 30 }, (_, index) => [
        `C${String(index + 1)}`,
        `角色${String(index + 1)}`,
        '是',
        index < 28 ? '是' : '否',
        '是',
      ]),
    );
    const relations = csv(
      ['relation_id', 'from', 'to', 'direction_ok', 'title_ok'],
      Array.from({ length: 50 }, (_, index) => [
        `R${String(index + 1)}`,
        `甲${String(index + 1)}`,
        `乙${String(index + 1)}`,
        index < 43 ? '是' : '否',
        '是',
      ]),
    );
    const outline = csv(
      ['chapter_no', 'usable'],
      Array.from({ length: 30 }, (_, index) => [index + 1, index < 19 ? '是' : '否']),
    );
    const result = buildArchiveMetrics(characters, relations, outline);
    expect(result.characters.value).toBeCloseTo(28 / 30, 4);
    expect(judgeMetric(result.characters).conclusion).toBe('pass');
    expect(result.relations.value).toBe(0.86);
    expect(judgeMetric(result.relations).conclusion).toBe('pass');
    expect(result.outline.value).toBeCloseTo(19 / 30, 4);
    expect(judgeMetric(result.outline).conclusion).toBe('pass');
  });

  it('重复 character_id → 抛错，避免同一人物被双份计入', () => {
    const characters = csv(
      ['character_id', 'name', 'identity_ok', 'relation_ok', 'first_seen_ok'],
      [
        ['C1', '角色1', '是', '是', '是'],
        ['C1', '角色1', '是', '是', '是'],
      ],
    );
    expect(() => buildArchiveMetrics(characters, null, null)).toThrow('character_id 重复');
  });

  it('部分填写三项 → 抛错，避免把未评项算成失败或成功', () => {
    const characters = csv(
      ['character_id', 'name', 'identity_ok', 'relation_ok', 'first_seen_ok'],
      [['C1', '角色1', '是', '', '是']],
    );
    expect(() => buildArchiveMetrics(characters, null, null)).toThrow('三项未填全');
  });
});

describe('汇总入口', () => {
  it('全部缺失 → 10 条指标全 observe（不伪造数据）', () => {
    const input = collectQa02Input({}, { generatedAt: '2026-10-22' });
    expect(input.items).toHaveLength(10);
    expect(input.items.every((item) => item.value === null)).toBe(true);
    const report = renderQa02Report(input);
    expect(report).toContain('observe: 10');
    expect(report).toContain('pass: 0');
    expect(report).toContain('fail: 0');
  });

  it('工程型 JSON 追加到末尾，并保留 exact 判定', () => {
    const input = collectQa02Input(
      {
        engineeringJson: JSON.stringify([
          { id: 'crash-recovery', label: '非计划终止恢复率', value: 1, threshold: 1, direction: 'min', exact: true },
        ]),
      },
      { generatedAt: '2026-10-22' },
    );
    expect(input.items).toHaveLength(11);
    expect(input.items[10]?.id).toBe('crash-recovery');
    expect(judgeMetric(input.items[10]!).conclusion).toBe('pass');
  });
});
