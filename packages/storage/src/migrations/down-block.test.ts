/** P2-5：可回滚块的解析规则（纯函数）。 */
import { describe, expect, it } from 'vitest';
import { assertNoTransactionControl, extractDownBlock } from './down-block';

describe('extractDownBlock', () => {
  it('取标记之间的内容，并剥掉一层 -- 注释前缀', () => {
    const sql = ['-- 头注释', '-- +down', '-- DELETE FROM a;', '-- DELETE FROM b;', '-- -down', 'SELECT 1;'].join('\n');
    expect(extractDownBlock(sql)?.sql).toBe('DELETE FROM a;\nDELETE FROM b;');
  });

  it('没有标记 → null（不可自动回滚）', () => {
    expect(extractDownBlock('-- 只写了 up\nCREATE TABLE x(id int);')).toBeNull();
  });

  it('有标记但空块 → null（写了标记没写语句，等同不可回滚）', () => {
    expect(extractDownBlock('-- +down\n--\n-- -down')).toBeNull();
  });

  it('多个块按出现顺序拼接', () => {
    const sql = ['-- +down', '-- DELETE FROM a;', '-- -down', '-- 中间说明', '-- +down', '-- DELETE FROM b;', '-- -down'].join('\n');
    expect(extractDownBlock(sql)?.sql).toBe('DELETE FROM a;\nDELETE FROM b;');
  });

  it('标记必须独占一行（正文里出现同样的字样不算）', () => {
    const sql = ['-- 这里解释一下 -- +down 的用法', 'SELECT 1;'].join('\n');
    expect(extractDownBlock(sql)).toBeNull();
  });

  it('块内出现未注释的语句 → 抛错（否则 up 迁移会真的执行它）', () => {
    const sql = ['-- +down', 'DELETE FROM a;', '-- -down'].join('\n');
    expect(() => extractDownBlock(sql)).toThrowError(/必须用 -- 注释/u);
  });
});

describe('assertNoTransactionControl', () => {
  it('回滚块里出现 BEGIN/COMMIT 直接拒绝（会打乱外层事务边界）', () => {
    expect(() => assertNoTransactionControl('BEGIN;\nDELETE FROM a;\nCOMMIT;')).toThrowError(/事务控制/u);
    expect(() => assertNoTransactionControl('START TRANSACTION;')).toThrowError(/事务控制/u);
  });

  it('普通 DML/DDL 放行', () => {
    expect(() => assertNoTransactionControl('DELETE FROM prompt_versions WHERE id = 1;')).not.toThrow();
    expect(() => assertNoTransactionControl('DROP TABLE IF EXISTS tmp_x;')).not.toThrow();
  });
});
