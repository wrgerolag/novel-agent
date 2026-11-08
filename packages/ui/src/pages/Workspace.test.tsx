// @vitest-environment jsdom
/**
 * S1-UI-04：2000 章虚拟滚动、自动保存、流式生成、检查点、成本常驻、⌘K 导出。
 */
'use strict';

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BATCH_CHAPTER_MAX } from '@novel/shared-types';
import App from '../App';

let root: Root | null = null;
let container: HTMLElement;
let editorBody = '初始正文。';
let versionCounter = 1;
let savedBodies: string[] = [];
let adopted = 0;
let currentChapterNo = 1;
let exported = false;
let streamRequests = 0;
let mergedBodies: string[] = [];
let aiStyleView: Record<string, unknown> = { status: 'not_computed', report: null };
let aiStyleRunView: Record<string, unknown> = { status: 'not_computed', report: null };
let aiStyleRuns = 0;
let aiStyleGets = 0;
let searchGets = 0;
let lastSearchQuery = '';
let biblePatches: Record<string, unknown>[] = [];
let materialPosts: Record<string, unknown>[] = [];
let materialList: Record<string, unknown>[] = [];
let suggestRequests: Record<string, unknown>[] = [];
let replaceRequests: Record<string, unknown>[] = [];
let continuationRequests: Record<string, unknown>[] = [];
let generationStartError: { code: string; message: string; detail: Record<string, unknown> } | null = null;
/** 取消用例的可控闸门：挂上后对应的生成请求悬住，resolve 才返回（模拟本机模型数分钟延迟）。 */
let contBlocked: Promise<void> | null = null;
let suggestBlocked: Promise<void> | null = null;
/** 解锁用例：挂起态 SSE 流，由用例控制 token/done 帧何时到。 */
let hungStream: { response: Response; push: (event: string, data: unknown) => void; close: () => void } | null = null;
/** 文风修订手动入口：请求记录、未配置模型（503）与挂起闸门。 */
const styleReviseRequests: Record<string, unknown>[] = [];
let styleReviseNoModel = false;
let styleReviseBlocked: Promise<void> | null = null;
/** 待确认实体（审批积压提示用）。 */
let proposalRows: Record<string, unknown>[] = [];
/** #68 上下文页三种数据：完整清单 / 没有生成记录 / 有生成但没留清单。 */
let contextMode: 'full' | 'none' | 'legacy' = 'full';
/** 章纲已确认但章节行还没建出来的场景开关：null 表示用默认的 2000 章列表。 */
let chapterCountOverride: number | null = null;
let outlineCountOverride: number | null = null;
/** 章纲里的章数（null=沿用单章样例）；缺章补齐用例用它把章纲设成完整 N 章。 */
let outlineChapterCount: number | null = null;
/** 章纲里缺失的章号（模拟 L2 分批漏写/中断留下的洞）：章纲补缺用例用。 */
let outlineChapterNoSkip: readonly number[] = [];
/** 章纲补缺请求次数（POST /works/w1/outlines/fill-gaps）。 */
let fillGapsCalls = 0;
/** 补缺请求体（断言 adjustNeighbors 开关传对了）。 */
let fillGapsBodies: Record<string, unknown>[] = [];
/** 服务端判定「没有缺号」→ 409（界面索引过期时的真实回应）。 */
let fillGapsConflict = false;
let materializeCalls = 0;
/** 批量用例用：章节状态、进行中的批量任务、以及两个批量端点的调用记录。 */
let chapterStatus = 'adopted';
/** 只有这些章号是草稿（用来造「只看草稿」过滤后只剩一部分行的场景）。 */
let draftChapterNos: readonly number[] = [];
/** 只有这些章号已定稿（一键全书要排除它们，不重写）。 */
let adoptedChapterNos: readonly number[] = [];
/** 这些章号没有正文（wordCount=0、无 current_version_id，planned 态）：批量断档判据用。 */
let textlessChapterNos: readonly number[] = [];
/** 这些章号不生成章节行（模拟「章纲有、树里缺」的断档）：补齐类用例用。 */
let chapterNoSkip: readonly number[] = [];
let batchTaskView: Record<string, unknown> | null = null;
let batchGenerateBodies: Record<string, unknown>[] = [];
let adoptBatchBodies: Record<string, unknown>[] = [];
let pauseTaskCalls = 0;
/** 历史版本清单被读的次数、回退请求体（FR-09 接界面的判据）。 */
let versionListCalls = 0;
const rollbackBodies: Record<string, unknown>[] = [];
/** 单任务详情被轮询的次数（批量进度冻结的判据：只读一次就是冻结）。 */
let taskDetailPolls = 0;

function makeHangingStream(): { response: Response; push: (event: string, data: unknown) => void; close: () => void } {
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  const stream = new ReadableStream<Uint8Array>({
    start(c) { controller = c; },
  });
  let seq = 0;
  return {
    response: new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    push(event, data) {
      seq += 1;
      controller?.enqueue(encoder.encode(`id: ${String(seq)}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
    },
    close() { controller?.close(); },
  };
}

const now = new Date().toISOString();

function chapter(no: number): Record<string, unknown> {
  const status = adoptedChapterNos.includes(no)
    ? 'adopted'
    : draftChapterNos.includes(no)
      ? 'draft'
      : chapterStatus;
  // 无正文章必须连 current_version_id 一起置空：前端的「有正文」判据与服务端
  // inspectBatchChapters.hasBody 同口径（有版本），只看 word_count 会误报。
  const hasBody = !textlessChapterNos.includes(no);
  return {
    id: `c${String(no)}`,
    workId: 'w1',
    chapterNo: no,
    volumeNo: Math.ceil(no / 100),
    title: `第 ${String(no)} 章`,
    orderIndex: no,
    status,
    currentVersionId: hasBody ? `v${String(no)}` : null,
    adoptedVersionId: hasBody ? `v${String(no)}` : null,
    wordCount: hasBody ? 500 : 0,
    rowVersion: 0,
    updatedAt: now,
  };
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ code: 0, data, message: '' }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** S3-AI-02 ⑥：#62 的 completed 响应样例（证据按后端 top3 口径）。 */
function aiStyleCompleted(score: number, band: string, label: string, suggestion: string): Record<string, unknown> {
  return {
    status: 'completed',
    chapterId: 'c1',
    versionId: 'v1',
    detectorVersion: 'ai-style-v1',
    report: {
      version: 'ai-style-v1',
      score,
      band,
      confidence: 'medium',
      calibration: {
        version: 'ai-style-calibration-v1',
        humanBaseline: 'baseline-hash',
        method: 'ai-style-band-v1',
        corpusHash: 'corpus-hash',
        sampleCount: 412,
      },
      profile: { rhythm: 0.6, lexicon: 0.4, structure: 0.5, narrative: 0.3, fingerprint: 0.2, voiceDrift: 0.45 },
      evidence: [
        {
          kind: 'sentence_uniformity',
          label,
          quote: '她站在黑暗里，风从窗缝钻进来。',
          suggestion,
          metric: { observed: 0.31, baselineMedian: 0.52, percentile: 0.92, contribution: 0.31 },
        },
        {
          kind: 'cliche_density',
          label: '套话密度',
          quote: '空气仿佛凝固了。',
          suggestion: '换成角色特有的感官写法',
          metric: { observed: 0.05, baselineMedian: 0.01, percentile: 0.88, contribution: 0.22 },
        },
      ],
      warnings: ['text_short', 'confidence_low'],
    },
  };
}

function sseResponse(frames: readonly { event: string; data: unknown }[]): Response {
  const encoder = new TextEncoder();
  const text = frames.map((frame, index) => `id: ${String(index + 1)}\nevent: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`).join('');
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(text));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = new URL(String(input), 'http://localhost');
  const path = url.pathname.replace(/^\/api\/v1/u, '');
  const method = init?.method ?? 'GET';
  const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;

  if (method === 'GET' && path === '/works') return json({ items: [{ id: 'w1', title: '2000 章作品', genre: '悬疑', status: 'writing', targetLength: 1000000, wordCount: 1000000, chapterCount: 2000, rowVersion: 0, createdAt: now, updatedAt: now }], nextCursor: null });
  if (method === 'GET' && path === '/works/w1') return json({ id: 'w1', title: '2000 章作品', genre: '悬疑', status: 'writing', targetLength: 1000000, wordCount: 1000000, chapterCount: 2000, rowVersion: 0, createdAt: now, updatedAt: now });
  if (method === 'GET' && path === '/works/w1/chapters') {
    if (chapterCountOverride !== null) {
      const nos = Array.from({ length: chapterCountOverride }, (_, index) => index + 1)
        .filter((no) => !chapterNoSkip.includes(no));
      return json({
        items: nos.map((no) => chapter(no)),
        nextCursor: null,
      });
    }
    const cursor = Number(url.searchParams.get('cursor') ?? '0');
    const start = Number.isFinite(cursor) ? cursor : 0;
    const items = Array.from({ length: Math.min(200, 2000 - start) }, (_, index) => chapter(start + index + 1));
    const last = start + items.length;
    return json({ items, nextCursor: last < 2000 ? String(last) : null });
  }
  if (method === 'GET' && /^\/chapters\/c\d+$/u.test(path)) {
    const no = Number(path.split('/').pop()?.replace(/^c/u, '') ?? '0');
    const generated = no === 1 && streamRequests > 0;
    return json({
      chapter: chapter(no),
      currentVersion: {
        id: generated ? 'vg1' : `v${String(no)}`,
        versionNo: generated ? 2 : 1,
        body: generated ? '生成文本' : (no === currentChapterNo ? editorBody : `第${String(no)}章正文。`),
        wordCount: generated ? 2 : 500,
        origin: generated ? 'ai' : 'import',
        createdAt: now,
      },
      meta: null,
    });
  }
  if (method === 'GET' && path === '/chapters/c1/context') {
    if (contextMode === 'none') return json({ generation: null, manifest: null });
    if (contextMode === 'legacy') {
      return json({
        generation: {
          id: 'g-legacy-1', status: 'completed', createdAt: now,
          promptBundleHash: null, cachePrefixHash: null, constraintBundleHash: null,
          tokensIn: 1800, tokensOut: 900, costMicro: '120000',
        },
        manifest: null,
      });
    }
    return json({
      generation: {
        id: 'g-full-1', status: 'completed', createdAt: now,
        promptBundleHash: 'bundle-hash-full', cachePrefixHash: 'cache-hash-full',
        constraintBundleHash: 'constraint-hash-full', tokensIn: 2080, tokensOut: 1200, costMicro: '2860000',
      },
      manifest: {
        version: 1,
        segments: [
          { kind: 'bible', sourceId: 'none', tokens: 900, originalTokens: 900, count: 6, originalCount: 6, trimmed: false, priority: 100, cacheable: true },
          { kind: 'reference', sourceId: 'ref-3', tokens: 600, originalTokens: 1500, count: 4, originalCount: 12, trimmed: true, priority: 20, cacheable: false },
          { kind: 'prompt', sourceId: 'prompt-v7', tokens: 700, originalTokens: 700, count: 1, originalCount: 1, trimmed: false, priority: 90, cacheable: true },
          { kind: 'output_reserve', sourceId: null, tokens: 2000, originalTokens: 2000, count: 0, originalCount: 0, trimmed: false, priority: 0, cacheable: false },
        ],
        totalTokens: 4200, inputTokens: 2200, usableTokens: 24576, reservedOutputTokens: 2000,
        ratio: 0.09, modelWindow: 32768, calibratedK: 1.4,
        constraintBundleHash: 'constraint-hash-full', memoryDegraded: false, memoryModel: 'qwen-long',
        trimmed: true,
        budget: {
          modelWindow: 32768, usableTokens: 24576, reservedOutputTokens: 2000, inputBudget: 22576,
          inputTokens: 2200, totalTokens: 4200, ratio: 0.09,
          lines: [
            { kind: 'reference', priority: 20, targetTokens: 2400, minTokens: 400, actualTokens: 600, ratio: 0.018, count: 4, maxCount: 12, trimmed: true },
          ],
        },
        trimLog: [{ kind: 'reference', reason: 'ladder', fromCount: 12, toCount: 4, freedTokens: 900 }],
        materialReceipts: [
          { kind: 'reference', itemId: 'chunk-11111111', units: 150, admitted: true },
          { kind: 'reference', itemId: 'chunk-22222222', units: 130, admitted: false, omissionReason: 'max-count' },
        ],
        requiredKinds: ['bible', 'prompt'],
      },
    });
  }
  if (method === 'POST' && path === '/chapters/c1/versions') {
    savedBodies.push(String(body?.body ?? ''));
    versionCounter += 1;
    return json({
      version: { id: `v${String(versionCounter)}`, versionNo: versionCounter, body: String(body?.body ?? ''), wordCount: 5, origin: 'human', createdAt: now },
      chapter: chapter(1),
    }, 201);
  }
  // FR-09 历史版本与回退：清单不带正文，正文按版本单独取
  if (method === 'GET' && path === '/chapters/c1/versions') {
    versionListCalls += 1;
    return json({
      items: [
        { id: 'v3', versionNo: 3, wordCount: 2100, wordCountUnit: 'cjk-v1', state: 'normal', origin: 'human', createdAt: now, isCurrent: true, isAdopted: false },
        { id: 'v2', versionNo: 2, wordCount: 2050, wordCountUnit: 'cjk-v1', state: 'normal', origin: 'ai', createdAt: now, isCurrent: false, isAdopted: true },
        { id: 'v1', versionNo: 1, wordCount: 1980, wordCountUnit: 'cjk-v1', state: 'normal', origin: 'revised', createdAt: now, isCurrent: false, isAdopted: false },
      ],
    });
  }
  if (method === 'GET' && /^\/versions\/v\d+$/u.test(path)) {
    return json({ id: path.slice('/versions/'.length), versionNo: 2, body: '第二版的正文开头：雾还没散。', wordCount: 2050, origin: 'ai', createdAt: now });
  }
  if (method === 'POST' && path === '/chapters/c1/rollback') {
    rollbackBodies.push(body ?? {});
    return json({ version: { id: 'v2', versionNo: 2, body: '第二版的正文开头：雾还没散。', wordCount: 2050, origin: 'ai', createdAt: now }, chapter: chapter(1), staleCount: 2, staleChapters: [] }, 201);
  }
  if (method === 'POST' && path === '/chapters/c1/generations') {
    if (generationStartError !== null) {
      return new Response(
        JSON.stringify({ code: generationStartError.code, data: null, message: generationStartError.message, detail: generationStartError.detail }),
        { status: 409, headers: { 'content-type': 'application/json' } },
      );
    }
    return json({ generationId: 'g1', taskId: 't1', deduped: false }, 202);
  }
  if (method === 'GET' && path === '/generations/g1/stream') {
    if (hungStream !== null) return hungStream.response;
    streamRequests += 1;
    return sseResponse([
      { event: 'meta', data: { generationId: 'g1', chapterId: 'c1' } },
      { event: 'phase', data: { role: 'writer', status: 'started' } },
      { event: 'token', data: { i: 0, text: '生成' } },
      { event: 'token', data: { i: 1, text: '文本' } },
      { event: 'consistency', data: { open: 1, issues: [{ id: 'i1', dimension: 'char', severity: 'warn', quote: '她站在黑暗里', evidence: {} }] } },
      { event: 'style', data: { metrics: { sentenceCv: 0.5 }, hits: 0 } },
      { event: 'cost', data: { tokensIn: 120, tokensOut: 80, costMicro: '2860000', cumulativeMicro: '2860000', budgetPct: 3.5 } },
      { event: 'done', data: { status: 'completed', versionId: 'vg1', versionNo: 2, words: 2, durationMs: 100 } },
    ]);
  }
  if (method === 'GET' && path === '/chapters/c1/revisions') {
    return json({
      items: [
        {
          id: 'r1',
          versionNo: 2,
          body: '修订后的第一段。\n\n第二段保持。',
          wordCount: 16,
          wordCountUnit: 'cjk-v1',
          origin: 'ai',
          generationId: 'g1',
          createdAt: now,
          baseVersionId: 'v1',
        },
      ],
    });
  }
  if (method === 'GET' && path === '/chapters/c1/review-snapshots') return json({ items: [] });
  if (method === 'GET' && path === '/chapters/c1/ai-style') {
    aiStyleGets += 1;
    return json(aiStyleView);
  }
  if (method === 'POST' && path === '/chapters/c1/ai-style') {
    aiStyleRuns += 1;
    return json(aiStyleRunView);
  }
  if (method === 'GET' && path === '/works/w1/recovery-candidates') return json({ items: [] });
  if (method === 'GET' && path === '/tasks') {
    return json({ items: batchTaskView === null ? [] : [batchTaskView], nextCursor: null });
  }
  // 批量进度轮询读的是单任务详情（useTaskWatch）；计数用来证明「真的在反复读」而不是只读一次
  const singleTask = /^\/tasks\/(bt1)$/u.exec(path);
  if (method === 'GET' && singleTask !== null) {
    taskDetailPolls += 1;
    return json({ task: batchTaskView, steps: [] });
  }
  if (method === 'POST' && path === '/tasks/bt1/pause') {
    pauseTaskCalls += 1;
    return json({ id: 'bt1', type: 'chapter_write_batch', status: 'paused', doneUnits: 2, totalUnits: 5 });
  }
  if (method === 'POST' && path === '/works/w1/chapters/batch-generations') {
    batchGenerateBodies.push(body ?? {});
    return json(
      {
        taskId: 'bt1',
        queued: [1, 2, 3].map((no) => ({ chapterNo: no, generationId: `g${String(no)}` })),
        deduped: false,
      },
      202,
    );
  }
  if (method === 'POST' && path === '/chapters/adopt-batch') {
    adoptBatchBodies.push(body ?? {});
    const raw = body === null ? undefined : body.chapterIds;
    const ids = Array.isArray(raw) ? (raw as unknown[]) : [];
    return json({
      adoptedCount: ids.length,
      skippedCount: 0,
      adopted: ids.map((id) => ({ id: String(id), chapterNo: 1, status: 'adopted', wordCount: 500 })),
      skipped: [],
    });
  }
  if (method === 'POST' && path === '/chapters/c1/review-snapshots') {
    return json({
      id: 'snap-1',
      chapterId: 'c1',
      sourceVersionId: 'v1',
      sourceReviewIds: ['i1'],
      items: Array.isArray(body?.items) ? body.items : [],
      guidance: body?.guidance ?? null,
      createdAt: now,
    }, 201);
  }
  if (method === 'POST' && path === '/chapters/c1/revisions/r1/merge') {
    mergedBodies.push(String(body?.body ?? ''));
    return json({
      version: { id: 'v9', versionNo: 9, body: String(body?.body ?? ''), wordCount: 5, origin: 'mixed', createdAt: now },
      chapter: chapter(1),
    }, 201);
  }
  if (method === 'POST' && path === '/chapters/c1/adopt') {
    adopted += 1;
    return json({ ...chapter(1), status: 'adopted' });
  }
  if (method === 'GET' && path === '/tasks/t1') {
    return json({ task: { id: 't1', type: 'chapter_write', status: 'completed', doneUnits: 1, totalUnits: 1, errorCode: null, errorMessageJson: null }, steps: [] });
  }
  if (method === 'POST' && path === '/works/w1/outlines/fill-gaps') {
    fillGapsCalls += 1;
    fillGapsBodies.push((body ?? {}) as Record<string, unknown>);
    if (fillGapsConflict) {
      return new Response(
        JSON.stringify({
          code: 'E_STATE_CONFLICT',
          data: null,
          message: '章纲没有缺号，不需要补齐',
          detail: { nextAction: '直接生成章节' },
        }),
        { status: 409, headers: { 'content-type': 'application/json' } },
      );
    }
    const expected = Array.from({ length: outlineChapterCount ?? 0 }, (_, index) => index + 1)
      .filter((no) => outlineChapterNoSkip.includes(no));
    return json(
      {
        taskId: 't-gap',
        ranges: expected.length === 0 ? [] : [{ startNo: expected[0], count: expected.length }],
        totalChapters: outlineChapterCount ?? 0,
        totalGapChapters: expected.length,
        neighborCandidates:
          (body as { adjustNeighbors?: unknown } | null)?.adjustNeighbors === true
            ? [1, 4].filter((no) => !expected.includes(no))
            : [],
      },
      202,
    );
  }
  // 章纲补缺任务的轮询：直接给 completed（第一次轮询时刷新章节树）
  if (method === 'GET' && path === '/tasks/t-gap') {
    return json({
      task: { id: 't-gap', type: 'outline_fill_gaps', status: 'completed', doneUnits: 1, totalUnits: 1, errorCode: null, errorMessageJson: null },
      steps: [],
    });
  }
  if (method === 'POST' && path === '/works/w1/export') {
    exported = true;
    return json({ exportId: 'e1', status: 'queued', progress: 0 }, 202);
  }
  if (method === 'GET' && path === '/exports/e1') {
    return json({ id: 'e1', workId: 'w1', format: 'epub', status: exported ? 'completed' : 'queued', progress: exported ? 100 : 0, fileName: 'test.epub', sizeBytes: 10, wordCount: 1000000, errorCode: null });
  }
  if (method === 'GET' && path === '/search') {
    searchGets += 1;
    lastSearchQuery = url.searchParams.get('q') ?? '';
    return json({
      items: [
        {
          kind: 'ref',
          id: 'chunk-1',
          title: '第七封信',
          snippet: '玉佩内侧刻着一枚编号，被人用指甲磨过。',
          score: 0.82,
          source: { refId: 'r1', chapterId: 'rc1', chunkIdx: 3, chapterIdx: 6, routes: ['vector', 'trgm'] },
        },
        {
          kind: 'bible',
          id: 'char-1',
          title: '林晚',
          snippet: '档案员 执拗，不肯认账',
          score: null,
          source: { knowledgeKind: 'bible_character' },
        },
      ],
      degraded: false,
      routes: { refs: ['vector', 'trgm'] },
    });
  }
  if (method === 'PATCH' && /^\/works\/w1\/bible\/characters\/[\w-]+$/u.test(path)) {
    biblePatches.push(body as Record<string, unknown>);
    return json({ id: 'b1', workId: 'w1', version: 3, characters: [], world: [], timeline: [], foreshadows: [] });
  }
  if (method === 'GET' && path === '/works/w1/materials') {
    return json({ items: materialList, nextCursor: null });
  }
  if (method === 'POST' && path === '/chapters/c1/proofread') {
    return json({
      detectorVersion: 'deterministic-proofread-v1',
      scannedChars: 1200,
      petPhrases: ['缓缓'],
      inserted: 2,
      items: [
        { id: 'f1', kind: 'typo', severity: 'warn', spanStart: 0, spanEnd: 4, quote: '迫不急待', suggestion: '迫不及待', status: 'open' },
        { id: 'f2', kind: 'pet_phrase', severity: 'hint', spanStart: 8, spanEnd: 10, quote: '缓缓', suggestion: null, status: 'open' },
      ],
    });
  }
  if (method === 'POST' && path === '/style-findings/f1/feedback') {
    return json({ id: 'f1', status: 'ignored' });
  }
  if (method === 'GET' && path === '/works/w1/entity-proposals') {
    return json({ items: proposalRows });
  }
  if (method === 'POST' && path === '/chapters/c1/style-revisions') {
    if (styleReviseBlocked !== null) await styleReviseBlocked;
    styleReviseRequests.push(body as Record<string, unknown>);
    if (styleReviseNoModel) {
      return new Response(
        JSON.stringify({
          code: 'E_KEY_MISSING',
          data: null,
          message: '未配置修订模型（revise 任务路由），无法执行文风修订',
          detail: { actionUrl: '/settings/models' },
        }),
        { status: 503, headers: { 'content-type': 'application/json' } },
      );
    }
    return json({ mode: 'auto', revisionId: 'sr1', pendingVersionId: 'pv1', pendingVersionNo: 9 }, 201);
  }
  if (method === 'POST' && path === '/chapters/c1/replacements/preview') {
    replaceRequests.push(body as Record<string, unknown>);
    return json({
      query: String(body?.query ?? ''),
      items: [{ start: 0, end: 2, context: '初始正文，替换测试' }],
      total: 1,
      truncated: false,
    });
  }
  if (method === 'POST' && path === '/chapters/c1/replacements/apply') {
    replaceRequests.push(body as Record<string, unknown>);
    return json({ replaced: 1, version: { versionNo: 2, body: '新版正文。' } });
  }
  if (method === 'POST' && path === '/chapters/c1/continuation') {
    if (contBlocked !== null) await contBlocked;
    continuationRequests.push(body as Record<string, unknown>);
    return json({ text: '她合上抽屉，转身走进雨里。', wordTarget: 800, durationMs: 12 });
  }
  if (method === 'POST' && path === '/chapters/c1/suggestions') {
    if (suggestBlocked !== null) await suggestBlocked;
    suggestRequests.push(body as Record<string, unknown>);

    return json({
      mode: String(body?.mode ?? 'next_beats'),
      items: ['她把信递过来。', '灯忽然灭了。'],
      durationMs: 12,
    });
  }
  if (method === 'GET' && path === '/works/w1/writing-daily') {
    return json({ points: [{ date: '2026-10-24', words: 1200 }], todayWords: 1200, streakDays: 3 });
  }
  if (method === 'POST' && path === '/works/w1/chapters/materialize') {
    materializeCalls += 1;
    // 真实服务端是**幂等补缺**：只补章纲里有、树里没有的章号，绝不缩现有章数。
    // 所以这里是 max(现有, 章纲)，不是覆盖——覆盖会把已有章节砍掉，一键生成只发出 1 章。
    chapterCountOverride = Math.max(chapterCountOverride ?? 0, outlineChapterCount ?? 1);
    chapterNoSkip = [];
    return json({
      workId: 'w1',
      outlineId: 'o1',
      outlineChapterCount: chapterCountOverride,
      created: [],
    });
  }
  if (method === 'GET' && path === '/works/w1/outlines') {
    if (outlineCountOverride === 0) return json({ items: [] });
    return json({
      items: [
        { id: 'o1', workId: 'w1', level: 'L2', version: 1, status: 'confirmed', parentId: null, payload: null, confirmedAt: now, invalidatedReason: null },
      ],
    });
  }
  if (method === 'GET' && path === '/outlines/o1') {
    return json({
      id: 'o1',
      workId: 'w1',
      level: 'L2',
      version: 1,
      status: 'confirmed',
      parentId: null,
      payload: null,
      confirmedAt: now,
      invalidatedReason: null,
      chapters: outlineChapterCount === null
        ? [
            {
              id: 'oc1',
              chapterNo: 1,
              title: '第 1 章',
              events: ['初始正文被改写'],
              hook: '灯灭之后谁在数数',
              infoGain: '守夜人第一次察觉潮汐被人为改动',
              wordTarget: 1200,
              function: '爆发',
            },
          ]
        : Array.from({ length: outlineChapterCount }, (_, index) => ({
            id: `oc${String(index + 1)}`,
            chapterNo: index + 1,
            title: `第 ${String(index + 1)} 章`,
            events: [`事件 ${String(index + 1)}`],
            hook: `钩子 ${String(index + 1)}`,
            infoGain: null,
            wordTarget: 1200,
            function: null,
          })).filter((item) => !outlineChapterNoSkip.includes(item.chapterNo)),
    });
  }
  if (method === 'POST' && path === '/works/w1/materials') {
    materialPosts.push(body as Record<string, unknown>);
    const created = {
      id: `m-new-${String(materialPosts.length)}`,
      workId: 'w1',
      kind: String(body?.kind ?? 'snippet'),
      title: (body?.title as string | undefined) ?? null,
      content: String(body?.content ?? ''),
      tags: Array.isArray(body?.tags) ? body.tags : [],
      source: body?.source ?? null,
      createdAt: now,
      updatedAt: now,
    };
    materialList = [created, ...materialList];
    return json(created, 201);
  }
  return new Response(JSON.stringify({ code: 'E_NOT_FOUND', data: null, message: `未覆盖：${method} ${path}` }), { status: 404, headers: { 'content-type': 'application/json' } });
});

async function flush(ms = 20): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor 超时');
    await flush(25);
  }
}

function buttonByText(text: string, root: ParentNode = document): HTMLButtonElement {
  const button = [...root.querySelectorAll<HTMLButtonElement>('button')].find((item) => (item.textContent ?? '').trim() === text);
  if (button === undefined) throw new Error(`找不到按钮：${text}`);
  return button;
}

async function click(element: HTMLElement): Promise<void> {
  await act(async () => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
  await flush();
}

async function fill(input: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(
    input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype,
    'value',
  )?.set;
  setter?.call(input, value);
  await act(async () => {
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await Promise.resolve();
  });
  await flush();
}

async function press(target: EventTarget, key: string, options: KeyboardEventInit = {}): Promise<void> {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function renderWorkspace(): Promise<void> {
  container = document.getElementById('root') as HTMLElement;
  root = createRoot(container);
  await act(async () => {
    root?.render(<App />);
  });
  await act(async () => {
    window.location.hash = '#/works/w1/workspace';
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await waitFor(() => document.body.textContent?.includes('2000') === true, 8000);
}

beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>';
  document.title = '小说创作智能体';
  document.documentElement.lang = 'zh-CN';
  localStorage.clear();
  // 选章会静默把章号写进地址（replaceState 不触发重挂载），用例间必须复位，否则上一例的章号会漏进下一例
  window.location.hash = '#/works';
  editorBody = '初始正文。';
  versionCounter = 1;
  savedBodies = [];
  adopted = 0;
  currentChapterNo = 1;
  exported = false;
  streamRequests = 0;
  mergedBodies = [];
  aiStyleView = { status: 'not_computed', report: null };
  aiStyleRunView = { status: 'not_computed', report: null };
  aiStyleRuns = 0;
  aiStyleGets = 0;
  searchGets = 0;
  lastSearchQuery = '';
  biblePatches = [];
  materialPosts = [];
  suggestRequests = [];
  replaceRequests = [];
  continuationRequests = [];
  generationStartError = null;
  contBlocked = null;
  suggestBlocked = null;
  hungStream = null;
  styleReviseRequests.length = 0;
  styleReviseNoModel = false;
  styleReviseBlocked = null;
  proposalRows = [];
  contextMode = 'full';
  chapterCountOverride = null;
  outlineCountOverride = null;
  outlineChapterCount = null;
  outlineChapterNoSkip = [];
  fillGapsCalls = 0;
  fillGapsBodies = [];
  fillGapsConflict = false;
  materializeCalls = 0;
  chapterStatus = 'adopted';
  draftChapterNos = [];
  adoptedChapterNos = [];
  textlessChapterNos = [];
  chapterNoSkip = [];
  batchTaskView = null;
  batchGenerateBodies = [];
  adoptBatchBodies = [];
  pauseTaskCalls = 0;
  taskDetailPolls = 0;
  versionListCalls = 0;
  rollbackBodies.length = 0;
  materialList = [
    {
      id: 'm1',
      workId: 'w1',
      kind: 'snippet',
      title: '雾夜的灯',
      content: '灯塔的光扫过海面，像一把慢慢合上的伞。',
      tags: ['意象'],
      source: { from: '第 1 章', refId: 'c1' },
      createdAt: now,
      updatedAt: now,
    },
  ];
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockClear();
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = null;
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('S1-UI-04 工作台', () => {
  it('2000 章虚拟滚动（DOM 只渲染窗口）+ 自动保存 ≤30s', async () => {
    // 页面首次加载 10 页章节 + 恢复焦点，留足时间

    await renderWorkspace();
    expect(document.querySelectorAll('.ui-virtual__item').length).toBeLessThan(100);
    const editor = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="章节正文"]') as HTMLTextAreaElement;
    expect(editor.value).toBe('初始正文。');
    await fill(editor, '人工修改后的正文。');
    await waitFor(() => savedBodies.length > 0, 3000);
    expect(savedBodies[0]).toBe('人工修改后的正文。');
    expect(document.body.textContent).toContain('已保存');
  }, 15000);

  it('流式生成：token 上屏、校验清单可勾选/不修改、成本常驻、检查点三动作', async () => {
    await renderWorkspace();
    await click(buttonByText('生成当前章'));
    await waitFor(() => document.body.textContent?.includes('生成文本') === true, 5000);
    expect(document.body.textContent).toContain('本章 ¥ 2.8600');
    await click(buttonByText('校验'));
    expect(document.body.textContent).toContain('她站在黑暗里');
    const waive = buttonByText('不修改');
    expect(waive.disabled).toBe(false);
    await click(waive);
    expect(buttonByText('已选不修改')).toBeDefined();
    expect(buttonByText('确认清单（生成快照）').disabled).toBe(false);
    await click(buttonByText('检查点'));
    expect(buttonByText('采纳并继续')).toBeDefined();
    expect(buttonByText('重生成')).toBeDefined();
    expect(buttonByText('暂停')).toBeDefined();
  }, 15000);

  it('生成前置 409：错误面板给深链按钮，点击直达处理页', async () => {
    generationStartError = {
      code: 'E_STATE_CONFLICT',
      message: '章纲尚未确认，不能发起章节生成',
      detail: { nextAction: '确认 L2 章纲', actionUrl: '/works/w1/outline' },
    };
    await renderWorkspace();
    await click(buttonByText('生成当前章'));
    await waitFor(() => document.querySelector('[data-testid="generation-error"]') !== null, 5000);
    expect(document.querySelector('[data-testid="generation-error"]')?.textContent).toContain('章纲尚未确认');
    const action = document.querySelector<HTMLButtonElement>('[data-testid="generation-error-action"]');
    expect(action?.textContent).toBe('去大纲页确认章纲');
    await click(action as HTMLButtonElement);
    expect(window.location.hash).toBe('#/works/w1/outline');
  }, 15000);

  it('跨页回台不掉章：树选章静默写地址与 localStorage；头部直达设定页', async () => {
    await renderWorkspace();
    const row = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
      (item) => (item.textContent ?? '').startsWith('第 3 章 ·'),
    ) as HTMLButtonElement;
    await click(row);
    await waitFor(() => window.location.hash === '#/works/w1/workspace/3', 3000);
    expect(window.location.hash).toBe('#/works/w1/workspace/3');
    expect(localStorage.getItem('novel:lastChapter:w1')).toBe('3');

    // 去作品库再回来（地址不带章号）：要落回第 3 章，而不是掉回第 1 章
    await act(async () => {
      window.location.hash = '#/works';
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      window.location.hash = '#/works/w1/workspace';
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(
      () => (document.querySelector<HTMLTextAreaElement>('textarea[aria-label="章节正文"]')?.value ?? '') === '第3章正文。',
      8000,
    );

    // 头部补了「设定」直达，补一趟设定不用走左栏
    await click(buttonByText('设定'));
    await waitFor(() => window.location.hash === '#/bible/w1', 3000);
  }, 15000);

  it('生成前置 409（出域未确认）：深链按钮指向设置-数据页', async () => {
    generationStartError = {
      code: 'E_EXFIL_UNACKED',
      message: '尚未确认「原文将发送至模型服务商」，请先在设置-数据页确认出域范围',
      detail: { actionUrl: '/settings/data' },
    };
    await renderWorkspace();
    await click(buttonByText('生成当前章'));
    await waitFor(() => document.querySelector('[data-testid="generation-error"]') !== null, 5000);
    const action = document.querySelector<HTMLButtonElement>('[data-testid="generation-error-action"]');
    expect(action?.textContent).toBe('去设置确认出域');
    await click(action as HTMLButtonElement);
    expect(window.location.hash).toBe('#/settings/data');
  }, 15000);

  it('修订稿逐段确认：默认用修稿，可改「用原稿」后合并提交', async () => {
    await renderWorkspace();
    await click(buttonByText('检查点'));
    await waitFor(() => document.body.textContent?.includes('待合并修订稿') === true);
    await click(buttonByText('逐段确认'));
    await waitFor(() => document.querySelector('#merge-hunk') !== null || document.querySelectorAll('[data-testid="merge-hunk"]').length > 0);
    // 批次 6.3：改动块要显示推断对应的章纲条目与章功能
    const outlineLine = document.querySelector('[data-testid="merge-outline"]')?.textContent ?? '';
    expect(outlineLine).toContain('初始正文被改写');
    expect(outlineLine).toContain('章功能 爆发');
    expect(document.querySelector('[data-testid="merge-plan"]')?.textContent).toContain('守夜人第一次察觉潮汐');

    // 6.3 补漏：作者可以手动改「这条挂到哪个章纲条目」，也可以不挂
    const anchorSelect = document.querySelector<HTMLSelectElement>('select[aria-label="改动 1 的章纲归属"]') as HTMLSelectElement;
    expect(anchorSelect).not.toBeNull();
    await act(async () => {
      anchorSelect.value = 'none';
      anchorSelect.dispatchEvent(new Event('change', { bubbles: true }));
      await Promise.resolve();
    });
    await flush();
    expect(document.querySelector('[data-testid="merge-outline"]')?.textContent).toContain('章纲未对应');
    const select = document.querySelector<HTMLSelectElement>('select[aria-label="改动 1 的选择"]') as HTMLSelectElement;
    expect(select).not.toBeNull();
    select.value = 'original';
    await act(async () => {
      select.dispatchEvent(new Event('change', { bubbles: true }));
      await Promise.resolve();
    });
    await flush();
    await click(buttonByText('完成合并'));
    await waitFor(() => mergedBodies.length > 0);
    expect(mergedBodies[0]).toBe('初始正文。');
  }, 15000);

  it('S3-AI-02 ⑥/§1401：生成结束后补拉 GET /ai-style，不依赖流内 risk', async () => {
    aiStyleView = aiStyleCompleted(58, 'high', '过渡词偏密', '删掉显式过渡词，用动作承接场景');
    await renderWorkspace();
    // 进章节时拉一次（loadDetail）。
    expect(aiStyleGets).toBe(1);
    await click(buttonByText('生成当前章'));
    await waitFor(() => document.querySelector('[data-testid="generation-done"]') !== null);
    // done 之后再补拉一次：风险是 done 后的旁路，前端不阻塞采纳。
    await waitFor(() => aiStyleGets >= 2);
    await click(buttonByText('文风风险'));
    await waitFor(() => document.querySelector('[data-testid="style-risk-score"]')?.textContent === '58');
    await click(buttonByText('检查点'));
    expect(buttonByText('采纳并继续').disabled).toBe(false);
  }, 15000);

  it('S3-AI-02 ⑥ 文风风险只读卡：分数/分档/置信度/校准/top 证据与建议', async () => {
    aiStyleView = aiStyleCompleted(62, 'high', '句长过于均匀', '拆长句，加入短句与口语停顿');
    await renderWorkspace();
    await click(buttonByText('文风风险'));
    await waitFor(() => document.querySelector('[data-testid="style-risk-report"]') !== null);
    expect(document.body.textContent).toContain('AI 文风风险分只提示不拦截，不是 AI 概率，也不作为验收门槛。');
    expect(document.querySelector('[data-testid="style-risk-score"]')?.textContent).toBe('62');
    expect(document.body.textContent).toContain('分档 偏高');
    expect(document.body.textContent).toContain('置信度 中');
    expect(document.body.textContent).toContain('F0 基线分档');
    expect(document.querySelectorAll('[data-testid="style-risk-evidence"]').length).toBe(2);
    expect(document.body.textContent).toContain('句长过于均匀');
    expect(document.body.textContent).toContain('她站在黑暗里，风从窗缝钻进来。');
    expect(document.body.textContent).toContain('建议：拆长句，加入短句与口语停顿');
    expect(document.body.textContent).toContain('人类基线分位 92%');
    expect(document.body.textContent).toContain('正文偏短，结论仅供参考');
    expect(document.body.textContent).toContain('置信度低');
    // 只读：卡内不得出现可编辑控件
    const card = document.querySelector('[data-testid="style-risk-card"]') as HTMLElement;
    expect(card.querySelector('textarea')).toBeNull();
    expect(card.querySelector('input')).toBeNull();
  }, 15000);

  it('S3-AI-02 ⑥/⑦ skipped（缺基线校准）给中文原因，且不拦截「采纳并继续」', async () => {
    aiStyleView = { status: 'skipped', reason: 'calibration_missing', report: null };
    await renderWorkspace();
    await click(buttonByText('文风风险'));
    await waitFor(() => document.querySelector('[data-testid="style-risk-skipped"]') !== null);
    expect(document.body.textContent).toContain('缺少作者人类基线校准文件');
    expect(document.body.textContent).toContain('不影响本章采纳');
    expect(document.querySelector('[data-testid="style-risk-report"]')).toBeNull();
    await click(buttonByText('检查点'));
    expect(buttonByText('采纳并继续').disabled).toBe(false);
  }, 15000);

  it('S3-AI-02 ⑥ 重新检测：POST /chapters/c1/ai-style 后渲染新报告', async () => {
    aiStyleView = { status: 'not_computed', report: null };
    aiStyleRunView = aiStyleCompleted(81, 'very_high', '段尾总结味', '删掉总结句，让场景自己收尾');
    await renderWorkspace();
    await click(buttonByText('文风风险'));
    await waitFor(() => document.querySelector('[data-testid="style-risk-empty"]') !== null);
    expect(document.body.textContent).toContain('本章还没有文风风险诊断，可点「重新检测」。');
    await click(buttonByText('重新检测'));
    await waitFor(() => document.querySelector('[data-testid="style-risk-score"]')?.textContent === '81');
    expect(document.body.textContent).toContain('分档 很高');
    expect(document.body.textContent).toContain('建议：删掉总结句，让场景自己收尾');
    expect(aiStyleRuns).toBe(1);
    const posted = fetchMock.mock.calls.some(
      ([input, init]) => String(input).endsWith('/api/v1/chapters/c1/ai-style') && (init?.method ?? 'GET') === 'POST',
    );
    expect(posted).toBe(true);
    expect(buttonByText('重新检测').disabled).toBe(false);
  }, 15000);

  it('S3-UI-01 选中词 → 快捷检索抽屉给出参考片段与设定条目', async () => {
    await renderWorkspace();
    const editor = document.querySelector<HTMLTextAreaElement>('[data-testid="editor"]') as HTMLTextAreaElement;
    await act(async () => {
      editor.focus();
      editor.selectionStart = 0;
      editor.selectionEnd = 2;
    });
    await act(async () => {
      editor.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    await waitFor(() => document.querySelector('[data-testid="search-item"]') !== null);
    expect(lastSearchQuery).toBe('初始');
    expect(searchGets).toBe(1);
    const text = document.body.textContent ?? '';
    expect(text).toContain('玉佩内侧刻着一枚编号');
    expect(text).toContain('参考书片段');
    expect(text).toContain('设定条目');
    // 来源标注必须落到具体章：参考书第 7 章（chapterIdx 从 0 计）。
    expect(text).toContain('参考书《第七封信》第 7 章');
  }, 15000);

  it('S3-UI-01 插入引用带来源标注，且不覆盖既有正文', async () => {
    await renderWorkspace();
    const editor = document.querySelector<HTMLTextAreaElement>('[data-testid="editor"]') as HTMLTextAreaElement;
    // 先选中一个真实区间作为检索词（折叠选区不应触发检索）。
    await act(async () => {
      editor.focus();
      editor.selectionStart = 0;
      editor.selectionEnd = 2;
    });
    await click(buttonByText('检索选中词'));
    await waitFor(() => document.querySelector('[data-testid="search-item"]') !== null);
    // 插入位置改到文末，验证是追加而不是覆盖。
    await act(async () => {
      editor.focus();
      editor.selectionStart = editor.value.length;
      editor.selectionEnd = editor.value.length;
    });
    const items = [...document.querySelectorAll<HTMLElement>('[data-testid="search-item"]')];
    const refItem = items.find((item) => (item.textContent ?? '').includes('玉佩内侧')) as HTMLElement;
    await click(buttonByText('插入并标注来源', refItem));
    await waitFor(() => (document.querySelector<HTMLTextAreaElement>('[data-testid="editor"]')?.value ?? '').includes('来源：参考书'));
    const value = (document.querySelector<HTMLTextAreaElement>('[data-testid="editor"]') as HTMLTextAreaElement).value;
    expect(value.startsWith('初始正文。')).toBe(true);
    expect(value).toContain('玉佩内侧刻着一枚编号，被人用指甲磨过。');
    expect(value).toContain('（来源：参考书《第七封信》第 7 章）');
    // 插入即触发自动保存链路（未保存 → 落库）。
    await waitFor(() => savedBodies.length > 0);
    expect(savedBodies[savedBodies.length - 1]).toContain('来源：参考书');
  }, 20000);

  it('S3-UI-01 设定速查保存：PATCH #18，并提示「仅对后续章节生效」', async () => {
    await renderWorkspace();
    await click(buttonByText('检索选中词'));
    await fill(document.querySelector<HTMLInputElement>('[aria-label="检索词"]') as HTMLInputElement, '玉佩');
    await click(buttonByText('检索'));
    await waitFor(() => document.querySelector('[data-testid="search-item"]') !== null);
    const items = [...document.querySelectorAll<HTMLElement>('[data-testid="search-item"]')];
    const bibleItem = items.find((item) => (item.textContent ?? '').includes('林晚')) as HTMLElement;
    await click(buttonByText('编辑人物特质', bibleItem));
    const input = document.querySelector<HTMLInputElement>('[aria-label="人物特质编辑"]') as HTMLInputElement;
    await fill(input, '执拗，不肯认账，随身带玉佩');
    await click(buttonByText('保存设定', bibleItem));
    await waitFor(() => biblePatches.length === 1);
    expect(biblePatches[0]).toEqual({ traits: '执拗，不肯认账，随身带玉佩' });
    await waitFor(() => document.body.textContent?.includes('仅对后续章节生效') === true);
    expect(document.body.textContent).toContain('已写过的章节不会回改');
    // 保存后重新检索取服务端结果，不在本地拼字符串。
    expect(searchGets).toBe(2);
  }, 20000);

  it('⌘K：采纳当前章 + 打开导出（范围/格式/下载链接）', async () => {
    await renderWorkspace();
    await press(window, 'k', { ctrlKey: true });
    let input = document.querySelector<HTMLInputElement>('.command-input') as HTMLInputElement;
    await fill(input, '采纳当前章');
    await press(input, 'Enter');
    await waitFor(() => adopted > 0);
    await waitFor(() => document.body.textContent?.includes('第 2 章') === true);

    await press(window, 'k', { ctrlKey: true });
    input = document.querySelector<HTMLInputElement>('.command-input') as HTMLInputElement;
    await fill(input, '导出作品');
    await press(input, 'Enter');
    await waitFor(() => document.querySelector('#export-scope') !== null);
    await click(buttonByText('开始导出'));
    await waitFor(() => document.body.textContent?.includes('completed') === true);
    const link = [...document.querySelectorAll<HTMLAnchorElement>('a')].find((item) => item.textContent?.includes('下载'));
    expect(link?.getAttribute('href')).toContain('/exports/e1/download');
    expect(exported).toBe(true);
  }, 15000);

  it('批次 1.4：选中正文存为素材，来源记到当前章', async () => {
    await renderWorkspace();
    const editor = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="章节正文"]') as HTMLTextAreaElement;
    editor.focus();
    editor.setSelectionRange(0, 4);
    await act(async () => {
      editor.dispatchEvent(new Event('select', { bubbles: true }));
      await Promise.resolve();
    });
    await click(buttonByText('存素材'));
    await waitFor(() => document.querySelector('#material-draft-content') !== null);
    expect(document.querySelector<HTMLTextAreaElement>('#material-draft-content')?.value).toBe('初始正文');
    await fill(document.querySelector<HTMLInputElement>('#material-draft-title') as HTMLInputElement, '开场句');
    await fill(document.querySelector<HTMLInputElement>('#material-draft-tags') as HTMLInputElement, '开场、氛围');
    await click(buttonByText('保存素材'));
    await waitFor(() => materialPosts.length === 1);
    expect(materialPosts[0]).toMatchObject({
      kind: 'snippet',
      content: '初始正文',
      title: '开场句',
      tags: ['开场', '氛围'],
      source: { from: '第 1 章', refId: 'c1' },
    });
    await waitFor(() => document.body.textContent?.includes('已存入素材') === true);
  }, 20000);

  it('批次 1.4：空白选区点「存素材」明确拒绝，不发请求', async () => {
    await renderWorkspace();
    const editor = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="章节正文"]') as HTMLTextAreaElement;
    editor.setSelectionRange(2, 2);
    await act(async () => {
      editor.dispatchEvent(new Event('select', { bubbles: true }));
      await Promise.resolve();
    });
    await click(buttonByText('存素材'));
    await waitFor(() => document.body.textContent?.includes('先选中一段正文') === true);
    expect(document.querySelector('#material-draft-content')).toBeNull();
    expect(materialPosts).toHaveLength(0);
  }, 20000);

  it('批次 1.4：素材库抽屉把素材插到光标处', async () => {
    await renderWorkspace();
    await click(buttonByText('素材库'));
    await waitFor(() => document.querySelector('[data-testid="material-pick"]') !== null);
    expect(document.body.textContent).toContain('灯塔的光扫过海面');
    await click(buttonByText('插入'));
    const editor = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="章节正文"]') as HTMLTextAreaElement;
    await waitFor(() => editor.value.includes('灯塔的光扫过海面'));
    // 光标默认在 0，插入应落在正文最前面，而不是覆盖
    expect(editor.value).toBe('灯塔的光扫过海面，像一把慢慢合上的伞。初始正文。');
    await waitFor(() => document.body.textContent?.includes('已插入到光标处') === true);
  }, 20000);

  it('批次 2.1：⌘Enter 进专注只留稿纸与进度条，Esc 退出恢复三栏', async () => {
    await renderWorkspace();
    expect(document.querySelector('[aria-label="章节树"]')).not.toBeNull();
    expect(document.querySelector('[aria-label="智能体面板"]')).not.toBeNull();

    await press(window, 'Enter', { ctrlKey: true });
    const bar = document.querySelector('[data-testid="focus-bar"]') as HTMLElement;
    expect(bar).not.toBeNull();
    expect(document.querySelector('[aria-label="章节树"]')).toBeNull();
    expect(document.querySelector('[aria-label="智能体面板"]')).toBeNull();
    // 目标字数来自章纲 wordTarget=1200，正文字数实时算
    expect(document.querySelector('[data-testid="focus-progress"]')?.textContent).toContain('/ 1200 字');

    // 专注中仍能写：编辑框还在
    const editor = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="章节正文"]') as HTMLTextAreaElement;
    await fill(editor, '专注里继续写一段。');
    expect(document.querySelector('[data-testid="focus-progress"]')?.textContent).toContain('本章 9');

    await press(window, 'Escape');
    expect(document.querySelector('[data-testid="focus-bar"]')).toBeNull();
    expect(document.querySelector('[aria-label="章节树"]')).not.toBeNull();
    expect(document.querySelector('[aria-label="智能体面板"]')).not.toBeNull();
  }, 20000);

  it('批次 2.2：专注期间非致命通知只涨角标，退出时一次性交代', async () => {
    await renderWorkspace();
    await press(window, 'Enter', { ctrlKey: true });
    expect(document.querySelector('[data-testid="focus-bar"]')).not.toBeNull();

    // 采纳是成功类通知：专注中不应弹出
    await press(window, 'k', { ctrlKey: true });
    const input = document.querySelector<HTMLInputElement>('.command-input') as HTMLInputElement;
    await fill(input, '采纳当前章');
    await press(input, 'Enter');
    await waitFor(() => document.querySelector('[data-testid="focus-quiet"]') !== null);
    expect(document.querySelector('[data-testid="focus-quiet"]')?.textContent).toBe('1');
    expect(document.body.textContent).not.toContain('本章已采纳');

    await press(window, 'Escape');
    await waitFor(() => document.body.textContent?.includes('专注期间 1 条通知') === true);
    expect(document.body.textContent).toContain('最近一条：本章已采纳');
  }, 20000);

  it('批次 2.3：章节树按卷分组，行内带章纲摘要与字数', async () => {
    await renderWorkspace();
    await waitFor(() => document.querySelector('[data-testid="volume-row"]') !== null);
    const volumes = [...document.querySelectorAll<HTMLElement>('[data-testid="volume-row"]')];
    expect(volumes.length).toBeGreaterThan(0);
    expect(volumes[0]?.textContent).toContain('第 1 卷');
    expect(volumes[0]?.textContent).toContain('完成 100/100');

    await waitFor(() => document.querySelector('[data-testid="chapter-summary"]') !== null);
    const summary = document.querySelector<HTMLElement>('[data-testid="chapter-summary"]')?.textContent ?? '';
    expect(summary).toContain('守夜人第一次察觉潮汐被人为改动');
  }, 20000);

  it('批次 2.4：今日目标条显示今日字数/连续天数，目标可改并记住；专注中也可看', async () => {
    await renderWorkspace();
    await waitFor(() => (document.querySelector('[data-testid="daily-bar"]')?.textContent ?? '').includes('1200'));
    const bar = document.querySelector<HTMLElement>('[data-testid="daily-bar"]') as HTMLElement;
    expect(bar.textContent).toContain('今日 1200 / 2000 字');
    expect(bar.textContent).toContain('连续更新 3 天');

    await fill(document.querySelector<HTMLInputElement>('#daily-target') as HTMLInputElement, '1500');
    expect(localStorage.getItem('novel:daily-target')).toBe('1500');
    expect(document.querySelector('[data-testid="daily-bar"]')?.textContent).toContain('/ 1500 字');

    await press(window, 'Enter', { ctrlKey: true });
    expect(document.querySelector('[data-testid="focus-daily"]')?.textContent).toContain('今日 1200 字');
  }, 20000);

  it('批次 2.5：打字机滚动是开关且记住本机偏好', async () => {
    await renderWorkspace();
    const label = [...document.querySelectorAll('label')].find((item) => item.textContent?.includes('打字机')) as HTMLElement;
    const box = label.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(box.checked).toBe(false);
    await click(box);
    expect(localStorage.getItem('novel:typewriter')).toBe('1');
    expect(box.checked).toBe(true);
  }, 20000);

  it('3.3 消费端：续写面板生成预览，插入只走编辑器（不直接写库）', async () => {
    await renderWorkspace();
    await click(buttonByText('接着写'));
    await waitFor(() => document.querySelector('#cont-tail') !== null);
    // 默认带上正文结尾
    expect((document.querySelector<HTMLTextAreaElement>('#cont-tail') as HTMLTextAreaElement).value).toContain('初始正文');
    await fill(document.querySelector<HTMLTextAreaElement>('#cont-tail') as HTMLTextAreaElement, '雨落在旧档案馆的瓦上，林晚把最后一封信收进抽屉，她记得这封信的字迹。');
    await fill(document.querySelector<HTMLInputElement>('#cont-change') as HTMLInputElement, '林晚决定离开');
    await fill(document.querySelector<HTMLInputElement>('#cont-next') as HTMLInputElement, '让钥匙出现');
    await click(buttonByText('生成续写'));

    await waitFor(() => document.querySelector('[data-testid="continuation-text"]') !== null);
    expect(continuationRequests[0]).toMatchObject({
      sceneChange: '林晚决定离开',
      nextBeat: '让钥匙出现',
      wordTarget: 800,
    });
    expect(document.body.textContent).toContain('她合上抽屉');
    // 生成阶段不写版本
    expect(savedBodies).toHaveLength(0);

    await click(buttonByText('插入到末尾'));
    const editor = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="章节正文"]') as HTMLTextAreaElement;
    await waitFor(() => editor.value.includes('她合上抽屉'));
    expect(editor.value).toContain('初始正文');
    await waitFor(() => savedBodies.length > 0, 3000);
    expect(savedBodies[savedBodies.length - 1]).toContain('她合上抽屉');
  }, 20000);

  it('生成期间解锁：切章能继续写，流文本只占生成中的章；完成发后台通知', async () => {
    hungStream = makeHangingStream();
    await renderWorkspace();
    await click(buttonByText('生成当前章'));
    await waitFor(() => document.querySelector('[data-testid="streaming-text"]') !== null, 5000);
    hungStream.push('meta', { generationId: 'g1', chapterId: 'c1' });
    hungStream.push('token', { i: 0, text: '生成的开篇' });
    await waitFor(() => (document.querySelector('[data-testid="streaming-text"]')?.textContent ?? '').includes('生成的开篇'), 5000);

    // 章节树不再被生成锁死：第 2 章可点，切过去编辑器显示该章正文（不是流文本）
    const row2 = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
      (item) => (item.textContent ?? '').startsWith('第 2 章 ·'),
    ) as HTMLButtonElement;
    expect(row2.disabled).toBe(false);
    await click(row2);
    await waitFor(() => (document.querySelector<HTMLTextAreaElement>('textarea[aria-label="章节正文"]')?.value ?? '') === '第2章正文。', 5000);
    expect(document.querySelector('[data-testid="streaming-text"]')).toBeNull();
    // 切走时有提示：生成在后台继续
    expect(document.body.textContent).toContain('本章仍在后台生成');

    // 切回生成中的第 1 章：编辑器可写（源稿冻结保护），显示后台生成提示
    const row1 = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
      (item) => (item.textContent ?? '').startsWith('第 1 章 ·'),
    ) as HTMLButtonElement;
    await click(row1);
    await waitFor(() => document.querySelector('[data-testid="background-generation-notice"]') !== null, 5000);
    expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="章节正文"]')).not.toBeNull();

    // 生成完成：即使人不在生成的那章，也有完成通知
    hungStream.push('done', { versionId: 'vg1', versionNo: 2, words: 5 });
    hungStream.close();
    await waitFor(() => (document.body.textContent ?? '').includes('生成完成（后台）') === true, 5000);
  }, 20000);

  it('抽取出的待确认实体在工作台有出口：显示条数并可跳档案页', async () => {
    proposalRows = [
      { id: 'p1', refId: null, kind: 'character', name: '甲', payload: {}, status: 'pending' },
      { id: 'p2', refId: null, kind: 'world', name: '乙', payload: {}, status: 'pending' },
    ];
    await renderWorkspace();
    await waitFor(() => document.querySelector('[data-testid="pending-proposals-hint"]') !== null, 5000);
    expect(document.querySelector('[data-testid="pending-proposals-hint"]')?.textContent).toContain('2 条实体还没确认');
    await click(document.querySelector('[data-testid="goto-proposals"]') as HTMLElement);
    await waitFor(() => window.location.hash === '#/works/w1/archive');
  }, 20000);

  it('文风修订手动入口：产修订稿后刷新待合并列表；未配置模型 503 给深链', async () => {
    await renderWorkspace();
    await click(buttonByText('检查点'));
    await click(buttonByText('文风修订（只改语言不改剧情）'));
    await waitFor(() => (document.body.textContent ?? '').includes('修订稿已产出') === true, 5000);
    expect(styleReviseRequests[0]).toMatchObject({ mode: 'auto' });
    // 产物是待合并稿：逐段确认入口出现在同一面板，正文没有被替换
    await waitFor(() => document.body.textContent?.includes('待合并修订稿') === true);
    const editor = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="章节正文"]') as HTMLTextAreaElement;
    expect(editor.value).not.toContain('修订后的第一段');

    // 未配置修订模型：503 的 actionUrl 渲染成「去配置修订模型」
    styleReviseNoModel = true;
    await click(buttonByText('文风修订（只改语言不改剧情）'));
    await waitFor(() => document.querySelector('[data-testid="style-revise-error"]') !== null, 5000);
    expect(document.querySelector('[data-testid="style-revise-error"]')?.textContent).toContain('未配置修订模型');
    await click(document.querySelector('[data-testid="style-revise-error-action"]') as HTMLElement);
    await waitFor(() => window.location.hash === '#/settings/models');
  }, 20000);

  it('文风修订等待中可取消', async () => {
    let release: () => void = () => undefined;
    styleReviseBlocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    await renderWorkspace();
    await click(buttonByText('检查点'));
    await click(buttonByText('文风修订（只改语言不改剧情）'));
    await waitFor(() => document.querySelector('[data-testid="style-revise-cancel"]') !== null, 5000);
    expect(document.querySelector('[data-testid="style-revise-run"]')?.textContent).toContain('已等待');
    await click(buttonByText('取消'));
    expect(document.querySelector('[data-testid="style-revise-cancel"]')).toBeNull();
    release();
    await flush(50);
    expect(document.body.textContent).not.toContain('修订稿已产出');
  }, 20000);

  it('续写等待中可取消：取消立即复位，迟到的结果不再上屏', async () => {
    let release: () => void = () => undefined;
    contBlocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    await renderWorkspace();
    await click(buttonByText('接着写'));
    await waitFor(() => document.querySelector('#cont-tail') !== null);
    await fill(document.querySelector<HTMLTextAreaElement>('#cont-tail') as HTMLTextAreaElement, '雨落在旧档案馆的瓦上，林晚把最后一封信收进抽屉，她记得这封信的字迹。');
    await click(buttonByText('生成续写'));
    await waitFor(() => document.querySelector('[data-testid="continuation-waiting"]') !== null, 5000);
    // 等待读数在走，取消按钮可达
    expect(document.querySelector('[data-testid="continuation-waiting"]')?.textContent).toContain('已等待');

    await click(buttonByText('取消'));
    expect(document.querySelector('[data-testid="continuation-waiting"]')).toBeNull();
    expect(buttonByText('生成续写').disabled).toBe(false);
    expect(document.querySelector('[data-testid="continuation-text"]')).toBeNull();

    // 请求这时才回来：结果被丢弃，不悄悄替换正文预览
    release();
    await flush(50);
    expect(document.querySelector('[data-testid="continuation-text"]')).toBeNull();
  }, 20000);

  it('局部建议等待中可取消：取消立即复位，迟到的候选不上屏', async () => {
    let release: () => void = () => undefined;
    suggestBlocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    await renderWorkspace();
    const editor = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="章节正文"]') as HTMLTextAreaElement;
    editor.focus();
    editor.setSelectionRange(0, 4);
    await act(async () => {
      editor.dispatchEvent(new Event('select', { bubbles: true }));
      await Promise.resolve();
    });
    await click(buttonByText('建议'));
    await waitFor(() => document.querySelector('[data-testid="suggest-waiting"]') !== null, 5000);

    await click(buttonByText('取消'));
    expect(document.querySelector('[data-testid="suggest-waiting"]')).toBeNull();
    expect(document.querySelectorAll('[data-testid="suggest-item"]').length).toBe(0);

    release();
    await flush(50);
    expect(document.querySelectorAll('[data-testid="suggest-item"]').length).toBe(0);
  }, 20000);

  it('批次 5：选中正文唤出局部建议，采纳后写回正文', async () => {
    await renderWorkspace();
    const editor = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="章节正文"]') as HTMLTextAreaElement;
    editor.focus();
    editor.setSelectionRange(0, 4);
    await act(async () => {
      editor.dispatchEvent(new Event('select', { bubbles: true }));
      await Promise.resolve();
    });

    await click(buttonByText('建议'));
    await waitFor(() => document.querySelectorAll('[data-testid="suggest-item"]').length === 2);
    expect(suggestRequests[0]?.selection).toBe('初始正文');
    expect(suggestRequests[0]?.mode).toBe('next_beats');
    expect(document.querySelector('[data-testid="suggest-selection"]')?.textContent).toContain('初始正文');

    await click(buttonByText('插入'));
    const after = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="章节正文"]') as HTMLTextAreaElement;
    await waitFor(() => after.value.includes('她把信递过来。'));
    // 走向类是「追加在选区之后」，不是覆盖原文
    expect(after.value).toContain('初始正文');
    expect(document.querySelector('[data-testid="suggest-item"]')).toBeNull();
  }, 20000);

  it('批次 5：没有选区就点建议 → 明确提示且不发请求', async () => {
    await renderWorkspace();
    const editor = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="章节正文"]') as HTMLTextAreaElement;
    editor.setSelectionRange(2, 2);
    await act(async () => {
      editor.dispatchEvent(new Event('select', { bubbles: true }));
      await Promise.resolve();
    });
    await click(buttonByText('建议'));
    await waitFor(() => document.body.textContent?.includes('先选中一段正文') === true);
    expect(suggestRequests).toHaveLength(0);
  }, 20000);

  it('批次 6.1：校对列出问题，忽略后从列表消失（重算不再提示）', async () => {
    await renderWorkspace();
    await click(buttonByText('校对'));
    await waitFor(() => document.querySelectorAll('[data-testid="proof-item"]').length === 2);
    expect(document.body.textContent).toContain('迫不急待');
    expect(document.body.textContent).toContain('迫不及待');
    expect(document.body.textContent).toContain('缓缓');

    await click(buttonByText('忽略'));
    await waitFor(() => document.querySelectorAll('[data-testid="proof-item"]').length === 1);
    expect(document.body.textContent).not.toContain('迫不急待');
  }, 20000);

  it('批次 6.2：替换先预览命中，再按 span 应用（产新版本）', async () => {
    await renderWorkspace();
    await click(buttonByText('替换'));
    await fill(document.querySelector<HTMLInputElement>('input[aria-label="查找"]') as HTMLInputElement, '初始');
    await fill(document.querySelector<HTMLInputElement>('input[aria-label="替换为"]') as HTMLInputElement, '新版');
    await click(buttonByText('预览'));
    await waitFor(() => document.querySelectorAll('[data-testid="replace-match"]').length === 1);
    expect(replaceRequests[0]?.query).toBe('初始');

    await click(buttonByText('应用选中'));
    await waitFor(() => replaceRequests.length === 2, 2000);
    // 落库由 loadDetail 刷新，saveState 会被重置；以完成提示为准
    await waitFor(() => document.body.textContent?.includes('产生新版本（1 处）') === true);
    const apply = replaceRequests[1] as { replacement?: string; spans?: { start: number; end: number }[] };
    expect(apply.replacement).toBe('新版');
    expect(apply.spans).toEqual([{ start: 0, end: 2 }]);
  }, 20000);

  /** 空章节场景不能用 renderWorkspace：它等的是 2000 章计数。 */
  async function mountWorkspace(): Promise<void> {
    container = document.getElementById('root') as HTMLElement;
    root = createRoot(container);
    await act(async () => {
      root?.render(<App />);
    });
    await act(async () => {
      window.location.hash = '#/works/w1/workspace';
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  it('章纲已确认但章节没落成：空态一键补齐，补齐后智能体不再显示未选择', async () => {
    chapterCountOverride = 0;
    await mountWorkspace();
    await waitFor(() => document.querySelector('[data-testid="chapter-tree-empty"]') !== null, 8000);
    expect(document.body.textContent).toContain('还没落成章节');
    // 没章节时智能体面板的 Chip 只能显示「未选择」——那是同一件事的下游表现。
    expect(document.body.textContent).toContain('未选择');

    const button = document.querySelector('[data-testid="materialize-chapters"]') as HTMLButtonElement;
    expect(button.textContent).toContain('按章纲补齐 1 章');
    await act(async () => {
      button.click();
    });
    expect(materializeCalls).toBe(1);
    await waitFor(() => document.querySelector('[data-testid="chapter-tree-empty"]') === null, 8000);
    expect(document.body.textContent).not.toContain('未选择');
  }, 20000);

  it('章节与章纲都没有：空态引导去大纲页，不给补齐按钮', async () => {
    chapterCountOverride = 0;
    outlineCountOverride = 0;
    await mountWorkspace();
    await waitFor(() => document.querySelector('[data-testid="chapter-tree-empty"]') !== null, 8000);
    expect(document.body.textContent).toContain('还没有章节');
    expect(document.querySelector('[data-testid="materialize-chapters"]')).toBeNull();
    expect(materializeCalls).toBe(0);
  }, 20000);

  /** React 的 checkbox onChange 由 click 驱动（不是 change），所以这里走真实点击。 */
  async function check(input: HTMLInputElement, value: boolean): Promise<void> {
    if (input.checked !== value) await click(input);
  }

  function pickInput(no: number): HTMLInputElement {
    const input = document.querySelector<HTMLInputElement>(`[data-testid="pick-chapter-${String(no)}"]`);
    if (input === null) throw new Error(`找不到第 ${String(no)} 章的勾选框`);
    return input;
  }

  function pickModeInput(): HTMLInputElement {
    return document.querySelector<HTMLInputElement>('[data-testid="pick-mode"]') as HTMLInputElement;
  }

  it('批量模式勾三章：一次串行生成，请求带连续章号', async () => {
    chapterStatus = 'planned';
    chapterCountOverride = 3;
    await mountWorkspace();
    await waitFor(() => document.querySelector('[data-testid="pick-mode"]') !== null, 8000);
    await check(pickModeInput(), true);
    await waitFor(() => document.querySelectorAll('[data-testid="pick-chapter-1"]').length === 1, 8000);
    for (const no of [1, 2, 3]) await check(pickInput(no), true);

    const button = document.querySelector<HTMLButtonElement>('[data-testid="batch-generate"]') as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    expect(button.textContent).toContain('生成所选 3 章');
    await click(button);

    await waitFor(() => batchGenerateBodies.length === 1, 8000);
    expect(batchGenerateBodies[0]?.chapterNos).toEqual([1, 2, 3]);
  }, 30000);

  it('勾了断档且中间没正文的章号：批量按钮禁用并当场说明原因', async () => {
    chapterStatus = 'planned';
    textlessChapterNos = [2];
    chapterCountOverride = 3;
    await mountWorkspace();
    await waitFor(() => document.querySelector('[data-testid="pick-mode"]') !== null, 8000);
    await check(pickModeInput(), true);
    await waitFor(() => document.querySelectorAll('[data-testid="pick-chapter-1"]').length === 1, 8000);
    await check(pickInput(1), true);
    await check(pickInput(3), true);

    const button = document.querySelector<HTMLButtonElement>('[data-testid="batch-generate"]') as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(document.querySelector('[data-testid="batch-bar"]')?.textContent).toContain('第 2 章还没有正文');
    expect(batchGenerateBodies).toHaveLength(0);
  }, 30000);

  it('断档处的章已有正文：放行（已定稿的章不需要重写）', async () => {
    // 第 2 章是草稿（有正文），勾第 1、3 章跳过它——全书批量天然绕过已有正文的章
    chapterStatus = 'planned';
    draftChapterNos = [2];
    chapterCountOverride = 3;
    await mountWorkspace();
    await waitFor(() => document.querySelector('[data-testid="pick-mode"]') !== null, 8000);
    await check(pickModeInput(), true);
    await waitFor(() => document.querySelectorAll('[data-testid="pick-chapter-1"]').length === 1, 8000);
    await check(pickInput(1), true);
    await check(pickInput(3), true);

    const button = document.querySelector<HTMLButtonElement>('[data-testid="batch-generate"]') as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    await click(button);
    await waitFor(() => batchGenerateBodies.length === 1, 8000);
    expect(batchGenerateBodies[0]?.chapterNos).toEqual([1, 3]);
  }, 30000);

  it('一次定稿全部草稿：请求带上所有草稿章 id 与作品号', async () => {
    chapterStatus = 'draft';
    chapterCountOverride = 4;
    await mountWorkspace();
    await waitFor(() => document.querySelector('[data-testid="pick-mode"]') !== null, 8000);
    await check(pickModeInput(), true);
    await waitFor(() => document.querySelectorAll('[data-testid="pick-chapter-1"]').length === 1, 8000);

    const button = document.querySelector<HTMLButtonElement>('[data-testid="batch-adopt-all"]') as HTMLButtonElement;
    expect(button.textContent).toContain('一次定稿全部 4 章草稿');
    await click(button);

    await waitFor(() => adoptBatchBodies.length === 1, 8000);
    expect(adoptBatchBodies[0]?.workId).toBe('w1');
    expect(adoptBatchBodies[0]?.chapterIds).toEqual(['c1', 'c2', 'c3', 'c4']);
  }, 30000);

  it('批量在写时显示章数进度，并留出暂停入口', async () => {
    chapterStatus = 'planned';
    chapterCountOverride = 5;
    batchTaskView = {
      id: 'bt1',
      type: 'chapter_write_batch',
      status: 'running',
      doneUnits: 2,
      totalUnits: 5,
      currentUnit: 'ch-3',
      errorCode: null,
      errorMessageJson: null,
    };
    await mountWorkspace();
    await waitFor(() => document.querySelector('[data-testid="batch-progress"]') !== null, 8000);
    expect(document.querySelector('[data-testid="batch-progress"]')?.textContent).toContain('批量 2/5 章');

    await click(document.querySelector<HTMLButtonElement>('[data-testid="batch-pause"]') as HTMLButtonElement);
    await waitFor(() => pauseTaskCalls === 1, 8000);

    // 进度必须随轮询往前走：服务端写到第 4 章，界面不能还停在 2/5
    await waitFor(() => taskDetailPolls >= 2, 12000);
    batchTaskView = { ...batchTaskView, doneUnits: 4 };
    await waitFor(
      () => document.querySelector('[data-testid="batch-progress-text"]')?.textContent?.includes('批量 4/5 章') === true,
      12000,
    );
  }, 30000);

  it('批量任务中断时把原因摊在面板上，且面板不因落定而消失', async () => {
    chapterStatus = 'planned';
    chapterCountOverride = 5;
    batchTaskView = {
      id: 'bt1',
      type: 'chapter_write_batch',
      status: 'running',
      doneUnits: 1,
      totalUnits: 5,
      currentUnit: 'ch-2',
      errorCode: null,
      errorMessageJson: null,
    };
    await mountWorkspace();
    await waitFor(() => document.querySelector('[data-testid="batch-progress"]') !== null, 8000);

    batchTaskView = {
      ...batchTaskView,
      status: 'failed',
      errorCode: 'E_UPSTREAM_TIMEOUT',
      errorMessageJson: { failureReason: '第 2 章主笔连续三次超时，已切备用模型仍失败' },
    };
    await waitFor(
      () => document.querySelector('[data-testid="batch-progress-text"]')?.textContent?.includes('中断') === true,
      12000,
    );
    const text = document.querySelector('[data-testid="batch-progress-text"]')?.textContent ?? '';
    expect(text).toContain('第 2 章主笔连续三次超时');
    expect(text).toContain('批量 1/5 章');
    // 落定后不该只剩一个「在写」按钮：暂停/取消都不再出现
    expect(document.querySelector('[data-testid="batch-pause"]')).toBeNull();
  }, 30000);

  function pickAllInput(): HTMLInputElement {
    return document.querySelector<HTMLInputElement>('[data-testid="pick-all"]') as HTMLInputElement;
  }

  function draftOnlyInput(): HTMLInputElement {
    return document.querySelector<HTMLInputElement>('[data-testid="draft-only"]') as HTMLInputElement;
  }

  function pickedText(): string {
    return document.querySelector('[data-testid="batch-picked"]')?.textContent ?? '';
  }

  async function enterPickMode(): Promise<void> {
    await waitFor(() => document.querySelector('[data-testid="pick-mode"]') !== null, 8000);
    await check(pickModeInput(), true);
    await waitFor(() => document.querySelectorAll('[data-testid="pick-chapter-1"]').length === 1, 8000);
  }

  it('全选：一次勾满可见行并报出章号范围，再点清空', async () => {
    chapterStatus = 'planned';
    chapterCountOverride = 3;
    await mountWorkspace();
    await enterPickMode();

    await check(pickAllInput(), true);
    await waitFor(() => pickedText().includes('已选 3 章') === true, 8000);
    expect(pickedText()).toContain('第 1–第 3 章');
    for (const no of [1, 2, 3]) expect(pickInput(no).checked).toBe(true);
    expect(buttonByText('生成所选 3 章').disabled).toBe(false);
    await click(buttonByText('生成所选 3 章'));
    await waitFor(() => batchGenerateBodies.length === 1, 8000);
    expect(batchGenerateBodies[0]?.chapterNos).toEqual([1, 2, 3]);

    // 发起后勾选清空，全选框也随之回到未选状态
    await waitFor(() => pickedText().includes('未选章') === true, 8000);
    expect(pickAllInput().checked).toBe(false);
  }, 30000);

  it('全选跟随「只看草稿」：半选态可辨，取消全选连被过滤掉的勾选一起清空', async () => {
    chapterStatus = 'adopted';
    draftChapterNos = [2, 4];
    chapterCountOverride = 5;
    await mountWorkspace();
    await enterPickMode();

    await check(pickInput(1), true);
    expect(pickAllInput().indeterminate).toBe(true);
    expect(pickAllInput().checked).toBe(false);

    await check(draftOnlyInput(), true);
    await waitFor(() => document.querySelectorAll('[data-testid="pick-chapter-2"]').length === 1, 8000);
    expect(document.querySelectorAll('[data-testid^="pick-chapter-"]')).toHaveLength(2);

    await check(pickAllInput(), true);
    await waitFor(() => pickedText().includes('已选 3 章') === true, 8000);
    expect(pickedText()).toContain('第 1–第 4 章');
    // 已定稿的第 1 章虽被选中，但不能进「定稿所选」
    expect(buttonByText('定稿所选 2 章草稿')).toBeDefined();

    await check(pickAllInput(), false);
    await waitFor(() => pickedText().includes('未选章') === true, 8000);
    expect(pickInput(2).checked).toBe(false);
  }, 30000);

  it('全选 250 章草稿（上限内）：批量生成直接可用，一次定稿按 200 章分批提交', async () => {
    chapterStatus = 'draft';
    chapterCountOverride = 250;
    await mountWorkspace();
    await enterPickMode();

    await check(pickAllInput(), true);
    await waitFor(() => pickedText().includes('已选 250 章') === true, 8000);
    // 250 章在 600 章上限内：批量生成不再受限
    expect(buttonByText('生成所选 250 章').disabled).toBe(false);
    expect(document.querySelector('[data-testid="batch-bar"]')?.textContent).not.toContain('批量生成受限');

    await click(buttonByText('生成所选 250 章'));
    await waitFor(() => batchGenerateBodies.length === 1, 8000);
    const body = batchGenerateBodies[0] as { chapterNos?: unknown[] };
    expect(body.chapterNos).toHaveLength(250);
  }, 60000);

  it('全选 601 章：超过全书上限批量生成被禁用并说明，定稿照常按 200 章分批提交', async () => {
    chapterStatus = 'draft';
    chapterCountOverride = 601;
    await mountWorkspace();
    await enterPickMode();

    await check(pickAllInput(), true);
    await waitFor(() => pickedText().includes('已选 601 章') === true, 8000);
    // 章数超上限只挡「批量生成」，定稿该照跑
    expect(buttonByText('生成所选 601 章').disabled).toBe(true);
    expect(document.querySelector('[data-testid="batch-bar"]')?.textContent).toContain(
      `批量生成受限：一次最多 ${String(BATCH_CHAPTER_MAX)} 章`,
    );

    await click(buttonByText('定稿所选 601 章草稿'));
    await waitFor(() => adoptBatchBodies.length === 4, 8000);
    const counts = adoptBatchBodies.map((body) => (body.chapterIds as unknown[]).length);
    expect(counts).toEqual([200, 200, 200, 1]);
  }, 60000);

  it('勾选跨过缺失的章：提示先按章纲补齐（不是「没有正文」）', async () => {
    // 树里只有第 1、3 章：第 2 章章纲有、章节行没建（用户现场的真 bug）
    chapterStatus = 'planned';
    chapterCountOverride = 3;
    chapterNoSkip = [2];
    await mountWorkspace();
    await enterPickMode();
    await check(pickInput(1), true);
    await check(pickInput(3), true);

    const hint = document.querySelector('[data-testid="batch-bar"]')?.textContent ?? '';
    expect(hint).toContain('第 2 章还没建立');
    expect(hint).toContain('先按章纲补齐章节');
    expect(hint).not.toContain('还没有正文');
  }, 30000);

  it('章纲缺号：树头给「补章纲」入口（不是补章节行）', async () => {
    // 章纲 3 章缺第 2 章（L2 分批漏写），章节行 1、2、3 都在
    chapterStatus = 'planned';
    chapterCountOverride = 3;
    outlineChapterCount = 3;
    outlineChapterNoSkip = [2];
    await mountWorkspace();
    await enterPickMode();

    await waitFor(() => document.querySelector('[data-testid="fill-outline-gaps"]') !== null, 8000);
    const gapButton = document.querySelector<HTMLButtonElement>('[data-testid="fill-outline-gaps"]') as HTMLButtonElement;
    expect(gapButton.textContent).toContain('补章纲 1 章');
    // 章纲缺号时不该再给「只补章节行」的入口（补不出来）
    expect(document.querySelector('[data-testid="materialize-missing"]')).toBeNull();

    // 相邻章微调默认开启（只动还没正文的章）
    const adjust = document.querySelector<HTMLInputElement>('[data-testid="adjust-neighbors"]') as HTMLInputElement;
    expect(adjust.checked).toBe(true);

    await click(gapButton);
    await waitFor(() => fillGapsCalls === 1, 8000);
    expect(fillGapsBodies[0]?.['adjustNeighbors']).toBe(true);
    expect(materializeCalls).toBe(0);
  }, 30000);

  it('取消「微调邻章」后补章纲：请求带 adjustNeighbors=false', async () => {
    chapterStatus = 'planned';
    chapterCountOverride = 3;
    outlineChapterCount = 3;
    outlineChapterNoSkip = [2];
    await mountWorkspace();
    await enterPickMode();

    await waitFor(() => document.querySelector('[data-testid="adjust-neighbors"]') !== null, 8000);
    const adjust = document.querySelector<HTMLInputElement>('[data-testid="adjust-neighbors"]') as HTMLInputElement;
    expect(adjust.checked).toBe(true);
    await click(adjust); // 关掉
    expect(adjust.checked).toBe(false);

    await click(document.querySelector<HTMLButtonElement>('[data-testid="fill-outline-gaps"]') as HTMLButtonElement);
    await waitFor(() => fillGapsCalls === 1, 8000);
    expect(fillGapsBodies[0]?.['adjustNeighbors']).toBe(false);
  }, 30000);

  it('一键生成全部遇到章纲缺号：先发起补章纲任务，不直接发批量', async () => {
    chapterStatus = 'planned';
    chapterCountOverride = 3;
    outlineChapterCount = 3;
    outlineChapterNoSkip = [2];
    await mountWorkspace();
    await enterPickMode();

    await click(document.querySelector<HTMLButtonElement>('[data-testid="batch-generate-all"]') as HTMLButtonElement);
    await waitFor(() => fillGapsCalls === 1, 8000);
    // 章纲没补齐之前发批量必然被断档拦住：这里应为 0（补完作者再点一次）
    expect(batchGenerateBodies).toHaveLength(0);
  }, 30000);

  it('补章纲被服务端判「没有缺号」：不吞掉一键生成，继续补齐章节并发批量', async () => {
    // 现场 bug（2026-11-08）：补缺任务已经跑完、服务端 1..N 章齐全，但界面章纲索引还是旧的
    // → 点「一键生成全部」先走补缺 → 409「章纲没有缺号」→ 旧代码直接 return，
    // 作者点了生成却什么都没开始（只剩一条「章纲补缺未开始」）。
    chapterStatus = 'planned';
    chapterCountOverride = 3;
    outlineChapterCount = 3;
    outlineChapterNoSkip = [2];
    fillGapsConflict = true;
    await mountWorkspace();
    await enterPickMode();

    await click(document.querySelector<HTMLButtonElement>('[data-testid="batch-generate-all"]') as HTMLButtonElement);
    await waitFor(() => fillGapsCalls === 1, 8000);
    // 补缺没发起来也必须继续：物化补齐 + 把这一批发出去
    await waitFor(() => batchGenerateBodies.length === 1, 8000);
    expect(materializeCalls).toBe(1);
    expect(batchGenerateBodies[0]?.chapterNos).toEqual([1, 2, 3]);
  }, 30000);

  it('章不齐：树头常驻补齐入口；一键生成全部先补齐再串行发出', async () => {
    chapterStatus = 'planned';
    chapterCountOverride = 3;
    chapterNoSkip = [2];
    outlineChapterCount = 3;
    await mountWorkspace();
    await enterPickMode();

    // 树头常驻入口（以前只有「树全空」才出现，缺一段的书永远补不上）
    await waitFor(() => document.querySelector('[data-testid="materialize-missing"]') !== null, 8000);
    expect(document.querySelector('[data-testid="materialize-missing"]')?.textContent).toContain('补齐 1 章');

    // 一键生成全部：缺章不算阻塞（backfill 自愈），点击后先补齐、再按最新列表发起
    const allButton = document.querySelector<HTMLButtonElement>('[data-testid="batch-generate-all"]') as HTMLButtonElement;
    expect(allButton.disabled).toBe(false);
    await click(allButton);

    await waitFor(() => batchGenerateBodies.length === 1, 8000);
    expect(materializeCalls).toBe(1);
    expect(batchGenerateBodies[0]?.chapterNos).toEqual([1, 2, 3]);
  }, 30000);

  it('一键生成全部：把全部未定稿章一次发出，请求带 autoAudit 偏好', async () => {
    // 5 章：第 1–3、5 章待写，第 4 章已定稿（不重写）；章纲齐全（否则会先走补章纲分支）
    chapterStatus = 'planned';
    adoptedChapterNos = [4];
    chapterCountOverride = 5;
    outlineChapterCount = 5;
    await mountWorkspace();
    await enterPickMode();

    const allButton = document.querySelector<HTMLButtonElement>('[data-testid="batch-generate-all"]') as HTMLButtonElement;
    expect(allButton.textContent).toContain('一键生成全部 4 章');
    expect(allButton.disabled).toBe(false);
    await click(allButton);

    await waitFor(() => batchGenerateBodies.length === 1, 8000);
    expect(batchGenerateBodies[0]?.chapterNos).toEqual([1, 2, 3, 5]);
    // 默认开启巡检：请求体带 autoAudit=true
    expect(batchGenerateBodies[0]?.autoAudit).toBe(true);
  }, 30000);

  it('关闭巡检开关后一键生成：请求带 autoAudit=false', async () => {
    chapterStatus = 'planned';
    chapterCountOverride = 2;
    outlineChapterCount = 2;
    await mountWorkspace();
    await enterPickMode();

    const auditToggle = document.querySelector<HTMLInputElement>('[data-testid="batch-auto-audit"]') as HTMLInputElement;
    expect(auditToggle.checked).toBe(true);
    await check(auditToggle, false);

    await click(document.querySelector<HTMLButtonElement>('[data-testid="batch-generate-all"]') as HTMLButtonElement);
    await waitFor(() => batchGenerateBodies.length === 1, 8000);
    expect(batchGenerateBodies[0]?.autoAudit).toBe(false);
    // 偏好落 localStorage，下次进来仍保持
    expect(localStorage.getItem('novel:batch-auto-audit')).toBe('0');
  }, 30000);

  it('切章前把防抖里的正文冲出去：最后敲的 1.5 秒不再静默丢失', async () => {
    chapterCountOverride = 2;
    await mountWorkspace();
    await waitFor(() => document.querySelector<HTMLTextAreaElement>('[data-testid="editor"]') !== null, 8000);

    await fill(document.querySelector<HTMLTextAreaElement>('[data-testid="editor"]') as HTMLTextAreaElement, '临时补的一句。');
    expect(savedBodies).toHaveLength(0);

    const nextRow = [...document.querySelectorAll<HTMLButtonElement>('.chapter-row__link')]
      .find((row) => (row.textContent ?? '').includes('第 2 章')) as HTMLButtonElement;
    await click(nextRow);

    await waitFor(() => savedBodies.length === 1, 8000);
    expect(savedBodies[0]).toBe('临时补的一句。');
    await waitFor(
      () => (document.querySelector<HTMLTextAreaElement>('[data-testid="editor"]')?.value ?? '') === '第2章正文。',
      8000,
    );
  }, 30000);

  it('章节树两行内容给足行高、不占序号栏，当前章带可样式化的选中标记', async () => {
    chapterCountOverride = 2;
    await mountWorkspace();
    await waitFor(() => document.querySelector('.ui-virtual__item') !== null, 8000);

    expect(document.querySelector('.ui-virtual__index')).toBeNull();
    expect(document.querySelector<HTMLDivElement>('.ui-virtual__item')?.style.height).toBe('52px');
    const current = document.querySelector<HTMLButtonElement>('.chapter-row__link[aria-current="true"]');
    expect(current).not.toBeNull();
    expect(current?.textContent).toContain('第 1 章');
    // 章纲摘要落在同一行内：行高不够会被下一行的背景盖住
    expect(document.querySelector('[data-testid="chapter-summary"]')?.textContent).toContain('守夜人');
  }, 30000);

  it('左栏直接进工作台（地址没有作品号）：作品解析回来后才渲染整页，Hook 数量不能再变', async () => {
    chapterCountOverride = 2;
    container = document.getElementById('root') as HTMLElement;
    root = createRoot(container);
    await act(async () => {
      root?.render(<App />);
    });
    // 本机没记住任何作品（新装、或记着的那本已被删）：工作台第一帧只能走「还没有作品」的早退分支，
    // listWorks 回来后才补齐整页。旧写法把三个 Hook 留在早退之后，这一帧会因 Hook 增多直接抛错白屏。
    await act(async () => {
      localStorage.clear();
      window.location.hash = '#/workspace';
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() => document.querySelector('[data-testid="pick-mode"]') !== null, 8000);
    expect(document.querySelector('.chapter-row__link')?.textContent).toContain('第 1 章');
  }, 30000);

  it('#68 上下文页：摊开发送清单、预算占比、裁剪与准入（不再是占位文案）', async () => {
    await renderWorkspace();
    await click(buttonByText('上下文'));
    await waitFor(() => document.querySelector('[data-testid="context-manifest"]') !== null, 8000);

    expect(document.querySelector('[data-testid="context-which"]')?.textContent).toContain('g-full-1');
    // 状态用中文，不把 status 枚举原文甩给作者
    expect(document.querySelector('[data-testid="context-which"]')?.textContent).toContain('已完成');
    // 参考书 12 条候选只进了 4 条，且必须标出「已裁」
    const reference = document.querySelector('[data-testid="context-segment-reference"]')?.textContent ?? '';
    expect(reference).toContain('4/12 条');
    expect(reference).toContain('已裁');
    // output_reserve 是预留额度，不能被算进「这次没发送」
    const notSent = document.querySelector('[data-testid="context-not-sent"]')?.textContent ?? '';
    expect(notSent).toContain('召回片段');
    expect(notSent).not.toContain('输出预留');
    expect(document.querySelector('[data-testid="context-trim"]')?.textContent).toContain('预算阶梯裁剪');
    expect(document.querySelector('[data-testid="context-omission"]')?.textContent).toContain('条数上限满了');
    expect(document.querySelector('[data-testid="context-headline"]')?.textContent).toContain('9%');
    expect(document.querySelector('[data-testid="context-constraint"]')?.textContent).toContain('constrai');
    // 组装器的 none 哨兵不能显示成「有个叫 none 的来源」
    const bibleRow = document.querySelector('[data-testid="context-segment-bible"]')?.closest('li');
    expect(bibleRow?.textContent ?? '').not.toContain('none');
    // 13 段预算表收成可展开，主清单才不被数字淹没
    expect(document.querySelector('[data-testid="context-budget"]')?.tagName).toBe('DETAILS');
    // 只读页：不得出现可编辑控件
    const panel = document.querySelector('[data-testid="context-manifest"]') as HTMLElement;
    expect(panel.querySelector('textarea')).toBeNull();
    expect(panel.querySelector('input')).toBeNull();
  }, 30000);

  it('FR-09 历史版本页：列版本、看正文、回退二次确认并回报后续待复核章数', async () => {
    const confirmMock = vi.fn(() => true);
    vi.stubGlobal('confirm', confirmMock);
    await renderWorkspace();
    expect(versionListCalls).toBe(0);
    await click(buttonByText('历史版本'));
    await waitFor(() => document.querySelector('[data-testid="version-row-2"]') !== null, 8000);
    // 按需读：没打开这一页之前一次都不该打
    expect(versionListCalls).toBe(1);
    // 来源是英文枚举，界面必须给中文
    expect(document.querySelector('[data-testid="version-row-2"]')?.textContent).toContain('模型生成');
    expect(document.querySelector('[data-testid="version-row-3"]')?.textContent).toContain('当前');

    await click(buttonByText('查看'));
    await waitFor(() => document.querySelector('[data-testid="version-preview"]') !== null, 8000);
    expect(document.querySelector('[data-testid="version-preview"]')?.textContent).toContain('雾还没散');

    await click(document.querySelector('[data-testid="version-rollback-2"]') as HTMLElement);
    await waitFor(() => rollbackBodies.length === 1, 8000);
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(rollbackBodies[0]).toEqual({ versionId: 'v2' });
    await waitFor(
      () => document.querySelector('[data-testid="version-notice"]')?.textContent?.includes('2 章已标待复核') === true,
      8000,
    );
    // 当前那一版的回退按钮必须禁用并说明原因（禁用比消失好：作者知道「不是坏了，是没必要」）
    const currentButton = document.querySelector('[data-testid="version-rollback-3"]') as HTMLButtonElement;
    expect(currentButton.disabled).toBe(true);
    expect(currentButton.title).toContain('当前正文');
    vi.unstubAllGlobals();
  }, 30000);

  it('#68 上下文页：本章还没生成时明说没有记录，不画一张空表', async () => {
    contextMode = 'none';
    await renderWorkspace();
    await click(buttonByText('上下文'));
    await waitFor(() => document.querySelector('[data-testid="context-none"]') !== null, 8000);
    expect(document.querySelector('[data-testid="context-manifest"]')).toBeNull();
    expect(document.body.textContent).toContain('还没有主笔生成记录');
  }, 30000);

  it('#68 上下文页：老记录没留清单就说没留清单，但记账数字照给', async () => {
    contextMode = 'legacy';
    await renderWorkspace();
    await click(buttonByText('上下文'));
    await waitFor(() => document.querySelector('[data-testid="context-no-manifest"]') !== null, 8000);
    expect(document.body.textContent).toContain('没有留下可读的发送清单');
    expect(document.querySelector('[data-testid="context-headline"]')?.textContent).toContain('1800');
    expect(document.querySelector('[data-testid="context-segment"]')).toBeNull();
  }, 30000);

  it('#68 上下文页：切章后不留下上一章的清单', async () => {
    await renderWorkspace();
    await click(buttonByText('上下文'));
    await waitFor(() => document.querySelector('[data-testid="context-manifest"]') !== null, 8000);

    const nextRow = [...document.querySelectorAll<HTMLButtonElement>('.chapter-row__link')]
      .find((row) => (row.textContent ?? '').includes('第 2 章')) as HTMLButtonElement;
    await click(nextRow);

    // c2 的清单没被 mock（404）→ 必须换成读取失败，而不是继续挂着 c1 的清单
    await waitFor(() => document.querySelector('[data-testid="context-error"]') !== null, 8000);
    expect(document.querySelector('[data-testid="context-manifest"]')).toBeNull();
  }, 30000);
});
