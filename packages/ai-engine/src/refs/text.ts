/**
 * 文本清洗与字数统计。
 *
 * 中文小说文本的两个坑本模块一次性收口：
 * 1. **实体**：`&amp;` 若不还原，四字词频统计会失真；
 * 2. **不可见字符**：PDF 转制的 txt 常见 `\u200b`（零宽空格）与 `\ufeff`（BOM 残留），
 *    不清掉会让「char_len」与实际观感字数对不上，也会在 trgm 索引里产生垃圾三元组。
 */

/** XML → 纯文本：去注释/CDATA 外壳/Processing Instruction，再还原实体。 */
export function xmlToText(xml: string): string {
  return decodeEntities(
    xml
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<\?[\s\S]*?\?>/g, '')
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
      .replace(/<[^>]*>/g, ''),
  );
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  ldquo: '\u201c',
  rdquo: '\u201d',
  lsquo: '\u2018',
  rsquo: '\u2019',
  mdash: '\u2014',
  ndash: '\u2013',
  hellip: '\u2026',
};

/** 还原 XML/HTML 实体（命名 + 十进制 + 十六进制）。 */
export function decodeEntities(input: string): string {
  return input.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (match, body: string) => {
    if (body.startsWith('#')) {
      const isHex = body[1] === 'x' || body[1] === 'X';
      const code = Number.parseInt(isHex ? body.slice(2) : body.slice(1), isHex ? 16 : 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    }
    return NAMED_ENTITIES[body] ?? match;
  });
}

const INVISIBLE = /[\u200b\u200c\u200d\u2060\ufeff]/g;

/** 归一化：CRLF/CR→LF、去不可见字符、行尾空白、3 个以上连续空行压成 2 个。 */
export function normalizeText(input: string): string {
  return input
    .replace(INVISIBLE, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n');
}

/**
 * 字数统计口径：**CJK 字逐字计 1，拉丁/数字词按词计 1**（标点不计）。
 *
 * 这是本项目唯一的字数定义（`refs.word_count` / `ref_chapters.word_count` / 切块的
 * 「500 字」全部用它）——指标口径不一致会让「50 万字」的性能门槛失去意义。
 */
const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;
const LATIN_WORD = /[A-Za-z0-9]+(?:['’\-][A-Za-z0-9]+)*/g;

export function countWords(text: string): number {
  if (text.length === 0) return 0;
  const cjkCount = text.match(CJK)?.length ?? 0;
  const latinCount = text.match(LATIN_WORD)?.length ?? 0;
  return cjkCount + latinCount;
}
