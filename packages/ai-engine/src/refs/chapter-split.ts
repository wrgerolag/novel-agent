/**
 * 中文章节切分（line-based）。
 *
 * 判据不是「正则能匹配就行」——正文里经常出现「第二章说过的事」这类句子。所以同时要求：
 * ① 独占一行（前后只有空白）；② 该行**去掉标题后**足够短（≤40 字）；③ 不含句号类终止标点。
 * 三条同时成立才算标题。
 *
 * 前导内容规则：第一个标题之前若有非空正文，单独成为 `idx=0` 的一章，标题记为 `开篇`
 * （很多书在这里放「楔子/作者的话」，留下来总比静默丢字好——LLM 侧香菜算可否丢PK）。
 *
 * **章的角色**（`role`）是召回口径的一部分：`notice`（上架感言/请假/求票）与
 * `front_matter`（番茄等导出工具塞在正文前的「书籍信息 + 简介」）都不该进提示词。
 * 关键点：这类标题不是「第N章」，`matchHeading` 不认 → 不切章 → 会被并进**上一章尾部**，
 * 于是没法按章过滤。所以必须把它们切成独立章（隔离），再在召回侧按 role 排除。
 * 判定一律「宁可漏判」：漏判只是少量噪音进召回，误判会把整章正文挡在提示词外。
 */

/**
 * 章节性质：
 * - `content` 正文（默认，参与召回）；
 * - `notice` 运营性内容（上架感言/请假条/求票/公告/完本感言…，不参与召回）；
 * - `front_matter` 扉页元数据（书名/作者/字数/章节数/简介，不参与召回）。
 */
export type ChapterRole = 'content' | 'notice' | 'front_matter';

export interface DetectedChapter {
  readonly idx: number;
  /** 标题行原文（去空白）；无标题体例时为 null。 */
  readonly title: string | null;
  /** 在全本纯文本中的绝对字符偏移（左闭）。 */
  readonly charStart: number;
  /** 右开偏移：`text.slice(charStart, charEnd)`。 */
  readonly charEnd: number;
  readonly wordCount: number;
  /** 缺省视为 `content`（老调用方/测试无需改）。 */
  readonly role?: ChapterRole;
}

/** 标题允许的最长字符数（超过就当作正文段落）。 */
export const MAX_TITLE_LEN = 40;

const CN_NUM = '[0-9零〇一二三四五六七八九十百千两]';
/** 主模式：`第一章` / `第 12 章` / `第一百零八回`，后面可接短标题。 */
const CN_HEADING = new RegExp(`^第\\s*${CN_NUM}{1,10}\\s*[章节囘回卷篇部集幕]`);
/**
 * 带卷名前缀的章标题：`【坠落女王】（利维坦的魔女篇）第一章：西部地带`。
 *
 * 这类书把「书名 + 卷名 + 第X章」写在同一行，`^第` 的主模式不认，
 * 结果 28 万字只有 4 章（章内没有任何正文边界可用）。
 * 约束仍然偏保守：前缀只能是 `【】`/`[]`/`（）`/`()` 成对括起、每段 ≤24 字、最多两段，
 * 且整行照旧要过 `MAX_TITLE_LEN` 与终止标点检查——挡掉「（他顿了顿）第三章的事他还记得。」这类正文。
 */
const HEADING_PREFIX = '(?:[【[(（][^】\\])）]{1,24}[】\\])）]\\s*){0,2}';
const CN_HEADING_WITH_PREFIX = new RegExp(`^${HEADING_PREFIX}第\\s*${CN_NUM}{1,10}\\s*[章节囘回卷篇部集幕]`);
const CN_HEADING_WITH_PREFIX_SEPARATED = new RegExp(
  `^${HEADING_PREFIX}第\\s*${CN_NUM}{1,10}\\s*[章节囘回卷篇部集幕](\\s|$)`,
);
const SPECIAL_HEADING =
  /^(楔子|序章|序言|引子|前言|自序|尾声|终章|后记|結局|结局|幕间|番外|外传)/;
const EN_HEADING = /^(chapter|part|prologue|epilogue)\s+([0-9ivxlc]+)\b/i;
/** 网文体例：`1. 夜雨` / `12、归途` —— 命中率高但也最容易误判，故要求行内无终止标点。 */
const NUM_HEADING = /^\d{1,4}\s*[.、．]\s*\S/;
const TERMINATORS = /[。！？!?…；;]/;
/**
 * 行末标点。网文标题常带问号/感叹号（`第4章 被调成什么样子了？`），
 * 不能因为句末标点就把整章判成正文；但正文句子也以问号结尾，
 * 所以「带行末标点的标题」还要过 `CN_HEADING_SEPARATED`（章单位后必须有空白/行尾）。
 */
const TRAILING_PUNCT = /[！？!?…；;]+$/;
const CN_HEADING_SEPARATED = new RegExp(
  `^第\\s*${CN_NUM}{1,10}\\s*[章节囘回卷篇部集幕](\\s|$)`,
);

/**
 * 运营性章节标题（网文常见）：上架感言、请假条、求月票、完本感言、更新公告…
 *
 * 三个约束缺一不可，都是为了「宁可漏判」：
 * ① 整行 ≤ {@link NOTICE_MAX_TITLE_LEN} 字；② 不含章号/番外（那些是正文）；
 * ③ 不含句末标点——「求月票！」这种在正文中间也常独立成行，
 *    一旦认成标题，它到下一章之间的正文都会被划进 notice 章。
 */
const NOTICE_HEADING =
  /^(?:关于)?(?:本书|新书|上架|首发|入v|vip|请假|断更|停更|复更|加更|更新|求票|求月票|求推荐|月票|推荐票|收藏|打赏|公告|通知|感言|致读者|写给读者|作者的话|写在|完本|完结|新书感言)/i;
export const NOTICE_MAX_TITLE_LEN = 24;
/** notice 章的字数上限：超过就当正文（误判兜底——真感言很少 3000 字以上）。 */
export const NOTICE_MAX_WORDS = 3000;

/**
 * 扉页/书籍信息块的特征。要求**命中 ≥2 个**，
 * 避免「作者：」这类词在真正的楔子里出现一次就被当成元数据。
 */
const FRONT_MATTER_MARKERS: readonly RegExp[] = [
  /书名\s*[:：]/u,
  /作者\s*[:：]/u,
  /字数\s*[:：]/u,
  /章节数\s*[:：]/u,
  /连载状态/u,
  /书籍\s*ID/iu,
  /阅读量/u,
  /最后更新/u,
];
/** 扉页块的字符上限（简介可能略长，但不会过万）。 */
const FRONT_MATTER_MAX_CHARS = 6000;

/**
 * 判断一行是否为运营性章节标题。导出是为了单测能直接喂负例
 * （`求月票！`、`第3章 通知`、`番外 小猫` 都必须返回 null）。
 */
export function matchNoticeHeading(rawLine: string): string | null {
  const line = rawLine.replace(/^\s+/, '').replace(/\s+$/, '');
  if (line.length === 0 || line.length > NOTICE_MAX_TITLE_LEN) return null;
  if (TERMINATORS.test(line)) return null;
  if (CN_HEADING.test(line) || SPECIAL_HEADING.test(line)) return null;
  if (EN_HEADING.test(line) || NUM_HEADING.test(line)) return null;
  return NOTICE_HEADING.test(line) ? line : null;
}

/** 前导内容是否像「书籍信息」块（而不是楔子/序）。 */
export function looksLikeFrontMatter(body: string): boolean {
  if (body.length > FRONT_MATTER_MAX_CHARS) return false;
  let hits = 0;
  for (const marker of FRONT_MATTER_MARKERS) {
    if (marker.test(body)) hits += 1;
    if (hits >= 2) return true;
  }
  return false;
}

/**
 * 判断一行是否为章节标题，返回标题或 null。
 * 导出是为了单测可以直接喂**负例**（正文里含「第二章」的句子必须返回 null）。
 */
export function matchHeading(rawLine: string): string | null {
  const line = rawLine.replace(/^\s+/, '').replace(/\s+$/, '');
  if (line.length === 0 || line.length > MAX_TITLE_LEN) return null;

  if (TERMINATORS.test(line)) {
    // 句末标点只在「明确是标题」时放行：
    // ① 必须以语气标点收尾（不是句号）；② 去掉它后不能再有终止符；
    // ③ 章单位后必须有空白或行尾（挡住「第二章里说过的事他记得？」这类正文）。
    if (!TRAILING_PUNCT.test(line)) return null;
    const stem = line.replace(TRAILING_PUNCT, '');
    if (TERMINATORS.test(stem)) return null;
    const looksLikeHeading =
      CN_HEADING_SEPARATED.test(line) ||
      CN_HEADING_WITH_PREFIX_SEPARATED.test(line) ||
      SPECIAL_HEADING.test(line) ||
      EN_HEADING.test(line);
    return looksLikeHeading ? line : null;
  }

  if (CN_HEADING.test(line)) return line;
  if (CN_HEADING_WITH_PREFIX.test(line)) return line;
  if (SPECIAL_HEADING.test(line)) return line;
  if (EN_HEADING.test(line)) return line;
  if (NUM_HEADING.test(line)) return line;
  return null;
}

/**
 * 「一章过长」的判定线（字数）。正常网文章节 2k–4k 字，超过这个值基本可以断定
 * 标题没被认出来（论坛连载/贴吧长帖常整篇不写「第X章」，只用 `......`、`To Be Continued`
 * 这类装饰性分隔线，那些不能当标题）。
 */
export const MAX_CHAPTER_WORDS = 12000;
/** 超长章回退切分后的目标段长（字数）。 */
export const CHAPTER_WINDOW_WORDS = 6000;

/** 段标题后缀：`第3段`，让档案抽取与召回里能看出这是程序切出来的窗口，不是原书章节。 */
function windowTitle(title: string | null, part: number): string {
  return `${title ?? '无标题'} · 第${String(part)}段`;
}

/**
 * 超长章的**回退切分**：在章内的行边界上按累计字数切成若干窗口。
 *
 * 为什么要有这一步：档案抽取与生成期召回都以章为单位，一本 28 万字只切 4 章时，
 * 单次抽取要吞 7 万字（远超上下文预算，只能整章跳过或截断），等于这本书白导入。
 * 判据保守：
 * - 只切 `content` 章（`notice`/`front_matter` 本来就短，切了反而制造噪音）；
 * - 优先落在行边界（段落起点），保证不切断一句话；整章只有一行时才按字符窗口硬切；
 * - 切分只改「章的边界」，不动正文，重解析即可回退。
 */
export function splitOversizedChapters(
  chapters: readonly DetectedChapter[],
  text: string,
  countWordsFn: (s: string) => number,
  options: { readonly maxWords?: number; readonly targetWords?: number } = {},
): DetectedChapter[] {
  const maxWords = options.maxWords ?? MAX_CHAPTER_WORDS;
  const targetWords = Math.max(
    1,
    Math.min(options.targetWords ?? CHAPTER_WINDOW_WORDS, maxWords),
  );
  const lineStarts = scanLines(text)
    .map((line) => line.start)
    .filter((start) => start > 0 && start < text.length);

  const out: DetectedChapter[] = [];
  for (const chapter of chapters) {
    const role = chapter.role ?? 'content';
    if (role !== 'content' || chapter.wordCount <= maxWords) {
      out.push(chapter);
      continue;
    }
    const cuts = [chapter.charStart];
    let cursor = chapter.charStart;
    // 累计字数到达标的那一刻切一刀；剩下的不足目标段长就不再切（避免尾段只剩两句）
    while (cursor < chapter.charEnd) {
      let next = chapter.charEnd;
      for (const start of lineStarts) {
        if (start <= cursor) continue;
        if (countWordsFn(text.slice(cursor, start)) >= targetWords) {
          next = start;
          break;
        }
      }
      if (next >= chapter.charEnd) break;
      if (chapter.charEnd - next < targetWords / 4) break;
      cuts.push(next);
      cursor = next;
    }
    if (cuts.length === 1) {
      // 整章没有可用行边界（罕见：单行长帖）→ 按字符窗口硬切
      const windows = Math.ceil(chapter.wordCount / targetWords);
      const step = Math.ceil((chapter.charEnd - chapter.charStart) / windows);
      for (let k = 1; k < windows; k += 1) {
        const at = chapter.charStart + k * step;
        if (at > chapter.charEnd - 1) break;
        cuts.push(at);
      }
    }
    cuts.push(chapter.charEnd);
    cuts.forEach((start, i) => {
      if (i + 1 >= cuts.length) return;
      const end = cuts[i + 1] ?? chapter.charEnd;
      const body = text.slice(start, end);
      out.push({
        idx: 0,
        title: windowTitle(chapter.title, i + 1),
        charStart: start,
        charEnd: end,
        wordCount: countWordsFn(body),
        role: 'content',
      });
    });
  }
  return out.map((chapter, i) => ({ ...chapter, idx: i }));
}

export interface LineOffset {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/** 按 `\n` 切行并保留绝对偏移（后续所有切片都基于同一份全文串）。 */
export function scanLines(text: string): LineOffset[] {
  const lines: LineOffset[] = [];
  let start = 0;
  for (;;) {
    const nl = text.indexOf('\n', start);
    if (nl < 0) {
      lines.push({ start, end: text.length, text: text.slice(start) });
      break;
    }
    lines.push({ start, end: nl, text: text.slice(start, nl) });
    start = nl + 1;
  }
  return lines;
}

/**
 * 把全本纯文本切成章写入顺序的章列。
 *
 * - 没有任何标题 → 整本一章（`idx=0`，`title=null`），不抛错；
 * - 相邻标题之间无内容 → 仍占一个 idx（保持与「章节序号」的直觉一致）；
 * - 所有 `charStart/charEnd` 保证不越界且严格递增；
 * - `role` 只做标记，不删内容（误判可逆：重解析即可，不用改数据）；
 * - 末尾统一过一次 {@link splitOversizedChapters}：标题体例不规范导致的「一章装半本书」在这里兜住。
 */
export function detectChapters(
  text: string,
  countWordsFn: (s: string) => number,
  options: { readonly maxWords?: number; readonly targetWords?: number; readonly splitOversized?: boolean } = {},
): DetectedChapter[] {
  const splitOversized = options.splitOversized !== false;
  if (text.length === 0) return [];

  type HeadKind = 'chapter' | 'notice' | 'prelude';
  const lines = scanLines(text);
  const heads: { title: string | null; start: number; kind: HeadKind }[] = [];

  for (const line of lines) {
    const title = matchHeading(line.text);
    if (title !== null) {
      heads.push({ title, start: line.start, kind: 'chapter' });
      continue;
    }
    // 运营性标题也要切一刀，否则会被并进上一章尾部、跟着正文一起被召回
    const notice = matchNoticeHeading(line.text);
    if (notice !== null) heads.push({ title: notice, start: line.start, kind: 'notice' });
  }

  if (heads.length === 0) {
    // 整本无标题：不能判 front_matter（否则整本书都被排除在召回外）
    const whole: DetectedChapter[] = [
      {
        idx: 0,
        title: null,
        charStart: 0,
        charEnd: text.length,
        wordCount: countWordsFn(text),
        role: 'content',
      },
    ];
    return splitOversized ? splitOversizedChapters(whole, text, countWordsFn, options) : whole;
  }

  // 首标题之前的正文：留为「开篇」一章，而不是丢掉
  const firstStart = heads[0]?.start ?? 0;
  const prelude = text.slice(0, firstStart).trim();
  if (prelude.length > 0) heads.unshift({ title: '开篇', start: 0, kind: 'prelude' });

  const mapped = heads.map((head, i) => {
    const charEnd = i + 1 < heads.length ? (heads[i + 1]?.start ?? text.length) : text.length;
    const body = text.slice(head.start, charEnd);
    const wordCount = countWordsFn(body);
    let role: ChapterRole = 'content';
    if (head.kind === 'notice' && wordCount <= NOTICE_MAX_WORDS) {
      role = 'notice';
    } else if (head.kind === 'prelude' && looksLikeFrontMatter(body)) {
      role = 'front_matter';
    }
    return {
      idx: i,
      title: head.title,
      charStart: head.start,
      charEnd,
      wordCount,
      role,
    };
  });
  return splitOversized ? splitOversizedChapters(mapped, text, countWordsFn, options) : mapped;
}
