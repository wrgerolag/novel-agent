/**
 * 融合方案在**正文生成期**的生效点（批次 E）。
 *
 * 方案只影响大纲是不够的：作者选定"向 A 仿文风、向 B 仿结构"之后，
 * 之后几十章读到的还是那套机械融合（档案按导入顺序平铺、样本跨本轮流截断、
 * 检索集合不带权重）——那就是"选了但没用"。这里给三个真实的生效点，
 * 并且刻意**不加新的模型调用、不加新的检索查询**：
 *
 * 1. `sample` 段：文风锚那本书的档案样本排到最前（样本额度只有 2/3/5 条，
 *    顺序就是选择权）；
 * 2. `reference` 段：`role='avoid'` 的书整本退出检索集合（它是拿来避开的，不是拿来仿的），
 *    其余按角色权重做**小幅**优先（≤ +25%），保留三轨混合与重排已经挣到的排序；
 * 3. L4 动态段：追加一句"本章文风向《X》靠拢、结构取自《Y》、必须避开……"。
 *
 * 为什么不加"按角色各查一次"的多池检索：本机一次三轨混合 + 重排是秒级
 * （候选 50 时重排实测约 20s/次），每章多查两次等于把单章时延翻倍，
 * 而 PRD 的单章档位（A 45s / B 75s / C 150s）会被顶穿。
 * 现在这套做法零额外调用，且效果可以直接在 manifest 里断言。
 */
'use strict';

import type { ArchiveRecord, FusionPlanItem, FusionRole } from '@novel/storage';

/** 权重加成的上限：+25%。再高就会把重排结果压成"只看书的权重"，检索质量白做。 */
export const FUSION_WEIGHT_BOOST_MAX = 0.25;

export interface FusionEffect {
  /** 生效那一份方案；没选过方案时整条链路都是"与改动前一致"。 */
  readonly plan: FusionPlanItem | null;
  readonly orientation: string;
  /** 文风锚的书（sample 段第一优先）；方案没标 style 时为 null。 */
  readonly styleAnchorRefId: string | null;
  /** 每本书的权重（0–100，取该书在方案里角色权重的最大值）。 */
  readonly weightByRefId: ReadonlyMap<string, number>;
  /** reference 段的检索集合：参与集合去掉 `avoid` 角色的书。 */
  readonly referenceRefIds: readonly string[];
  /** 因为被标成 avoid 而退出的书（界面/日志要说清，不能静默少一本）。 */
  readonly avoidedRefIds: readonly string[];
  /**
   * 全部参与书都被标成 avoid 时为真（P1-5）。
   *
   * 那时 `referenceRefIds` 会退回到完整参与集合——方案等于「没生效」，
   * 但此前是静默退回、作者无从察觉。这个标记让界面能给出显式告警，
   * 行为本身保持不变（宁可不生效也别把参考片段整段关掉）。
   */
  readonly avoidCollapsed: boolean;
}

export const NO_FUSION_EFFECT: FusionEffect = {
  plan: null,
  orientation: '',
  styleAnchorRefId: null,
  weightByRefId: new Map(),
  referenceRefIds: [],
  avoidedRefIds: [],
  avoidCollapsed: false,
};

function selectedPlanItem(
  plans: readonly FusionPlanItem[],
  selectedOrdinal: number | null,
): FusionPlanItem | null {
  if (selectedOrdinal === null) return null;
  return plans.find((item) => item.ordinal === selectedOrdinal) ?? null;
}

/**
 * 方案 + 当前参与集合 → 生效方式。
 *
 * `participatingRefIds` 是唯一权威：方案里写了但已经不再参与的书（被摘掉、被 ref_count 截掉）
 * 一律忽略，不能因为它把检索集合扩大——那等于绕过 PRD 的 10 本硬上限。
 */
export function computeFusionEffect(
  input: { readonly plans: readonly FusionPlanItem[]; readonly selectedOrdinal: number | null } | null,
  participatingRefIds: readonly string[],
): FusionEffect {
  const plan = input === null ? null : selectedPlanItem(input.plans, input.selectedOrdinal);
  if (plan === null) {
    return { ...NO_FUSION_EFFECT, referenceRefIds: participatingRefIds };
  }
  const weightByRefId = new Map<string, number>();
  const avoided = new Set<string>();
  for (const role of plan.roles) {
    if (!participatingRefIds.includes(role.refId)) continue;
    weightByRefId.set(role.refId, Math.max(weightByRefId.get(role.refId) ?? 0, role.weight));
    if (role.role === 'avoid') avoided.add(role.refId);
  }
  // 全是 avoid 会把这个段清空——那是"方案写歪了"而不是"作者想要空段"，
  // 所以退回完整参与集合，宁可不生效也别把参考片段整段关掉。
  const referenceRefIds =
    avoided.size >= participatingRefIds.length && participatingRefIds.length > 0
      ? participatingRefIds
      : participatingRefIds.filter((refId) => !avoided.has(refId));
  // 文风锚取「权重最高的那本 style」：校验层已经规定只能有一本，
  // 但库里可能存在手改过的旧方案，这里再兜一层，别让它随机取到权重低的那本。
  const anchors = plan.roles
    .filter((role) => role.role === 'style' && participatingRefIds.includes(role.refId))
    .sort((left, right) => right.weight - left.weight);
  const anchor = anchors[0] ?? null;
  // 全参与集合都被标成 avoid：那等于方案写歪了，这里退回完整集合（见上面注释），
  // 同时标记 avoidCollapsed 让界面告警，而不是静默装作正常。
  const avoidCollapsed = avoided.size >= participatingRefIds.length && participatingRefIds.length > 0;
  return {
    plan,
    orientation: plan.orientation,
    styleAnchorRefId: anchor?.refId ?? null,
    weightByRefId,
    referenceRefIds,
    avoidedRefIds: participatingRefIds.filter((refId) => avoided.has(refId)),
    avoidCollapsed,
  };
}

/** 权重 → 乘数（0 → 1.00，100 → 1.25）；没被方案提到的书乘数 1.00，排序完全交给检索。 */
export function fusionMultiplier(weight: number | undefined): number {
  if (weight === undefined) return 1;
  const bounded = Math.min(Math.max(weight, 0), 100);
  return 1 + (bounded / 100) * FUSION_WEIGHT_BOOST_MAX;
}

export interface ScoredPassage {
  readonly refId: string;
  /** 检索分数；降级路径（无嵌入）可能没有分数，那时不改顺序。 */
  readonly score?: number | null;
}

/**
 * 按方案权重微调排序。
 *
 * `score` 缺失（降级路径）时不动顺序——没有分数就没有可比较的东西，
 * 硬排会把"词法+实体两路"已经拿到的结果打乱。
 */
export function orderByFusionWeight<T extends ScoredPassage>(
  passages: readonly T[],
  effect: FusionEffect,
  limit: number,
): T[] {
  if (effect.plan === null || passages.length === 0) return [...passages].slice(0, limit);
  const scored = passages.map((passage, index) => ({
    passage,
    index,
    effective:
      typeof passage.score === 'number'
        ? passage.score * fusionMultiplier(effect.weightByRefId.get(passage.refId))
        : null,
  }));
  if (scored.every((item) => item.effective === null)) return [...passages].slice(0, limit);
  scored.sort((left, right) => {
    const leftScore = left.effective ?? Number.NEGATIVE_INFINITY;
    const rightScore = right.effective ?? Number.NEGATIVE_INFINITY;
    if (rightScore !== leftScore) return rightScore > leftScore ? 1 : -1;
    return left.index - right.index;
  });
  return scored.map((item) => item.passage).slice(0, limit);
}

/**
 * 档案样本的取用顺序与取舍：文风锚那本书排最前，其余保持导入顺序；
 * **被标成 `avoid` 的书整本退出样本段**——样本是声线锚点，
 * 从"要避开的那本"取样本等于一边下指令避开、一边把它的句子喂进上下文。
 *
 * 样本额度只有 2/3/5 条（`resolveStrengthProfile`），所以顺序就是选择权；
 * 全参与集合都被标成 avoid 时（`referenceRefIds` 回退成完整集合的那个信号）不做剔除，
 * 宁可方案不生效，也别把作者的文风锚点清空。
 */
export function orderArchivesForSamples(
  archives: readonly ArchiveRecord[],
  participatingRefIds: readonly string[],
  effect: FusionEffect,
): ArchiveRecord[] {
  const avoidActive = effect.referenceRefIds.length !== participatingRefIds.length;
  const excluded = new Set(avoidActive ? effect.avoidedRefIds : []);
  const byRef = new Map<string, ArchiveRecord[]>();
  const others: ArchiveRecord[] = [];
  for (const archive of archives) {
    if (archive.refId === null) {
      others.push(archive);
      continue;
    }
    if (excluded.has(archive.refId)) continue;
    const list = byRef.get(archive.refId) ?? [];
    list.push(archive);
    byRef.set(archive.refId, list);
  }
  const orderedIds: string[] = [];
  if (effect.styleAnchorRefId !== null) orderedIds.push(effect.styleAnchorRefId);
  for (const refId of participatingRefIds) {
    if (!orderedIds.includes(refId)) orderedIds.push(refId);
  }
  const out: ArchiveRecord[] = [];
  // 只取参与集合里的书 + 无归属的合并/自有档案：与改动前一致。
  // 不参与的书（被摘掉、被 ref_count 截断、开关关掉）的档案不能因为"库里还有"就回流进样本段——
  // 那等于绕过 PRD FR-05 的数量硬上限。
  for (const refId of orderedIds) {
    out.push(...(byRef.get(refId) ?? []));
  }
  out.push(...others);
  return out;
}

/** 原文块取样的书序：同样让文风锚排前面（`listRefStyleChunks` 按传入顺序轮流取）。 */
export function sampleRefOrder(effect: FusionEffect, participatingRefIds: readonly string[]): string[] {
  if (effect.styleAnchorRefId === null) return [...participatingRefIds];
  return [
    effect.styleAnchorRefId,
    ...participatingRefIds.filter((refId) => refId !== effect.styleAnchorRefId),
  ];
}

/** 角色清单（给日志与界面的一句话说明）。 */
const ROLE_LABEL: Readonly<Record<FusionRole, string>> = {
  style: '文风',
  structure: '结构',
  world: '设定',
  character: '人物功能',
  tone: '氛围',
  avoid: '规避',
};

export function describeRoles(plan: FusionPlanItem | null): string {
  if (plan === null) return '（未启用融合方案）';
  return plan.roles
    .slice()
    .sort((left, right) => right.weight - left.weight)
    .map((role) => `${role.refTitle || role.refId}=${ROLE_LABEL[role.role]}(${String(role.weight)})`)
    .join('，');
}

/**
 * 正文生成期的方案指令，追加在 L4 动态段的结构参考之后。
 *
 * 只留"这一章该向谁取什么"三行，不复述方案全文：这段每章都要发，
 * 而 PRD 的单章时延档（A 45s / B 75s / C 150s）里，提示词长度是直接的成本项。
 */
export function fusionDirectiveFor(plan: FusionPlanItem | null): string {
  if (plan === null) return '';
  const anchor = plan.roles
    .filter((role) => role.role === 'style')
    .sort((left, right) => right.weight - left.weight)[0];
  const structural = plan.roles
    .filter((role) => role.role === 'structure' || role.role === 'world')
    .sort((left, right) => right.weight - left.weight);
  const avoid = plan.avoid.slice(0, 4);
  const parts = [
    anchor === undefined
      ? null
      : `本章文风向《${anchor.refTitle || anchor.refId}》靠拢（句长分布、对话占比、比喻密度、叙述人称），但不抄它的句子。`,
    structural.length === 0
      ? null
      : `本章结构与规则取自：${structural.map((role) => `《${role.refTitle || role.refId}》`).join('、')}。`,
    avoid.length === 0 ? null : `必须避开原书的这些东西：${avoid.join('；')}。`,
  ].filter((line): line is string => line !== null);
  if (parts.length === 0) return '';
  return `\n${parts.join('\n')}`;
}
