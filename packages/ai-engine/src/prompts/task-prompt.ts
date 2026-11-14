/**
 * 任务提示词解析（P1-5）——把 ai-engine 里 6 条硬编码 system 提示词接入模板版本库。
 *
 * 为什么用注入而不是直接读库：ai-engine 不依赖 storage/prompt 仓储（分层约束），
 * 而模板库是 server 侧的能力。于是这里只留一个钩子：
 *   server 启动时 `setTaskPromptResolver(...)` 注入「按 key 取当前版本」；
 *   未注入（单测 / ops 脚本 / 库不可用）时一律回落到模块内的常量。
 *
 * 回落是**行为不变**的保证：迁移前用的就是这些常量，迁移后库缺失也还是它们。
 */
'use strict';

export interface TaskPromptVersion {
  readonly content: string;
  readonly versionId: string;
}

export type TaskPromptResolver = (key: string) => Promise<TaskPromptVersion | null>;

let resolver: TaskPromptResolver | null = null;
/** 解析失败只记一次（避免每个任务刷一行日志），由 server 侧决定是否记录。 */
let onResolveError: ((key: string, error: unknown) => void) | null = null;

export function setTaskPromptResolver(
  next: TaskPromptResolver | null,
  onError?: (key: string, error: unknown) => void,
): void {
  resolver = next;
  onResolveError = onError ?? null;
}

export interface ResolvedTaskPrompt {
  readonly content: string;
  /** 库里的版本 id；回落时为 null（便于「这次用的是哪一版」留痕）。 */
  readonly versionId: string | null;
}

/** 按 key 取当前版本；没有注入 resolver / 库里没有该 key / 解析异常 → 回落常量。 */
export async function resolveTaskPrompt(key: string, fallback: string): Promise<ResolvedTaskPrompt> {
  if (resolver === null) return { content: fallback, versionId: null };
  try {
    const resolved = await resolver(key);
    if (resolved === null || resolved.content.trim() === '') {
      return { content: fallback, versionId: null };
    }
    return resolved;
  } catch (error) {
    onResolveError?.(key, error);
    return { content: fallback, versionId: null };
  }
}

/** 测试用：读取当前是否已注入（避免用例之间互相污染）。 */
export function hasTaskPromptResolver(): boolean {
  return resolver !== null;
}
