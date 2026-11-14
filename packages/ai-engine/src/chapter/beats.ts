/**
 * C1 两段式生成（精修档）的第一段：拍点规划。
 *
 * 现状：单次调用直出 4000 字，长输出中段塌陷（重复动作、原地打转、配角消失）是
 * 高概率事件，且一次成型没有纠错点。精修档 = 先用便宜模型规划 3–6 个拍点，
 * 再让主笔按拍点写正文——每个拍点都带「本段必须改变什么」，模型就没了
 * 「凑字数原地打转」的空间。
 *
 * 三条口径：
 * 1. **失败降级**：拍点规划是增强不是门槛——网关没配、输出解析不出、拍点数不达标，
 *    一律返回 null，调用方直接走直出，绝不阻塞生成；
 * 2. **只规划不写作**：输入只有章纲（事件/信息增量/钩子）+ 出场人物 + 上一章结尾，
 *    不发正文——规划调用的成本必须停留在「轻」；
 * 3. **解析从严**：模型给的 JSON 拍点必须字段齐全且 turn ≠ goal（拍点的意义就是
 *    「有变化」），缺一条就整批作废——半截拍点注入提示词比没有拍点更糟。
 */
'use strict';

import type { ChatGateway } from '../gateway/types';

export const BEAT_MIN_COUNT = 3;
export const BEAT_MAX_COUNT = 6;
/** 拍点规划的输出上限：6 个拍点的 JSON 实测量级 < 1200 token，超了就是复读。 */
export const BEAT_MAX_TOKENS = 2048;
export const BEAT_TEMPERATURE = 0.3;

export interface ChapterBeat {
  /** 地点 + 时间（一格场景，不要切太碎）。 */
  readonly scene: string;
  /** 视角人物此刻想达成什么。 */
  readonly goal: string;
  /** 阻碍（人、规则或他自己）。 */
  readonly obstacle: string;
  /** 结果——必须与 goal 不同（成功、失败或付出代价）。 */
  readonly turn: string;
  /** 本段带来的新信息（读者此前不知道的）。 */
  readonly gain: string;
}

export interface PlanChapterBeatsInput {
  readonly chapterNo: number;
  /** 章纲核心事件（events 首条或整段文本）。 */
  readonly coreEvent: string;
  readonly infoGain: string | null;
  readonly hook: string | null;
  /** 出场人物名（逗号拼接进模板）。 */
  readonly characters: readonly string[];
  /** 上一章结尾（截到 160 字，规划不需要全文）。 */
  readonly previousHook: string | null;
  /** 拍点模板（服务端从模板库解析，work > global > 内置兜底）。 */
  readonly template: string;
}

export interface PlanChapterBeatsOutcome {
  readonly beats: readonly ChapterBeat[];
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly durationMs: number;
}

function cleanText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text === '' ? null : text;
}

/**
 * 解析拍点输出。从严：
 * - 必须是合法 JSON 数组，长度落在 [BEAT_MIN_COUNT, BEAT_MAX_COUNT]；
 * - 每项五个字段都是非空字符串，且 turn 与 goal 不同（拍点的意义就是「有变化」）。
 * 不合格返回 null（调用方降级直出），绝不把半截拍点注入提示词。
 */
export function parseBeatsOutput(text: string): ChapterBeat[] | null {
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start < 0 || end <= start) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!Array.isArray(raw)) return null;
  if (raw.length < BEAT_MIN_COUNT || raw.length > BEAT_MAX_COUNT) return null;
  const beats: ChapterBeat[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) return null;
    const record = item as Record<string, unknown>;
    const scene = cleanText(record['scene']);
    const goal = cleanText(record['goal']);
    const obstacle = cleanText(record['obstacle']);
    const turn = cleanText(record['turn']);
    const gain = cleanText(record['gain']);
    if (scene === null || goal === null || obstacle === null || turn === null || gain === null) {
      return null;
    }
    if (turn === goal) return null;
    beats.push({ scene, goal, obstacle, turn, gain });
  }
  return beats;
}

/**
 * 拍点 → L4 注入块。放在 L4 动态段（与声音卡同位）：L4 本来就按章变化，
 * 塞在这里不会把稳定前缀的缓存打碎。
 */
export function renderBeatBlock(beats: readonly ChapterBeat[]): string {
  if (beats.length === 0) return '';
  const lines = beats.map((beat, index) => {
    return `${String(index + 1)}. 场景：${beat.scene}｜目标：${beat.goal}｜阻碍：${beat.obstacle}｜转折：${beat.turn}｜增量：${beat.gain}`;
  });
  return [
    '【本章拍点（精修档）】按以下拍点推进本章，顺序不可调换；每一拍必须完成它的「转折」与「增量」，',
    '不达标就重写这一拍而不是注水。拍点之间的过渡一句带过，不要另开闲场。',
    ...lines,
  ].join('\n');
}

/**
 * 规划本章拍点。任何一步失败都返回 null（降级直出），绝不抛进生成链路。
 */
export async function planChapterBeats(
  gateway: ChatGateway,
  input: PlanChapterBeatsInput,
): Promise<PlanChapterBeatsOutcome | null> {
  const startedAt = Date.now();
  // 链式替换：每次从上一步的结果出发。若都从原始模板出发，最后一个 fill
  // 会把前面所有占位符原样带回（首测抓到的就是这个 bug）。
  const fill = (source: string, placeholder: string, value: string): string =>
    source.split(`{{${placeholder}}}`).join(value);
  const coreEvent = input.coreEvent.trim() === '' ? '（章纲未给核心事件，按既有剧情推进）' : input.coreEvent.trim();
  let prompt = input.template;
  prompt = fill(prompt, 'chapterNo', String(input.chapterNo));
  prompt = fill(prompt, 'coreEvent', coreEvent.slice(0, 400));
  prompt = fill(prompt, 'infoGain', input.infoGain?.trim() === '' || input.infoGain === null ? '（未给）' : input.infoGain.trim().slice(0, 200));
  prompt = fill(prompt, 'hook', input.hook?.trim() === '' || input.hook === null ? '（未给，收在具体动作上）' : input.hook.trim().slice(0, 200));
  prompt = fill(
    prompt,
    'characters',
    input.characters.length === 0 ? '（章纲未给人物）' : input.characters.slice(0, 12).join('、'),
  );
  const previousHook =
    input.previousHook === null || input.previousHook.trim() === ''
      ? '（本章为第一章或上一章缺失）'
      : input.previousHook.trim().slice(-160);
  prompt = fill(prompt, 'previousHook', previousHook);

  try {
    const result = await gateway.streamChat({
      messages: [{ role: 'user', content: prompt }],
      temperature: BEAT_TEMPERATURE,
      maxTokens: BEAT_MAX_TOKENS,
    });
    const beats = parseBeatsOutput(result.text);
    if (beats === null) return null;
    return {
      beats,
      tokensIn: result.usage.tokensIn,
      tokensOut: result.usage.tokensOut,
      durationMs: Date.now() - startedAt,
    };
  } catch {
    return null;
  }
}
