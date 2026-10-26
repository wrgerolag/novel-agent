import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  isUsableDataRoot,
  readDesktopConfig,
  resolveDataRoot,
  writeDataRootMarker,
  writeDesktopConfig,
} from './desktop-config';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'novel-desktop-config-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('resolveDataRoot', () => {
  it('优先级：环境变量 > 已保存 > LOCALAPPDATA 默认', () => {
    expect(
      resolveDataRoot({
        envRoot: 'D:/env',
        savedRoot: 'D:/saved',
        localAppData: 'C:/Users/x/AppData/Local',
        fallback: 'C:/fallback',
      }),
    ).toBe(resolve('D:/env'));
    expect(
      resolveDataRoot({
        savedRoot: 'D:/saved',
        localAppData: 'C:/Users/x/AppData/Local',
        fallback: 'C:/fallback',
      }),
    ).toBe(resolve('D:/saved'));
    expect(
      resolveDataRoot({
        localAppData: 'C:/Users/x/AppData/Local',
        fallback: 'C:/fallback',
      }),
    ).toBe(resolve('C:/Users/x/AppData/Local/novel-agent'));
  });

  it('非法/相对/盘符根目录被忽略，回退默认', () => {
    for (const bad of ['relative/path', 'C:\\', 'D:/', '/', '', null]) {
      expect(
        resolveDataRoot({
          envRoot: bad,
          savedRoot: bad,
          localAppData: 'C:/Local',
          fallback: 'C:/fallback',
        }),
      ).toBe(resolve('C:/Local/novel-agent'));
    }
  });

  it('isUsableDataRoot 的边界', () => {
    expect(isUsableDataRoot('D:/novel-data')).toBe(true);
    expect(isUsableDataRoot('C:\\novel-data')).toBe(true);
    expect(isUsableDataRoot('C:\\')).toBe(false);
    expect(isUsableDataRoot('relative')).toBe(false);
    expect(isUsableDataRoot(42)).toBe(false);
  });
});

describe('配置文件', () => {
  it('读写往返；坏 JSON / 非法路径回退空配置', () => {
    const dir = tempDir();
    const file = join(dir, 'desktop-config.json');
    writeDesktopConfig(file, { dataRoot: 'D:/novel-data' });
    expect(readDesktopConfig(file)).toEqual({ dataRoot: 'D:/novel-data' });

    writeDesktopConfig(file, { dataRoot: 'relative' });
    expect(readDesktopConfig(file)).toEqual({});

    writeDesktopConfig(file, { dataRoot: 'D:/novel-data' });
    writeFileSync(file, '{broken', 'utf8');
    expect(readDesktopConfig(file)).toEqual({});
  });

  it('data-root.txt 不带换行（NSIS FileRead 读完整路径）', () => {
    const file = join(tempDir(), 'data-root.txt');
    writeDataRootMarker(file, 'D:/novel-data');
    expect(readFileSync(file, 'utf8')).toBe('D:/novel-data');
  });
});
