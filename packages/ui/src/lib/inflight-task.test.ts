/**
 * 「切页不丢进度」公共口径的单测：
 * ① 接回哪个任务：内存登记优先，批次 task_id 只在「还没产出候选且批次未被采用」时生效；
 * ② 任务态判定：`paused` 带错误码算失败并带出原因，不带的算还在跑；
 * ③ 长原因截断，别把整段模型报错灌进界面。
 */
import { describe, expect, it } from 'vitest';
import {
  attachableTaskId,
  clearSettled,
  forgetInflight,
  forgetInflightIfMatches,
  getInflight,
  inflightKey,
  markSettled,
  rememberInflight,
  settledTaskId,
  taskFailureText,
  taskOutcome,
  taskProgressLine,
} from './inflight-task';

const emptyBatch = { taskId: 't9', status: 'proposed', candidates: [] } as const;

describe('① 接回哪个任务', () => {
  it('内存登记优先于批次', () => {
    const key = inflightKey('outline-candidates', 'w1', 'L0');
    rememberInflight(key, 't-live', 1);
    expect(attachableTaskId(emptyBatch, getInflight(key))).toBe('t-live');
    forgetInflight(key);
    expect(getInflight(key)).toBeNull();
  });

  it('没有登记时用批次的 task_id；已有候选或已采用的批次不算在跑', () => {
    expect(attachableTaskId(emptyBatch, null)).toBe('t9');
    expect(attachableTaskId({ ...emptyBatch, candidates: [{ a: 1 }] }, null)).toBeNull();
    expect(attachableTaskId({ ...emptyBatch, status: 'selected' }, null)).toBeNull();
    expect(attachableTaskId({ ...emptyBatch, taskId: null }, null)).toBeNull();
    expect(attachableTaskId(null, null)).toBeNull();
  });

  it('已判过结束的任务不再点亮（批次仍挂着它的 task_id 也不会「生成中」）', () => {
    const key = inflightKey('outline-candidates', 'w2', 'L0');
    clearSettled(key);
    expect(attachableTaskId(emptyBatch, null, null)).toBe('t9');
    markSettled(key, 't9');
    expect(settledTaskId(key)).toBe('t9');
    expect(attachableTaskId(emptyBatch, null, settledTaskId(key))).toBeNull();
    // 只挡自己那一个：别的任务（重新生成后的新 id）照常接
    expect(attachableTaskId({ ...emptyBatch, taskId: 't10' }, null, settledTaskId(key))).toBe('t10');
    // 重新发起生成时清账
    clearSettled(key);
    expect(settledTaskId(key)).toBeNull();
    expect(attachableTaskId(emptyBatch, null, settledTaskId(key))).toBe('t9');
  });

  it('清理只清自己那一格：不同层级互不影响', () => {
    const l0 = inflightKey('outline-candidates', 'w1', 'L0');
    const l1 = inflightKey('outline-candidates', 'w1', 'L1');
    rememberInflight(l0, 't0', 1);
    rememberInflight(l1, 't1', 1);
    forgetInflightIfMatches(l0, 'other');
    expect(getInflight(l0)?.taskId).toBe('t0');
    forgetInflightIfMatches(l0, 't0');
    expect(getInflight(l0)).toBeNull();
    expect(getInflight(l1)?.taskId).toBe('t1');
    forgetInflight(l1);
  });
});

describe('② 任务态判定', () => {
  it('queued/running 与「作者暂停（无错误码）」都算还在跑', () => {
    expect(taskOutcome({ status: 'queued', errorCode: null, errorMessageJson: null })).toEqual({ kind: 'live' });
    expect(taskOutcome({ status: 'running', errorCode: null, errorMessageJson: null }).kind).toBe('live');
    expect(taskOutcome({ status: 'paused', errorCode: null, errorMessageJson: null }).kind).toBe('live');
  });

  it('completed 算成功；paused + 错误码算停住并带出原因', () => {
    expect(taskOutcome({ status: 'completed', errorCode: null, errorMessageJson: null }).kind).toBe('done');
    const stopped = taskOutcome({
      status: 'paused',
      errorCode: 'E_TASK_UNIT_FAILED',
      errorMessageJson: { failureReason: '候选生成全部失败：正文为空，但收到 6919 字思考内容' },
    });
    expect(stopped.kind).toBe('stopped');
    if (stopped.kind === 'stopped') expect(stopped.reason).toContain('6919');
  });

  it('没有 failureReason 时退回错误码，两者都没有时回报状态', () => {
    expect(taskFailureText({ status: 'failed', errorCode: 'E_MODEL_TIMEOUT', errorMessageJson: null })).toBe(
      'E_MODEL_TIMEOUT',
    );
    expect(taskFailureText({ status: 'cancelled', errorCode: null, errorMessageJson: null })).toBe('任务cancelled');
  });

  it('超长原因截到 240 字加省略号', () => {
    const long = 'x'.repeat(400);
    const text = taskFailureText({ status: 'failed', errorCode: null, errorMessageJson: { failureReason: long } });
    expect(text.length).toBe(241);
    expect(text.endsWith('…')).toBe(true);
  });
});

describe('③ 进度行', () => {
  it('有分母报分母，排队与生成用词不同', () => {
    expect(taskProgressLine({ status: 'running', doneUnits: 1, totalUnits: 3 })).toBe('生成中 · 1/3 步');
    expect(taskProgressLine({ status: 'queued', doneUnits: 0, totalUnits: 1 })).toBe('排队中 · 0/1 步');
  });
});
