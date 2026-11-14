/**
 * 文风修订单测（S2-AI-04）：修订稿 + diff + 剧情不变式（plot_changed）。
 */
import { describe, expect, it } from 'vitest';
import { createFakeGateway } from '../gateway/fake-provider';
import { checkPlotInvariant, extractPlotFacts, planRevisionWindows, runStyleRevision, runWindowedStyleRevision } from './revise';

const BEFORE = [
  '林晚走进档案馆。总之，她今天必须找到那封信。',
  '综上所述，沈鸦一定来过这里。命运的车轮开始转动。',
  '她打开抽屉，不禁感叹：毫无疑问，这是一场骗局。',
].join('\n\n');

const AFTER = [
  '林晚走进档案馆。她今天必须找到那封信。',
  '沈鸦一定来过这里。',
  '她打开抽屉，心里一沉：这是一场骗局。',
].join('\n\n');

const NEGATIVE = ['总之', '综上所述', '命运的车轮', '不禁感叹', '毫无疑问'];

function gatewayOf(text: string) {
  return createFakeGateway([{ text, tokensIn: 800, tokensOut: 900 }]);
}

describe('文风修订：剧情不变式', () => {
  it('人物/事件/数字抽取稳定；只改语言时不变式为真', () => {
    const before = extractPlotFacts(BEFORE, ['林晚', '沈鸦']);
    const after = extractPlotFacts(AFTER, ['林晚', '沈鸦']);
    expect(before.characters).toEqual(['林晚', '沈鸦']);
    expect(after.characters).toEqual(before.characters);
    expect(before.numbers).toEqual([]);
    expect(checkPlotInvariant(BEFORE, AFTER, ['林晚', '沈鸦']).ok).toBe(true);
  });

  it('v2：同类动词替换不算剧情改动（离开→走进，v1 会误拒）', () => {
    const reworded = BEFORE.replace('林晚走进档案馆。', '林晚离开了档案馆。');
    const result = checkPlotInvariant(BEFORE, reworded, ['林晚', '沈鸦']);
    expect(result.ok).toBe(true);
    expect(result.version).toBe('plot-invariant-v2');
  });

  it('v2：人物代词化不算剧情改动（实名↔代词互换，动作仍在）', () => {
    // before 用实名、after 用代词（主语表述漂移），事件动作本身没变
    const result = checkPlotInvariant('林晚打开了抽屉。', '她打开了抽屉。', ['林晚', '沈鸦']);
    expect(result.ok).toBe(true);
    // 反向：before 用代词、after 用实名
    const reverse = checkPlotInvariant('她打开了抽屉。', '林晚打开了抽屉。', ['林晚', '沈鸦']);
    expect(reverse.ok).toBe(true);
  });

  it('v2：无人物动词句消失不触发保护（实测误伤案例：空 key「离开｜」）', () => {
    const withOrphan = `${BEFORE}\n\n她悄悄离开了房间。`;
    const removed = BEFORE; // 修订把这句删了
    const result = checkPlotInvariant(withOrphan, removed, ['林晚', '沈鸦']);
    expect(result.ok).toBe(true);
  });

  it('v2：真删带人物的事件句仍拦（整句「林晚打开抽屉」被删）', () => {
    const before = '林晚打开抽屉，心里一沉。她知道这是一场骗局。';
    const deleted = '她知道这是一场骗局。';
    const result = checkPlotInvariant(before, deleted, ['林晚', '沈鸦']);
    expect(result.ok).toBe(false);
    expect(result.changed.eventsRemoved.length).toBeGreaterThan(0);
  });

  it('v2：跨类动词替换仍拦（打开→烧，开关≠伤害）', () => {
    const crossCategory = '林晚打开抽屉。林晚看着里面的信。'.replace('林晚打开抽屉。', '林晚烧掉了抽屉。');
    const result = checkPlotInvariant('林晚打开抽屉。林晚看着里面的信。', crossCategory, ['林晚', '沈鸦']);
    expect(result.ok).toBe(false);
  });

  it('命中 5 处套话 → 修订稿 + diff，且不变式通过', async () => {
    const outcome = await runStyleRevision({
      gateway: gatewayOf(AFTER),
      text: BEFORE,
      negativePhrases: NEGATIVE,
      characterNames: ['林晚', '沈鸦'],
    });
    expect(outcome.status).toBe('completed');
    expect(outcome.revisedText).toBe(AFTER);
    expect(NEGATIVE.every((phrase) => !(outcome.revisedText ?? '').includes(phrase))).toBe(true);
    expect(outcome.diff?.changedLines).toBeGreaterThan(0);
    expect(outcome.invariant?.ok).toBe(true);
  });

  it('故意改剧情 → 首拒后保守重试成功 → completed + conservativeRetry', async () => {
    const plotChanged = AFTER.replace('沈鸦一定来过这里。', '沈鸦杀死了一只猫。');
    const gateway = createFakeGateway([
      { text: plotChanged, tokensIn: 800, tokensOut: 900 },
      { text: AFTER, tokensIn: 800, tokensOut: 900 },
    ]);
    const outcome = await runStyleRevision({
      gateway,
      text: BEFORE,
      negativePhrases: NEGATIVE,
      characterNames: ['林晚', '沈鸦'],
    });
    expect(outcome.status).toBe('completed');
    expect(outcome.conservativeRetry).toBe(true);
    expect(gateway.calls()).toBe(2);
    // 保守档的 system prompt 必须带禁改剧情条款，且温度降档（fake 不回显温度，查消息）
    expect(gateway.lastRequest()?.messages[0]?.content).toContain('保守模式');
    // 两次调用的 token 都要进账
    expect(outcome.usage.tokensIn).toBe(1600);
    expect(outcome.usage.tokensOut).toBe(1800);
    expect(outcome.invariant?.ok).toBe(true);
  });

  it('保守重试仍改剧情 → rejected（两次用量合并）', async () => {
    const withNumber = BEFORE.replace('那封信', '那封信（第 3 封）');
    const outcome = await runStyleRevision({
      gateway: createFakeGateway([
        { text: AFTER, tokensIn: 800, tokensOut: 900 },
        { text: AFTER, tokensIn: 800, tokensOut: 900 },
      ]),
      text: withNumber,
      negativePhrases: [],
      characterNames: ['林晚', '沈鸦'],
    });
    expect(outcome.status).toBe('rejected');
    expect(outcome.errorCode).toBe('E_PLOT_CHANGED');
    expect(outcome.conservativeRetry).toBeUndefined();
    expect(outcome.usage.tokensIn).toBe(1600);
    expect(outcome.invariant?.changed.numbersRemoved.length).toBeGreaterThan(0);
  });

  it('改数字/日期 → rejected', async () => {
    const withNumber = BEFORE.replace('那封信', '那封信（第 3 封）');
    const outcome = await runStyleRevision({
      gateway: createFakeGateway([
        { text: AFTER, tokensIn: 800, tokensOut: 900 },
        { text: AFTER, tokensIn: 800, tokensOut: 900 },
      ]),
      text: withNumber,
      negativePhrases: [],
      characterNames: ['林晚', '沈鸦'],
    });
    expect(outcome.status).toBe('rejected');
    expect(outcome.invariant?.changed.numbersRemoved.length).toBeGreaterThan(0);
  });

  it('首拒 + 重试时剧本耗尽 → skipped（重试异常转降级，不掩盖首拒）', async () => {
    const plotChanged = AFTER.replace('沈鸦一定来过这里。', '沈鸦杀死了一只猫。');
    const outcome = await runStyleRevision({
      gateway: createFakeGateway([{ text: plotChanged, tokensIn: 800, tokensOut: 900 }]),
      text: BEFORE,
      negativePhrases: NEGATIVE,
      characterNames: ['林晚', '沈鸦'],
    });
    // 保守重试没有剧本 → streamChat 抛错 → attempt 转 skipped；首次被拒的用量已合并。
    expect(outcome.status).toBe('skipped');
    expect(outcome.errorCode).toBe('E_REVISE_FAILED');
    expect(outcome.usage.tokensIn).toBe(800);
  });

  it('模型报错 → skipped（不抛）', async () => {
    const outcome = await runStyleRevision({
      gateway: createFakeGateway([{ text: '', error: 'E_MODEL_TIMEOUT' }]),
      text: BEFORE,
      negativePhrases: NEGATIVE,
      characterNames: ['林晚'],
    });
    expect(outcome.status).toBe('skipped');
    expect(outcome.errorCode).toBe('E_REVISE_FAILED');
  });
});

describe('D5 窗口级修订', () => {
  // 三段都刻意不带 EVENT_VERBS 里的人名动作，避免不变式把「改写」误判成「改剧情」
  const P1 = '雨停了一会儿，檐角还滴着水，墙根那盏灯把水痕照得发亮，院子里没有别的声音。';
  const P2 = '总之，他忽然觉得心里五味杂陈，仿佛整个世界都在这一刻安静下来，空气仿佛凝固了。';
  const P3 = '水洼里浮着一层薄薄的光，风一过就散开，过一会儿又慢慢合上。';
  const TEXT = [P1, P2, P3].join('\n\n');

  function spanOf(part: string): { start: number; end: number; suggestion: string } {
    const start = TEXT.indexOf(part);
    return { start, end: start + part.length, suggestion: '删掉套话，换成具体动作' };
  }

  it('证据区间合并成窗口，覆盖率按核心区间算', () => {
    const planned = planRevisionWindows(TEXT, [spanOf(P2)]);
    expect(planned.windows).toHaveLength(1);
    const window = planned.windows[0];
    if (window === undefined) throw new Error('应有一个窗口');
    // 核心严格等于那一段，上下文只在两侧各留 80 字
    expect(TEXT.slice(window.coreStart, window.coreEnd)).toBe(P2);
    expect(window.start).toBeGreaterThanOrEqual(window.coreStart - 80);
    expect(window.end).toBeLessThanOrEqual(window.coreEnd + 80);
    expect(planned.coverage).toBeGreaterThan(0);
    expect(planned.coverage).toBeLessThan(0.6);
  });

  it('相邻证据合并、相距很远时窗口数量封顶', () => {
    // 同一段里相邻的证据要并成一个窗口，否则同一处会被模型改两遍
    const merged = planRevisionWindows(TEXT, [
      { start: 0, end: 10, suggestion: 'a' },
      { start: 20, end: 30, suggestion: 'b' },
    ]);
    expect(merged.windows).toHaveLength(1);

    const longText = Array.from({ length: 9 }, (_, index) => `第${String(index)}段${'字'.repeat(200)}`).join('\n');
    const spread = Array.from({ length: 9 }, (_, index) => ({
      start: index * 210,
      end: index * 210 + 10,
      suggestion: `建议${String(index)}`,
    }));
    const planned = planRevisionWindows(longText, spread);
    expect(planned.windows.length).toBeLessThanOrEqual(5);
    expect(planned.dropped).toBeGreaterThan(0);
  });

  it('只改窗口内的片段，窗口外逐字保留', async () => {
    const revised = '他站在檐下听了一会儿水滴声，灶上的水开了，白汽顶着壶盖噗噗地响。';
    const outcome = await runWindowedStyleRevision({
      gateway: createFakeGateway([{ text: revised, tokensIn: 300, tokensOut: 120 }]),
      text: TEXT,
      negativePhrases: ['总之', '五味杂陈'],
      characterNames: [],
      evidence: [spanOf(P2)],
    });
    expect(outcome.pattern).toBe('windowed');
    expect(outcome.windows).toBe(1);
    expect(outcome.status).toBe('completed');
    expect(outcome.revisedText?.includes(P1)).toBe(true);
    expect(outcome.revisedText?.includes(P3)).toBe(true);
    expect(outcome.revisedText?.includes('五味杂陈')).toBe(false);
    expect(outcome.usage.tokensIn).toBe(300);
  });

  it('窗口覆盖超过 60% 时退化为整章模式', async () => {
    const outcome = await runWindowedStyleRevision({
      gateway: createFakeGateway([{ text: AFTER, tokensIn: 900, tokensOut: 800 }]),
      text: TEXT,
      negativePhrases: ['总之'],
      characterNames: [],
      evidence: [{ start: 0, end: TEXT.length, suggestion: '整段重写' }],
    });
    expect(outcome.pattern).toBe('full');
    expect(outcome.windows).toBe(0);
  });

  it('某个窗口失败时保留原文，其余窗口照改（partial）', async () => {
    const long = '风把晾在绳上的衣服吹得鼓起来，又慢慢瘪下去，院子里一直没有人说话。';
    const text = [P1, long.repeat(4), P2, P3].join('\n\n');
    const start = text.indexOf(P2);
    const outcome = await runWindowedStyleRevision({
      gateway: createFakeGateway([
        { text: '', error: 'E_MODEL_TIMEOUT' },
        { text: '他站在檐下，听水滴在石阶上，一声一声。' },
        { text: '', error: 'E_MODEL_TIMEOUT' },
      ]),
      text,
      negativePhrases: ['总之'],
      characterNames: [],
      evidence: [{ start: 0, end: 20, suggestion: '改开头' }, { start, end: start + P2.length, suggestion: '删套话' }],
    });
    expect(outcome.partial).toBe(true);
    expect(outcome.status).toBe('completed');
    // 第一个窗口失败 → 原文开头仍在
    expect(outcome.revisedText?.startsWith(P1.slice(0, 10))).toBe(true);
  });
});

describe('D9：修订指令走模板库', () => {
  /** 记录 system 消息的桩网关：只回答固定文本，别的都不做。 */
  function recordingGateway(text: string) {
    const systems: string[] = [];
    const gateway = {
      provider: 'fake',
      model: 'fake-1',
      async streamChat(request: { messages: readonly { role: string; content: string }[] }) {
        const system = request.messages.find((message) => message.role === 'system');
        if (system !== undefined) systems.push(system.content);
        return {
          text,
          usage: { tokensIn: 10, tokensOut: 10 },
          finishReason: 'stop',
          model: 'fake-1',
          ttftMs: null,
          durationMs: 1,
        };
      },
    };
    return { gateway, systems };
  }

  it('给了 systemPrompt 覆盖就用覆盖版（作品/全局模板）', async () => {
    const { gateway, systems } = recordingGateway(AFTER);
    const outcome = await runStyleRevision({
      gateway,
      text: BEFORE,
      negativePhrases: NEGATIVE,
      characterNames: ['林晚', '沈鸦'],
      systemPrompt: '你是测试版修订器，只删「总之」。',
    });
    expect(outcome.status).toBe('completed');
    expect(systems).toHaveLength(1);
    expect(systems[0]).toBe('你是测试版修订器，只删「总之」。');
  });

  it('不给 systemPrompt 时回落内置指令（与 prompt-kit 常量同源）', async () => {
    const { gateway, systems } = recordingGateway(AFTER);
    const outcome = await runStyleRevision({
      gateway,
      text: BEFORE,
      negativePhrases: NEGATIVE,
      characterNames: ['林晚', '沈鸦'],
    });
    expect(outcome.status).toBe('completed');
    expect(systems[0]).toContain('小说文风修订器');
    expect(systems[0]).toContain('硬性约束');
  });

  it('空字符串等同于没给：仍回落内置', async () => {
    const { gateway, systems } = recordingGateway(AFTER);
    await runStyleRevision({
      gateway,
      text: BEFORE,
      negativePhrases: NEGATIVE,
      characterNames: ['林晚', '沈鸦'],
      systemPrompt: '   ',
    });
    expect(systems[0]).toContain('小说文风修订器');
  });

  it('窗口级修订同样尊重 systemPrompt 覆盖', async () => {
    // 修订稿保留事件动作（跑进∈移动类），只改措辞——窗口 invariant 才会放行
    const { gateway, systems } = recordingGateway('林晚跑进档案馆。总之，她今天必须找到那封信。');
    const outcome = await runWindowedStyleRevision({
      gateway,
      text: BEFORE,
      negativePhrases: NEGATIVE,
      characterNames: ['林晚', '沈鸦'],
      evidence: [{ start: 0, end: 12, suggestion: '改写' }],
      systemPrompt: '窗口版指令。',
    });
    expect(outcome.status).toBe('completed');
    expect(systems.every((system) => system === '窗口版指令。')).toBe(true);
  });
});
