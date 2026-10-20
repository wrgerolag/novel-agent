/**
 * seam 注册表（架构 §3.4）。
 *
 * 纪律（§3.4 原文）：**NOVEL_TEST_PROBE=1 未设置时，替身代码路径不可达，
 * 启动即校验**——本文件的 setSeam/clearSeams 在生产模式下直接抛错。
 *
 * 用法：
 * - 生产代码：`const db = seam('db', realDbProbe)`（有替身用替身，否则用真实实现）
 * - 测试代码（S1-QA-06）：`setSeam('db', new FakeDbProbe())`
 */
'use strict';

import type { SeamName } from './types';

/** 已注册的替身（仅在 NOVEL_TEST_PROBE=1 下可写）。 */
const overrides = new Map<SeamName, unknown>();

function assertProbeMode(action: string): void {
  if (process.env.NOVEL_TEST_PROBE !== '1') {
    throw new Error(
      `${action} 仅在 NOVEL_TEST_PROBE=1 下允许（架构 §3.4：生产模式替身路径不可达）`,
    );
  }
}

/** 注册替身（生产模式抛错）。 */
export function setSeam<T>(name: SeamName, impl: T): void {
  assertProbeMode(`setSeam('${name}')`);
  overrides.set(name, impl);
}

/** 取已注册替身（无则 undefined）。 */
export function getOverride<T>(name: SeamName): T | undefined {
  return overrides.get(name) as T | undefined;
}

/** 清空替身（测试之间复位；生产模式抛错）。 */
export function clearSeams(): void {
  assertProbeMode('clearSeams()');
  overrides.clear();
}

/**
 * 取 seam 实现：已注册替身优先，否则用传入的真实实现。
 * 真实实现在调用方构造（需要连接参数），注册表只做覆盖。
 */
export function seam<T>(name: SeamName, fallback: T): T {
  const override = getOverride<T>(name);
  return override ?? fallback;
}

/** 当前是否处于测试探针模式。 */
export function isProbeMode(): boolean {
  return process.env.NOVEL_TEST_PROBE === '1';
}
