/**
 * MemoryVault —— KeyVault seam 替身（S1-QA-06；替代 DPAPI，使 KeyVault
 * 相关用例在 CI/无凭据环境可跑，支撑 EX-05）。
 *
 * 只在进程内存里保存测试用 Key；生产绝不允许使用。
 */
'use strict';

import type { KeyVault, KeyVaultStatus } from '../types';

interface Entry {
  readonly secret: string;
  readonly provider: string;
}

export class MemoryVault implements KeyVault {
  private readonly entries = new Map<string, Entry>();
  private decryptableFlag = true;

  /** 登记一个 provider 的 Key（模拟已写入；id 与 provider 同名）。 */
  add(provider: string, secret = 'sk-test'): void {
    this.entries.set(provider, { secret, provider });
  }

  remove(provider: string): void {
    for (const [id, entry] of this.entries) {
      if (entry.provider === provider || id === provider) this.entries.delete(id);
    }
  }

  /** 模拟主密钥丢失/损坏（/doctor 的 key 项应报 fail）。 */
  setDecryptable(value: boolean): void {
    this.decryptableFlag = value;
  }

  async status(): Promise<KeyVaultStatus> {
    const providers = [...new Set([...this.entries.values()].map((entry) => entry.provider))];
    return {
      initialized: this.entries.size > 0,
      providers,
      decryptable: this.decryptableFlag,
    };
  }

  async has(provider: string): Promise<boolean> {
    return [...this.entries.values()].some((entry) => entry.provider === provider);
  }

  async get(keyId: string): Promise<string | null> {
    return this.entries.get(keyId)?.secret ?? null;
  }

  async set(keyId: string, secret: string, provider = 'openai-compatible'): Promise<void> {
    this.entries.set(keyId, { secret, provider });
  }

  async delete(keyId: string): Promise<void> {
    this.entries.delete(keyId);
  }
}
