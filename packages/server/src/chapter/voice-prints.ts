/**
 * 角色声音卡的读出/重建（D4/C3）。
 *
 * 三层职责分开放：
 * - `ai-engine/style/voice` 只做确定性统计（纯函数，可单测）；
 * - 这里负责「把哪几章拼起来」「写进哪本圣经」「提示词里长什么样」；
 * - `runtime` 只负责在正确的时机调用。
 *
 * 冷启动口径（D4）：台词少于 `VOICE_MIN_SAMPLES` 句的人物不建卡；
 * 重建时如果某个人物的卡变得不可用，要**写 null 清空**——留着一张旧卡会
 * 继续按过时的腔调注入提示词，比没有卡更坏。
 */
'use strict';

import {
  VOICE_MIN_SAMPLES,
  extractCharacterVoices,
  renderVoiceCards,
  type CharacterVoice,
} from '@novel/ai-engine';
import type { BibleCharacterRecord } from '@novel/storage';

/** 重建时最多回看的章数：40 章足够稳定，再多只是把早期写法又平均进来。 */
export const VOICE_REBUILD_CHAPTERS = 40;

/** 声音卡最多列几个人：配角写再细也用不上，反而挤占 L4 的注意力。 */
export const VOICE_CARD_LIMIT = 4;

interface VoiceChapterSource {
  listChapters(
    workId: string,
    input?: { limit?: number },
  ): Promise<{ items: readonly { chapterNo: number; currentVersionId: string | null }[] }>;
  getChapterBodyByNo(workId: string, chapterNo: number): Promise<{ body: string } | null>;
}

/**
 * 把库里存的 jsonb 还原成 `CharacterVoice`。字段缺一个就当没有卡——
 * 版本升级后旧卡可能对不上，宁可重建也不要拿半张卡去写提示词。
 */
export function voiceFromRecord(record: Readonly<Record<string, unknown>> | null): CharacterVoice | null {
  if (record === null) return null;
  const numbers = ['sampleCount', 'avgSentenceLen', 'sentenceLenStdDev', 'questionRate', 'exclaimRate', 'ellipsisRate', 'dashRate', 'formalShare'] as const;
  for (const key of numbers) {
    if (typeof record[key] !== 'number' || !Number.isFinite(record[key] as number)) return null;
  }
  if (typeof record['version'] !== 'string') return null;
  const rawPhrases = record['catchphrases'];
  const catchphrases = Array.isArray(rawPhrases)
    ? rawPhrases.filter((item): item is string => typeof item === 'string')
    : [];
  return {
    version: String(record['version']),
    sampleCount: Number(record['sampleCount']),
    avgSentenceLen: Number(record['avgSentenceLen']),
    sentenceLenStdDev: Number(record['sentenceLenStdDev']),
    questionRate: Number(record['questionRate']),
    exclaimRate: Number(record['exclaimRate']),
    ellipsisRate: Number(record['ellipsisRate']),
    dashRate: Number(record['dashRate']),
    catchphrases,
    formalShare: Number(record['formalShare']),
    builtAt: typeof record['builtAt'] === 'string' ? record['builtAt'] : '',
    fromChapterTo: typeof record['fromChapterTo'] === 'number' ? record['fromChapterTo'] : null,
  };
}

/**
 * L4 的「本章对话声音卡」。
 *
 * 有指纹的人按指纹写；没指纹但人物卡上写过 `speech` 的人按 `speech` 写一行——
 * 新书头几章还没有统计样本，这时候一句「说话短，爱反问」也比什么都没有强。
 */
export function buildVoiceCardBlock(
  characters: readonly BibleCharacterRecord[],
  limit = VOICE_CARD_LIMIT,
): string {
  const voices = new Map<string, CharacterVoice>();
  for (const character of characters) {
    const voice = voiceFromRecord(character.voice);
    if (voice !== null && voice.sampleCount >= VOICE_MIN_SAMPLES) voices.set(character.name, voice);
  }
  const lines: string[] = [];
  const rendered = renderVoiceCards(voices, limit);
  if (rendered !== '') lines.push(...rendered.split('\n').slice(1));
  for (const character of characters) {
    if (lines.length >= limit) break;
    if (voices.has(character.name)) continue;
    const speech = character.speech?.trim() ?? '';
    if (speech === '') continue;
    lines.push(`${character.name}：${speech}。`);
  }
  if (lines.length === 0) return '';
  return ['【本章对话声音卡】各人按下面的说法说话，不要所有人一个腔调：', ...lines].join('\n');
}

export interface VoicePrintRebuildResult {
  readonly scannedChapters: number;
  readonly characters: readonly {
    readonly characterId: string;
    readonly name: string;
    readonly sampleCount: number;
    readonly catchphrases: readonly string[];
    readonly avgSentenceLen: number;
  }[];
  readonly cleared: number;
  /** 台词够不上阈值的章数（整本都没建出卡时用来解释原因）。 */
  readonly reason: 'ok' | 'no_chapters' | 'insufficient_samples';
}

/**
 * 从正文重建声音指纹。只读最近 `chapterLimit` 章（按章号升序拼起来），
 * 返回每个人物的卡，写入交给调用方（需要 authoring store）。
 */
export async function buildVoicePrints(input: {
  readonly store: VoiceChapterSource;
  readonly workId: string;
  readonly characters: readonly BibleCharacterRecord[];
  readonly chapterLimit?: number;
  readonly now?: Date;
}): Promise<{
  readonly result: VoicePrintRebuildResult;
  readonly updates: readonly { readonly characterId: string; readonly voice: CharacterVoice | null }[];
}> {
  const limit = input.chapterLimit ?? VOICE_REBUILD_CHAPTERS;
  const listed = await input.store.listChapters(input.workId, { limit: 200 });
  const withBody = listed.items
    .filter((item) => item.currentVersionId !== null)
    .sort((left, right) => left.chapterNo - right.chapterNo)
    .slice(-limit);
  if (withBody.length === 0) {
    return {
      result: { scannedChapters: 0, characters: [], cleared: 0, reason: 'no_chapters' },
      updates: input.characters.map((character) => ({ characterId: character.id, voice: null })),
    };
  }
  const bodies: string[] = [];
  for (const chapter of withBody) {
    const body = await input.store.getChapterBodyByNo(input.workId, chapter.chapterNo).catch(() => null);
    if (body !== null && body.body.trim() !== '') bodies.push(body.body);
  }
  const text = bodies.join('\n\n');
  const names = input.characters.map((character) => character.name);
  const lastChapterNo = withBody[withBody.length - 1]?.chapterNo ?? null;
  const voices = extractCharacterVoices(text, names, {
    ...(input.now === undefined ? {} : { builtAt: input.now.toISOString() }),
    fromChapterTo: lastChapterNo,
  });
  const updates = input.characters.map((character) => ({
    characterId: character.id,
    voice: voices.get(character.name) ?? null,
  }));
  const summary = input.characters
    .map((character) => {
      const voice = voices.get(character.name);
      if (voice === undefined) return null;
      return {
        characterId: character.id,
        name: character.name,
        sampleCount: voice.sampleCount,
        catchphrases: voice.catchphrases,
        avgSentenceLen: voice.avgSentenceLen,
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);
  return {
    result: {
      scannedChapters: bodies.length,
      characters: summary,
      cleared: updates.filter((item) => item.voice === null).length,
      reason: summary.length === 0 ? 'insufficient_samples' : 'ok',
    },
    updates,
  };
}
