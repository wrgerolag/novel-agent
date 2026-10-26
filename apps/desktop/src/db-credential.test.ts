/**
 * 凭证落盘（DPAPI）的行为测试。
 *
 * 假 cipher 覆盖三件真代码里会出事的事：DPAPI 不可用时**绝不写明文**、
 * `shouldReEncrypt` 要真的重写、解密坏了不能当成「没有密码」。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  loadDatabasePassword,
  removeDatabasePassword,
  saveDatabasePassword,
  type StorageCipher,
} from './db-credential';

const dirs: string[] = [];

function tempFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'novel-db-credential-'));
  dirs.push(dir);
  return join(dir, 'db-credential.bin');
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 「加密」= base64 后加前缀：密文里不含明文，够测行为而不必把测试变成对 DPAPI 的模拟。 */
function fakeCipher(overrides: Partial<StorageCipher> = {}): StorageCipher {
  return {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (plain: string) =>
      Buffer.from(Buffer.from(`enc:${plain}`, 'utf8').toString('base64'), 'utf8'),
    decryptStringAsync: async (blob: Buffer) => {
      const text = Buffer.from(blob.toString('utf8'), 'base64').toString('utf8');
      if (!text.startsWith('enc:')) throw new Error('凭证文件已损坏');
      return { result: text.slice(4), shouldReEncrypt: false };
    },
    ...overrides,
  };
}

describe('saveDatabasePassword', () => {
  it('落盘的是密文，文件里不出现明文', async () => {
    const file = tempFile();
    await saveDatabasePassword(file, fakeCipher(), 'p@ssw0rd');
    const raw = readFileSync(file, 'utf8');
    expect(raw).not.toContain('p@ssw0rd');
    expect(await loadDatabasePassword(file, fakeCipher())).toEqual({ ok: true, password: 'p@ssw0rd' });
  });

  it('DPAPI 不可用时拒绝保存，且不留任何文件（绝不退回明文）', async () => {
    const file = tempFile();
    await expect(saveDatabasePassword(file, fakeCipher({ isAsyncEncryptionAvailable: async () => false }), 'x')).rejects.toThrow(/DPAPI/u);
    expect(existsSync(file)).toBe(false);
  });

  it('空密码视为 trust 认证：删掉密文而不是存空串', async () => {
    const file = tempFile();
    await saveDatabasePassword(file, fakeCipher(), 'secret');
    expect(existsSync(file)).toBe(true);
    await saveDatabasePassword(file, fakeCipher(), '');
    expect(existsSync(file)).toBe(false);
  });
});

describe('loadDatabasePassword', () => {
  it('文件不存在是 absent，不是「密码为空」', async () => {
    expect(await loadDatabasePassword(tempFile(), fakeCipher())).toEqual({ kind: 'absent' });
  });

  it('零字节文件也按 absent 处理（旧版本可能写过空文件）', async () => {
    const file = tempFile();
    writeFileSync(file, Buffer.alloc(0));
    expect(await loadDatabasePassword(file, fakeCipher())).toEqual({ kind: 'absent' });
  });

  it('解不开时带原因返回，不抛出、不静默按无密码启动', async () => {
    const file = tempFile();
    writeFileSync(file, 'garbage', 'utf8');
    expect(await loadDatabasePassword(file, fakeCipher())).toMatchObject({
      ok: false,
      reason: expect.stringContaining('损坏'),
    });
  });

  it('shouldReEncrypt 为真时立刻用新主密钥重写落盘', async () => {
    const file = tempFile();
    writeFileSync(file, 'enc:rotate-me', 'utf8');
    let encrypts = 0;
    const cipher = fakeCipher({
      decryptStringAsync: async () => ({ result: 'rotate-me', shouldReEncrypt: true }),
      encryptStringAsync: async (plain: string) => {
        encrypts += 1;
        return Buffer.from(`re(${plain})`, 'utf8');
      },
    });
    expect(await loadDatabasePassword(file, cipher)).toEqual({ ok: true, password: 'rotate-me' });
    expect(encrypts).toBe(1);
    expect(readFileSync(file, 'utf8')).toBe('re(rotate-me)');
  });

  it('重写失败不影响本次取用，也不破坏旧密文', async () => {
    const file = tempFile();
    writeFileSync(file, 'enc:ok', 'utf8');
    const cipher = fakeCipher({
      decryptStringAsync: async () => ({ result: 'ok', shouldReEncrypt: true }),
      encryptStringAsync: async () => {
        throw new Error('DPAPI 写入失败');
      },
    });
    expect(await loadDatabasePassword(file, cipher)).toEqual({ ok: true, password: 'ok' });
    expect(readFileSync(file, 'utf8')).toBe('enc:ok');
  });
});

describe('removeDatabasePassword', () => {
  it('文件不存在时静默返回', () => {
    expect(() => removeDatabasePassword(tempFile())).not.toThrow();
  });
});
