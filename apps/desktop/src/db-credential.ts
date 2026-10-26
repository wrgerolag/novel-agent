/**
 * 数据库密码的落盘（`safeStorage` → Windows DPAPI）。
 *
 * 三条硬规定：
 * 1. 密文与 `desktop-config.json` 同目录（`%APPDATA%\NovelAgent`），**绝不进数据目录**——
 *    数据目录是用户自己挑的，可能被网盘同步、可能被整目录拷走；
 * 2. DPAPI 不可用就拒绝保存，绝不退回明文（连接参数已经明文存在 config 里，凭证不能再添一份）；
 * 3. 解密回报 `shouldReEncrypt` 时立刻用当前主密钥重写——DPAPI 主密钥会轮换，
 *    不重写等于把这行密文变成「换台机器就解不开」的死数据。
 *
 * `decryptStringAsync` 返回的是 `{ result, shouldReEncrypt }` 而不是裸字符串；
 * 直接 `String()` 会得到 `[object Object]`（main.ts 的 safeStorage 探针实测踩过，注释里记着）。
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface StorageCipher {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  encryptStringAsync(plain: string): Promise<Buffer>;
  decryptStringAsync(blob: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>;
}

export type PasswordLoad =
  | { readonly kind: 'absent' }
  | { readonly ok: true; readonly password: string }
  | { readonly ok: false; readonly reason: string };

/** 空密码 = trust 认证，此时把密文删掉而不是存一个空串。 */
export async function saveDatabasePassword(
  filePath: string,
  cipher: StorageCipher,
  password: string,
): Promise<void> {
  if (password === '') {
    removeDatabasePassword(filePath);
    return;
  }
  if (!(await cipher.isAsyncEncryptionAvailable())) {
    throw new Error('本机凭证加密（DPAPI）不可用，密码没有保存；连接参数已保存，下次启动仍需填写');
  }
  const blob = await cipher.encryptStringAsync(password);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, blob);
}

export async function loadDatabasePassword(filePath: string, cipher: StorageCipher): Promise<PasswordLoad> {
  if (!existsSync(filePath)) return { kind: 'absent' };
  const blob = readFileSync(filePath);
  if (blob.length === 0) return { kind: 'absent' };
  try {
    const decrypted = await cipher.decryptStringAsync(blob);
    if (decrypted.shouldReEncrypt) {
      try {
        const rewritten = await cipher.encryptStringAsync(decrypted.result);
        writeFileSync(filePath, rewritten);
      } catch {
        // 重写失败不影响本次使用：旧密文仍能解，只是错过了一次轮换。
      }
    }
    return { ok: true, password: decrypted.result };
  } catch (error) {
    return { ok: false, reason: (error as Error).message };
  }
}

export function removeDatabasePassword(filePath: string): void {
  rmSync(filePath, { force: true });
}
