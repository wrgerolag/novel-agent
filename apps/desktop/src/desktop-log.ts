/**
 * 桌面壳自己的落盘日志。
 *
 * 为什么必须有：打包后的 Electron 是 GUI 子系统进程，**双击启动时它的 stdout 没人接**
 * （实测 `NovelAgent.exe > log 2>&1` 只有 2 字节），而失败页原先写的是
 * 「查看数据目录下的日志文件」——那是服务端日志的目录，启动失败时它往往是空的，
 * 等于在最需要日志的那一次把读者指向一个空文件夹。
 *
 * 落点选 `userData`（`%APPDATA%` 下）而不是数据目录：数据目录本身可能正是失败原因，
 * 而且它要等首启表单答完才确定，早期故障就没地方写了。
 */
'use strict';

import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const DESKTOP_LOG_FILE = 'desktop.log';
/** 超过就截尾：单人本机使用，日志不该无限吃盘。 */
export const DESKTOP_LOG_MAX_BYTES = 2 * 1024 * 1024;
/** 截尾时保留的字节数（取整行边界）。 */
export const DESKTOP_LOG_KEEP_BYTES = 512 * 1024;

export function desktopLogPath(userData: string): string {
  return join(userData, DESKTOP_LOG_FILE);
}

/**
 * 纯函数：超限则保留尾部并对齐到整行边界，未超限原样返回。
 *
 * 对齐到换行是因为按字节硬切会把某条 JSON 从中间劈开，
 * 下一行读起来像「日志坏了」——排查时会把人带偏。
 */
export function trimDesktopLog(
  text: string,
  maxBytes: number = DESKTOP_LOG_MAX_BYTES,
  keepBytes: number = DESKTOP_LOG_KEEP_BYTES,
): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const tail = Buffer.from(text, 'utf8').subarray(Math.max(0, Buffer.byteLength(text, 'utf8') - keepBytes));
  const firstBreak = tail.indexOf(0x0a);
  // 首行被切掉时丢掉它；整段都没有换行（一行超长）就原样留着，至少尾巴是完整的
  return firstBreak === -1 ? tail.toString('utf8') : tail.subarray(firstBreak + 1).toString('utf8');
}

export interface DesktopLogHandle {
  readonly path: string;
  write(line: string): void;
  /** 收回 console 的原状（测试与退出时用）。 */
  restore(): void;
}

/**
 * 把主进程的 console 同时写进文件，返回句柄。
 *
 * 写盘失败（盘满、目录不可写）只吞不掉：**日志不能反过来变成启动失败的原因**。
 */
export function attachDesktopConsole(
  path: string,
  io: { append?(file: string, text: string): void; read?(file: string): string; write?(file: string, text: string): void } = {},
): DesktopLogHandle {
  const append = io.append ?? ((file: string, text: string) => appendFileSync(file, text, 'utf8'));
  const read = io.read ?? ((file: string) => readFileSync(file, 'utf8'));
  const overwrite = io.write ?? ((file: string, text: string) => writeFileSync(file, text, 'utf8'));

  // 启动时先截尾，避免上次留下的超限文件越滚越大。
  // 「读不到」与「文件不存在」走同一条：都用 try 包起来，不给 existsSync 再造一个注入点。
  try {
    const current = read(path);
    if (Buffer.byteLength(current, 'utf8') > DESKTOP_LOG_MAX_BYTES) overwrite(path, trimDesktopLog(current));
  } catch {
    /* 文件不存在，或截尾失败——就继续追加，最坏是文件偏大 */
  }

  const original = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  const appendLine = (line: string): void => {
    try {
      append(path, `${new Date().toISOString()} ${line}\n`);
    } catch {
      /* 见上：日志写不下去不能拖死启动 */
    }
  };
  const patch = (level: keyof typeof original) => {
    console[level] = (...args: unknown[]): void => {
      (original[level] as (...a: unknown[]) => void)(...args);
      appendLine(`[${level}] ${args.map((item) => (item instanceof Error ? item.stack ?? item.message : String(item))).join(' ')}`);
    };
  };
  (['log', 'info', 'warn', 'error'] as const).forEach(patch);

  return {
    path,
    write: appendLine,
    restore() {
      Object.assign(console, original);
    },
  };
}
