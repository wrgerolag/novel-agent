/**
 * MemoryVault —— KeyVault seam 替身（S1-QA-06；替代 DPAPI，使 KeyVault
 * 相关用例在 CI/无凭据环境可跑，支撑 EX-05）。
 *
 * 只记录「哪个 provider 有 Key」与「密文是否可解密」，不保存任何 Key 明文。
 */
'use strict';

import type { KeyVault, KeyVaultStatus } from '../types';

export class MemoryVault implements KeyVault {
  private readonly providers = new Set<string>();
  private decryptableFlag = true;

  /** 登记一个 provider 的 Key（模拟已写入）。 */
  add(provider: string): void {
    this.providers.add(provider);
  }

  remove(provider: string): void {
    this.providers.delete(provider);
  }

  /** 模拟主密钥丢失/损坏（/doctor 的 key 项应报 fail）。 */
  setDecryptable(value: boolean): void {
    this.decryptableFlag = value;
  }

  async status(): Promise<KeyVaultStatus> {
    return {
      initialized: this.providers.size > 0,
      providers: [...this.providers],
      decryptable: this.decryptableFlag,
    };
  }

  async has(provider: string): Promise<boolean> {
    return this.providers.has(provider);
  }
}
