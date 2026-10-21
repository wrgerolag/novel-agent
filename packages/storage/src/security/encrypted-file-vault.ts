/**
 * EncryptedFileVault —— ADR-13 默认降级实现（S2-API-01）。
 *
 * 存储布局（data/keys/）：
 * - `keys.enc`：AES-256-GCM 加密的 JSON `{ [modelConfigId]: { provider, secret } }`；
 * - `master.key.dpapi`：主密钥（32B）经 Windows DPAPI(CurrentUser) 包裹；
 * - 非 Windows 或显式关闭 DPAPI 时写 `master.key`（0600），仅用于测试/开发。
 *
 * 安全边界：
 * - 明文 Key 只在进程内存中出现，**不落日志、不进 API 响应**；
 * - 写文件用「临时文件 + rename」原子替换；
 * - 并发写串行化（promise 队列），避免两次 set 互相覆盖。
 */
'use strict';

import { execFileSync } from 'node:child_process';
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import type { KeyVault, KeyVaultStatus } from '../probes/types';

interface Entry {
  readonly provider: string;
  readonly secret: string;
}

interface FileShape {
  readonly version: 1;
  readonly entries: Record<string, Entry>;
}

export interface EncryptedFileVaultOptions {
  /** 目录（通常是 `<dataDir>/keys`）。 */
  readonly dir: string;
  /** 是否用 DPAPI 包裹主密钥；默认 Windows 开启。 */
  readonly dpapi?: boolean;
  readonly warn?: (message: string) => void;
}

const IV_BYTES = 12;
const TAG_BYTES = 16;
const MASTER_BYTES = 32;

function dpapiProtect(base64: string): string {
  const script = [
    'Add-Type -AssemblyName System.Security | Out-Null',
    `$b=[Convert]::FromBase64String('${base64}')`,
    "$p=[System.Security.Cryptography.ProtectedData]::Protect($b,$null,'CurrentUser')",
    '[Convert]::ToBase64String($p)',
  ].join('; ');
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    timeout: 15_000,
  }).trim();
}

function dpapiUnprotect(base64: string): string {
  const script = [
    'Add-Type -AssemblyName System.Security | Out-Null',
    `$b=[Convert]::FromBase64String('${base64}')`,
    "$p=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser')",
    '[Convert]::ToBase64String($p)',
  ].join('; ');
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    timeout: 15_000,
  }).trim();
}

export class EncryptedFileVault implements KeyVault {
  private readonly dir: string;
  private readonly useDpapi: boolean;
  private readonly warn: (message: string) => void;
  private entries: Record<string, Entry> | null = null;
  private master: Buffer | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: EncryptedFileVaultOptions) {
    this.dir = options.dir;
    this.useDpapi = options.dpapi ?? process.platform === 'win32';
    this.warn = options.warn ?? (() => undefined);
  }

  private get encPath(): string {
    return join(this.dir, 'keys.enc');
  }

  private get masterPath(): string {
    return join(this.dir, this.useDpapi ? 'master.key.dpapi' : 'master.key');
  }

  private async loadMaster(): Promise<Buffer> {
    if (this.master !== null) return this.master;
    await mkdir(this.dir, { recursive: true });
    if (existsSync(this.masterPath)) {
      const raw = (await readFile(this.masterPath, 'utf8')).trim();
      this.master = this.useDpapi ? Buffer.from(dpapiUnprotect(raw), 'base64') : Buffer.from(raw, 'base64');
      if (this.master.length !== MASTER_BYTES) throw new Error('KeyVault 主密钥长度非法（应为 32 字节）');
      return this.master;
    }
    const created = randomBytes(MASTER_BYTES);
    if (this.useDpapi) {
      await writeFile(this.masterPath, dpapiProtect(created.toString('base64')), 'utf8');
    } else {
      await writeFile(this.masterPath, created.toString('base64'), { encoding: 'utf8', mode: 0o600 });
      await chmod(this.masterPath, 0o600).catch(() => undefined);
      this.warn('KeyVault 主密钥以明文文件保存（仅限开发/测试；生产 Windows 应启用 DPAPI）');
    }
    this.master = created;
    return created;
  }

  private async loadEntries(): Promise<Record<string, Entry>> {
    if (this.entries !== null) return this.entries;
    if (!existsSync(this.encPath)) {
      this.entries = {};
      return this.entries;
    }
    const master = await this.loadMaster();
    const raw = Buffer.from((await readFile(this.encPath, 'utf8')).trim(), 'base64');
    if (raw.length <= IV_BYTES + TAG_BYTES) throw new Error('KeyVault 密文损坏（长度不足）');
    const iv = raw.subarray(0, IV_BYTES);
    const tag = raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
    const data = raw.subarray(IV_BYTES + TAG_BYTES);
    const decipher = createDecipheriv('aes-256-gcm', master, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(plain) as FileShape;
    if (parsed.version !== 1 || typeof parsed.entries !== 'object' || parsed.entries === null) {
      throw new Error('KeyVault 密文格式非法');
    }
    this.entries = parsed.entries;
    return this.entries;
  }

  private async save(next: Record<string, Entry>): Promise<void> {
    const master = await this.loadMaster();
    const plain = JSON.stringify({ version: 1, entries: next } satisfies FileShape);
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', master, iv);
    const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const payload = Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
    await mkdir(this.dir, { recursive: true });
    const tmp = `${this.encPath}.${String(process.pid)}.tmp`;
    await writeFile(tmp, payload, 'utf8');
    await rename(tmp, this.encPath);
    this.entries = next;
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async status(): Promise<KeyVaultStatus> {
    try {
      const entries = await this.loadEntries();
      const providers = [...new Set(Object.values(entries).map((entry) => entry.provider))];
      return { initialized: Object.keys(entries).length > 0, providers, decryptable: true };
    } catch {
      return { initialized: existsSync(this.encPath), providers: [], decryptable: false };
    }
  }

  async has(provider: string): Promise<boolean> {
    const entries = await this.loadEntries();
    return Object.values(entries).some((entry) => entry.provider === provider);
  }

  async get(keyId: string): Promise<string | null> {
    const entries = await this.loadEntries();
    return entries[keyId]?.secret ?? null;
  }

  async set(keyId: string, secret: string, provider = 'openai-compatible'): Promise<void> {
    if (keyId.trim() === '') throw new Error('keyId 不能为空');
    if (secret.trim() === '') throw new Error('secret 不能为空');
    await this.serialize(async () => {
      const entries = { ...(await this.loadEntries()), [keyId]: { provider, secret } };
      await this.save(entries);
    });
  }

  async delete(keyId: string): Promise<void> {
    await this.serialize(async () => {
      const entries = { ...(await this.loadEntries()) };
      delete entries[keyId];
      await this.save(entries);
    });
  }
}
