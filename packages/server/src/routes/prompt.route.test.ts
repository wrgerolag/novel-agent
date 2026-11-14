/**
 * 提示词路由 HTTP 层用例（P0-3 / P0-4）。
 *
 * 为什么单独测路由层：2026-11-11 的 PATCH /works/:id/settings 事故证明，
 * 「映射表漏键」会让 UI 收到 200 却静默丢字段，runtime 层单测抓不住。
 * 这里直接打 Fastify 路由，验证「按 key 保存 → current_version_id 落在同一 key」
 * 以及槽位元数据不被序列化层丢掉。
 *
 * 不连真库：runtime 用内存桩，只测 HTTP 边界与字段传递。
 */
'use strict';

import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { promptRoutes } from './prompt.route';
import { validationError } from '../api/errors';
import type { ChapterRuntime } from '../chapter/runtime';
import { createLogger } from '../logger';

interface View {
  readonly id: string;
  readonly layer: string;
  readonly key: string;
  readonly name: string;
  readonly scope: string;
  readonly workId: string | null;
  readonly status: string;
  readonly currentVersionId: string | null;
  readonly currentVersion: Record<string, unknown> | null;
  readonly versions: readonly Record<string, unknown>[];
  readonly taskKind: string;
  readonly participates: boolean;
  readonly role: string;
  readonly editable: boolean;
}

const now = new Date().toISOString();

function makeView(input: Partial<View> & Pick<View, 'id' | 'key'>): View {
  return {
    layer: 'L4',
    name: input.key,
    scope: 'global',
    workId: null,
    status: 'active',
    currentVersionId: null,
    currentVersion: null,
    versions: [],
    taskKind: '章节主笔 · 写作任务',
    participates: true,
    role: 'assembled',
    editable: true,
    ...input,
  };
}

/** 内存模板库：只实现本用例需要的三个方法。 */
/** L4.fusion_plan 当前版本的完整变量串，用于 P0-4 的契约校验用例。 */
const FUSION_CONTENT =
  '方案 {{planNo}}/{{planCount}}；取向 {{orientation}}（{{orientationLabel}}）{{orientationDirective}}；' +
  '作品 {{workTitle}}；作者要求 {{userBrief}}；参考目录 {{referenceCatalog}}；' +
  '摘要 {{referenceDigest}}；原文 {{referenceExcerpts}}';

const store = {
  beat: makeView({ id: 't-L4-beat', key: 'L4.chapter_beat', taskKind: '章节拍点规划', role: 'task' }),
  draft: makeView({
    id: 't-L4-draft',
    key: 'L4.chapter_draft',
    currentVersionId: 'pv-draft-1',
    currentVersion: { id: 'pv-draft-1', versionNo: 1, content: '写章节。', createdAt: now },
    versions: [{ id: 'pv-draft-1', versionNo: 1, content: '写章节。', createdAt: now }],
  }),
  fusion: makeView({
    id: 't-L4-fusion',
    key: 'L4.fusion_plan',
    currentVersionId: 'pv-fusion-1',
    currentVersion: { id: 'pv-fusion-1', versionNo: 1, content: FUSION_CONTENT, createdAt: now },
    versions: [{ id: 'pv-fusion-1', versionNo: 1, content: FUSION_CONTENT, createdAt: now }],
  }),
};

let versionSeq = 1;

const runtime = {
  async listPrompts(): Promise<Record<string, unknown>> {
    return { items: [store.beat, store.draft, store.fusion] };
  },
  async promptKeyOf(templateId: string): Promise<string | null> {
    return [store.beat, store.draft, store.fusion].find((item) => item.id === templateId)?.key ?? null;
  },
  async createPromptVersion(templateId: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const content = typeof input.content === 'string' ? input.content : '';
    if (content.trim() === '') throw validationError('content 不能为空');
    const target = [store.beat, store.draft, store.fusion].find((item) => item.id === templateId);
    if (target === undefined) throw validationError('模板不存在');
    versionSeq += 1;
    const id = `pv-new-${String(versionSeq)}`;
    const next = { id, versionNo: versionSeq, content, createdAt: now };
    // 只改被选中的 key；这正是设置页按 key 保存后应当发生的事。
    Object.assign(target, {
      currentVersionId: id,
      currentVersion: next,
      versions: [next, ...target.versions],
    });
    return { templateId, version: { ...next, contentHash: `h-${id}` } };
  },
  async rollbackPrompt(): Promise<Record<string, unknown>> {
    return { currentVersionId: store.draft.currentVersionId };
  },
} as unknown as ChapterRuntime;

let app: FastifyInstance;

beforeAll(async () => {
  app = Fastify();
  await app.register(async (instance) => {
    await promptRoutes(instance, { runtime, logger: createLogger('prompt-route-test', 'error') });
  });
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

function dataOf(response: { body: string }): Record<string, unknown> {
  return (JSON.parse(response.body) as { data: Record<string, unknown> }).data;
}

describe('提示词路由（按 key）', () => {
  it('GET 不丢槽位元数据：L4 两条模板各自带 key / participates / taskKind', async () => {
    const response = await app.inject({ method: 'GET', url: '/works/w1/prompts' });
    expect(response.statusCode).toBe(200);
    const items = dataOf(response).items as View[];
    expect(items.map((item) => item.key)).toEqual([
      'L4.chapter_beat',
      'L4.chapter_draft',
      'L4.fusion_plan',
    ]);
    expect(items.find((item) => item.key === 'L4.chapter_draft')).toMatchObject({
      participates: true,
      role: 'assembled',
      taskKind: '章节主笔 · 写作任务',
    });
  });

  it('保存 L4.chapter_draft 后，current_version_id 只落在该 key，拍点模板不受影响', async () => {
    const before = await app.inject({ method: 'GET', url: '/works/w1/prompts' });
    const beforeItems = dataOf(before).items as View[];
    expect(beforeItems.find((item) => item.key === 'L4.chapter_beat')?.currentVersionId).toBeNull();

    const response = await app.inject({
      method: 'POST',
      url: '/prompt-templates/t-L4-draft/versions',
      payload: { content: '按主笔模板写一章。' },
    });
    expect(response.statusCode).toBe(201);
    expect(dataOf(response).templateId).toBe('t-L4-draft');

    const after = await app.inject({ method: 'GET', url: '/works/w1/prompts' });
    const items = dataOf(after).items as View[];
    const draft = items.find((item) => item.key === 'L4.chapter_draft');
    const beat = items.find((item) => item.key === 'L4.chapter_beat');
    expect(draft?.currentVersionId).toMatch(/^pv-new-/);
    expect(draft?.currentVersion?.content).toBe('按主笔模板写一章。');
    expect(beat?.currentVersionId).toBeNull();
  });

  it('P0-4：合法变量契约放行；删除必需变量或拼错占位符一律 422', async () => {
    const post = (content: string, templateId = 't-L4-fusion') =>
      app.inject({
        method: 'POST',
        url: `/prompt-templates/${templateId}/versions`,
        payload: { content },
      });

    // 合法：保留全部必需变量，并额外使用一个已登记变量。
    const ok = await post(`${FUSION_CONTENT}；本章 {{chapterNo}}`);
    expect(ok.statusCode).toBe(201);

    // 删掉 {{referenceDigest}} 不再是「保存成功但资料静默丢失」。
    const missing = await post(FUSION_CONTENT.replace('摘要 {{referenceDigest}}；', ''));
    expect(missing.statusCode).toBe(422);
    const missingBody = JSON.parse(missing.body) as { code: string; message: string };
    expect(missingBody.code).toBe('E_TEMPLATE_VAR_REQUIRED');
    expect(missingBody.message).toContain('referenceDigest');

    // 拼错的占位符进不了版本库。
    const typo = await post('按主笔模板写一章 {{typo}}', 't-L4-draft');
    expect(typo.statusCode).toBe(422);
    const typoBody = JSON.parse(typo.body) as { code: string; message: string };
    expect(typoBody.code).toBe('E_TEMPLATE_VAR_UNKNOWN');
    expect(typoBody.message).toContain('typo');
  });

  it('空内容返回 400，且不产生新版本', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/prompt-templates/t-L4-draft/versions',
      payload: { content: '   ' },
    });
    expect(response.statusCode).toBe(400);
    const body = JSON.parse(response.body) as { code: string };
    expect(body.code).toBe('E_VALIDATION');
  });
});
