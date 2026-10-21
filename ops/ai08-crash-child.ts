/**
 * AI-08 崩溃注入子进程（由 ops/ai08-crash.ts 启动）。
 *
 * 只连 5433 的 novel_agent_test_ai08 与 6380 Redis；绝不碰 5432/6379。
 * 环境变量：
 * - AI08_DATABASE_URL：测试库 URL（必填）
 * - AI08_TASK_ID：要执行的任务
 * - AI08_UNIT_SLEEP_MS：每章模拟生成耗时（父进程会在中途 SIGKILL）
 * - AI08_RESUME=1：先把 paused/failed 任务恢复再跑
 */
'use strict';

import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createPgPool,
  createRedisQueue,
  createRepositories,
  type RepositorySet,
} from '../packages/storage/src/index';
import { assertSafeTestDatabaseUrl } from '../packages/storage/src/testing/test-env-guard';
import { createTaskRunner } from '../packages/ai-engine/src/task/runner';
import { createTaskRunnerStore } from '../packages/ai-engine/src/task/store';
import type { RunUnitContext } from '../packages/ai-engine/src/task/types';

const url = process.env.AI08_DATABASE_URL ?? '';
assertSafeTestDatabaseUrl(url);
const taskId = process.env.AI08_TASK_ID ?? '';
if (taskId === '') throw new Error('AI08_TASK_ID 未设置');
const unitSleepMs = Number.parseInt(process.env.AI08_UNIT_SLEEP_MS ?? '1500', 10);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface PayloadUnit {
  readonly unitKey: string;
  readonly chapterId: string;
}

function unitsOf(task: { payload: Record<string, unknown> | null }): readonly PayloadUnit[] {
  const units = (task.payload as { units?: unknown } | null)?.units;
  if (!Array.isArray(units)) throw new Error('任务 payload.units 缺失');
  return units as PayloadUnit[];
}

async function main(): Promise<void> {
  const pool = createPgPool(url, 4);
  const dataDir = join(tmpdir(), 'ai08-child');
  mkdirSync(dataDir, { recursive: true });
  const repos: RepositorySet = createRepositories(pool, { dataDir });
  const queue = createRedisQueue({
    url: 'redis://127.0.0.1:6380/15',
    keyPrefix: 'ai08',
    runnerId: `ai08-child-${String(process.pid)}`,
    leaseTtlMs: 30_000,
  });

  const runUnit = async ({ task, step }: RunUnitContext): Promise<void> => {
    const unit = unitsOf(task).find((item) => item.unitKey === step.unitKey);
    if (unit === undefined) throw new Error(`payload 缺少单元 ${step.unitKey}`);
    const existing = await repos.chapters.listVersions(unit.chapterId);
    if (existing.length > 0) throw new Error(`章节 ${unit.chapterId} 已有版本但检查点未 done`);

    await sleep(unitSleepMs); // 父进程在这个窗口内 SIGKILL

    const chapter = await repos.chapters.getById(unit.chapterId);
    if (chapter === null) throw new Error(`章节不存在 ${unit.chapterId}`);
    const generation = await repos.generations.create({
      workId: task.workId,
      chapterId: unit.chapterId,
      kind: 'chapter',
      role: 'writer',
      taskId: task.id,
    });
    try {
      await repos.uow.run((tx) =>
        repos.chapters.commitChapter(tx, {
          workId: task.workId,
          chapterId: unit.chapterId,
          expectedChapterRowVersion: chapter.rowVersion,
          body: `第${String(chapter.chapterNo)}章正文。${'风从门缝里挤进来。'.repeat(12)}`,
          origin: 'ai',
          generationId: generation.id,
          taskId: task.id,
          unitKey: step.unitKey,
          usage: { tokensIn: 100, tokensOut: 200, costMicro: 0n },
        }),
      );
      await repos.generations.finish(generation.id, 'completed');
    } catch (error) {
      await repos.generations.finish(generation.id, 'failed').catch(() => undefined);
      throw error;
    }
  };

  const runner = createTaskRunner({
    store: createTaskRunnerStore(repos),
    queue,
    heartbeatIntervalMs: 500,
    retryLimit: 3,
    retryBackoffMs: 50,
    pollTimeoutSec: 0,
    runUnit,
  });

  if (process.env.AI08_RESUME === '1') {
    const current = await repos.tasks.getById(taskId);
    if (current?.status === 'paused' || current?.status === 'failed') {
      await runner.resumeTask(taskId);
    }
  }

  process.stdout.write('AI08_CHILD_READY\n');
  const result = await runner.runTask(taskId);
  process.stdout.write(`AI08_CHILD_DONE ${JSON.stringify(result)}\n`);
  await queue.close();
  await pool.end();
}

void main().catch((error: unknown) => {
  process.stderr.write(`AI08_CHILD_ERROR ${(error as Error).message}\n`);
  process.exitCode = 1;
});
