/**
 * 全书 L2 章纲分批生成（真库 + 假网关，0 次真实网络）。
 *
 * 用户实踩：L2 只给前 30 章，后面没计划；章纲进度还会跑到 L1 卷纲前面去。
 * 这里钉住：
 * ① 40 章全书 → 2 批（20+20），合起来的章号连续、不重不漏；
 * ② 每批提示词都带卷界与节奏约束（本卷核心事件不得在本批完成）；
 * ③ 任务进度按「批」推进（total_units = 2）。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ChatGateway, ChatRequest, ChatResult } from '@novel/ai-engine';
import { createAuthoringStore } from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadConfig } from '../config';
import { createLogger } from '../logger';
import { createAuthoringRuntime, type AuthoringRuntime, type GatewayKind } from './runtime';

const logger = createLogger('outline-l2-batch-it', 'error');

let db: TestDb;
let store: ReturnType<typeof createAuthoringStore>;
let runtime: AuthoringRuntime;
let dataDir = '';
let workId = '';
const systemPrompts: string[] = [];
const userPrompts: string[] = [];

/** 从用户消息里读「第 A–B 章」，按批返回对应章号 —— 模拟一个听话的模型。 */
function createRangeGateway(): ChatGateway {
  return {
    provider: 'fake',
    model: 'fake-l2-range',
    async streamChat(request: ChatRequest): Promise<ChatResult> {
      const system = request.messages.find((message) => message.role === 'system')?.content ?? '';
      const user = request.messages.find((message) => message.role === 'user')?.content ?? '';
      systemPrompts.push(system);
      userPrompts.push(user);
      const matched = /第\s*(\d+)\s*[–-]\s*(\d+)\s*章/u.exec(user);
      const from = matched === null ? 1 : Number(matched[1]);
      const to = matched === null ? 3 : Number(matched[2]);
      const chapters = [];
      for (let no = from; no <= to; no += 1) {
        chapters.push({
          chapterNo: no,
          title: `第${String(no)}章`,
          events: [`事件${String(no)}`],
          infoGain: `信息${String(no)}`,
          hook: `钩子${String(no)}`,
          function: '推进',
          wordTarget: 4_000,
        });
      }
      return {
        text: JSON.stringify({ payload: {}, chapters }),
        usage: { tokensIn: 1_000, tokensOut: 500 },
        finishReason: 'stop',
        model: 'fake-l2-range',
        ttftMs: 1,
        durationMs: 2,
      };
    },
  } as unknown as ChatGateway;
}

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-outline-l2-'));
  store = createAuthoringStore(db.pool as never);
  await store.putAppSettings({ exfiltrationAck: true });

  const work = await store.createWork({ title: '全书章纲作品' });
  workId = work.work.id;

  // L1 已确认：两卷共 40 章（第一卷 1–20 讲入局，第二卷 21–40 讲脱身）
  const l0 = await store.createOutline({
    workId,
    level: 'L0',
    payload: {
      genre: '悬疑',
      theme: '记忆',
      centralConflict: '追查真相',
      ending: '保住残缺真实',
      pov: '第三人称限知',
      pacing: '慢热',
      lengthTarget: '16 万字',
      mainCharacters: [{ name: '林晚', role: '主角', description: '档案员' }],
      worldHook: '记忆可存档',
      sellingPoint: '档案员视角',
    },
    chapters: [],
  });
  await store.confirmOutline(l0.id);

  const l1 = await store.createOutline({
    workId,
    level: 'L1',
    parentId: l0.id,
    payload: {
      volumes: [
        { no: 1, title: '入局', coreEvent: '被卷入档案篡改案', chapterFrom: 1, chapterTo: 20, goal: '摸清规则' },
        { no: 2, title: '脱身', coreEvent: '拿到黑市名单', chapterFrom: 21, chapterTo: 40, goal: '活着送出去' },
      ],
    },
    chapters: [],
  });
  await store.confirmOutline(l1.id);

  runtime = createAuthoringRuntime({
    config: { ...loadConfig(), fakeModel: false, dataDir },
    logger,
    pool: db.pool as never,
    gatewayFactory: (kind: GatewayKind) => (kind === 'outline' ? createRangeGateway() : null),
  });

  await runtime.startOutlineCandidates(workId, {
    level: 'L2',
    count: 1,
    prompt: '写一个档案员追查记忆篡改的悬疑长篇。',
  });
  await runtime.drain();
});

afterAll(async () => {
  await runtime?.drain();
  await db?.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('全书 L2 章纲分批', () => {
  it('40 章分两批生成，章号连续 1–40 不重不漏', async () => {
    const batch = await store.getLatestOutlineCandidateBatch(workId, 'L2');
    expect(batch).not.toBeNull();
    const candidate = batch?.candidates[0];
    expect(candidate).toBeDefined();
    const numbers = candidate?.chapters.map((chapter) => chapter.chapterNo) ?? [];
    expect(numbers).toHaveLength(40);
    expect(numbers[0]).toBe(1);
    expect(numbers[39]).toBe(40);
    expect(new Set(numbers).size).toBe(40);
    // 候选数被钳到下限（至少 2 份），每份都按 2 批生成 → 每份 40 章
    expect(batch?.candidates.length).toBeGreaterThanOrEqual(2);
    for (const item of batch?.candidates ?? []) {
      expect(item.chapters).toHaveLength(40);
      expect(item.chapters[0]?.chapterNo).toBe(1);
      expect(item.chapters[39]?.chapterNo).toBe(40);
    }
    // 调用次数 = 候选数 × 批数，不多不少
    expect(userPrompts).toHaveLength((batch?.candidates.length ?? 0) * 2);
  });

  it('每批提示词都带卷界与节奏约束（本卷核心事件不得在本批完成）', () => {
    expect(systemPrompts.length).toBeGreaterThanOrEqual(2);
    for (const system of systemPrompts) {
      expect(system).toContain('本批章纲的边界');
      expect(system).toContain('本卷核心事件不得在本批内完成');
    }
    // 第一批讲第 1 卷、第二批讲第 2 卷（候选取的是第一份）
    expect(systemPrompts[0]).toContain('第 1 卷《入局》');
    expect(systemPrompts[1]).toContain('第 2 卷《脱身》');
  });

  it('任务进度按批推进：total_units=2', async () => {
    const result = await db.pool.query(
      `SELECT status, total_units, done_units FROM tasks
        WHERE work_id = $1 AND type = 'outline_candidates_generate'
        ORDER BY created_at DESC LIMIT 1`,
      [workId],
    );
    expect(result.rows[0]).toMatchObject({ status: 'completed', total_units: 2, done_units: 2 });
  });
});
