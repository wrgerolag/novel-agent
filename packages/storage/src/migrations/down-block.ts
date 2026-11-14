/**
 * 迁移的「可回滚块」解析（P2-5）。
 *
 * 约定：迁移文件里用两条独占一行的标记包住回滚 SQL，且块内每一行都必须用 `--` 注释：
 *
 * ```sql
 * -- +down
 * -- DELETE FROM ...;
 * -- -down
 * ```
 *
 * 为什么必须注释：迁移执行器会把整个文件跑一遍，裸 SQL 会在 **up** 的时候真被执行。
 * 解析时统一剥掉一层 `-- ` 前缀，回滚器拿到的才是可执行语句。
 *
 * 为什么不用「反向推断 DDL」：自动生成的 DROP 会漏掉 CHECK 约束、索引与数据回填，
 * 而且顺序错一步就会锁表。让写迁移的人显式写清楚「怎么退回去」，是唯一可靠的做法。
 *
 * 纯函数：不读库、不读文件，便于单测（真正的文件读取在 ops/db-rollback.ts）。
 */
'use strict';

export interface DownBlock {
  /** 去掉标记行与注释前缀后的回滚 SQL（已 trim；空块视为没有）。 */
  readonly sql: string;
}

const START = '-- +down';
const END = '-- -down';

/** 剥掉一层注释前缀；非注释行原样返回（由调用方决定是否拒绝）。 */
function stripComment(line: string): { text: string; commented: boolean } {
  const trimmed = line.trim();
  if (trimmed === '') return { text: '', commented: true };
  if (!trimmed.startsWith('--')) return { text: line, commented: false };
  const rest = trimmed.slice(2);
  return { text: rest.startsWith(' ') ? rest.slice(1) : rest, commented: true };
}

/**
 * 从迁移全文里取回滚块。
 * - 没有标记 → null（该迁移不可自动回滚）
 * - 有标记但内容为空 → null（作者写了标记却没写语句，等同不可回滚）
 * - 块内出现非注释的语句 → 抛错（这种写法会在 up 时被执行，必须改）
 * - 有多个块 → 按出现顺序拼接（同一迁移可能分段落回滚）
 */
export function extractDownBlock(content: string): DownBlock | null {
  const lines = content.split(/\r?\n/u);
  const parts: string[] = [];
  let inside = false;
  let found = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === START) {
      inside = true;
      found = true;
      continue;
    }
    if (trimmed === END) {
      inside = false;
      continue;
    }
    if (!inside) continue;
    const { text, commented } = stripComment(line);
    if (!commented) {
      throw new Error(
        `-- +down 块内的语句必须用 -- 注释（否则 up 迁移会真的执行它）：${line.trim().slice(0, 60)}`,
      );
    }
    if (text !== '') parts.push(text);
  }
  if (!found) return null;
  const sql = parts.join('\n').trim();
  return sql === '' ? null : { sql };
}

/**
 * 回滚块里不允许出现事务控制语句：整批 rollback 在自己的事务里执行，
 * 内层 `BEGIN/COMMIT` 会把边界打乱（COMMIT 之后就再也回不去了）。
 */
export function assertNoTransactionControl(sql: string): void {
  const forbidden = /\b(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|START\s+TRANSACTION)\b/iu;
  if (forbidden.test(sql)) {
    throw new Error('回滚块里不能出现事务控制语句（BEGIN/COMMIT/ROLLBACK/SAVEPOINT）');
  }
}
