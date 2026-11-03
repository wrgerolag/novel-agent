/**
 * 档案抽取单测（S1-AI-04 验收）：
 * ① 两章合并：同名人物合并别名/首章号，关系三元组去重；
 * ② 解析失败重试 1 次后成功（attempts=2）；
 * ③ 连续失败 → 整章 failed，不入累计结果，收据带错误码（跳过只留给空正文）；
 * ④ 超长章节按段落切段，仍按一章聚合；
 * ⑤ 文风数值指标本地补齐（不采信模型数字）；
 * ⑥ 每次调用带输出上限 maxTokens（不传就任由模型吐到超时）；
 * ⑦ 协作式中止：取消后不再打后面的章；
 * ⑧ 采样参数：`think`（思考开关）缺省 off，显式配置尊重作者选择；
 * ⑨ 上游熔断：模型服务连死 3 章就收工，别把整批烧成「跳过」还报完成。
 */
import { describe, expect, it } from 'vitest';
import { archiveMaxTokensFor, archiveSampling, extractArchive, splitForCalls } from './extract';
import { parseArchiveJson } from './parse';
import type { ChatGateway, ChatRequest, ChatResult } from '../gateway/types';

function result(text: string): ChatResult {
  return {
    text,
    usage: { tokensIn: 100, tokensOut: 50 },
    finishReason: 'stop',
    model: 'fake',
    ttftMs: null,
    durationMs: 10,
  };
}

function gatewayOf(turns: readonly (string | Error)[]): ChatGateway & { calls: ChatRequest[] } {
  const calls: ChatRequest[] = [];
  let index = 0;
  return {
    provider: 'fake',
    model: 'fake',
    calls,
    async streamChat(request) {
      calls.push(request);
      const turn = turns[index] ?? '';
      index += 1;
      if (turn instanceof Error) throw turn;
      return result(turn);
    },
  };
}

const chapterA = '林晚推开档案馆的门。沈鸦站在窗边，手里捏着那封信。\n\n「你终于来了。」沈鸦说。';
const chapterB = '林晚没有回答。晚丫头这个称呼，只有沈鸦会叫。\n\n两人隔着桌子坐下。';

const jsonA = `\`\`\`json
{
  "plotSummary": "林晚到档案馆见沈鸦",
  "characters": [
    {"name":"林晚","aliases":["晚丫头"],"role":"档案管理员","identity":"沈鸦的旧识","traits":"克制","speech":"短句","firstChapterNo":1,"confidence":0.9,"evidence":{"chapterNo":1,"quote":"林晚推开档案馆的门"}},
    {"name":"沈鸦","role":"神秘人","identity":null,"traits":null,"speech":null,"firstChapterNo":1,"confidence":0.8}
  ],
  "relations": [{"fromName":"沈鸦","relation":"旧识","toName":"林晚","confidence":0.7}],
  "world": [{"name":"档案馆","rule":"只在夜间开放","taboo":"禁止携带火种"}],
  "style": {"pov":"第三人称限知","paragraphRhythm":"短段","features":["平均句长 15 字"],"samples":["林晚推开档案馆的门。"],"metaphorDensity":1.2,"idiomDensity":0.3}
}
\`\`\``;

const jsonB = `{
  "plotSummary": "两人在档案馆对坐",
  "characters": [
    {"name":"林晚","aliases":[],"role":null,"identity":null,"traits":"谨慎","speech":null,"firstChapterNo":2,"confidence":0.95},
    {"name":"沈鸦","role":null,"identity":"林晚的旧识","traits":null,"speech":"低沉","firstChapterNo":2,"confidence":null}
  ],
  "relations": [{"fromName":"沈鸦","relation":"旧识","toName":"林晚","confidence":0.9}],
  "world": [{"name":"档案馆","rule":null,"taboo":"禁止喧哗"}],
  "style": {"pov":null,"paragraphRhythm":null,"features":["对话占比约 40%"],"samples":[],"metaphorDensity":null,"idiomDensity":null}
}`;

const chapters = [
  { refId: 'r1', chapterNo: 1, title: '夜访', body: chapterA },
  { refId: 'r1', chapterNo: 2, title: '对坐', body: chapterB },
];

describe('① 跨章合并', () => {
  it('同名人物合并别名与首章号，关系去重取最大置信度', async () => {
    const gateway = gatewayOf([jsonA, jsonB]);
    const resultValue = await extractArchive({ gateway, chapters });
    const { extraction, receipts } = resultValue;

    expect(receipts).toHaveLength(2);
    expect(receipts.every((receipt) => receipt.status === 'done')).toBe(true);
    // 逐章梗概随收据带出：它是 `ref_chapters.summary`（架构 §8.1 粗召回）唯一零成本生产者
    expect(receipts[0]?.summary).toBe('林晚到档案馆见沈鸦');
    expect(receipts[1]?.summary).toBe('两人在档案馆对坐');

    const lin = extraction.characters.find((character) => character.name === '林晚');
    expect(lin?.aliases).toEqual(['晚丫头']);
    expect(lin?.firstChapterNo).toBe(1);
    expect(lin?.traits).toBe('克制');
    expect(lin?.confidence).toBe(0.95);

    const shen = extraction.characters.find((character) => character.name === '沈鸦');
    expect(shen?.identity).toBe('林晚的旧识');
    expect(shen?.speech).toBe('低沉');

    expect(extraction.relations).toHaveLength(1);
    expect(extraction.relations[0]?.confidence).toBe(0.9);
    expect(extraction.world).toHaveLength(1);
    expect(extraction.world[0]?.rule).toBe('只在夜间开放');
    expect(extraction.world[0]?.taboo).toBe('禁止携带火种');
    expect(extraction.style?.features).toContain('平均句长 15 字');
    expect(extraction.plotSummary).toContain('林晚到档案馆见沈鸦');
  });
});

describe('② 解析失败重试', () => {
  it('第一次返回非 JSON，第二次成功 → attempts=2 且结果入库', async () => {
    const gateway = gatewayOf(['这不是 JSON', jsonA]);
    const { extraction, receipts } = await extractArchive({
      gateway,
      chapters: [chapters[0]!],
    });
    expect(receipts[0]?.attempts).toBe(2);
    expect(receipts[0]?.status).toBe('done');
    expect(extraction.characters).toHaveLength(2);
  });
});

describe('③ 连续失败记为失败章', () => {
  it('不产生脏数据，收据 status=failed / errorCode=E_ARCHIVE_PARSE，且不算「跳过」', async () => {
    const gateway = gatewayOf(['bad', 'still bad', jsonB]);
    const { extraction, receipts, skippedChapters } = await extractArchive({ gateway, chapters });
    expect(receipts[0]?.status).toBe('failed');
    expect(receipts[0]?.errorCode).toBe('E_ARCHIVE_PARSE');
    expect(receipts[0]?.characters).toBe(0);
    // 失败章不产出梗概：否则 server 会拿脏数据覆盖该章原有 summary
    expect(receipts[0]?.summary).toBeNull();
    // 「跳过」只留给空正文：失败章要能被续跑重抽
    expect(skippedChapters).toEqual([]);
    // 第 1 章失败不入库：只剩第 2 章的人物
    expect(extraction.characters.every((character) => character.firstChapterNo === 2 || character.firstChapterNo === null)).toBe(true);
    expect(receipts[1]?.status).toBe('done');
  });
});

describe('④ 超长章节切段', () => {
  it('按段落切段，仍按一章聚合与收据', async () => {
    const long = `${'甲'.repeat(30)}\n\n${'乙'.repeat(30)}\n\n${'丙'.repeat(30)}`;
    const segments = splitForCalls(long, 40);
    expect(segments.length).toBeGreaterThan(1);
    expect(segments.join('')).not.toContain('undefined');

    const gateway = gatewayOf([
      '{"characters":[{"name":"甲"}],"relations":[],"world":[]}',
      '{"characters":[{"name":"乙"}],"relations":[],"world":[]}',
      '{"characters":[{"name":"丙"}],"relations":[],"world":[]}',
    ]);
    const { extraction, receipts } = await extractArchive({
      gateway,
      chapters: [{ refId: 'r1', chapterNo: 1, body: long }],
      maxCharsPerCall: 40,
    });
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.attempts).toBe(3);
    expect(extraction.characters.map((character) => character.name).sort()).toEqual(['丙', '乙', '甲'].sort());
  });
});

describe('⑤ 解析与文风', () => {
  it('代码块包裹、字符串数字、空字段都能归一化', () => {
    const parsed = parseArchiveJson(
      '```json\n{"characters":[{"name":" 林晚 ","firstChapterNo":"3","confidence":"1.7","aliases":["晚丫头","晚丫头"]}],"relations":[],"world":[]}\n```',
      1,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.characters[0]?.name).toBe('林晚');
    expect(parsed.value.characters[0]?.firstChapterNo).toBe(3);
    expect(parsed.value.characters[0]?.confidence).toBe(1);
    expect(parsed.value.characters[0]?.aliases).toEqual(['晚丫头']);
  });

  it('文风特征缺失时用本地指标补齐', async () => {
    const gateway = gatewayOf([
      JSON.stringify({ characters: [], relations: [], world: [], style: { pov: '第三人称', features: [], samples: [] } }),
    ]);
    const { extraction } = await extractArchive({
      gateway,
      chapters: [{ refId: 'r1', chapterNo: 1, body: '句子一。句子二。句子三。'.repeat(20) }],
    });
    expect(extraction.style?.features.length).toBeGreaterThan(0);
    expect(extraction.style?.features[0]).toContain('平均句长');
  });
});

describe('⑥ 输出上限', () => {
  it('纯函数按段长给上限，并有下限与封顶', () => {
    expect(archiveMaxTokensFor(0)).toBe(1024);
    expect(archiveMaxTokensFor(Number.NaN)).toBe(1024);
    // 下限：短段落也要给够一份档案 JSON 的空间
    expect(archiveMaxTokensFor(600)).toBe(1024);
    // 实测锚点：2562 字一章产 3307 token，1.6 倍系数留得住
    expect(archiveMaxTokensFor(2562)).toBe(4100);
    // 封顶：再大只会是复读
    expect(archiveMaxTokensFor(50_000)).toBe(8192);
  });

  it('每次调用都带上 maxTokens，多段各自按段长算', async () => {
    const gateway = gatewayOf([
      '{"characters":[{"name":"甲"}],"relations":[],"world":[]}',
      '{"characters":[{"name":"乙"}],"relations":[],"world":[]}',
    ]);
    const body = `${'甲'.repeat(800)}\n\n${'乙'.repeat(1200)}`;
    await extractArchive({
      gateway,
      chapters: [{ refId: 'r1', chapterNo: 1, body }],
      maxCharsPerCall: 1200,
    });
    expect(gateway.calls).toHaveLength(2);
    expect(gateway.calls[0]?.maxTokens).toBe(1280);
    expect(gateway.calls[1]?.maxTokens).toBe(1920);
  });
});

describe('⑦ 协作式中止（作者点取消要停花钱）', () => {  it('取消后立刻停手：不抽后面的章，也不给没抽的章写收据', async () => {
    const gateway = gatewayOf([jsonA, jsonB, jsonA]);
    let seen = 0;
    const { receipts, aborted, skippedChapters } = await extractArchive({
      gateway,
      chapters: [
        ...chapters,
        { refId: 'r1', chapterNo: 3, title: null, body: chapterA },
      ],
      // 第 2 章抽完后取消：第 3 章不该再打模型
      isAborted: async () => {
        seen += 1;
        return seen > 2;
      },
    });
    expect(aborted).toBe(true);
    expect(receipts.map((receipt) => receipt.chapterNo)).toEqual([1, 2]);
    expect(gateway.calls).toHaveLength(2);
    expect(skippedChapters).toEqual([]);
  });

  it('没取消时 aborted=false，收据齐全', async () => {
    const gateway = gatewayOf([jsonA, jsonB]);
    const { aborted, receipts } = await extractArchive({ gateway, chapters });
    expect(aborted).toBe(false);
    expect(receipts).toHaveLength(2);
  });
});

describe('⑧ 采样参数（思考一开正文就躲在思考块里）', () => {
  it('纯函数：无路由参数时 think 缺省 off，显式 on 被尊重，非法值只丢那一项', () => {
    expect(archiveSampling(null)).toEqual({ think: 'off' });
    expect(archiveSampling(undefined)).toEqual({ think: 'off' });
    expect(archiveSampling({})).toEqual({ think: 'off' });
    // 作者显式开思考：不硬编码覆盖
    expect(archiveSampling({ think: 'on' })).toEqual({ think: 'on' });
    // 其他旋钮照常透传，think 仍补 off
    expect(archiveSampling({ top_p: 0.9, seed: 7 })).toEqual({ topP: 0.9, seed: 7, think: 'off' });
    // 越界/类型错的键被丢掉，但 off 缺省仍生效
    expect(archiveSampling({ top_p: 9, think: 'maybe' })).toEqual({ think: 'off' });
  });

  it('每次调用都把 sampling 带上网关（含多段场景）', async () => {
    const gateway = gatewayOf([
      '{"characters":[{"name":"甲"}],"relations":[],"world":[]}',
      '{"characters":[{"name":"乙"}],"relations":[],"world":[]}',
    ]);
    await extractArchive({
      gateway,
      chapters: [{ refId: 'r1', chapterNo: 1, body: `${'甲'.repeat(800)}\n\n${'乙'.repeat(1200)}` }],
      maxCharsPerCall: 1200,
      sampling: archiveSampling({ think: 'off', repeat_penalty: 1.1 }),
    });
    expect(gateway.calls).toHaveLength(2);
    expect(gateway.calls[0]?.sampling).toEqual({ repeatPenalty: 1.1, think: 'off' });
    expect(gateway.calls[1]?.sampling).toEqual({ repeatPenalty: 1.1, think: 'off' });
  });

  it('不传 sampling 时保持原样（不发采样字段），不替调用方做决定', async () => {
    const gateway = gatewayOf([jsonA]);
    await extractArchive({ gateway, chapters: [{ refId: 'r1', chapterNo: 1, body: chapterA }] });
    expect(gateway.calls[0]?.sampling).toBeUndefined();
  });
});

describe('⑨ 上游熔断（模型服务死了别把整批烧成「跳过」）', () => {
  const down = (): Error => Object.assign(new Error('模型服务不可达：ECONNREFUSED'), { code: 'E_UPSTREAM' });
  const fourChapters = [
    { refId: 'r1', chapterNo: 1, body: chapterA },
    { refId: 'r1', chapterNo: 2, body: chapterB },
    { refId: 'r1', chapterNo: 3, body: chapterA },
    { refId: 'r1', chapterNo: 4, body: chapterB },
  ];

  it('连续 3 章上游不可用即停手：3 条 failed 收据，第 4 章压根不打模型', async () => {
    const gateway = gatewayOf([down(), down(), down(), jsonA, jsonA]);
    const { receipts, skippedChapters, outage } = await extractArchive({
      gateway,
      chapters: fourChapters,
      retries: 0,
    });
    expect(receipts.map((receipt) => receipt.status)).toEqual(['failed', 'failed', 'failed']);
    expect(receipts.every((receipt) => receipt.errorCode === 'E_UPSTREAM')).toBe(true);
    expect(gateway.calls).toHaveLength(3);
    // 没抽的章不写收据，也不进「跳过」——续跑要能重抽它们
    expect(skippedChapters).toEqual([]);
    expect(outage).not.toBeNull();
    expect(outage?.code).toBe('E_UPSTREAM');
    expect(outage?.chapters).toEqual([1, 2, 3]);
  });

  it('中间抽成功一次就把连击清零：4 章里死 3 次但不熔断', async () => {
    const gateway = gatewayOf([down(), jsonA, down(), down(), jsonB]);
    const { receipts, outage } = await extractArchive({
      gateway,
      chapters: fourChapters,
      retries: 0,
    });
    expect(receipts).toHaveLength(4);
    expect(outage).toBeNull();
  });

  it('内容失败（模型胡写 JSON）不属于上游故障：再多也不熔断', async () => {
    const gateway = gatewayOf(['bad', 'bad', 'bad', 'bad']);
    const { receipts, outage } = await extractArchive({
      gateway,
      chapters: fourChapters,
      retries: 0,
    });
    expect(receipts).toHaveLength(4);
    expect(receipts.every((receipt) => receipt.errorCode === 'E_ARCHIVE_PARSE')).toBe(true);
    expect(outage).toBeNull();
  });

  it('空正文仍是「跳过」：不打模型、不计熔断、收据带 E_ARCHIVE_EMPTY', async () => {
    const gateway = gatewayOf([jsonA]);
    const { receipts, skippedChapters, outage } = await extractArchive({
      gateway,
      chapters: [{ refId: 'r1', chapterNo: 1, body: '   ' }, { refId: 'r1', chapterNo: 2, body: chapterA }],
      retries: 0,
    });
    expect(receipts[0]?.status).toBe('skipped');
    expect(receipts[0]?.errorCode).toBe('E_ARCHIVE_EMPTY');
    expect(skippedChapters).toEqual([1]);
    expect(outage).toBeNull();
    expect(gateway.calls).toHaveLength(1);
  });
});
