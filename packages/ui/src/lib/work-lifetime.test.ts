// @vitest-environment jsdom
/**
 * 死作品 id 的识别与上报（作品在界面之外被删掉后的自愈链路第一步）。
 */
'use strict';

import { beforeEach, describe, expect, it } from 'vitest';
import { isWorkBarred, isWorkMissingResponse, onWorkMissing, reportWorkMissing } from './work-lifetime';

describe('work-lifetime 死作品信号', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('只认服务端自述「作品 <id> 不存在」，别的 404 不算', () => {
    expect(isWorkMissingResponse(404, '作品 w1 不存在', 'w1')).toBe(true);
    // 挂载参考书的 404 说的是那本书，作品本身好好的
    expect(isWorkMissingResponse(404, '参考书 r9 不存在', 'w1')).toBe(false);
    expect(isWorkMissingResponse(409, '作品 w1 不存在', 'w1')).toBe(false);
    expect(isWorkMissingResponse(404, '作品 w2 不存在', 'w1')).toBe(false);
  });

  it('上报后拉黑该 id、清掉指向它的 lastWorkId，并通知订阅者', () => {
    localStorage.setItem('novel:lastWorkId', 'w-dead');
    localStorage.setItem('novel:other', 'keep');
    const seen: string[] = [];
    const off = onWorkMissing((id) => seen.push(id));

    reportWorkMissing('w-dead');
    off();
    reportWorkMissing('w-dead');

    expect(seen).toEqual(['w-dead']);
    expect(isWorkBarred('w-dead')).toBe(true);
    expect(localStorage.getItem('novel:lastWorkId')).toBeNull();
    expect(localStorage.getItem('novel:other')).toBe('keep');
  });

  it('lastWorkId 指向别的作品时不动它', () => {
    localStorage.setItem('novel:lastWorkId', 'w-live');
    reportWorkMissing('w-dead');
    expect(localStorage.getItem('novel:lastWorkId')).toBe('w-live');
  });
});
