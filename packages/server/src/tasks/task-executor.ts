/**
 * 单执行器：任务生命周期的唯一入口（启动 → 心跳 → 资源租约 → 执行 → 落定）。
 *
 * 收敛前的事实：authoring 有一份 `executeTask`（start/step/complete/fail + 裸 jobs Set），
 * 章节侧有一份 `track`（另一个裸 jobs Set + 自己的 start/complete），ai-engine 还有一份
 * 从未被生产使用的 TaskRunner。三份实现各自决定「谁写心跳、谁拿租约、失败怎么写」，
 * 于是出现「有的任务能取消、有的不能」「有的记账、有的不记」「并发抢显存没人管」。
 *
 * 本执行器只负责四件所有任务都该一致的事；业务差异用回调注入，不复制生命周期：
 * - `onFailure`：失败落库的口径（authoring 的 EX-12 四要素与章节侧的 generation 回滚不同）；
 * - `isDone`：完成前是否已被取消（取消不能被写成失败）；
 * - `needsLocalWriter`：由需求表决定，决定要不要排队拿本地模型租约。
 */
'use strict';

import type { Logger } from '../logger';
import type { ResourceLease, ResourceScheduler } from './resource-scheduler';
import type { TaskHeartbeatRegistry } from './heartbeat';

/** 需要本地主笔模型（= 争显存）的任务类型。解析只用嵌入，不进这张表。 */
export const LOCAL_WRITER_TASK_TYPES: ReadonlySet<string> = new Set([
  'chapter_write',
  'chapter_write_batch',
  'outline_candidates_generate',
  'outline_refine_generate',
  'outline_expand_generate',
  'outline_generate',
  // 查资料的两个模型步（派生/蒸馏）同样争本机显存；搜索步本身不占
  'outline_research',
  'archive_extract',
  // 抽样快速建档：每本书一次主笔模型调用，同样要排本地模型队
  'archive_quick_extract',
  'sequel_analyze',
  'fusion_plan_generate',
  'memory_refresh',
  'fullbook_audit',
  'consistency_check',
  'revise',
]);

export function needsLocalWriter(taskType: string): boolean {
  return LOCAL_WRITER_TASK_TYPES.has(taskType);
}

export interface ExecutorTaskPort {
  getById(id: string): Promise<{ readonly status: string; readonly type: string } | null>;
  start(id: string): Promise<unknown>;
  complete(id: string): Promise<unknown>;
  pause(id: string, input: { errorCode: string; errorMessageJson: Record<string, unknown> }): Promise<unknown>;
}

export interface TaskExecutorDeps {
  readonly tasks: ExecutorTaskPort;
  readonly heartbeat: TaskHeartbeatRegistry;
  readonly scheduler: ResourceScheduler;
  /** 主笔路由是否指向本机（本机才需要租约排队）。 */
  readonly isLocalWriterModel: () => Promise<boolean>;
  readonly logger: Logger;
}

export interface RunTaskInput {
  readonly taskId: string;
  readonly scene: string;
  /** 失败落库口径；不传时有默认的 EX-12 四要素。 */
  readonly onFailure?: (error: unknown) => Promise<void>;
  readonly run: () => Promise<void>;
}

export interface TaskExecutor {
  run(input: RunTaskInput): Promise<void>;
}

export function createTaskExecutor(deps: TaskExecutorDeps): TaskExecutor {
  return {
    async run(input) {
      const task = await deps.tasks.getById(input.taskId).catch(() => null);
      await deps.tasks.start(input.taskId);
      deps.heartbeat.register(input.taskId);

      let lease: ResourceLease | null = null;
      try {
        // 只有「本机主笔 + 该任务类型真的要调对话模型」才排队；
        // 云端模型没有本机资源争抢，排队只会白白拖慢。
        if (task !== null && needsLocalWriter(task.type) && (await deps.isLocalWriterModel())) {
          lease = await deps.scheduler.acquire('local_writer', {
            scene: input.scene,
            taskId: input.taskId,
          });
        }
        await input.run();
        const current = await deps.tasks.getById(input.taskId).catch(() => null);
        // 取消的任务不盖章完成：cancelled 不是 running 的后继，写成 failed 会骗作者
        if (current?.status !== 'cancelled') await deps.tasks.complete(input.taskId);
      } catch (error) {
        if (input.onFailure !== undefined) {
          await input.onFailure(error);
        } else {
          const code = errorCodeOf(error);
          const message = error instanceof Error ? error.message : String(error);
          await deps.tasks
            .pause(input.taskId, {
              errorCode: code,
              errorMessageJson: {
                failureReason: `${code}: ${message}`,
                actionsTaken: '当前单元未提交，前序数据保留',
                resumeFrom: '重新发起任务',
                attempt: 1,
                errorCode: code,
              },
            })
            .catch(() => undefined);
          deps.logger.error('任务失败', { taskId: input.taskId, scene: input.scene, err: message });
        }
      } finally {
        if (lease !== null) lease.release();
        deps.heartbeat.unregister(input.taskId);
      }
    },
  };
}

function errorCodeOf(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const candidate = (error as { code?: unknown }).code;
    if (typeof candidate === 'string' && candidate !== '') return candidate;
  }
  return 'E_TASK_FAILED';
}
