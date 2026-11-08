// @vitest-environment jsdom
/**
 * 向导草稿与「续写这本」种子的存取（B 项）。
 *
 * 钉住三条：草稿只在本次标签页里活、种子读一次就删、字段缺了不会被当成有效草稿
 * （坏数据比没有更危险：会把作者带进一个空的第 2 步）。
 */
import { beforeEach, describe, expect, it } from 'vitest';

import {
  clearWizardDraft,
  loadWizardDraft,
  putSequelSeed,
  putWizardMode,
  saveWizardDraft,
  takeSequelSeed,
  takeWizardMode,
  type WizardDraft,
} from './wizard-draft';

const draft: WizardDraft = {
  workId: 'w1',
  mode: 'sequel',
  source: { refId: 'r1', title: '御兽契约录', chapterCount: 640, wordCount: 1_223_846 },
  sequelTitleMode: 'originSuffix',
  title: '御兽契约录',
  genre: '',
  targetLength: '',
  message: '末世里普通人靠囤货和交易活下去',
  recommendEnabled: true,
};

beforeEach(() => {
  window.sessionStorage.clear();
  window.localStorage.clear();
});

describe('向导草稿', () => {
  it('存进去能原样读回（刷新后接着走）', () => {
    saveWizardDraft(draft);
    expect(loadWizardDraft()).toEqual(draft);
    clearWizardDraft();
    expect(loadWizardDraft()).toBeNull();
  });

  it('没有作品 id 的草稿不算数：不能把作者带进一个空的第 2 步', () => {
    window.sessionStorage.setItem('novel:wizard-draft', JSON.stringify({ ...draft, workId: '' }));
    expect(loadWizardDraft()).toBeNull();
    window.sessionStorage.setItem('novel:wizard-draft', '{坏 JSON');
    expect(loadWizardDraft()).toBeNull();
  });

  it('坏字段回落默认值，模式不认识就当从零', () => {
    window.sessionStorage.setItem(
      'novel:wizard-draft',
      JSON.stringify({ workId: 'w1', mode: '被篡改', sequelTitleMode: '乱写', title: 3 }),
    );
    expect(loadWizardDraft()).toMatchObject({
      workId: 'w1',
      mode: 'new',
      sequelTitleMode: 'origin',
      title: '',
      source: null,
    });
  });
});

describe('「续写这本」种子与模式意图', () => {
  it('种子读一次就删：同一份意图不会被用第二次', () => {
    putSequelSeed(draft.source as NonNullable<WizardDraft['source']>);
    expect(takeSequelSeed()?.title).toBe('御兽契约录');
    expect(takeSequelSeed()).toBeNull();
  });

  it('模式意图同样只消费一次，且只认三种模式', () => {
    putWizardMode('sequel');
    expect(takeWizardMode()).toBe('sequel');
    expect(takeWizardMode()).toBeNull();
    window.localStorage.setItem('novel:wizard-mode', '"被篡改"');
    expect(takeWizardMode()).toBeNull();
  });
});
