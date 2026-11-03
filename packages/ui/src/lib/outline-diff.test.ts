import { describe, expect, it } from 'vitest';
import type { OutlineCandidateView, OutlineDetailView } from '../api/client';
import { diffOutline } from './outline-diff';

function detail(level: 'L0' | 'L1' | 'L2', payload: Record<string, unknown>, chapters: OutlineDetailView['chapters'] = []): OutlineDetailView {
  return {
    id: 'o1',
    workId: 'w1',
    level,
    version: 1,
    status: 'draft',
    parentId: null,
    payload,
    confirmedAt: null,
    invalidatedReason: null,
    chapters,
  };
}

function candidate(payload: Record<string, unknown>, chapters: OutlineCandidateView['chapters'] = []): OutlineCandidateView {
  return { ordinal: 1, angle: '修改并细化', angleDirective: '', payload, chapters };
}

describe('大纲结构化 diff', () => {
  it('L0：只列出变化的字段，未变字段也保留', () => {
    const result = diffOutline(
      detail('L0', { genre: '悬疑', theme: '记忆', mainCharacters: ['林晚'] }),
      candidate({ genre: '悬疑', theme: '记忆与身份', mainCharacters: ['林晚', '周沉'] }),
    );
    expect(result.fields.find((field) => field.key === 'genre')?.changed).toBe(false);
    expect(result.fields.find((field) => field.key === 'theme')?.changed).toBe(true);
    expect(result.changedCount).toBe(2);
  });

  it('L1：按卷号识别新增/删除/修改', () => {
    const result = diffOutline(
      detail('L1', { volumes: [{ no: 1, title: '上卷', coreEvent: '旧' }] }),
      candidate({
        volumes: [
          { no: 1, title: '上卷', coreEvent: '新' },
          { no: 2, title: '下卷', coreEvent: '新增' },
        ],
      }),
    );
    expect(result.volumes.map((volume) => volume.status)).toEqual(['changed', 'added']);
    expect(result.changedCount).toBe(2);
  });

  it('L2：按章号识别新增/删除/修改，并列出改动字段', () => {
    const result = diffOutline(
      detail('L2', {}, [
        { id: 'c1', chapterNo: 1, title: '雨停', events: ['旧事件'], hook: '旧钩子' },
        { id: 'c2', chapterNo: 2, title: '旧章', events: [], hook: null },
      ]),
      candidate({}, [
        { chapterNo: 1, title: '雨停', events: ['新事件'], hook: '旧钩子' },
        { chapterNo: 3, title: '新章', events: [], hook: '新钩子' },
      ]),
    );
    expect(result.chapters.map((chapter) => chapter.status)).toEqual(['changed', 'removed', 'added']);
    expect(result.chapters[0]?.changedFields).toEqual(['事件']);
  });
});
