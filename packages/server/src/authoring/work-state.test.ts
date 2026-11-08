/**
 * 作品状态机解析层（纯函数）。
 *
 * 这批用例钉的是「守卫到底拦不拦」——PRD §9.2 写了守卫，架构 §9.1 也写了，
 * 但接线之前生产代码里没人调用过状态机，所以守卫从来没生效过。
 * 现在把它当纯函数钉住：给定状态 + 事实 + 事件，答案唯一。
 */
import { describe, expect, it } from 'vitest';
import { describeWorkEvent, describeWorkState, resolveWorkTransition, type WorkStateFacts } from './work-state';

const NO_FACTS: WorkStateFacts = { archiveConfirmed: false, l2Confirmed: false, activeTaskCount: 0 };
const ARCHIVE_OK: WorkStateFacts = { ...NO_FACTS, archiveConfirmed: true };
const ALL_READY: WorkStateFacts = { archiveConfirmed: true, l2Confirmed: true, activeTaskCount: 0 };

describe('① 主脉：草稿 → 规划中 → 创作中 → 已完成', () => {
  it('每一步都要上一步的事实，缺事实就给出原因而不是放行', () => {
    expect(resolveWorkTransition('draft', 'archive_confirmed', NO_FACTS)).toMatchObject({
      ok: false,
      reason: '档案未确认（archives.status 必须为 confirmed）',
    });
    expect(resolveWorkTransition('draft', 'archive_confirmed', ARCHIVE_OK)).toMatchObject({
      ok: true,
      to: 'planning',
    });
    expect(resolveWorkTransition('planning', 'outline_confirmed', ARCHIVE_OK)).toMatchObject({
      ok: false,
      reason: 'L2 章纲未确认（outlines.level=L2 必须为 confirmed）',
    });
    expect(resolveWorkTransition('planning', 'outline_confirmed', ALL_READY)).toMatchObject({ ok: true, to: 'writing' });
    expect(resolveWorkTransition('writing', 'mark_completed', ALL_READY)).toMatchObject({ ok: true, to: 'completed' });
    expect(resolveWorkTransition('completed', 'reopen', ALL_READY)).toMatchObject({ ok: true, to: 'writing' });
  });

  it('草稿不能直接标记完成；确认章纲则允许直达创作中（FR-02 规则 9 允许跳过档案）', () => {
    const skipped = resolveWorkTransition('draft', 'mark_completed', ALL_READY);
    expect(skipped.ok).toBe(false);
    if (!skipped.ok) expect(skipped.reason).toContain('这一步只能做');
    expect(resolveWorkTransition('draft', 'outline_confirmed', ALL_READY)).toMatchObject({ ok: true, to: 'writing' });
    // 但守卫照样成立：没有已确认 L2 就是不能进创作中
    expect(resolveWorkTransition('draft', 'outline_confirmed', NO_FACTS)).toMatchObject({
      ok: false,
      reason: 'L2 章纲未确认（outlines.level=L2 必须为 confirmed）',
    });
  });
});

describe('② 归档守卫：有活跃任务就不许归档', () => {
  it('创作中且有 2 个活跃任务 → 拦，并把数量写进原因', () => {
    const blocked = resolveWorkTransition('writing', 'archive', { ...ALL_READY, activeTaskCount: 2 });
    expect(blocked).toMatchObject({ ok: false, reason: '存在 2 个活跃任务，不允许归档' });
  });

  it('没有活跃任务时五个状态都能归档；已归档只能恢复', () => {
    for (const status of ['draft', 'planning', 'writing', 'completed']) {
      expect(resolveWorkTransition(status, 'archive', ALL_READY)).toMatchObject({ ok: true, to: 'archived' });
    }
    expect(resolveWorkTransition('archived', 'restore', ALL_READY)).toMatchObject({ ok: true, to: 'draft' });
    expect(resolveWorkTransition('archived', 'archive', ALL_READY).ok).toBe(false);
  });
});

describe('③ 不可识别的状态值：不猜、直接说', () => {
  it('works.status 的 CHECK 里还留着历史值 paused，落到这里必须拒绝而不是当草稿', () => {
    const unknown = resolveWorkTransition('paused', 'mark_completed', ALL_READY);
    expect(unknown).toMatchObject({ ok: false, reason: '作品状态值无法识别（paused），请先修正或重设' });
  });
});

describe('④ 文案出口', () => {
  it('状态与事件都有中文名，界面直接拿原因串提示用户', () => {
    expect(describeWorkState('planning')).toBe('规划中');
    expect(describeWorkState('writing')).toBe('创作中');
    expect(describeWorkEvent('archive_confirmed')).toBe('确认档案');
    expect(describeWorkEvent('mark_completed')).toBe('标记完成');
    // 表外的值原样返回，便于排障时看得见真实脏值
    expect(describeWorkState('paused')).toBe('paused');
  });

  it('非法转移的原因里带上「当前位置 + 可做动作」，用户不用回文档查', () => {
    const rejected = resolveWorkTransition('completed', 'outline_confirmed', ALL_READY);
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.reason).toContain('已完成');
      expect(rejected.reason).toContain('重新打开');
    }
  });
});
