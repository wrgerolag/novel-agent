/**
 * ops 库单测（白名单纪律 + Redis conf 生成）。
 */
import { describe, expect, it } from 'vitest';
import {
  assertManagedDatabase,
  isManagedDatabase,
  isProtectedDatabase,
  MANAGED_DATABASES,
} from './db-allowlist';

describe('DB 白名单（验收①：不触碰 postgres/llm_helper/ashare_fund*）', () => {
  it('三个纳管库放行', () => {
    expect(MANAGED_DATABASES).toEqual(['novel_agent', 'novel_agent_test', 'novel_agent_e2e']);
    for (const name of MANAGED_DATABASES) {
      expect(isManagedDatabase(name)).toBe(true);
      expect(() => assertManagedDatabase(name)).not.toThrow();
    }
  });

  it('受保护库显式拒绝且报红线文案', () => {
    for (const name of ['postgres', 'template0', 'template1', 'llm_helper', 'ashare_fund', 'ashare_fund_test']) {
      expect(isProtectedDatabase(name)).toBe(true);
      expect(() => assertManagedDatabase(name)).toThrow(/绝不触碰/);
    }
  });

  it('白名单外库拒绝并列出白名单', () => {
    expect(() => assertManagedDatabase('some_other_db')).toThrow(/novel_agent, novel_agent_test, novel_agent_e2e/);
  });
});
