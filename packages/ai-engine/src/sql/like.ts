/**
 * ILIKE 模式转义。
 *
 * 用户查询里的 `%` / `_` 不是通配符——不转义会让「100%」变成全表匹配，
 * 也会让稀有词检索的延迟断言失去意义（扫描量被悄悄放大）。
 */
'use strict';

/** 转义 `\`、`%`、`_`；SQL 侧用 `ESCAPE '\'` 配套。 */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/gu, (ch) => `\\${ch}`);
}

/** 查询词清洗：去首尾空白、折叠内部空白（保留标点，正文匹配需要原样）。 */
export function normalizeQuery(value: string): string {
  return value.trim().replace(/\s+/gu, ' ');
}
