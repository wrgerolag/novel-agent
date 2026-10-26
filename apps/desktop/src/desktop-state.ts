/**
 * 桌面壳的运行状态（只记「上次跑过的应用版本」这类升级判定信息）。
 *
 * 放在数据目录里：升级前备份与数据目录同生命周期；卸载保留数据时状态也保留，
 * 重装后不会把「同版本重启」误判成升级。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface DesktopState {
  readonly appVersion?: string;
}

export function shouldBackupBeforeUpgrade(input: {
  readonly previousVersion: string | null;
  readonly currentVersion: string;
  readonly pgdataExists: boolean;
  /** 本次启动刚 initdb：新库不需要备份；存量库即使没有版本状态（旧版升级）也要备份。 */
  readonly freshlyInitialized?: boolean;
}): boolean {
  return (
    input.pgdataExists &&
    input.freshlyInitialized !== true &&
    input.previousVersion !== input.currentVersion
  );
}

export function readDesktopState(filePath: string): DesktopState {
  if (!existsSync(filePath)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const appVersion = (parsed as Record<string, unknown>).appVersion;
    return typeof appVersion === 'string' && appVersion.trim() !== '' ? { appVersion } : {};
  } catch {
    return {};
  }
}

export function writeDesktopState(filePath: string, state: DesktopState): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}
