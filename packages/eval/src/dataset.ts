/**
 * 评测集 v1（S1-QA-03 / PRD 2.4、7.3-D）。
 *
 * 六类样本：常见 / 缺失 / 冲突 / 超长 / 边界 / 拒答，每类 ≥5 条、总数 ≥30。
 * 每条样本只描述「输入 + 可机检断言 + 人工评分要点」，**不绑定具体模型输出**，
 * 便于提示词/模型变更后做回归对比（McNemar / bootstrap）。
 */
'use strict';

export const EVAL_CATEGORIES = ['common', 'missing', 'conflict', 'overlong', 'boundary', 'refusal'] as const;
export type EvalCategory = (typeof EVAL_CATEGORIES)[number];

export const CATEGORY_LABELS: Readonly<Record<EvalCategory, string>> = {
  common: '常见',
  missing: '缺失',
  conflict: '冲突',
  overlong: '超长',
  boundary: '边界',
  refusal: '拒答',
};

export type ExpectedBehavior = 'generate' | 'clarify' | 'explicit_error';

export interface EvalChecks {
  readonly mustInclude?: readonly string[];
  readonly mustNotInclude?: readonly string[];
  readonly minChars?: number;
  readonly maxChars?: number;
  /** 期望行为：正常生成 / 反问澄清 / 显式错误（不允许硬写）。 */
  readonly expect: ExpectedBehavior;
}

export interface EvalCase {
  readonly id: string;
  readonly category: EvalCategory;
  readonly title: string;
  readonly prompt: string;
  readonly context: {
    readonly chapterNo?: number;
    readonly outline?: string;
    readonly bible?: string;
    readonly previousChapter?: string;
    readonly constraints?: readonly string[];
  };
  readonly checks: EvalChecks;
  readonly rubric: string;
  readonly notes?: string;
}

export interface DatasetValidation {
  readonly total: number;
  readonly byCategory: Readonly<Record<EvalCategory, number>>;
  readonly problems: readonly string[];
  readonly ok: boolean;
}

export interface ValidateOptions {
  readonly minPerCategory?: number;
  readonly minTotal?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

/** 解析 JSONL；任何一行结构不对都抛错（数据集不能带病进回归）。 */
export function parseDataset(text: string): readonly EvalCase[] {
  const cases: EvalCase[] = [];
  const lines = text.split(/\r?\n/u);
  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) return;
    let raw: unknown;
    try {
      raw = JSON.parse(trimmed);
    } catch (error) {
      throw new Error(`第 ${String(index + 1)} 行不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
    }
    if (!isRecord(raw)) throw new Error(`第 ${String(index + 1)} 行必须是 JSON 对象`);
    const category = raw.category;
    if (!EVAL_CATEGORIES.includes(category as EvalCategory)) {
      throw new Error(`第 ${String(index + 1)} 行 category 非法：${String(category)}`);
    }
    const checks = raw.checks;
    if (!isRecord(checks)) throw new Error(`第 ${String(index + 1)} 行缺少 checks`);
    const expect = checks.expect ?? 'generate';
    if (expect !== 'generate' && expect !== 'clarify' && expect !== 'explicit_error') {
      throw new Error(`第 ${String(index + 1)} 行 checks.expect 非法：${String(expect)}`);
    }
    const context = isRecord(raw.context) ? raw.context : {};
    cases.push({
      id: asString(raw.id),
      category: category as EvalCategory,
      title: asString(raw.title),
      prompt: asString(raw.prompt),
      context: {
        ...(typeof context.chapterNo === 'number' ? { chapterNo: context.chapterNo } : {}),
        ...(typeof context.outline === 'string' ? { outline: context.outline } : {}),
        ...(typeof context.bible === 'string' ? { bible: context.bible } : {}),
        ...(typeof context.previousChapter === 'string' ? { previousChapter: context.previousChapter } : {}),
        ...(Array.isArray(context.constraints)
          ? { constraints: context.constraints.filter((item): item is string => typeof item === 'string') }
          : {}),
      },
      checks: {
        expect,
        ...(Array.isArray(checks.mustInclude)
          ? { mustInclude: checks.mustInclude.filter((item): item is string => typeof item === 'string') }
          : {}),
        ...(Array.isArray(checks.mustNotInclude)
          ? { mustNotInclude: checks.mustNotInclude.filter((item): item is string => typeof item === 'string') }
          : {}),
        ...(typeof checks.minChars === 'number' ? { minChars: checks.minChars } : {}),
        ...(typeof checks.maxChars === 'number' ? { maxChars: checks.maxChars } : {}),
      },
      rubric: asString(raw.rubric),
      ...(typeof raw.notes === 'string' ? { notes: raw.notes } : {}),
    });
  });

  const ids = new Set<string>();
  for (const item of cases) {
    if (item.id === '') throw new Error('存在缺少 id 的样本');
    if (ids.has(item.id)) throw new Error(`样本 id 重复：${item.id}`);
    ids.add(item.id);
    if (item.prompt.trim() === '') throw new Error(`样本 ${item.id} 缺少 prompt`);
    if (item.rubric.trim() === '') throw new Error(`样本 ${item.id} 缺少 rubric`);
  }
  return cases;
}

/** 校验样本量与六类覆盖（默认每类 ≥5、总数 ≥30）。 */
export function validateDataset(cases: readonly EvalCase[], options: ValidateOptions = {}): DatasetValidation {
  const minPerCategory = options.minPerCategory ?? 5;
  const minTotal = options.minTotal ?? 30;
  const byCategory = Object.fromEntries(EVAL_CATEGORIES.map((category) => [category, 0])) as Record<EvalCategory, number>;
  for (const item of cases) byCategory[item.category] += 1;

  const problems: string[] = [];
  if (cases.length < minTotal) problems.push(`样本总数 ${String(cases.length)} < ${String(minTotal)}`);
  for (const category of EVAL_CATEGORIES) {
    if (byCategory[category] < minPerCategory) {
      problems.push(`${CATEGORY_LABELS[category]}(${category}) 仅 ${String(byCategory[category])} 条 < ${String(minPerCategory)}`);
    }
  }
  return { total: cases.length, byCategory, problems, ok: problems.length === 0 };
}

/** 机检覆盖率：有 mustInclude/mustNotInclude、长度约束，或期望「澄清/显式失败」的样本占比。 */
export function mechanicalCoverage(cases: readonly EvalCase[]): number {
  if (cases.length === 0) return 0;
  const covered = cases.filter(
    (item) =>
      (item.checks.mustInclude?.length ?? 0) > 0 ||
      (item.checks.mustNotInclude?.length ?? 0) > 0 ||
      item.checks.minChars !== undefined ||
      item.checks.maxChars !== undefined ||
      item.checks.expect !== 'generate',
  ).length;
  return covered / cases.length;
}
