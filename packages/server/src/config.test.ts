/**
 * QA-01 ⑤：NOVEL_FAKE_MODEL=1 开关规范（E2E/CI 必须显式开启假模型）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig, parseDotEnv } from './config';

const previous = process.env.NOVEL_FAKE_MODEL;

afterEach(() => {
  if (previous === undefined) delete process.env.NOVEL_FAKE_MODEL;
  else process.env.NOVEL_FAKE_MODEL = previous;
});

describe('NOVEL_FAKE_MODEL 开关', () => {
  it('parseDotEnv 保留 NOVEL_FAKE_MODEL', () => {
    expect(parseDotEnv('NOVEL_FAKE_MODEL=1')).toMatchObject({ NOVEL_FAKE_MODEL: '1' });
  });

  it('=1 时 fakeModel=true；缺省/空为 false', () => {
    process.env.NOVEL_FAKE_MODEL = '1';
    expect(loadConfig().fakeModel).toBe(true);
    delete process.env.NOVEL_FAKE_MODEL;
    expect(loadConfig().fakeModel).toBe(false);
  });
});
