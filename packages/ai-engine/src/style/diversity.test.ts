import { describe, expect, it } from 'vitest';

import {
  candidateSimilarity,
  classifyHook,
  classifyOpening,
  computeNarrativeDiversity,
  topImagery,
} from './diversity';

const SCENE = '雨落在瓦上，院子里的水缸满了，檐下的灯被风吹得晃了晃。他往屋里看了一眼，没有说话。';
const DIALOGUE = '“你回来了。”她站在门口，手里还拿着那把伞。他没有应声，只把湿透的外套挂在钉子上。';
const PSYCHOLOGY = '他觉得自己大概是想错了，心里那点笃定一寸一寸塌下去，连呼吸都放轻了。';

describe('D7 开场与钩子分类', () => {
  it('对话 / 环境 / 心理 三种开场能分开', () => {
    expect(classifyOpening(DIALOGUE)).toBe('dialogue');
    expect(classifyOpening(SCENE)).toBe('scene');
    expect(classifyOpening(PSYCHOLOGY)).toBe('psychology');
    expect(classifyOpening('他推门进去，把伞靠在墙边。')).toBe('action');
  });

  it('钩子按关键词归类', () => {
    expect(classifyHook('门外到底是谁？')).toBe('question');
    expect(classifyHook('忽然，楼上传来一声响')).toBe('change');
    expect(classifyHook('他决定天亮就动身')).toBe('decision');
    expect(classifyHook('屋里安静了很久')).toBe('aftertaste');
    expect(classifyHook('')).toBe('other');
  });
});

describe('D7 叙事多样性', () => {
  it('连续五章同型开场能被识别出来', () => {
    const chapters = Array.from({ length: 6 }, (_, index) => ({
      chapterNo: index + 1,
      body: `${SCENE}${SCENE}`,
      hook: '门外到底是谁？',
    }));
    const diversity = computeNarrativeDiversity(chapters);
    expect(diversity.openingEntropy).toBe(0);
    expect(diversity.hookEntropy).toBe(0);
    expect(diversity.warnings.some((warning) => warning.includes('开场偏单一'))).toBe(true);
  });

  it('开场与钩子都换着来时不报警', () => {
    const chapters = [
      { chapterNo: 1, body: DIALOGUE, hook: '门外到底是谁？' },
      { chapterNo: 2, body: SCENE, hook: '忽然，楼上传来一声响' },
      { chapterNo: 3, body: PSYCHOLOGY, hook: '他决定天亮就动身' },
      { chapterNo: 4, body: '他推门进去，把伞靠在墙边。', hook: '屋里安静了很久' },
    ];
    const diversity = computeNarrativeDiversity(chapters);
    expect(diversity.openingEntropy).toBeGreaterThan(0.8);
    expect(diversity.warnings).toHaveLength(0);
  });

  it('意象重合度按相邻章算', () => {
    const same = Array.from({ length: 3 }, (_, index) => ({
      chapterNo: index + 1,
      body: '灯笼在风里晃。灯笼的影子落在墙上。灯笼灭了。',
    }));
    const overlap = computeNarrativeDiversity(same).imageryOverlap;
    expect(overlap).toBeGreaterThan(0.5);
    expect(topImagery(same[0]?.body ?? '')).toContain('灯笼');
  });

  it('少于两章不给意象重合度，不报错', () => {
    const diversity = computeNarrativeDiversity([{ chapterNo: 1, body: SCENE }]);
    expect(diversity.imageryOverlap).toBe(0);
    expect(diversity.chapters).toBe(1);
  });
});

describe('D7 候选相似度', () => {
  it('三案雷同时 max 接近 1，换过角度时明显下降', () => {
    const same = candidateSimilarity([
      { label: 'A', characters: ['林昭', '老周'], places: ['码头'], events: ['遇袭', '反击'] },
      { label: 'B', characters: ['林昭', '老周'], places: ['码头'], events: ['遇袭', '反击'] },
      { label: 'C', characters: ['林昭', '老周'], places: ['码头'], events: ['遇袭', '反击'] },
    ]);
    expect(same.max).toBe(1);

    const varied = candidateSimilarity([
      { label: 'A', characters: ['林昭', '老周'], places: ['码头'], events: ['遇袭', '反击'] },
      { label: 'B', characters: ['沈鸦', '阿禾'], places: ['书院'], events: ['谈判', '失约'] },
      { label: 'C', characters: ['林昭', '阿禾'], places: ['山道'], events: ['追捕', '断桥'] },
    ]);
    expect(varied.max).toBeLessThan(0.2);
  });

  it('少于两案时给 0 而不是 NaN', () => {
    expect(candidateSimilarity([{ label: 'A', characters: [], places: [], events: [] }]).max).toBe(0);
  });
});
