/**
 * P1-5：把 ai-engine 的 6 条硬编码任务提示词接到模板版本库。
 *
 * 注入点只在这里：`createApp` 拿到 DB pool 后装一次。runtimes、ops 脚本、
 * 单测都不装 → 自动回落到模块内常量，行为与迁移前逐字一致。
 *
 * 只认 global 作用域的当前版本：这 6 条是「任务提示词」，不是「作品文风」，
 * 按作品分叉会让同一本书的记忆官与主笔读到两套口径（记忆官的抽取口径必须全库一致）。
 */
'use strict';

import type { Pool as PgPool } from 'pg';
import { setTaskPromptResolver } from '@novel/ai-engine';
import { createPromptStore } from '@novel/storage';

import type { Logger } from '../logger';

/** 任务提示词的 key 白名单：只解析这 6 条，避免任意 key 都能触发一次全表查询。 */
export const TASK_PROMPT_KEYS: readonly string[] = [
  'T.memory_extract',
  'T.fullbook_audit',
  'T.archive_extract',
  'T.archive_quick_extract',
  'T.retrieval_plan',
  'T.llm_checker',
];

const KEY_SET = new Set(TASK_PROMPT_KEYS);
/** 列表缓存 30 秒：这 6 条在全库只有一行，但每章的记忆官/巡检/规划都要问一次。
 *  30 秒足够让「设置页保存 → 下一次生成生效」的直觉成立，又不至于每章一条全表查询。 */
const CACHE_TTL_MS = 30_000;

export function installTaskPromptResolver(pool: PgPool | null, logger?: Logger): void {
  if (pool === null) {
    setTaskPromptResolver(null);
    return;
  }
  const store = createPromptStore(pool);
  let cachedAt = 0;
  let cached: Awaited<ReturnType<typeof store.listTemplates>>['items'] = [];
  setTaskPromptResolver(
    async (key) => {
      if (!KEY_SET.has(key)) return null;
      if (Date.now() - cachedAt > CACHE_TTL_MS) {
        cached = (await store.listTemplates()).items;
        cachedAt = Date.now();
      }
      const template = cached.find((item) => item.key === key && item.scope === 'global');
      const version = template?.currentVersion ?? null;
      return version === null ? null : { content: version.content, versionId: version.id };
    },
    (key, error) => {
      // 解析失败按回落处理，不打断任务——提示词库读不到不该让整章生成失败。
      logger?.warn('任务提示词解析失败（回落内置常量）', {
        key,
        err: error instanceof Error ? error.message : String(error),
      });
    },
  );
}
