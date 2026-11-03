/**
 * 桌面壳的本地配置（只存「数据目录」与「库来源」这类启动前就要用的信息）。
 *
 * 配置必须在 userData（`%APPDATA%`）而不是数据目录里：数据目录本身还没确定时就要读它。
 * 另外写一份纯文本 `data-root.txt` 到 `%APPDATA%/NovelAgent/`，给 NSIS 卸载器读取
 * （卸载器不解析 JSON；文件内容就是路径，不带换行）。
 *
 * 安全边界：只接受绝对路径且不能是盘符/文件系统根目录；非法值回退默认目录，
 * 避免「配置被写坏 → 应用把盘符根当成数据目录」。
 *
 * 数据库连接串**不存密码**：密码走 safeStorage（DPAPI）单独成文件，见 `db-credential.ts`。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { DesktopCloseAction } from '@shared';

export type DatabaseSource = 'bundled' | 'external';

/**
 * 库来源。`external` 但字段不全时也照实返回——让主进程报「参数不完整」，
 * 而不是悄悄回落到随包集群（那会 initdb 出一个新空库，用户的书还在原处，界面却像丢了档）。
 */
export interface DatabaseConfig {
  readonly source: DatabaseSource;
  readonly host?: string;
  readonly port?: number;
  readonly user?: string;
  readonly database?: string;
}

export interface DesktopConfig {
  readonly dataRoot?: string;
  readonly database?: DatabaseConfig;
  /** 页内「关闭」与窗口 X 的行为；缺省收回托盘（ADR-21 改向后的默认）。 */
  readonly closeAction?: DesktopCloseAction;
  /**
   * 本机主笔跑在哪：`gpu`（默认，快）或 `memory`（不碰显卡）。
   * 选 `memory` 的原因是真机数据：Vulkan 长提交会触发 AMD 驱动看门狗复位，复位后
   * llama-server 报 `device lost` 并自己断言退出（作者看到「驱动超时」弹窗）。
   * 代价：解码 7.0 token/秒 vs 显卡 32–34，档案抽取单章 45 秒 → 约 180–220 秒。
   */
  readonly writerDevice?: 'gpu' | 'memory';
}

export function isUsableDataRoot(value: unknown): value is string {
  if (typeof value !== 'string' || value.trim() === '') return false;
  const path = value.trim();
  if (!isAbsolute(path)) return false;
  return !/^[A-Za-z]:[\\/]?$/.test(path) && path !== '/' && path !== '\\';
}

/**
 * 只判形状（类型与端口范围）；语义合法性（能否以 - 开头、是否含换行）归 `validateExternalPgTarget`。
 * 首启表单提交的原始 JSON 也走这里，避免「文件读回来」和「表单收下来」是两套校验。
 */
export function normalizeDatabaseConfig(value: unknown): DatabaseConfig | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (raw.source !== 'bundled' && raw.source !== 'external') return undefined;
  if (raw.source === 'bundled') return { source: 'bundled' };

  const text = (key: string): string | undefined => {
    const item = raw[key];
    return typeof item === 'string' && item.trim() !== '' ? item.trim() : undefined;
  };
  const host = text('host');
  const user = text('user');
  const database = text('database');
  // 表单交来的是字符串，配置文件里是数字：两种都认，坏形状照旧丢弃而不是猜一个。
  const port =
    typeof raw.port === 'string' && /^\d+$/u.test(raw.port.trim())
      ? Number(raw.port.trim())
      : typeof raw.port === 'number' && Number.isInteger(raw.port)
        ? raw.port
        : undefined;
  // exactOptionalPropertyTypes：缺字段就是「没填」，让主进程据此报参数不完整。
  return {
    source: 'external',
    ...(host === undefined ? {} : { host }),
    ...(port === undefined ? {} : { port }),
    ...(user === undefined ? {} : { user }),
    ...(database === undefined ? {} : { database }),
  };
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
    const raw = parsed as Record<string, unknown>;
    const dataRoot = raw.dataRoot;
    const database = normalizeDatabaseConfig(raw.database);
    const closeAction = raw.closeAction === 'tray' || raw.closeAction === 'quit' ? raw.closeAction : undefined;
    return {
      ...(isUsableDataRoot(dataRoot) ? { dataRoot } : {}),
      ...(database === undefined ? {} : { database }),
      ...(closeAction === undefined ? {} : { closeAction }),
    };
  } catch {
    return {};
  }
}

/**
 * 合并写：`undefined` 的键保持原值不变。
 * 早期版本是整档覆盖，主进程写 `dataRoot` 时会把同一文件里的库配置抹掉——
 * 目录选择和库选择是两个各自独立的动作，谁都不该顺手清掉对方。
 */
export function writeDesktopConfig(filePath: string, patch: DesktopConfig): void {
  const existing = readDesktopConfig(filePath);
  const merged: DesktopConfig = {
    ...existing,
    ...(patch.dataRoot === undefined ? {} : { dataRoot: patch.dataRoot }),
    ...(patch.database === undefined ? {} : { database: patch.database }),
    ...(patch.closeAction === undefined ? {} : { closeAction: patch.closeAction }),
  };
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
}

/** 卸载器读取的纯文本路径；不写换行，NSIS `FileRead` 读到的就是完整路径。 */
export function writeDataRootMarker(filePath: string, dataRoot: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, dataRoot, 'utf8');
}
