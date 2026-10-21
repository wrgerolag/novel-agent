/**
 * TaskRunnerStore 的 PG 适配（S1-AI-08）。
 *
 * 只做「仓储接口 → 窄快照」的映射；所有事务与 SQL 仍在 storage 层。
 */
'use strict';

import type { RepositorySet, TaskRecord, TaskStepRecord } from '@novel/storage';
import type { RunnerStep, RunnerTask, TaskRunnerStore } from './types';

function toTask(task: TaskRecord): RunnerTask {
  return {
    id: task.id,
    workId: task.workId,
    type: task.type,
    status: task.status,
    doneUnits: task.doneUnits,
    totalUnits: task.totalUnits,
    currentUnit: task.currentUnit,
    pauseRequested: task.pauseRequested,
    payload: task.payload,
    errorMessageJson: task.errorMessageJson,
  };
}

function toStep(step: TaskStepRecord): RunnerStep {
  return {
    unitKey: step.unitKey,
    status: step.status,
    attempt: step.attempt,
    resultVersionId: step.resultVersionId,
  };
}

export function createTaskRunnerStore(repos: RepositorySet): TaskRunnerStore {
  return {
    async getTask(taskId) {
      const task = await repos.tasks.getById(taskId);
      return task === null ? null : toTask(task);
    },

    async listRunnable() {
      return (await repos.tasks.listByStatus(['queued', 'running'])).map(toTask);
    },

    async start(taskId) {
      return toTask(await repos.tasks.start(taskId));
    },

    async heartbeat(taskId) {
      await repos.tasks.heartbeat(taskId);
    },

    async pause(taskId, input) {
      return toTask(await repos.tasks.pause(taskId, input));
    },

    async requestPause(taskId) {
      return toTask(await repos.tasks.requestPause(taskId));
    },

    async resume(taskId) {
      return toTask(await repos.tasks.resume(taskId));
    },

    async complete(taskId) {
      return toTask(await repos.tasks.complete(taskId));
    },

    async listSteps(taskId) {
      return (await repos.tasks.listSteps(taskId)).map(toStep);
    },

    async startStep(taskId, unitKey) {
      return toStep(await repos.tasks.startStep(taskId, unitKey));
    },

    async failStep(taskId, unitKey, checkpoint) {
      return toStep(await repos.tasks.failStep(taskId, unitKey, checkpoint));
    },

    async getStep(taskId, unitKey) {
      const step = await repos.tasks.getStep(taskId, unitKey);
      return step === null ? null : toStep(step);
    },
  };
}
