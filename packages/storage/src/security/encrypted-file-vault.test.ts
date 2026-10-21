/**
 * EncryptedFileVault 单测（S2-API-01）：
 * - 写入/读取/删除、跨实例持久化；
 * - 磁盘密文不含明文 Key；
 * - 密文被篡改时 status.decryptable=false（不抛未捕获异常）。
 *
 * 真实 DPAPI 路径是 @local-only（NOVEL_LOCAL_DPAPI=1 时才跑）。
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EncryptedFileVault } from './encrypted-file-vault';

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'novel-vault-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('EncryptedFileVault（无 DPAPI 模式）', () => {
  it('set/get/delete 与跨实例持久化', async () => {
    const dir = await tempDir();
    const vault = new EncryptedFileVault({ dir, dpapi: false });
    await vault.set('m1', 'sk-secret-1', 'deepseek');
    await vault.set('m2', 'sk-secret-2', 'qwen');
    expect(await vault.get('m1')).toBe('sk-secret-1');

    const status = await vault.status();
    expect(status.initialized).toBe(true);
    expect(status.decryptable).toBe(true);
    expect(status.providers.sort()).toEqual(['deepseek', 'qwen']);
    expect(await vault.has('deepseek')).toBe(true);
    expect(await vault.has('openai')).toBe(false);

    const reopened = new EncryptedFileVault({ dir, dpapi: false });
    expect(await reopened.get('m2')).toBe('sk-secret-2');

    await reopened.delete('m1');
    expect(await reopened.get('m1')).toBeNull();
    const after = await new EncryptedFileVault({ dir, dpapi: false }).status();
    expect(after.providers).toEqual(['qwen']);
  });

  it('磁盘密文不含明文 Key', async () => {
    const dir = await tempDir();
    const vault = new EncryptedFileVault({ dir, dpapi: false });
    await vault.set('m1', 'sk-plaintext-should-not-appear', 'deepseek');
    const encrypted = await readFile(join(dir, 'keys.enc'), 'utf8');
    expect(encrypted).not.toContain('sk-plaintext-should-not-appear');
    const master = await readFile(join(dir, 'master.key'), 'utf8');
    expect(master).not.toContain('sk-plaintext-should-not-appear');
  });

  it('密文被篡改 → status.decryptable=false，不抛出未捕获异常', async () => {
    const dir = await tempDir();
    const vault = new EncryptedFileVault({ dir, dpapi: false });
    await vault.set('m1', 'sk-secret', 'deepseek');
    await writeFile(join(dir, 'keys.enc'), 'AAAA', 'utf8');
    const broken = new EncryptedFileVault({ dir, dpapi: false });
    const status = await broken.status();
    expect(status.decryptable).toBe(false);
    expect(status.providers).toEqual([]);
  });

  it('删除最后一个 Key 后 initialized=false', async () => {
    const dir = await tempDir();
    const vault = new EncryptedFileVault({ dir, dpapi: false });
    await vault.set('m1', 'sk-1', 'p');
    await vault.delete('m1');
    const status = await vault.status();
    expect(status.initialized).toBe(false);
    expect(status.providers).toEqual([]);
  });
});

const localOnly = process.env.NOVEL_LOCAL_DPAPI === '1';
describe.skipIf(!localOnly)('EncryptedFileVault（真实 DPAPI，@local-only）', () => {
  it('Windows DPAPI 包裹的主密钥可跨进程实例解出 Key', async () => {
    const dir = await tempDir();
    const vault = new EncryptedFileVault({ dir });
    await vault.set('m1', 'sk-dpapi-secret', 'deepseek');
    expect(await vault.get('m1')).toBe('sk-dpapi-secret');
    const reopened = new EncryptedFileVault({ dir });
    expect(await reopened.get('m1')).toBe('sk-dpapi-secret');
  });
});
