/**
 * 新建向导的「半成品草稿」与「续写种子」。
 *
 * 为什么草稿用 sessionStorage：刷新会丢掉刚建的作品 id、创作模式与选中的源书，
 * 作者再走一遍就建出第二本同名书；但草稿也不该跨会话复活——
 * 第二天点「新建作品」却落进昨天的半成品，比丢状态更糟。所以它只活在这个标签页里。
 *
 * 「续写种子」用 localStorage 且**读一次就删**：作品库/素材池点「续写这本」时写下，
 * 向导读走后立刻清掉，避免下一次新建被上一次的意图劫持。
 */
import type { SequelTitleMode } from './sequel-title';

export type WizardMode = 'new' | 'sequel' | 'imitation';

export interface SequelSourceSeed {
  readonly refId: string;
  readonly title: string;
  readonly chapterCount: number;
  readonly wordCount: number;
}

export interface WizardDraft {
  readonly workId: string;
  readonly mode: WizardMode;
  /** 续写模式下第 1 步选中的源书（未挂载，只当正文来源）。 */
  readonly source: SequelSourceSeed | null;
  readonly sequelTitleMode: SequelTitleMode;
  readonly title: string;
  readonly genre: string;
  readonly targetLength: string;
  /**
   * 第 1 步的「创作想法」：推荐参考书用，并预填第 4 步的需求（用户仍可改）。
   * 与第 4 步共用一个状态——存两份迟早漂移。
   */
  readonly message: string;
  /** 第 1 步的「根据想法自动推荐参考书」开关（默认开）。 */
  readonly recommendEnabled: boolean;
}

const DRAFT_KEY = 'novel:wizard-draft';
const SEED_KEY = 'novel:sequel-seed';
const MODE_KEY = 'novel:wizard-mode';

const MODES: readonly WizardMode[] = ['new', 'sequel', 'imitation'];
const TITLE_MODES: readonly SequelTitleMode[] = ['origin', 'originSuffix', 'custom'];

function readJson(key: string, storage: Storage): unknown {
  try {
    const raw = storage.getItem(key);
    return raw === null ? null : (JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown, storage: Storage): void {
  try {
    storage.setItem(key, JSON.stringify(value));
  } catch {
    // 隐私模式/配额满时禁写：草稿丢一次不影响主流程，不能因此挡住建作品
  }
}

function isSeed(value: unknown): value is SequelSourceSeed {
  if (typeof value !== 'object' || value === null) return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.refId === 'string' &&
    row.refId !== '' &&
    typeof row.title === 'string' &&
    typeof row.chapterCount === 'number' &&
    typeof row.wordCount === 'number'
  );
}

export function saveWizardDraft(draft: WizardDraft): void {
  writeJson(DRAFT_KEY, draft, window.sessionStorage);
}

export function loadWizardDraft(): WizardDraft | null {
  const raw = readJson(DRAFT_KEY, window.sessionStorage);
  if (typeof raw !== 'object' || raw === null) return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.workId !== 'string' || row.workId === '') return null;
  const mode = MODES.includes(row.mode as WizardMode) ? (row.mode as WizardMode) : 'new';
  return {
    workId: row.workId,
    mode,
    source: isSeed(row.source) ? row.source : null,
    sequelTitleMode: TITLE_MODES.includes(row.sequelTitleMode as SequelTitleMode)
      ? (row.sequelTitleMode as SequelTitleMode)
      : 'origin',
    title: typeof row.title === 'string' ? row.title : '',
    genre: typeof row.genre === 'string' ? row.genre : '',
    targetLength: typeof row.targetLength === 'string' ? row.targetLength : '',
    message: typeof row.message === 'string' ? row.message : '',
    // 老草稿没有这个字段：undefined 视作「开」（默认勾选），只有显式 false 才关
    recommendEnabled: row.recommendEnabled !== false,
  };
}

export function clearWizardDraft(): void {
  try {
    window.sessionStorage.removeItem(DRAFT_KEY);
  } catch {
    // 同上：清不掉也不影响正确性
  }
}

/** 作品库「续写一本」用：只带意图、不带具体某本书。 */
export function putWizardMode(mode: WizardMode): void {
  writeJson(MODE_KEY, mode, window.localStorage);
}

export function takeWizardMode(): WizardMode | null {
  const raw = readJson(MODE_KEY, window.localStorage);
  try {
    window.localStorage.removeItem(MODE_KEY);
  } catch {
    // 同上：读到了就够用
  }
  return MODES.includes(raw as WizardMode) ? (raw as WizardMode) : null;
}

/** 点「续写这本」时调用：把这本书与意图交给下一次打开的新建向导。 */
export function putSequelSeed(seed: SequelSourceSeed): void {
  writeJson(SEED_KEY, seed, window.localStorage);
}

/** 向导打开时读一次并删除：同一份意图不会被用第二次。 */
export function takeSequelSeed(): SequelSourceSeed | null {
  const raw = readJson(SEED_KEY, window.localStorage);
  try {
    window.localStorage.removeItem(SEED_KEY);
  } catch {
    // 读到了就用，删不掉也不会在本次流程里重复消费
  }
  return isSeed(raw) ? raw : null;
}
