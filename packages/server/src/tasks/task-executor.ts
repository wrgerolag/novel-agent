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
 * - `runnerId`：领取任务时写执行体租约（S-01），对账据此判断「谁在跑、租约是否过期」。
 *
 * S-02：**不再在任务外层申请资源租约**。资源真正的持有期是单次模型调用，租约已下沉到
 * 网关层（`gateway/lease-hook`）。任务级租约会让一条档案抽取（数小时）把单章生成饿死。
 */
'use strict';

import type { Logger } from '../logger';
import type { ResourceScheduler } from './resource-scheduler';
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
  start(id: string, claim?: { readonly runnerId: string; readonly leaseMs?: number }): Promise<unknown>;
  /** 清执行体租约（可选：老端口实现不提供也能工作）。 */
  release?(id: string): Promise<void>;
  complete(id: string): Promise<unknown>;
  pause(id: string, input: { errorCode: string; errorMessageJson: Record<string, unknown> }): Promise<unknown>;
}

export interface TaskExecutorDeps {
  readonly tasks: ExecutorTaskPort;
  readonly heartbeat: TaskHeartbeatRegistry;
  /** @deprecated S-02 起任务层不再申请租约；保留字段仅为兼容既有测试装配。 */
  readonly scheduler?: ResourceScheduler;
  /** @deprecated 同上。 */
  readonly isLocalWriterModel?: () => Promise<boolean>;
  /** 进程标识，写入 tasks.runner_id；缺省用 pid。 */
  readonly runnerId?: string;
  /** 领取租约时长，默认 2 分钟（执行期由心跳续租）。 */
  readonly leaseMs?: number;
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
      await deps.tasks.getById(input.taskId).catch(() => null);
      // S-01：领取即写执行体租约（runner_id + lease_until），对账据此判定失联。
      await deps.tasks.start(input.taskId, {
        runnerId: deps.runnerId ?? `pid-${String(process.pid)}`,
        ...(deps.leaseMs === undefined ? {} : { leaseMs: deps.leaseMs }),
      });
      deps.heartbeat.register(input.taskId);

      try {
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
        // 任务落定后清租约：残留 runner_id 会让任务中心显示「有人在跑」的假象。
        await deps.tasks.release?.(input.taskId).catch(() => undefined);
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
