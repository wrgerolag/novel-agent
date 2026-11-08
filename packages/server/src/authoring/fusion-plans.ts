/**
 * 仿写：融合方案的纯函数（不读库、不调模型）。
 *
 * 现状是"多本机械融合"：`participate ∩ ready ∩ 按导入顺序取前 ref_count 本`，
 * 档案平铺拼接、文风样本跨本轮流截断——哪本书供文风、哪本供结构由检索权重隐式决定，
 * 作者只有一个全局"仿写强度"可拧。三案的作用就是把主次**显式化**；
 * 所以这里最重要的不是生成，而是**校验**：一份没有明确角色分配的方案，
 * 落到正文生成时与现状没有区别（那就是"看起来选了，其实白选"）。
 */
'use strict';

import type { FusionPlanItem, FusionRefExclusion, FusionRole } from '@novel/storage';

export const FUSION_PLAN_COUNT = 3;
export const FUSION_PROMPT_MAX_CHARS = 4_000;
export const FUSION_BLOCK_MAX_CHARS = 1_800;
export const FUSION_LIST_MAX_ITEMS = 8;
export const FUSION_TEXT_MAX_CHARS = 200;

/** 三个固定取向（+ 预留 balanced）。写死而不是让模型自由发挥：自由发挥的三案通常同构。 */
export interface FusionOrientation {
  readonly key: FusionPlanItem['orientation'];
  readonly label: string;
  readonly anchor: FusionRole;
  readonly directive: string;
}

export const FUSION_ORIENTATIONS: readonly FusionOrientation[] = [
  {
    key: 'style',
    label: '文风锚定',
    anchor: 'style',
    directive:
      '以其中一本的声线（句式长度、对话占比、比喻密度、叙述人称）为锚，结构与设定重新造；换题材保留"那股味儿"。',
  },
  {
    key: 'structure',
    label: '结构复刻',
    anchor: 'structure',
    directive:
      '借用叙事骨架（分卷方式、信息释放节奏、章功能排布、冲突升级曲线），人物、世界与专名全部重造；不搬具体情节。',
  },
  {
    key: 'world',
    label: '设定移植',
    anchor: 'world',
    directive:
      '搬世界规则与冲突模型（力量的代价、规则的禁忌、阵营结构），文风取本作默认基准；不沿用原书的地名、组织名与人物名。',
  },
];

const ROLE_LABELS: Readonly<Record<FusionRole, string>> = {
  style: '文风',
  structure: '结构',
  world: '设定',
  character: '人物功能',
  tone: '氛围基调',
  avoid: '必须避开',
};

const STRENGTHS = new Set(['light', 'medium', 'heavy']);
const ROLES = new Set<string>(Object.keys(ROLE_LABELS));

function clip(value: string, max: number): string {
  const text = value.trim();
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function textList(value: unknown, maxChars = FUSION_TEXT_MAX_CHARS): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const text = item.trim();
    if (text === '') continue;
    out.push(clip(text, maxChars));
    if (out.length >= FUSION_LIST_MAX_ITEMS) break;
  }
  return out;
}

/** 中日韩汉字：与大纲候选同一判据（本项目只做中文写作，可读文字够长却一个汉字都没有才判无效）。 */
const CJK_PATTERN = /[㐀-䶿一-鿿]/u;

export function normalizeFusionPrompt(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, FUSION_PROMPT_MAX_CHARS);
}

/** 给模型的书籍目录：id 必须原样抄回，否则角色分配挂不到书上。 */
export function buildFusionCatalog(refs: readonly { readonly id: string; readonly title: string }[]): string {
  if (refs.length === 0) return '（本次没有可参与的参考书）';
  return refs
    .map((ref, index) => `${String(index + 1)}. refId=${ref.id} 《${ref.title}》`)
    .join('\n');
}

function parseJsonObject(text: string, finishReason?: string | null): Record<string, unknown> {
  let candidate = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/u.exec(candidate);
  if (fenced?.[1] !== undefined) candidate = fenced[1].trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) {
    if (finishReason === 'length') throw new Error('方案输出被 max_tokens 截断（finish_reason=length）');
    throw new Error('模型输出不是 JSON 对象');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate.slice(start, end + 1));
  } catch (error) {
    if (finishReason === 'length') throw new Error('方案输出被 max_tokens 截断（finish_reason=length）');
    throw new Error(`模型输出不是合法 JSON：${(error as Error).message}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('模型输出不是 JSON 对象');
  }
  return parsed as Record<string, unknown>;
}

/**
 * 模型输出 → 一份方案。`ordinal` 由调用方按批序填（模型给自己的编号不可信）。
 *
 * 角色分配在这里做**第一次收敛**：
 * - 只保留 refId 真实存在（∈ expectedRefIds）的条目——模型会顺手编一本书；
 * - 同一本出现多次：保留第一次的角色，其余丢掉（一本书一个主导角色是生效链的前提）；
 * - 缺 title 用库里的 title 补，别让界面显示空书名。
 */
export function parseFusionPlanOutput(
  text: string,
  input: {
    readonly ordinal: number;
    readonly orientation: FusionPlanItem['orientation'];
    readonly expectedRefIds: readonly string[];
    readonly titleById: ReadonlyMap<string, string>;
    readonly finishReason?: string | null;
  },
): FusionPlanItem {
  const row = parseJsonObject(text, input.finishReason);
  const roles: { refId: string; refTitle: string; role: FusionRole; weight: number }[] = [];
  const used = new Set<string>();
  const expected = new Set(input.expectedRefIds);
  for (const item of Array.isArray(row['roles']) ? row['roles'] : []) {
    if (typeof item !== 'object' || item === null) continue;
    const raw = item as Record<string, unknown>;
    const refId = typeof raw['refId'] === 'string' ? raw['refId'].trim() : '';
    const role = typeof raw['role'] === 'string' ? raw['role'].trim() : '';
    if (refId === '' || !expected.has(refId) || used.has(refId) || !ROLES.has(role)) continue;
    used.add(refId);
    const weightRaw = Number(raw['weight']);
    roles.push({
      refId,
      refTitle: input.titleById.get(refId) ?? (typeof raw['refTitle'] === 'string' ? raw['refTitle'] : ''),
      role: role as FusionRole,
      weight: Number.isFinite(weightRaw) ? Math.min(Math.max(Math.trunc(weightRaw), 0), 100) : 50,
    });
  }
  const transplantRow = (row['transplant'] ?? {}) as Record<string, unknown>;
  const strength = typeof row['recommendedStrength'] === 'string' ? row['recommendedStrength'].trim() : '';
  return {
    ordinal: input.ordinal,
    orientation: input.orientation,
    name: clip(typeof row['name'] === 'string' ? row['name'] : '', 60),
    oneLiner: clip(typeof row['oneLiner'] === 'string' ? row['oneLiner'] : '', 300),
    roles,
    keep: textList(row['keep']),
    avoid: textList(row['avoid']),
    transplant: {
      genre: typeof transplantRow['genre'] === 'string' && transplantRow['genre'].trim() !== ''
        ? clip(transplantRow['genre'], 60)
        : null,
      worldRules: textList(transplantRow['worldRules']),
      characterFunctions: textList(transplantRow['characterFunctions']),
    },
    readerPromise: clip(typeof row['readerPromise'] === 'string' ? row['readerPromise'] : '', FUSION_TEXT_MAX_CHARS),
    differentiators: textList(row['differentiators']),
    recommendedStrength: STRENGTHS.has(strength) ? (strength as FusionPlanItem['recommendedStrength']) : 'medium',
    riskNotes: textList(row['riskNotes']),
  };
}

/**
 * 方案能不能用。返回 null = 可用；否则是给日志/作者看的原因。
 *
 * 三条硬判据都来自"生效链需要读到什么"：
 * ① 角色必须覆盖每一本参与的书——漏一本，那本书会在正文期被静默忽略（作者以为在融合它）；
 * ② 只能有一本 style——sample 段只能向一本书取样本，两本就会轮流截断，等于回到现状；
 * ③ 必须是中文——与大纲同一口径，英文方案喂不出中文大纲。
 */
export function validateFusionPlan(
  plan: FusionPlanItem,
  expectedRefIds: readonly string[],
  orientation: FusionOrientation,
  options: { readonly titleById?: ReadonlyMap<string, string> } = {},
): string | null {
  if (plan.orientation !== orientation.key) {
    return `方案取向漂移：要求 ${orientation.key}，模型给了 ${plan.orientation}`;
  }
  if (plan.roles.length === 0) return '方案没有可用的角色分配（roles 为空或 refId 全部对不上）';
  const titleOf = (refId: string): string => options.titleById?.get(refId) ?? refId;
  const missing = expectedRefIds.filter((refId) => !plan.roles.some((role) => role.refId === refId));
  if (missing.length > 0) {
    return `方案漏了 ${String(missing.length)} 本书没分配角色：${missing.map((refId) => `《${titleOf(refId)}》`).join('、')}`;
  }
  const styleAnchors = plan.roles.filter((role) => role.role === 'style');
  if (styleAnchors.length === 0) return '方案必须有且只有一本书承担 style（文风锚），否则样本段不知向谁取';
  if (styleAnchors.length > 1) {
    return `方案有 ${String(styleAnchors.length)} 本书被标成 style，文风锚只能有一个`;
  }
  const readable = `${plan.name}${plan.oneLiner}${plan.keep.join('')}${plan.avoid.join('')}`;
  if (readable.replace(/\s+/gu, '').length >= 20 && !CJK_PATTERN.test(readable)) {
    return '方案是英文输出（本项目只做中文写作），已判无效';
  }
  if (plan.oneLiner === '') return '方案缺少 oneLiner（一句话说明借什么换成什么）';
  return null;
}

/** 文风锚那本书（sample 段与正文期取样本的唯一依据）。 */
export function styleAnchorOf(plan: FusionPlanItem | null): { refId: string; refTitle: string } | null {
  if (plan === null) return null;
  const anchor = plan.roles
    .filter((role) => role.role === 'style')
    .sort((left, right) => right.weight - left.weight)[0];
  if (anchor === undefined) return null;
  return { refId: anchor.refId, refTitle: anchor.refTitle };
}

/** 承担某一角色的书，按权重从高到低（reference 段分池检索的输入）。 */
export function refsByRole(
  plan: FusionPlanItem | null,
  roles: readonly FusionRole[],
): { refId: string; refTitle: string; weight: number }[] {
  if (plan === null) return [];
  return plan.roles
    .filter((role) => roles.includes(role.role))
    .slice()
    .sort((left, right) => right.weight - left.weight)
    .map((role) => ({ refId: role.refId, refTitle: role.refTitle, weight: role.weight }));
}

/**
 * 大纲提示词里的方案块。无方案时返回空串——与改动前逐字一致，新书路径不受影响。
 */
export function buildFusionPlanBlock(plan: FusionPlanItem | null): string {
  if (plan === null) return '';
  const roles = plan.roles
    .slice()
    .sort((left, right) => right.weight - left.weight)
    .map((role) => `- ${ROLE_LABELS[role.role]}｜《${role.refTitle}》｜权重 ${String(role.weight)}`)
    .join('\n');
  const lines = [
    '【融合方案（本作品当前生效，必须按它分配借鉴来源）】',
    `取向：${plan.orientation}｜方案名：${plan.name === '' ? '（未命名）' : plan.name}`,
    plan.oneLiner === '' ? null : `一句话：${plan.oneLiner}`,
    roles === '' ? null : `各本书承担的角色：\n${roles}`,
    plan.keep.length === 0 ? null : `要借鉴的维度：${plan.keep.join('；')}`,
    plan.avoid.length === 0 ? null : `必须避开原书的：${plan.avoid.join('；')}`,
    plan.transplant.worldRules.length === 0
      ? null
      : `移植的世界规则：${plan.transplant.worldRules.join('；')}`,
    plan.transplant.characterFunctions.length === 0
      ? null
      : `移植的人物功能：${plan.transplant.characterFunctions.join('；')}`,
    plan.readerPromise === '' ? null : `给读者的承诺：${plan.readerPromise}`,
    plan.differentiators.length === 0 ? null : `与原书拉开差异：${plan.differentiators.join('；')}`,
    '借鉴只到"维度"这一层：不得照搬原书情节、专名、标志性桥段或整段原句。',
  ].filter((line): line is string => line !== null);
  return `\n\n${clip(lines.join('\n'), FUSION_BLOCK_MAX_CHARS)}`;
}

/**
 * 「选了 5 本实际融合 3 本」的账目：把每一本被排除的原因摊开。
 *
 * `ref_count` 截断发生在存储层（按导入顺序取前 N 本），调用方只看得到结果集合；
 * 不点名被截掉的书，作者就会把"不像"归因到模型身上，去换模型、调温度，白花一圈钱。
 */
export function explainFusionExclusions(
  requested: readonly { readonly id: string; readonly title: string; readonly status: string; readonly participate: boolean }[],
  effective: readonly string[],
  refCount: number,
): readonly FusionRefExclusion[] {
  const out: FusionRefExclusion[] = [];
  const effectiveSet = new Set(effective);
  for (const ref of requested) {
    if (effectiveSet.has(ref.id)) continue;
    if (ref.status !== 'ready') {
      out.push({ refId: ref.id, title: ref.title, reason: 'not_ready', hint: '尚未解析完成，先解析后才能参与融合' });
      continue;
    }
    if (!ref.participate) {
      out.push({ refId: ref.id, title: ref.title, reason: 'not_participating', hint: '本书被关掉参与开关' });
      continue;
    }
    out.push({
      refId: ref.id,
      title: ref.title,
      reason: 'over_ref_count',
      hint: `参与融合上限 ${String(refCount)} 本，按导入顺序被截断（可在设置页提高数量）`,
    });
  }
  return out;
}
