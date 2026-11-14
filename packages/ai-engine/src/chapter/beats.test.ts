/**
 * C1 拍点规划的单测。全程用桩网关，不发真请求。
 */
'use strict';

import { describe, expect, it } from 'vitest';

import type { ChatGateway } from '../gateway/types';
import {
  BEAT_MAX_COUNT,
  BEAT_MIN_COUNT,
  parseBeatsOutput,
  planChapterBeats,
  renderBeatBlock,
  type ChapterBeat,
} from './beats';

const TEMPLATE = [
  '任务：为第 {{chapterNo}} 章规划拍点（beat），不写正文。',
  '本章章纲：核心事件 {{coreEvent}}；信息增量 {{infoGain}}；章末收束 {{hook}}。',
  '出场人物：{{characters}}',
  '上一章结尾：{{previousHook}}',
].join('\n');

const beatJson = (overrides: Partial<Record<keyof ChapterBeat, string>> = {}): string =>
  JSON.stringify({
    scene: '档案馆 · 午夜',
    goal: '找到被撕掉的那页借阅记录',
    obstacle: '管理员在值班， refusing',
    turn: '她拿到了记录，但被管理员记下了名字',
    gain: '借阅记录的签名不是林晚',
    ...overrides,
  });

const validOutput = (count = 3): string =>
  JSON.stringify(Array.from({ length: count }, () => JSON.parse(beatJson())));

function gatewayOf(text: string, onCall?: (prompt: string) => void): ChatGateway {
  return {
    provider: 'fake',
    model: 'fake-1',
    async streamChat(request) {
      const user = request.messages.find((message) => message.role === 'user');
      onCall?.(user?.content ?? '');
      return {
        text,
        usage: { tokensIn: 120, tokensOut: 340 },
        finishReason: 'stop',
        model: 'fake-1',
        ttftMs: null,
        durationMs: 5,
      };
    },
  };
}

describe('parseBeatsOutput（C1 解析从严）', () => {
  it('合法 JSON 数组 + 五字段齐全 → 通过', () => {
    const beats = parseBeatsOutput(validOutput(4));
    expect(beats).not.toBeNull();
    expect(beats).toHaveLength(4);
    expect(beats?.[0]?.scene).toBe('档案馆 · 午夜');
  });

  it('容忍 markdown 围栏与前后杂讯', () => {
    const beats = parseBeatsOutput(`好的，以下是拍点：\n\`\`\`json\n${validOutput(3)}\n\`\`\`\n以上。`);
    expect(beats).not.toBeNull();
    expect(beats).toHaveLength(3);
  });

  it('拍点数不达标 → null', () => {
    expect(parseBeatsOutput(validOutput(BEAT_MIN_COUNT - 1))).toBeNull();
  });

  it(`拍点数超过上限（${String(BEAT_MAX_COUNT)}）→ null`, () => {
    expect(parseBeatsOutput(validOutput(BEAT_MAX_COUNT + 1))).toBeNull();
  });

  it('缺字段 → 整批作废（半截拍点比没有拍点更糟）', () => {
    const broken = JSON.stringify([
      JSON.parse(beatJson()),
      { scene: ' x', goal: ' y', obstacle: ' z', turn: ' w' },
      JSON.parse(beatJson()),
    ]);
    expect(parseBeatsOutput(broken)).toBeNull();
  });

  it('同一拍 turn === goal（这一拍什么都没改变）→ null', () => {
    const same = JSON.stringify([
      JSON.parse(beatJson()),
      JSON.parse(beatJson({ goal: '找到那页记录', turn: '找到那页记录' })),
      JSON.parse(beatJson()),
    ]);
    expect(parseBeatsOutput(same)).toBeNull();
  });

  it('非 JSON → null', () => {
    expect(parseBeatsOutput('我觉得应该先写对话再写动作。')).toBeNull();
  });
});

describe('renderBeatBlock（C1 注入块）', () => {
  it('逐拍渲染且带「不达标重写」指令', () => {
    const beats = parseBeatsOutput(validOutput(3)) ?? [];
    const block = renderBeatBlock(beats);
    expect(block).toContain('【本章拍点（精修档）】');
    expect(block).toContain('顺序不可调换');
    expect(block).toContain('场景：档案馆 · 午夜');
    expect(block).toContain('3. ');
  });

  it('空数组 → 空串（不注入空标题）', () => {
    expect(renderBeatBlock([])).toBe('');
  });
});

describe('planChapterBeats（C1 规划调用）', () => {
  it('成功路径：模板变量全部填充，返回拍点与用量', async () => {
    let prompt = '';
    const outcome = await planChapterBeats(gatewayOf(validOutput(4), (text) => (prompt = text)), {
      chapterNo: 12,
      coreEvent: '林晚潜入档案馆找借阅记录',
      infoGain: '记录签名不是林晚',
      hook: '管理员按住了她的手腕',
      characters: ['林晚', '周沉'],
      previousHook: '她关上门，把钥匙留在锁孔里。',
      template: TEMPLATE,
    });
    expect(outcome).not.toBeNull();
    expect(outcome?.beats).toHaveLength(4);
    expect(outcome?.tokensOut).toBe(340);
    expect(outcome?.durationMs).toBeGreaterThanOrEqual(0);
    expect(prompt).toContain('第 12 章');
    expect(prompt).toContain('林晚潜入档案馆找借阅记录');
    expect(prompt).toContain('记录签名不是林晚');
    expect(prompt).toContain('管理员按住了她的手腕');
    expect(prompt).toContain('林晚、周沉');
    expect(prompt).toContain('把钥匙留在锁孔里。');
  });

  it('模型输出解析不出 → null（降级直出，不抛错）', async () => {
    const outcome = await planChapterBeats(gatewayOf('对不起，我不太确定怎么规划。'), {
      chapterNo: 1,
      coreEvent: 'x',
      infoGain: null,
      hook: null,
      characters: [],
      previousHook: null,
      template: TEMPLATE,
    });
    expect(outcome).toBeNull();
  });

  it('网关抛错 → null（失败降级是硬约束）', async () => {
    const broken: ChatGateway = {
      provider: 'fake',
      model: 'fake-1',
      async streamChat() {
        throw new Error('E_UPSTREAM');
      },
    };
    const outcome = await planChapterBeats(broken, {
      chapterNo: 1,
      coreEvent: 'x',
      infoGain: null,
      hook: null,
      characters: [],
      previousHook: null,
      template: TEMPLATE,
    });
    expect(outcome).toBeNull();
  });

  it('空字段按占位符处理，不把空串写进提示词', async () => {
    let prompt = '';
    await planChapterBeats(gatewayOf(validOutput(3), (text) => (prompt = text)), {
      chapterNo: 1,
      coreEvent: '',
      infoGain: '',
      hook: '',
      characters: [],
      previousHook: '',
      template: TEMPLATE,
    });
    expect(prompt).toContain('章纲未给核心事件');
    expect(prompt).toContain('本章为第一章或上一章缺失');
  });
});
