/**
 * 桌面壳的本地配置（只存「数据目录」这类启动前就要用的信息）。
 *
 * 配置必须在 userData（`%APPDATA%`）而不是数据目录里：数据目录本身还没确定时就要读它。
 * 另外写一份纯文本 `data-root.txt` 到 `%APPDATA%/NovelAgent/`，给 NSIS 卸载器读取
 * （卸载器不解析 JSON；文件内容就是路径，不带换行）。
 *
 * 安全边界：只接受绝对路径且不能是盘符/文件系统根目录；非法值回退默认目录，
 * 避免「配置被写坏 → 应用把盘符根当成数据目录」。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export interface DesktopConfig {
  readonly dataRoot?: string;
}

export function isUsableDataRoot(value: unknown): value is string {
  if (typeof value !== 'string' || value.trim() === '') return false;
  const path = value.trim();
  if (!isAbsolute(path)) return false;
  return !/^[A-Za-z]:[\\/]?$/.test(path) && path !== '/' && path !== '\\';
}

export function resolveDataRoot(input: {
  readonly envRoot?: string | null;
  readonly savedRoot?: string | null;
  readonly localAppData?: string | null;
  readonly fallback: string;
}): string {
  if (isUsableDataRoot(input.envRoot)) return resolve(input.envRoot);
  if (isUsableDataRoot(input.savedRoot)) return resolve(input.savedRoot);
  if (typeof input.localAppData === 'string' && input.localAppData.trim() !== '') {
    return resolve(join(input.localAppData, 'novel-agent'));
  }
  return resolve(input.fallback);
}

export function readDesktopConfig(filePath: string): DesktopConfig {
  if (!existsSync(filePath)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const dataRoot = (parsed as Record<string, unknown>).dataRoot;
    return isUsableDataRoot(dataRoot) ? { dataRoot } : {};
  } catch {
    return {};
  }
}

export function writeDesktopConfig(filePath: string, config: DesktopConfig): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
}

/** 卸载器读取的纯文本路径；不写换行，NSIS `FileRead` 读到的就是完整路径。 */
export function writeDataRootMarker(filePath: string, dataRoot: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, dataRoot, 'utf8');
}
