/**
 * 四张状态机全覆盖测试（S1-DATA-02 验收①）。
 *
 * 口径：**每条合法转移 1 例**（遍历转移表，不是挑几条）+ **每类非法转移 1 例**
 * （未知状态 / 未知事件 / 非法转移 / 守卫不满足），避免「只测了 happy path」。
 */
import { describe, expect, it } from 'vitest';
import {
  CHAPTER_MACHINE,
  CHAPTER_STATES,
  MODEL_CONFIG_MACHINE,
  TASK_MACHINE,
  WORK_MACHINE,
  allowedEvents,
  assertTransition,
  canTransition,
  nextState,
  StateTransitionError,
  transition,
  transitionChapter,
  transitionTask,
  transitionWork,
} from './index';
import type { MachineDef } from './types';

const MACHINES: readonly MachineDef[] = [WORK_MACHINE, CHAPTER_MACHINE, TASK_MACHINE, MODEL_CONFIG_MACHINE];

/** 转移表的每一格（from/event/to）。 */
function allEdges(machine: MachineDef): { from: string; event: string; to: string }[] {
  const edges: { from: string; event: string; to: string }[] = [];
  for (const from of machine.states) {
    const row = machine.transitions[from] ?? {};
    for (const [event, to] of Object.entries(row)) {
      if (to !== undefined) edges.push({ from, event, to });
    }
  }
  return edges;
}

describe('状态机结构自检（转移表本身不能是半成品）', () => {
  it.each(MACHINES.map((m) => [m.name, m] as const))('%s：状态/事件/目标均自洽', (_name, machine) => {
    const m = machine as MachineDef;
    expect(m.states).toContain(m.initial);

    for (const from of m.states) {
      // 每个声明状态都要有转移表行（终态给空对象，不能缺行）
      expect(m.transitions[from]).toBeDefined();
      for (const [event, to] of Object.entries(m.transitions[from] ?? {})) {
        expect(m.events).toContain(event); // 表里的键必须是声明过的事件
        expect(m.states).toContain(to as string); // 目标必须是声明过的状态
      }
    }
  });

  it('四张机器都至少有一条合法转移', () => {
    for (const machine of MACHINES) expect(allEdges(machine).length).toBeGreaterThan(0);
  });
});

describe('每条合法转移都成立（遍历转移表）', () => {
  for (const machine of MACHINES) {
    const edges = allEdges(machine);
    it(`${machine.name}：${String(edges.length)} 条合法转移逐条通过`, () => {
      expect(edges.length).toBeGreaterThan(0);
      for (const edge of edges) {
        const outcome = transition(machine, edge.from, edge.event);
        expect(outcome.ok, `${edge.from} --${edge.event}--> ?`).toBe(true);
        if (outcome.ok) expect(outcome.to).toBe(edge.to);
        expect(canTransition(machine, edge.from, edge.event)).toBe(true);
        expect(nextState(machine, edge.from, edge.event)).toBe(edge.to);
      }
    });
  }
});

describe('每类非法转移各 1 例', () => {
  it('未知状态 → unknown_state', () => {
    // 故意传非法值：用宽类型绕开编译期校验，验证运行期兜底
    const outcome = transition(WORK_MACHINE as MachineDef, 'no_such_state', 'archive');
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.reason).toBe('unknown_state');
      expect(outcome.code).toBe('E_STATE_CONFLICT');
    }
  });

  it('未知事件 → unknown_event，并回带可执行事件', () => {
    const outcome = transition(CHAPTER_MACHINE as MachineDef, 'draft', 'teleport');
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.reason).toBe('unknown_event');
      expect(outcome.allowedEvents).toEqual(['submit_review', 'adopt', 'regenerate']);
    }
  });

  it('已知事件但当前状态不接受 → illegal_transition', () => {
    const outcome = transition(CHAPTER_MACHINE, 'planned', 'adopt');
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.reason).toBe('illegal_transition');
      expect(allowedEvents(CHAPTER_MACHINE, 'planned')).toEqual(['generate']);
    }
  });

  it('终态拒绝一切事件（tasks.completed / cancelled）', () => {
    for (const state of ['completed', 'cancelled'] as const) {
      for (const event of TASK_MACHINE.events) {
        const outcome = transition(TASK_MACHINE, state, event);
        expect(outcome.ok, `${state} --${event}--> 应被拒绝`).toBe(false);
      }
    }
  });

  it('已采纳 → 生成中 被禁止（必须先 rollback）', () => {
    expect(canTransition(CHAPTER_MACHINE, 'adopted', 'regenerate')).toBe(false);
    const outcome = transitionChapter('adopted', 'regenerate');
    expect(outcome.ok).toBe(false);
    // 转移表先拦（illegal_transition）；checkChapterGuard 里的同名判断是纵深防御
    if (!outcome.ok) expect(outcome.reason).toBe('illegal_transition');
    expect(allowedEvents(CHAPTER_MACHINE, 'adopted')).toEqual(['rollback']);
  });
});

describe('守卫（架构 §9.1「关键迁移与守卫」）', () => {
  it('草稿→规划中 需要档案已确认', () => {
    expect(transitionWork('draft', 'archive_confirmed').ok).toBe(false);
    expect(transitionWork('draft', 'archive_confirmed', { archiveConfirmed: false }).ok).toBe(false);
    const ok = transitionWork('draft', 'archive_confirmed', { archiveConfirmed: true });
    expect(ok.ok && ok.to).toBe('planning');
  });

  it('规划中→创作中 需要 L2 章纲已确认', () => {
    expect(transitionWork('planning', 'outline_confirmed').ok).toBe(false);
    const ok = transitionWork('planning', 'outline_confirmed', { l2Confirmed: true });
    expect(ok.ok && ok.to).toBe('writing');
  });

  it('任何→已归档 需要无活跃任务', () => {
    const denied = transitionWork('writing', 'archive', { activeTaskCount: 2 });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.message).toContain('2 个活跃任务');
    const ok = transitionWork('writing', 'archive', { activeTaskCount: 0 });
    expect(ok.ok && ok.to).toBe('archived');
  });

  it('生成中→草稿 必须有 version_id（否则是假绿）', () => {
    expect(transitionChapter('generating', 'generation_done').ok).toBe(false);
    const ok = transitionChapter('generating', 'generation_done', { versionId: 'v-1' });
    expect(ok.ok && ok.to).toBe('draft');
  });

  it('取消生成回到未生成（架构 §9.3 abort 语义）', () => {
    const ok = transitionChapter('generating', 'cancel');
    expect(ok.ok && ok.to).toBe('planned');
  });
});

describe('错误对象（HTTP 409 口径）', () => {
  it('assertTransition 抛 StateTransitionError，带 code/httpStatus/detail', () => {
    try {
      assertTransition(TASK_MACHINE, 'completed', 'retry');
      expect.unreachable('应当抛错');
    } catch (error) {
      expect(error).toBeInstanceOf(StateTransitionError);
      const e = error as StateTransitionError;
      expect(e.code).toBe('E_STATE_CONFLICT');
      expect(e.httpStatus).toBe(409);
      expect(e.detail.reason).toBe('illegal_transition');
    }
  });

  it('assertTransition 合法时返回目标状态', () => {
    expect(assertTransition(TASK_MACHINE, 'queued', 'start')).toBe('running');
    expect(assertTransition(WORK_MACHINE, 'archived', 'restore')).toBe('draft');
  });

  it('任务机：失败可重试、暂停可恢复（PRD §9.4）', () => {
    expect(transitionTask('failed', 'retry').ok).toBe(true);
    expect(transitionTask('running', 'pause').ok).toBe(true);
    expect(transitionTask('paused', 'resume').ok).toBe(true);
    expect(transitionTask('queued', 'resume').ok).toBe(false);
  });

  it('章节状态集合与 PRD §9.3 完全一致（无 revised/archived）', () => {
    expect([...CHAPTER_STATES]).toEqual(['planned', 'generating', 'draft', 'review', 'adopted', 'failed']);
  });
});
