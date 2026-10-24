/**
 * 通读批注的段落定位（批次 7.2 补漏）。
 *
 * 只做「引文落在第几段」的确定性判断：按空行切段（与阅读页渲染同口径），
 * 找到第一条包含引文的段落。跨段引用返回起始段；找不到返回 null，
 * 绝不按比例猜——批注挂错段比不挂更误导。
 */
'use strict';

export function splitReadingParagraphs(body: string): string[] {
  return body
    .split(/\r?\n+/u)
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

export function locateParagraph(body: string, quote: string): number | null {
  const needle = quote.trim();
  if (needle === '') return null;
  const paragraphs = splitReadingParagraphs(body);
  for (let index = 0; index < paragraphs.length; index += 1) {
    if (paragraphs[index]?.includes(needle) === true) return index;
  }
  return null;
}
