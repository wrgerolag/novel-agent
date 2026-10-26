import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { readDesktopState, shouldBackupBeforeUpgrade, writeDesktopState } from './desktop-state';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'novel-desktop-state-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('shouldBackupBeforeUpgrade', () => {
  it('全新 initdb 不备份；存量库没有版本状态（旧版升级）要备份', () => {
    expect(
      shouldBackupBeforeUpgrade({
        previousVersion: null,
        currentVersion: '1.0.0',
        pgdataExists: true,
        freshlyInitialized: true,
      }),
    ).toBe(false);
    expect(
      shouldBackupBeforeUpgrade({ previousVersion: null, currentVersion: '1.0.0', pgdataExists: true }),
    ).toBe(true);
  });

  it('同版本重启不备份', () => {
    expect(
      shouldBackupBeforeUpgrade({ previousVersion: '1.0.0', currentVersion: '1.0.0', pgdataExists: true }),
    ).toBe(false);
  });

  it('版本变化且已有库才备份', () => {
    expect(
      shouldBackupBeforeUpgrade({ previousVersion: '1.0.0', currentVersion: '1.1.0', pgdataExists: true }),
    ).toBe(true);
    expect(
      shouldBackupBeforeUpgrade({ previousVersion: '1.0.0', currentVersion: '1.1.0', pgdataExists: false }),
    ).toBe(false);
  });
});

describe('状态文件', () => {
  it('读写往返；坏文件回退空状态', () => {
    const file = join(tempDir(), 'desktop-state.json');
    writeDesktopState(file, { appVersion: '1.2.3' });
    expect(readDesktopState(file)).toEqual({ appVersion: '1.2.3' });
    writeFileSync(file, '{broken', 'utf8');
    expect(readDesktopState(file)).toEqual({});
  });
});
