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

  it('合并写：改数据目录不会抹掉库配置，改库配置不会抹掉数据目录', () => {
    const file = join(tempDir(), 'desktop-config.json');
    writeDesktopConfig(file, { dataRoot: 'D:/novel-data' });
    writeDesktopConfig(file, { database: { source: 'external', host: '127.0.0.1', port: 5432 } });
    expect(readDesktopConfig(file)).toEqual({
      dataRoot: 'D:/novel-data',
      database: { source: 'external', host: '127.0.0.1', port: 5432 },
    });

    writeDesktopConfig(file, { dataRoot: 'E:/other' });
    expect(readDesktopConfig(file)?.database?.source).toBe('external');
  });

  it('external 字段不全时照实保留，不静默回落 bundled', () => {
    const file = join(tempDir(), 'desktop-config.json');
    writeDesktopConfig(file, { database: { source: 'external', host: '127.0.0.1' } });
    const read = readDesktopConfig(file);
    // 回落 bundled = 悄悄 initdb 一个新空库，用户会以为书丢了；宁可停在「参数不完整」。
    expect(read.database).toMatchObject({ source: 'external', host: '127.0.0.1' });
    expect(read.database?.port).toBeUndefined();
  });

  it('库块的坏形状整块丢弃（形状判定，语义留给 validateExternalPgTarget）', () => {
    const file = join(tempDir(), 'desktop-config.json');
    for (const bad of [undefined, null, 'external', 7, { source: 'remote' }, []]) {
      writeFileSync(file, JSON.stringify({ dataRoot: 'D:/x', database: bad }), 'utf8');
      expect(readDesktopConfig(file)).toEqual({ dataRoot: 'D:/x' });
    }
  });

  it('closeAction 只认 tray/quit，其余值按未设置处理', () => {
    const file = join(tempDir(), 'desktop-config.json');
    writeDesktopConfig(file, { closeAction: 'quit' });
    expect(readDesktopConfig(file)).toEqual({ closeAction: 'quit' });
    writeFileSync(file, JSON.stringify({ closeAction: 'minimize' }), 'utf8');
    expect(readDesktopConfig(file)).toEqual({});
  });

  it('写 closeAction 不影响已存的库配置（合并写覆盖所有键）', () => {
    const file = join(tempDir(), 'desktop-config.json');
    writeDesktopConfig(file, { database: { source: 'external', host: '127.0.0.1', port: 5432 } });
    writeDesktopConfig(file, { closeAction: 'quit' });
    expect(readDesktopConfig(file)).toEqual({
      database: { source: 'external', host: '127.0.0.1', port: 5432 },
      closeAction: 'quit',
    });
  });

  it('bundled 显式写回时不带残留字段', () => {
    const file = join(tempDir(), 'desktop-config.json');
    writeDesktopConfig(file, {
      database: { source: 'bundled', host: '127.0.0.1', port: 5432, user: 'postgres', database: 'novel_agent' },
    });
    expect(readDesktopConfig(file)?.database).toEqual({ source: 'bundled' });
  });

  it('空串与纯空白不算有效的连接字段', () => {
    const file = join(tempDir(), 'desktop-config.json');
    writeDesktopConfig(file, { database: { source: 'external', host: '   ', port: 5432.5 } });
    expect(readDesktopConfig(file)?.database).toEqual({ source: 'external' });
  });
});
