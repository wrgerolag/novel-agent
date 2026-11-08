/**
 * 章纲补缺真库测试（2026-11-08）。
 *
 * 现场：L2 分批生成漏写/中断会留下缺号（作者的书规划 200 章、只落 185 条）。
 * 缺号章**既写不了**（生成正文必须有章纲）**也补不出**（materialize 只能物化已有章纲），
 * 全书批量被永久卡住。这里钉住：
 * ① 缺口区间规划正确（只补缺号，不碰已有章纲）；
 * ② 补缺的 prompt 真的钉住了「全书大纲 + 前后章衔接」（不是只看区间章号）；
 * ③ 补完自动物化成章节行；④ 幂等（再补一次因没有缺号而拒绝，不重复烧模型）。
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createFakeGateway,
  type ChatGateway,
  type ChatRequest,
  type ChunkHandler,
} from '@novel/ai-engine';
import { createAuthoringStore, createChapterStore, type PgPool } from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createAuthoringRuntime } from './runtime';
import { loadConfig } from '../config';
import { createLogger } from '../logger';

const logger = createLogger('fill-gaps-it', 'error');

const L0_PAYLOAD = {
  genre: '悬疑',
  theme: '记忆可以被人为篡改',
  centralConflict: '主角追查被篡改的记忆',
  ending: '保留残缺的真实',
  pov: '第三人称限知',
  pacing: '慢热',
  lengthTarget: '80 万字',
  mainCharacters: ['林晚'],
  worldHook: '记忆可以实体化存档',
  sellingPoint: '档案员视角的悬疑',
};

let db: TestDb;
let authoring: ReturnType<typeof createAuthoringStore>;
let chapters: ReturnType<typeof createChapterStore>;
let runtime: ReturnType<typeof createAuthoringRuntime>;
let workId = '';
let l2Id = '';
const gapPrompts: string[] = [];

function l2GapTurn(startNo: number, count: number): { text: string } {
  return {
    text: JSON.stringify({
      payload: {},
      chapters: Array.from({ length: count }, (_, index) => ({
        chapterNo: startNo + index,
        title: `补齐章 ${String(startNo + index)}`,
        events: [`第 ${String(startNo + index)} 章的事件甲`, `事件乙`],
        hook: `钩子 ${String(startNo + index)}`,
        infoGain: `信息增量 ${String(startNo + index)}`,
        function: '推进',
        wordTarget: 4000,
      })),
    }),
  };
}

beforeAll(async () => {
  db = await withTestDb();
  authoring = createAuthoringStore(db.pool as never);
  chapters = createChapterStore(db.pool as never);

  const work = await authoring.createWork({ title: '章纲补缺作品' });
  workId = work.work.id;
  await authoring.putAppSettings({ exfiltrationAck: true });

  const l0 = await authoring.createOutline({ workId, level: 'L0', payload: L0_PAYLOAD });
  await authoring.confirmOutline(l0.id);
  const l1 = await authoring.createOutline({
    workId,
    level: 'L1',
    parentId: l0.id,
    payload: {
      volumes: [
        {
          no: 1,
          title: '入局',
          coreEvent: '被卖入青楼',
          goal: '活下来',
          chapterFrom: 1,
          chapterTo: 6,
        },
      ],
    },
  });
  await authoring.confirmOutline(l1.id);
  // L2 只有 1、2、5、6 章：缺 3、4（模拟分批漏写）
  const l2 = await authoring.createOutline({
    workId,
    level: 'L2',
    parentId: l1.id,
    chapters: [1, 2, 5, 6].map((no) => ({
      chapterNo: no,
      title: `第${String(no)}章`,
      events: [`事件 ${String(no)}`],
      hook: `钩子 ${String(no)}`,
      wordTarget: 4000,
    })),
  });
  await authoring.confirmOutline(l2.id);
  l2Id = l2.id;

  const raw = createFakeGateway([l2GapTurn(3, 2)], { model: 'fake-outline', provider: 'fake' });
  const gateway: ChatGateway = {
    provider: raw.provider,
    model: raw.model,
    streamChat(request: ChatRequest, onChunk?: ChunkHandler) {
      gapPrompts.push(request.messages.map((message) => message.content).join('\n'));
      return raw.streamChat(request, onChunk);
    },
  };
  runtime = createAuthoringRuntime({
    config: { ...loadConfig(), fakeModel: false, dataDir: join(tmpdir(), 'novel-fill-gaps') },
    logger,
    pool: db.pool as unknown as PgPool,
    gatewayFactory: () => gateway,
  });
});

afterAll(async () => {
  await runtime?.drain();
  await db?.close();
});

describe('章纲补缺', () => {
  it('L2 缺 3、4 章：按缺口区间生成，prompt 钉住全书大纲与前后章衔接', async () => {
    const started = await runtime.fillOutlineGaps(workId);
    expect(started.ranges).toEqual([{ startNo: 3, count: 2 }]);
    expect(started.totalGapChapters).toBe(2);
    expect(started.totalChapters).toBe(6);
    await runtime.drain();

    // 补缺的请求必须带「全书大纲 + 前后章锚点」，而不是只给一个章号区间
    expect(gapPrompts).toHaveLength(1);
    const sent = gapPrompts[0] ?? '';
    expect(sent).toContain('第 3–4 章');
    expect(sent).toContain('记忆可以被人为篡改');
    expect(sent).toContain('主角追查被篡改的记忆');
    expect(sent).toContain('保留残缺的真实');
    expect(sent).toContain('上一章（第 2 章）');
    expect(sent).toContain('下一章（第 5 章）');
    expect(sent).toContain('入局'); // 卷界
    expect(sent).toContain('不重不漏');

    // 章纲补齐：1–6 全了，且没有覆盖已有章（第 1 章标题仍是原文案）
    const detail = await authoring.getOutline(l2Id);
    expect(detail?.chapters.map((chapter) => chapter.chapterNo)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(detail?.chapters.find((chapter) => chapter.chapterNo === 1)?.title).toBe('第1章');
    expect(detail?.chapters.find((chapter) => chapter.chapterNo === 3)?.title).toBe('补齐章 3');

    // 自动物化成章节行（补出来的章不用作者再点一次「补齐」）
    const rows = await chapters.listChapters(workId);
    expect(rows.items.map((row) => row.chapterNo).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6]);

    // 未开启相邻章微调时**不造新版本**：L2 只有一个 confirmed 版本
    const versions = await db.pool.query<{ status: string }>(
      `SELECT status FROM outlines WHERE work_id = $1 AND level = 'L2'`,
      [workId],
    );
    expect(versions.rows.map((row) => row.status)).toEqual(['confirmed']);

    // 任务完成（total_units = 段数）
    const task = await db.pool.query<{ status: string; total_units: number; done_units: number }>(
      `SELECT status, total_units, done_units FROM tasks WHERE work_id = $1 AND type = 'outline_fill_gaps' ORDER BY created_at DESC LIMIT 1`,
      [workId],
    );
    expect(task.rows[0]).toMatchObject({ status: 'completed', total_units: 1, done_units: 1 });
  }, 120_000);

  it('再补一次：没有缺号 → 409，不重复烧模型', async () => {
    const before = gapPrompts.length;
    await expect(runtime.fillOutlineGaps(workId)).rejects.toMatchObject({ code: 'E_STATE_CONFLICT' });
    expect(gapPrompts.length).toBe(before);
  }, 30_000);
});

/**
 * 相邻章微调（2026-11-08）：缺口前后各 1 章、只动没有正文的章。
 * 第 2 章造了正文 → 模型对它的修订必须被拒；第 5 章无正文 → 修订生效，走新版本 + 确认。
 */
describe('相邻章微调（adjustNeighbors）', () => {
  let work2 = '';
  let runtime2: ReturnType<typeof createAuthoringRuntime>;
  const prompts2: string[] = [];

  function l2GapWithNeighbors(startNo: number, count: number): { text: string } {
    return {
      text: JSON.stringify({
        payload: {
          neighbors: [
            { chapterNo: 2, hook: '试图改有正文的章', reason: '不该被接受' },
            { chapterNo: 5, hook: '墙上有新的刻痕，且刻痕在往里渗水', reason: '让第 4 章能接住' },
          ],
        },
        chapters: Array.from({ length: count }, (_, index) => ({
          chapterNo: startNo + index,
          title: `补齐章 ${String(startNo + index)}`,
          events: [`第 ${String(startNo + index)} 章的事件甲`],
          hook: `钩子 ${String(startNo + index)}`,
          infoGain: `信息增量 ${String(startNo + index)}`,
          function: '推进',
          wordTarget: 4000,
        })),
      }),
    };
  }

  beforeAll(async () => {
    const work = await authoring.createWork({ title: '相邻章微调作品' });
    work2 = work.work.id;
    const l0 = await authoring.createOutline({ workId: work2, level: 'L0', payload: L0_PAYLOAD });
    await authoring.confirmOutline(l0.id);
    const l1 = await authoring.createOutline({
      workId: work2,
      level: 'L1',
      parentId: l0.id,
      payload: {
        volumes: [
          { no: 1, title: '入局', coreEvent: '被卖入青楼', goal: '活下来', chapterFrom: 1, chapterTo: 6 },
        ],
      },
    });
    await authoring.confirmOutline(l1.id);
    const l2 = await authoring.createOutline({
      workId: work2,
      level: 'L2',
      parentId: l1.id,
      chapters: [1, 2, 5, 6].map((no) => ({
        chapterNo: no,
        title: `第${String(no)}章`,
        events: [`事件 ${String(no)}`],
        hook: `钩子 ${String(no)}`,
        wordTarget: 4000,
      })),
    });
    await authoring.confirmOutline(l2.id);
    // store 层的 confirm 不物化（那是 runtime.confirmOutline 的后果）：这里手动落章节行
    await authoring.materializeChaptersFromOutline(l2.id);

    // 第 2 章造正文：它是缺口 3–4 的前邻章，但已有正文 → 不允许微调
    const rows = await chapters.listChapters(work2);
    const ch2 = rows.items.find((row) => row.chapterNo === 2);
    expect(ch2).toBeDefined();
    await db.pool.query(`UPDATE chapters SET status = 'draft', word_count = 2000 WHERE id = $1`, [
      ch2?.id,
    ]);
    const version = await db.pool.query<{ id: string }>(
      `INSERT INTO chapter_versions (chapter_id, version_no, body, word_count, origin)
       VALUES ($1, 1, '第 2 章正文。', 2000, 'ai') RETURNING id`,
      [ch2?.id],
    );
    await db.pool.query(`UPDATE chapters SET current_version_id = $2 WHERE id = $1`, [
      ch2?.id,
      version.rows[0]?.id,
    ]);

    const raw = createFakeGateway([l2GapWithNeighbors(3, 2)], { model: 'fake-outline', provider: 'fake' });
    const gateway: ChatGateway = {
      provider: raw.provider,
      model: raw.model,
      streamChat(request: ChatRequest, onChunk?: ChunkHandler) {
        prompts2.push(request.messages.map((message) => message.content).join('\n'));
        return raw.streamChat(request, onChunk);
      },
    };
    runtime2 = createAuthoringRuntime({
      config: { ...loadConfig(), fakeModel: false, dataDir: join(tmpdir(), 'novel-fill-gaps-neighbor') },
      logger,
      pool: db.pool as unknown as PgPool,
      gatewayFactory: () => gateway,
    });
  });

  afterAll(async () => {
    await runtime2?.drain();
  });

  it('只微调无正文的相邻章：第 5 章生效、第 2 章被拒；造新版本 + 级联 + 物化', async () => {
    const started = await runtime2.fillOutlineGaps(work2, { adjustNeighbors: true });
    // 第 2 章有正文 → 候选里只有第 5 章
    expect(started.neighborCandidates).toEqual([5]);
    await runtime2.drain();

    // 提示词里出现微调段，且只点名第 5 章
    const sent = prompts2[0] ?? '';
    expect(sent).toContain('【相邻章微调');
    expect(sent).toContain('第 5 章《');
    expect(sent).toContain('payload.neighbors');
    expect(sent).not.toContain('第 2 章《');

    // 新版本 L2：旧版 superseded、新版 confirmed
    const versions = await db.pool.query<{ id: string; version: number; status: string }>(
      `SELECT id, version, status FROM outlines WHERE work_id = $1 AND level = 'L2' ORDER BY version`,
      [work2],
    );
    expect(versions.rows.map((row) => row.status)).toEqual(['superseded', 'confirmed']);
    const confirmedId = versions.rows[1]?.id ?? '';

    const detail = await authoring.getOutline(confirmedId);
    expect(detail?.chapters.map((chapter) => chapter.chapterNo)).toEqual([1, 2, 3, 4, 5, 6]);
    // 第 5 章 hook 被微调；第 2 章（有正文）原样
    expect(detail?.chapters.find((chapter) => chapter.chapterNo === 5)?.hook).toBe(
      '墙上有新的刻痕，且刻痕在往里渗水',
    );
    expect(detail?.chapters.find((chapter) => chapter.chapterNo === 2)?.hook).toBe('钩子 2');

    // 章节行齐全；第 2 章正文没被清掉
    const chapterRows = await chapters.listChapters(work2);
    expect(chapterRows.items.map((row) => row.chapterNo).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6]);
    const ch2 = chapterRows.items.find((row) => row.chapterNo === 2);
    expect(ch2?.currentVersionId ?? null).not.toBeNull();

    // 任务 payload 记录：微调了第 5 章、第 2 章修订被拒
    const task = await db.pool.query<{ status: string; payload_json: Record<string, unknown> }>(
      `SELECT status, payload_json FROM tasks WHERE work_id = $1 AND type = 'outline_fill_gaps' ORDER BY created_at DESC LIMIT 1`,
      [work2],
    );
    expect(task.rows[0]?.status).toBe('completed');
    expect(task.rows[0]?.payload_json['adjusted']).toEqual([5]);
    const rejected = task.rows[0]?.payload_json['rejectedNeighbors'];
    expect(Array.isArray(rejected) && rejected.length > 0).toBe(true);
  }, 120_000);
});
