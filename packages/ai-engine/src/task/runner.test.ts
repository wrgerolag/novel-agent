/**
 * S1-AI-08 Runner 单元测试（内存 Store + 故障 Redis 命令 → QueueStore 自动降级）。
 *
 * 这些用例证明 Runner 自己的语义（不依赖真库）：
 * 顺序完成、章边界暂停、恢复不重做、3 连败暂停 + 四要素、租约竞争、Redis 降级。
 */
import { describe, expect, it } from 'vitest';
import { createRedisQueue, type QueueCommands } from '@novel/storage';
import { createTaskRunner } from './runner';
import type {
  RunnerStep,
  RunnerTask,
  TaskRunnerStore,
} from './types';

interface FakeStepState {
  status: string;
  attempt: number;
  resultVersionId: string | null;
}

interface FakeTaskState extends RunnerTask {
  status: string;
  doneUnits: number;
  currentUnit: string | null;
  pauseRequested: boolean;
  errorMessageJson: Record<string, unknown> | null;
  steps: Map<string, FakeStepState>;
}

class FakeStore implements TaskRunnerStore {
  readonly tasks = new Map<string, FakeTaskState>();
  readonly versions: string[] = [];
  failAttempts = 0;
  succeedOnAttempt = 0;
  throwAlways = false;
  onUnit: ((task: FakeTaskState, unitKey: string) => Promise<void> | void) | null = null;

  addTask(id: string, units: readonly string[]): void {
    const steps = new Map<string, FakeStepState>();
    for (const unitKey of units) {
      steps.set(unitKey, { status: 'pending', attempt: 0, resultVersionId: null });
    }
    this.tasks.set(id, {
      id,
      workId: 'work-1',
      type: 'chapter_batch',
      status: 'queued',
      doneUnits: 0,
      totalUnits: units.length,
      currentUnit: null,
      pauseRequested: false,
      payload: null,
      errorMessageJson: null,
      steps,
    });
  }

  async getTask(id: string): Promise<RunnerTask | null> {
    return this.tasks.get(id) ?? null;
  }

  async listRunnable(): Promise<readonly RunnerTask[]> {
    return [...this.tasks.values()].filter((task) => task.status === 'queued' || task.status === 'running');
  }

  async start(id: string): Promise<RunnerTask> {
    const task = this.require(id);
    if (task.status === 'queued') task.status = 'running';
    task.pauseRequested = false;
    return task;
  }

  async heartbeat(): Promise<void> {}

  async pause(
    id: string,
    input: { errorCode: string; errorMessageJson: Record<string, unknown> },
  ): Promise<RunnerTask> {
    const task = this.require(id);
    task.status = 'paused';
    task.pauseRequested = false;
    task.errorMessageJson = input.errorMessageJson;
    return task;
  }

  async requestPause(id: string): Promise<RunnerTask> {
    const task = this.require(id);
    if (task.status === 'queued') task.status = 'paused';
    else if (task.status === 'running') task.pauseRequested = true;
    return task;
  }

  async resume(id: string): Promise<RunnerTask> {
    const task = this.require(id);
    task.status = 'running';
    task.pauseRequested = false;
    task.errorMessageJson = null;
    for (const step of task.steps.values()) {
      if (step.status === 'failed') {
        step.status = 'pending';
        step.attempt = 0;
      }
    }
    return task;
  }

  async complete(id: string): Promise<RunnerTask> {
    const task = this.require(id);
    if (task.status === 'running') task.status = 'completed';
    task.pauseRequested = false;
    return task;
  }

  async listSteps(id: string): Promise<readonly RunnerStep[]> {
    const task = this.require(id);
    return [...task.steps.entries()].map(([unitKey, step]) => ({ unitKey, ...step }));
  }

  async startStep(id: string, unitKey: string): Promise<RunnerStep> {
    const step = this.requireStep(id, unitKey);
    step.attempt += 1;
    step.status = 'running';
    return { unitKey, ...step };
  }

  async failStep(
    id: string,
    unitKey: string,
    _checkpoint: Record<string, unknown>,
  ): Promise<RunnerStep> {
    const step = this.requireStep(id, unitKey);
    step.status = 'failed';
    return { unitKey, ...step };
  }

  async getStep(id: string, unitKey: string): Promise<RunnerStep | null> {
    const task = this.tasks.get(id);
    const step = task?.steps.get(unitKey);
    return step === undefined ? null : { unitKey, ...step };
  }

  /** 模拟章边界事务：step done + 任务游标 + 版本。 */
  commit(id: string, unitKey: string): void {
    const task = this.require(id);
    const step = this.requireStep(id, unitKey);
    if (step.status !== 'running') throw new Error(`step ${unitKey} 不在 running`);
    step.status = 'done';
    step.resultVersionId = `v-${unitKey}-${String(this.versions.length + 1)}`;
    this.versions.push(step.resultVersionId);
    task.doneUnits += 1;
    task.currentUnit = unitKey;
  }

  private require(id: string): FakeTaskState {
    const task = this.tasks.get(id);
    if (task === undefined) throw new Error(`任务不存在：${id}`);
    return task;
  }

  private requireStep(id: string, unitKey: string): FakeStepState {
    const step = this.require(id).steps.get(unitKey);
    if (step === undefined) throw new Error(`检查点不存在：${unitKey}`);
    return step;
  }
}

/** 所有命令都失败 → QueueStore 立刻降级到内存实现。 */
function degradedCommands(): QueueCommands {
  const fail = (): Promise<never> => Promise.reject(new Error('redis down'));
  return {
    lpush: fail,
    brpop: fail,
    llen: fail,
    set: fail,
    pexpire: fail,
    get: fail,
    del: fail,
    publish: fail,
    flushdb: fail,
    keys: fail,
  };
}

function makeRunner(store: FakeStore) {
  const queue = createRedisQueue({
    url: 'redis://127.0.0.1:6380/15',
    client: degradedCommands(),
    commandTimeoutMs: 50,
    failureCooldownMs: 60_000,
  });
  const runner = createTaskRunner({
    store,
    queue,
    heartbeatIntervalMs: 60_000,
    retryLimit: 3,
    retryBackoffMs: 0,
    pollTimeoutSec: 0,
    runUnit: async ({ task, step }) => {
      if (store.onUnit !== null) await store.onUnit(store.tasks.get(task.id) as FakeTaskState, step.unitKey);
      if (store.throwAlways) {
        store.failAttempts += 1;
        throw new Error('FakeProvider: 单元生成失败');
      }
      if (store.succeedOnAttempt > 0) {
        store.failAttempts += 1;
        if (store.failAttempts < store.succeedOnAttempt) throw new Error('FakeProvider: 临时失败');
      }
      store.commit(task.id, step.unitKey);
    },
  });
  return { runner, queue };
}

describe('TaskRunner（S1-AI-08）', () => {
  it('顺序完成全部单元，任务 completed', async () => {
    const store = new FakeStore();
    store.addTask('task-1', ['ch-1', 'ch-2', 'ch-3']);
    const { runner, queue } = makeRunner(store);
    const result = await runner.runOnce();
    expect(result).toMatchObject({ status: 'completed', taskId: 'task-1', doneUnits: 3 });
    expect(store.tasks.get('task-1')?.status).toBe('completed');
    expect(store.versions).toHaveLength(3);
    expect(queue.backend()).toBe('memory');
    await queue.close();
  });

  it('章边界暂停：当前章提交后停止，下一章不再发起', async () => {
    const store = new FakeStore();
    store.addTask('task-pause', ['ch-1', 'ch-2', 'ch-3']);
    store.onUnit = (_task, unitKey) => {
      if (unitKey === 'ch-1') {
        // 模拟用户在第一章生成期间点暂停：标记在章边界事务完成后消费
        // 立即置暂停标记（FakeStore 在第一个 await 之前就写入 status）
        void store.requestPause('task-pause');
      }
    };
    const { runner, queue } = makeRunner(store);
    const result = await runner.runOnce();
    expect(result).toMatchObject({ status: 'paused', taskId: 'task-pause', doneUnits: 1 });
    expect(store.tasks.get('task-pause')?.status).toBe('paused');
    expect(store.versions).toHaveLength(1);
    await queue.close();
  });

  it('恢复从下一个 pending 继续，不重做已完成章、不重复版本', async () => {
    const store = new FakeStore();
    store.addTask('task-resume', ['ch-1', 'ch-2', 'ch-3']);
    store.onUnit = (_task, unitKey) => {
      if (unitKey === 'ch-1') void store.requestPause('task-resume');
    };
    const { runner, queue } = makeRunner(store);
    expect((await runner.runOnce()).status).toBe('paused');
    expect(store.versions).toHaveLength(1);

    await runner.resumeTask('task-resume');
    const resumed = await runner.runOnce();
    expect(resumed).toMatchObject({ status: 'completed', doneUnits: 3 });
    expect(store.versions).toHaveLength(3);
    expect(new Set(store.versions).size).toBe(3);
    await queue.close();
  });

  it('单章失败 3 次 → paused，error_message_json 含四要素，前序章保留', async () => {
    const store = new FakeStore();
    store.addTask('task-fail', ['ch-1', 'ch-2']);
    store.throwAlways = true;
    const { runner, queue } = makeRunner(store);
    const result = await runner.runOnce();
    expect(result).toMatchObject({ status: 'paused', taskId: 'task-fail', doneUnits: 0 });
    const task = store.tasks.get('task-fail');
    expect(task?.status).toBe('paused');
    expect(task?.errorMessageJson).toMatchObject({
      inputSummary: expect.any(String),
      actionsTaken: expect.any(String),
      failureReason: expect.any(String),
      resumeFrom: 'ch-1',
    });
    const step = await store.getStep('task-fail', 'ch-1');
    expect(step?.attempt).toBe(3);
    expect(step?.status).toBe('failed');
    expect(store.versions).toHaveLength(0);
    await queue.close();
  });

  it('失败两次后第三次成功（attempt=3）', async () => {
    const store = new FakeStore();
    store.addTask('task-retry', ['ch-1']);
    store.succeedOnAttempt = 3;
    const { runner, queue } = makeRunner(store);
    const result = await runner.runOnce();
    expect(result).toMatchObject({ status: 'completed', doneUnits: 1 });
    const step = await store.getStep('task-retry', 'ch-1');
    expect(step?.attempt).toBe(3);
    expect(step?.status).toBe('done');
    await queue.close();
  });

  it('租约被占用时跳过（恰好一个执行者赢）', async () => {
    const store = new FakeStore();
    store.addTask('task-lease', ['ch-1']);
    const { runner, queue } = makeRunner(store);
    const lease = await queue.acquireLease('task-lease');
    expect(lease.acquired).toBe(true);
    const skipped = await runner.runOnce();
    expect(skipped).toMatchObject({ status: 'skipped', reason: 'lease' });
    expect(store.versions).toHaveLength(0);
    await queue.releaseLease('task-lease');
    const completed = await runner.runOnce();
    expect(completed).toMatchObject({ status: 'completed', doneUnits: 1 });
    await queue.close();
  });

  it('没有可运行任务 → idle', async () => {
    const store = new FakeStore();
    const { runner, queue } = makeRunner(store);
    expect(await runner.runOnce()).toEqual({ status: 'idle' });
    await queue.close();
  });
});
