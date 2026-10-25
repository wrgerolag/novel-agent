/**
 * QA-02 结果收集器：把 QA-04/05/06 的人工工作表（CSV/JSON）转成 `Qa02Input`。
 *
 * 边界：
 * - **只汇总已填写的数据**；文件缺失或工作表为空 → 指标 value=null，报告只会写 observe；
 * - 格式错误（缺列、重复 ID、取值非法）→ 直接抛错，不静默当成 0；
 * - 所有比例自动走 Wilson 95% CI；密度走固定 seed 的 bootstrap；
 * - 阈值来自任务分解 §5：比例类最低可接受线 = 目标 −15pp（盲评按 PRD 为 50%）。
 */
'use strict';

import {
  cohenKappa,
  consistencyDensity,
  consistencySlope,
  DEFAULT_SEED,
  kappaBootstrapCi,
  METRIC_VERSION,
  type Ci,
  type MetricResult,
  type Qa02Input,
} from './qa02';
import { bootstrapMean } from './stats';

/** 最小 RFC4180 解析：支持引号、逗号、换行、转义双引号与 UTF-8 BOM。 */
export function parseCsvRows(text: string): string[][] {
  const source = text.replace(/^\uFEFF/u, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let index = 0;
  while (index < source.length) {
    const char = source[index] as string;
    if (quoted) {
      if (char === '"') {
        if (source[index + 1] === '"') {
          field += '"';
          index += 2;
          continue;
        }
        quoted = false;
        index += 1;
        continue;
      }
      field += char;
      index += 1;
      continue;
    }
    if (char === '"') {
      quoted = true;
      index += 1;
      continue;
    }
    if (char === ',') {
      row.push(field);
      field = '';
      index += 1;
      continue;
    }
    if (char === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      index += 1;
      continue;
    }
    if (char === '\r') {
      index += 1;
      continue;
    }
    field += char;
    index += 1;
  }
  if (quoted) throw new Error('CSV 引号未闭合');
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((cells) => cells.some((cell) => cell.trim() !== ''));
}

/** 解析为表头-记录；缺少必需列时抛错（空表也必须保留表头）。 */
export function parseCsvTable(
  text: string,
  required: readonly string[],
  name: string,
): Record<string, string>[] {
  const rows = parseCsvRows(text);
  const header = (rows[0] ?? []).map((cell) => cell.trim());
  if (header.length === 0) throw new Error(`${name} 为空：缺少表头`);
  const missing = required.filter((column) => !header.includes(column));
  if (missing.length > 0) throw new Error(`${name} 缺少列：${missing.join(', ')}`);
  return rows.slice(1).map((cells) => {
    const record: Record<string, string> = {};
    header.forEach((column, position) => {
      record[column] = (cells[position] ?? '').trim();
    });
    return record;
  });
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function toCi(low: number, high: number): Ci {
  return { lower: round4(low), upper: round4(high) };
}

function requireValue(record: Record<string, string>, column: string, name: string): string {
  const value = record[column];
  if (value === undefined || value === '') throw new Error(`${name} 的 ${column} 不能为空`);
  return value;
}

function parseNonNegativeInt(value: string, name: string): number {
  if (!/^\d+$/u.test(value)) throw new Error(`${name} 必须是非负整数：${value}`);
  return Number(value);
}

function parseFlag(value: string, name: string): boolean | null {
  const normalized = value.trim().toLowerCase();
  if (normalized === '') return null;
  if (['1', 'true', 'yes', 'y', '是', '对', '正确', '✅'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'n', '否', '错', '错误', '❌'].includes(normalized)) return false;
  throw new Error(`${name} 取值无法识别：${value}（只接受 1/0、是/否）`);
}

type Verdict = 'yes' | 'no' | 'unsure';

function parseVerdict(value: string, name: string): Verdict | null {
  const normalized = value.trim().toLowerCase();
  if (normalized === '') return null;
  if (['是', 'yes', 'y', '1', 'true', '本人'].includes(normalized)) return 'yes';
  if (['否', 'no', 'n', '0', 'false', '非本人'].includes(normalized)) return 'no';
  if (['不确定', 'unsure', '?', '待定'].includes(normalized)) return 'unsure';
  throw new Error(`${name} 判定取值无法识别：${value}（只接受 是/否/不确定）`);
}

// ── QA-04 盲评 ──────────────────────────────────────────────

export interface AnswerKeySegment {
  readonly id: string;
  readonly source: 'ai' | 'human';
}

export interface AnswerKey {
  readonly seed?: number;
  readonly segments: readonly AnswerKeySegment[];
}

export function parseAnswerKey(json: string): AnswerKey {
  const raw = JSON.parse(json) as unknown;
  if (typeof raw !== 'object' || raw === null) throw new Error('QA-04 答案键必须是 JSON 对象');
  const segmentsRaw = (raw as { segments?: unknown }).segments;
  if (!Array.isArray(segmentsRaw) || segmentsRaw.length === 0) {
    throw new Error('QA-04 答案键 segments 必须是非空数组');
  }
  const seen = new Set<string>();
  const segments = segmentsRaw.map((item, index): AnswerKeySegment => {
    if (typeof item !== 'object' || item === null) throw new Error(`答案键 segments[${String(index)}] 不是对象`);
    const id = (item as { id?: unknown }).id;
    const source = (item as { source?: unknown }).source;
    if (typeof id !== 'string' || id === '') throw new Error(`答案键 segments[${String(index)}].id 必须是非空字符串`);
    if (source !== 'ai' && source !== 'human') {
      throw new Error(`答案键 segments[${String(index)}].source 必须是 ai 或 human`);
    }
    if (seen.has(id)) throw new Error(`QA-04 答案键 segment_id 重复：${id}`);
    seen.add(id);
    return { id, source };
  });
  const seed = (raw as { seed?: unknown }).seed;
  return {
    segments,
    ...(typeof seed === 'number' ? { seed } : {}),
  };
}

const BLIND_SPEC = {
  id: 'blind-review',
  label: '真人感盲评通过率',
  threshold: 0.6,
  ciFloor: 0.5,
  minN: 50,
} as const;

/** 盲评通过率 = AI 段中被判「是」的比例；本人段只作对照，不计入分母。 */
export function buildBlindReviewMetric(reviewCsv: string | null, answerKeyJson: string | null): MetricResult {
  const baseNote = '通过率 = AI 段被判「是本人所写」的比例；本人段作对照';
  if (reviewCsv === null || answerKeyJson === null) {
    return {
      ...BLIND_SPEC,
      direction: 'min',
      value: null,
      successes: 0,
      n: 0,
      note: `${baseNote}；盲评工作表或答案键缺失，未执行 → observe`,
    };
  }
  const rows = parseCsvTable(reviewCsv, ['segment_id', 'verdict'], 'QA-04 盲评工作表');
  if (rows.length === 0) {
    return {
      ...BLIND_SPEC,
      direction: 'min',
      value: null,
      successes: 0,
      n: 0,
      note: `${baseNote}；工作表只有表头，未执行 → observe`,
    };
  }
  const key = parseAnswerKey(answerKeyJson);
  const byId = new Map(key.segments.map((segment) => [segment.id, segment] as const));
  const seen = new Set<string>();
  let aiYes = 0;
  let aiN = 0;
  let humanYes = 0;
  let humanN = 0;
  for (const row of rows) {
    const id = requireValue(row, 'segment_id', 'QA-04 盲评工作表');
    if (seen.has(id)) throw new Error(`QA-04 盲评工作表 segment_id 重复：${id}`);
    seen.add(id);
    const segment = byId.get(id);
    if (segment === undefined) throw new Error(`QA-04 盲评工作表出现答案键中不存在的 segment_id：${id}`);
    const verdict = parseVerdict(row.verdict ?? '', id);
    if (verdict === null || verdict === 'unsure') continue;
    if (segment.source === 'ai') {
      aiN += 1;
      if (verdict === 'yes') aiYes += 1;
    } else {
      humanN += 1;
      if (verdict === 'yes') humanYes += 1;
    }
  }
  const keyAi = key.segments.filter((segment) => segment.source === 'ai').length;
  return {
    ...BLIND_SPEC,
    direction: 'min',
    value: aiN > 0 ? round4(aiYes / aiN) : null,
    successes: aiYes,
    n: aiN,
    note: `${baseNote}；已判 ${String(aiN)}/${String(keyAi)} AI 段、${String(humanN)}/${String(key.segments.length - keyAi)} 本人段（本人段判为「是」${String(humanYes)}/${String(humanN)}）`,
  };
}

// ── QA-04 重测 κ ────────────────────────────────────────────

export function buildRetestKappaMetric(retestCsv: string | null, reviewCsv: string | null): MetricResult {
  const base = {
    id: 'retest-kappa',
    label: '重测 κ（间隔 ≥14 天）',
    threshold: 0.6,
    direction: 'min',
    minN: 30,
    maxCiWidth: 0.2,
  } as const;
  if (retestCsv === null || reviewCsv === null) {
    return { ...base, value: null, n: 0, note: '复判工作表或首轮工作表缺失，未执行 → observe' };
  }
  const main = parseCsvTable(reviewCsv, ['segment_id', 'verdict'], 'QA-04 盲评工作表');
  const round1 = new Map<string, string>();
  for (const row of main) {
    const id = requireValue(row, 'segment_id', 'QA-04 盲评工作表');
    round1.set(id, row.verdict ?? '');
  }
  const retest = parseCsvTable(retestCsv, ['segment_id', 'round2'], 'QA-04 复判工作表');
  const pairs: { a: string; b: string }[] = [];
  const retestSeen = new Set<string>();
  for (const row of retest) {
    const id = requireValue(row, 'segment_id', 'QA-04 复判工作表');
    if (retestSeen.has(id)) throw new Error(`QA-04 复判工作表 segment_id 重复：${id}`);
    retestSeen.add(id);
    const first = round1.get(id);
    if (first === undefined) throw new Error(`QA-04 复判工作表 segment_id 不在首轮工作表中：${id}`);
    const a = parseVerdict(first, `${id} 首轮`);
    const b = parseVerdict(row.round2 ?? '', `${id} 复判`);
    if (a === null || a === 'unsure' || b === null || b === 'unsure') continue;
    pairs.push({ a, b });
  }
  const labels = new Set(pairs.flatMap((pair) => [pair.a, pair.b]));
  if (pairs.length === 0 || labels.size < 2) {
    return {
      ...base,
      value: null,
      n: pairs.length,
      note: `${String(pairs.length)} 段有效配对；全为同一判定时 κ 无定义 → observe`,
    };
  }
  const value = cohenKappa(pairs);
  const rawCi = kappaBootstrapCi(pairs, { seed: DEFAULT_SEED });
  return {
    ...base,
    value,
    n: pairs.length,
    ...(rawCi === null ? {} : { ci: toCi(rawCi.lower, rawCi.upper) }),
    note: `两轮配对 ${String(pairs.length)} 段；κ CI 宽度 >0.20 视为样本不足 → observe`,
  };
}

// ── QA-05 一致性抽查 ────────────────────────────────────────

export interface ChapterConsistency {
  readonly chapterNo: number;
  readonly words: number;
  readonly issues: number;
}

export function parseConsistencyRows(csv: string): ChapterConsistency[] {
  const rows = parseCsvTable(
    csv,
    ['chapter_no', 'words', 'character_issues', 'timeline_issues', 'foreshadow_issues', 'outline_issues'],
    'QA-05 一致性工作表',
  );
  const seen = new Set<number>();
  // 预填表里判定列本来就是空的（章号/字数由 qa:sample 填好，矛盾数等人填）。
  // 「四列全空 = 这一章还没判读」必须跳过，否则预填表一跑收集器就炸；
  // 但「只填了一两列」仍按漏填报错——那才是真的算错。
  const judged = rows.filter((row) =>
    [row.character_issues, row.timeline_issues, row.foreshadow_issues, row.outline_issues].some(
      (cell) => (cell ?? '').trim() !== '',
    ),
  );
  return judged.map((row) => {
    const chapterNo = parseNonNegativeInt(requireValue(row, 'chapter_no', 'QA-05 一致性工作表'), 'chapter_no');
    if (chapterNo < 1) throw new Error(`chapter_no 必须 ≥1：${String(chapterNo)}`);
    if (seen.has(chapterNo)) throw new Error(`QA-05 一致性工作表 chapter_no 重复：${String(chapterNo)}`);
    seen.add(chapterNo);
    const words = parseNonNegativeInt(requireValue(row, 'words', `第 ${String(chapterNo)} 章`), 'words');
    if (words < 1) throw new Error(`第 ${String(chapterNo)} 章 words 必须 ≥1`);
    const issues =
      parseNonNegativeInt(row.character_issues ?? '', `第 ${String(chapterNo)} 章 character_issues`) +
      parseNonNegativeInt(row.timeline_issues ?? '', `第 ${String(chapterNo)} 章 timeline_issues`) +
      parseNonNegativeInt(row.foreshadow_issues ?? '', `第 ${String(chapterNo)} 章 foreshadow_issues`) +
      parseNonNegativeInt(row.outline_issues ?? '', `第 ${String(chapterNo)} 章 outline_issues`);
    return { chapterNo, words, issues };
  });
}

export function buildConsistencyMetrics(csv: string | null): { density: MetricResult; slope: MetricResult } {
  const densityBase = {
    id: 'consistency-density',
    label: '一致性密度（处/万字）',
    threshold: 1,
    direction: 'max',
    minN: 30,
  } as const;
  const slopeBase = {
    id: 'consistency-slope',
    label: '一致性斜率（第50章÷第10章）',
    threshold: 2,
    direction: 'max',
    n: 2,
    minN: 2,
    requireCi: false,
  } as const;

  if (csv === null) {
    return {
      density: { ...densityBase, value: null, n: 0, note: '一致性工作表缺失，未执行 → observe' },
      slope: { ...slopeBase, n: 0, value: null, note: '一致性工作表缺失，未执行 → observe' },
    };
  }
  const rows = parseConsistencyRows(csv);
  if (rows.length === 0) {
    return {
      density: { ...densityBase, value: null, n: 0, note: '一致性工作表只有表头，未执行 → observe' },
      slope: { ...slopeBase, n: 0, value: null, note: '一致性工作表只有表头，未执行 → observe' },
    };
  }
  const totalIssues = rows.reduce((sum, row) => sum + row.issues, 0);
  const totalWords = rows.reduce((sum, row) => sum + row.words, 0);
  const chapterDensities = rows.map((row) => consistencyDensity(row.issues, row.words) ?? 0);
  const boot = bootstrapMean(chapterDensities, { seed: DEFAULT_SEED, iterations: 2_000 });
  const density: MetricResult = {
    ...densityBase,
    value: consistencyDensity(totalIssues, totalWords),
    ci: toCi(boot.low, boot.high),
    n: rows.length,
    note: `${String(totalIssues)} 处 / ${String(totalWords)} 字；按章 bootstrap 2000 次（seed=${String(DEFAULT_SEED)}）`,
  };

  const ch10 = rows.find((row) => row.chapterNo === 10);
  const ch50 = rows.find((row) => row.chapterNo === 50);
  const density10 = ch10 === undefined ? null : consistencyDensity(ch10.issues, ch10.words);
  const density50 = ch50 === undefined ? null : consistencyDensity(ch50.issues, ch50.words);
  const missing = [ch10 === undefined ? '第 10 章' : '', ch50 === undefined ? '第 50 章' : ''].filter(
    (item) => item !== '',
  );
  const value = consistencySlope(density10, density50);
  const slope: MetricResult = {
    ...slopeBase,
    n: (ch10 === undefined ? 0 : 1) + (ch50 === undefined ? 0 : 1),
    value,
    note:
      missing.length > 0
        ? `未覆盖 ${missing.join('、')}，斜率不可判定 → observe`
        : `第10章密度=${String(density10)}、第50章密度=${String(density50)}；第10章为 0 时不可判定`,
  };
  return { density, slope };
}

// ── QA-05 校验器校准 ────────────────────────────────────────

interface CalibrationPair {
  readonly category: string;
  readonly a: string;
  readonly b: string;
}

function parseCalibrationPairs(csv: string): CalibrationPair[] {
  const rows = parseCsvTable(csv, ['issue_id', 'category', 'human_label', 'model_label'], 'QA-05 校准工作表');
  const seen = new Set<string>();
  return rows.map((row) => {
    const id = requireValue(row, 'issue_id', 'QA-05 校准工作表');
    if (seen.has(id)) throw new Error(`QA-05 校准工作表 issue_id 重复：${id}`);
    seen.add(id);
    const category = requireValue(row, 'category', `校准条目 ${id}`);
    const human = parseFlag(row.human_label ?? '', `${id} human_label`);
    const model = parseFlag(row.model_label ?? '', `${id} model_label`);
    // 校对表同样是「预填 issue 清单 + 人逐条标」：两个标签都空 = 还没标，跳过
    if (human === null && model === null) return null;
    if (human === null || model === null) throw new Error(`校准条目 ${id} 只标了一半，必须同时填写 human_label 与 model_label`);
    return { category, a: human ? '1' : '0', b: model ? '1' : '0' };
  }).filter((pair): pair is CalibrationPair => pair !== null);
}

function kappaOf(pairs: readonly { a: string; b: string }[]): number | null {
  const labels = new Set(pairs.flatMap((pair) => [pair.a, pair.b]));
  if (pairs.length === 0 || labels.size < 2) return null;
  return cohenKappa(pairs);
}

export function buildCalibrationMetrics(csv: string | null): MetricResult[] {
  const agreementBase = {
    id: 'validator-agreement',
    label: '校验器与人工一致率',
    threshold: 0.7,
    ciFloor: 0.55,
    direction: 'min',
    minN: 100,
  } as const;
  const kappaBase = {
    id: 'validator-kappa',
    label: '校验器校准 κ（总体）',
    threshold: 0.6,
    direction: 'min',
    minN: 100,
    maxCiWidth: 0.2,
  } as const;
  const categoryBase = {
    id: 'validator-kappa-min-category',
    label: '校验器校准 κ（最低类别）',
    threshold: 0.4,
    direction: 'min',
    minN: 100,
    requireCi: false,
  } as const;

  if (csv === null) {
    return [
      { ...agreementBase, value: null, successes: 0, n: 0, note: '校准工作表缺失，未执行 → observe' },
      { ...kappaBase, value: null, n: 0, note: '校准工作表缺失，未执行 → observe' },
      { ...categoryBase, value: null, n: 0, note: '校准工作表缺失，未执行 → observe' },
    ];
  }
  const pairs = parseCalibrationPairs(csv);
  if (pairs.length === 0) {
    return [
      { ...agreementBase, value: null, successes: 0, n: 0, note: '校准工作表只有表头，未执行 → observe' },
      { ...kappaBase, value: null, n: 0, note: '校准工作表只有表头，未执行 → observe' },
      { ...categoryBase, value: null, n: 0, note: '校准工作表只有表头，未执行 → observe' },
    ];
  }

  const agree = pairs.filter((pair) => pair.a === pair.b).length;
  const overall = kappaOf(pairs);
  const rawCi = overall === null ? null : kappaBootstrapCi(pairs, { seed: DEFAULT_SEED });
  const categories = [...new Set(pairs.map((pair) => pair.category))];
  const perCategory = categories.map((category) => {
    const subset = pairs.filter((pair) => pair.category === category);
    return { category, n: subset.length, kappa: kappaOf(subset) };
  });
  const minCategory = perCategory.reduce<number | null>((min, item) => {
    if (item.kappa === null) return null;
    return min === null ? item.kappa : Math.min(min, item.kappa);
  }, null);
  const categoryNote = perCategory
    .map((item) => `${item.category} n=${String(item.n)} κ=${item.kappa === null ? '—' : String(item.kappa)}`)
    .join('；');

  return [
    {
      ...agreementBase,
      value: round4(agree / pairs.length),
      successes: agree,
      n: pairs.length,
      note: `${String(agree)}/${String(pairs.length)} 条一致`,
    },
    {
      ...kappaBase,
      value: overall,
      n: pairs.length,
      ...(rawCi === null ? {} : { ci: toCi(rawCi.lower, rawCi.upper) }),
      note: 'κ CI 宽度 >0.20 视为样本不足 → observe',
    },
    {
      ...categoryBase,
      value: minCategory,
      n: pairs.length,
      note: `各类别：${categoryNote}`,
    },
  ];
}

// ── QA-06 档案与大纲 ────────────────────────────────────────

export function buildArchiveMetrics(
  charactersCsv: string | null,
  relationsCsv: string | null,
  outlineCsv: string | null,
): { characters: MetricResult; relations: MetricResult; outline: MetricResult } {
  const characterBase = {
    id: 'archive-accuracy',
    label: '档案实体准确率（主要人物）',
    threshold: 0.9,
    ciFloor: 0.75,
    direction: 'min',
    minN: 30,
  } as const;
  const relationBase = {
    id: 'relation-accuracy',
    label: '关系抽取准确率',
    threshold: 0.85,
    ciFloor: 0.7,
    direction: 'min',
    minN: 50,
  } as const;
  const outlineBase = {
    id: 'outline-usability',
    label: '大纲一次可用率（L2 章纲）',
    threshold: 0.6,
    ciFloor: 0.45,
    direction: 'min',
    minN: 30,
  } as const;

  let characters: MetricResult;
  if (charactersCsv === null) {
    characters = { ...characterBase, value: null, successes: 0, n: 0, note: '人物工作表缺失，未执行 → observe' };
  } else {
    const rows = parseCsvTable(
      charactersCsv,
      ['character_id', 'name', 'identity_ok', 'relation_ok', 'first_seen_ok'],
      'QA-06 人物工作表',
    );
    let success = 0;
    let evaluated = 0;
    const seen = new Set<string>();
    for (const row of rows) {
      const id = requireValue(row, 'character_id', 'QA-06 人物工作表');
      if (seen.has(id)) throw new Error(`QA-06 人物工作表 character_id 重复：${id}`);
      seen.add(id);
      const flags = [
        parseFlag(row.identity_ok ?? '', `${id} identity_ok`),
        parseFlag(row.relation_ok ?? '', `${id} relation_ok`),
        parseFlag(row.first_seen_ok ?? '', `${id} first_seen_ok`),
      ];
      if (flags.every((flag) => flag === null)) continue;
      if (flags.some((flag) => flag === null)) throw new Error(`QA-06 人物 ${id} 三项未填全（身份/关系/首次出场）`);
      evaluated += 1;
      if (flags.every((flag) => flag === true)) success += 1;
    }
    characters = {
      ...characterBase,
      value: evaluated > 0 ? round4(success / evaluated) : null,
      successes: success,
      n: evaluated,
      note: `三项全对才计对；已评 ${String(evaluated)} 人`,
    };
  }

  let relations: MetricResult;
  if (relationsCsv === null) {
    relations = { ...relationBase, value: null, successes: 0, n: 0, note: '关系工作表缺失，未执行 → observe' };
  } else {
    const rows = parseCsvTable(
      relationsCsv,
      ['relation_id', 'from', 'to', 'direction_ok', 'title_ok'],
      'QA-06 关系工作表',
    );
    let success = 0;
    let evaluated = 0;
    const seen = new Set<string>();
    for (const row of rows) {
      const id = requireValue(row, 'relation_id', 'QA-06 关系工作表');
      if (seen.has(id)) throw new Error(`QA-06 关系工作表 relation_id 重复：${id}`);
      seen.add(id);
      const direction = parseFlag(row.direction_ok ?? '', `${id} direction_ok`);
      const title = parseFlag(row.title_ok ?? '', `${id} title_ok`);
      if (direction === null && title === null) continue;
      if (direction === null || title === null) throw new Error(`QA-06 关系 ${id} 方向/称谓未填全`);
      evaluated += 1;
      if (direction && title) success += 1;
    }
    relations = {
      ...relationBase,
      value: evaluated > 0 ? round4(success / evaluated) : null,
      successes: success,
      n: evaluated,
      note: `方向与称谓都正确才计对；已评 ${String(evaluated)} 条`,
    };
  }

  let outline: MetricResult;
  if (outlineCsv === null) {
    outline = { ...outlineBase, value: null, successes: 0, n: 0, note: '大纲工作表缺失，未执行 → observe' };
  } else {
    const rows = parseCsvTable(outlineCsv, ['chapter_no', 'usable'], 'QA-06 大纲工作表');
    let success = 0;
    let evaluated = 0;
    const seen = new Set<string>();
    for (const row of rows) {
      const chapterNo = requireValue(row, 'chapter_no', 'QA-06 大纲工作表');
      if (seen.has(chapterNo)) throw new Error(`QA-06 大纲工作表 chapter_no 重复：${chapterNo}`);
      seen.add(chapterNo);
      const usable = parseFlag(row.usable ?? '', `第 ${chapterNo} 章 usable`);
      if (usable === null) continue;
      evaluated += 1;
      if (usable) success += 1;
    }
    outline = {
      ...outlineBase,
      value: evaluated > 0 ? round4(success / evaluated) : null,
      successes: success,
      n: evaluated,
      note: `可用 = 无需改纲即可进入创作；已评 ${String(evaluated)} 章`,
    };
  }

  return { characters, relations, outline };
}

// ── 工程型数据（引用 QA-01/07/DLV-01） ─────────────────────

export function parseEngineeringJson(json: string): MetricResult[] {
  const raw = JSON.parse(json) as unknown;
  const items = Array.isArray(raw) ? raw : (raw as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) throw new Error('QA-02 工程型输入必须是数组，或 { "items": [...] }');
  return items.map((item, index) => {
    if (typeof item !== 'object' || item === null) throw new Error(`工程型 items[${String(index)}] 不是对象`);
    const candidate = item as Partial<MetricResult>;
    if (typeof candidate.id !== 'string' || typeof candidate.label !== 'string') {
      throw new Error(`工程型 items[${String(index)}] 缺少 id/label`);
    }
    if (typeof candidate.threshold !== 'number') throw new Error(`工程型 ${candidate.id} 的 threshold 必须是数字`);
    if (candidate.direction !== 'min' && candidate.direction !== 'max') {
      throw new Error(`工程型 ${candidate.id} 的 direction 必须是 min 或 max`);
    }
    return candidate as MetricResult;
  });
}

// ── 汇总入口 ────────────────────────────────────────────────

export interface Qa02Sources {
  readonly blindReviewCsv?: string | null;
  readonly answerKeyJson?: string | null;
  readonly retestCsv?: string | null;
  readonly consistencyCsv?: string | null;
  readonly calibrationCsv?: string | null;
  readonly charactersCsv?: string | null;
  readonly relationsCsv?: string | null;
  readonly outlineCsv?: string | null;
  readonly engineeringJson?: string | null;
}

export interface CollectOptions {
  readonly title?: string;
  readonly metricVersion?: string;
  readonly seed?: number;
  readonly generatedAt?: string;
}

/** 组装 QA-02 输入；缺失/空工作表一律保留指标并标 null → 报告只能写 observe。 */
export function collectQa02Input(sources: Qa02Sources, options: CollectOptions = {}): Qa02Input {
  const consistency = buildConsistencyMetrics(sources.consistencyCsv ?? null);
  const archive = buildArchiveMetrics(
    sources.charactersCsv ?? null,
    sources.relationsCsv ?? null,
    sources.outlineCsv ?? null,
  );
  const items: MetricResult[] = [
    buildBlindReviewMetric(sources.blindReviewCsv ?? null, sources.answerKeyJson ?? null),
    buildRetestKappaMetric(sources.retestCsv ?? null, sources.blindReviewCsv ?? null),
    consistency.density,
    consistency.slope,
    ...buildCalibrationMetrics(sources.calibrationCsv ?? null),
    archive.characters,
    archive.relations,
    archive.outline,
    ...(sources.engineeringJson === null || sources.engineeringJson === undefined
      ? []
      : parseEngineeringJson(sources.engineeringJson)),
  ];
  let answerKeySeed: number | undefined;
  if (sources.answerKeyJson !== null && sources.answerKeyJson !== undefined) {
    try {
      answerKeySeed = parseAnswerKey(sources.answerKeyJson).seed;
    } catch {
      // 答案键损坏时由 buildBlindReviewMetric 在确有判读数据时抛出；这里只负责取 seed。
    }
  }
  return {
    title: options.title ?? 'S2 测量汇总（QA-04/05/06）',
    metricVersion: options.metricVersion ?? METRIC_VERSION,
    seed: options.seed ?? answerKeySeed ?? DEFAULT_SEED,
    generatedAt: options.generatedAt ?? new Date().toISOString().slice(0, 10),
    items,
  };
}
