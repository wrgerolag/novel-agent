/**
 * S1-API-03 集成测试（真库 5433）：导出 epub/docx/txt + 导入 15 万字旧稿/降级/体检。
 */
'use strict';

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';

import { generateManuscriptFixture } from '@novel/ai-engine';
import {
  createAuthoringStore,
  createChapterStore,
  type AuthoringStore,
  type ChapterStore,
} from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import Fastify, { type FastifyInstance } from 'fastify';
import JSZip from 'jszip';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { transferRoutes } from './transfer.route';
import { createTransferRuntime, type TransferRuntime } from '../transfer/runtime';
import { loadConfig, type AppConfig } from '../config';
import { createLogger } from '../logger';

const logger = createLogger('transfer-api-test', 'error');

function multipartFile(input: {
  filename: string;
  content: string | Uint8Array;
}): { payload: Buffer; headers: Record<string, string> } {
  const boundary = `----novel${randomUUID()}`;
  const pieces: Buffer[] = [];
  pieces.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${input.filename}"\r\nContent-Type: text/plain\r\n\r\n`,
      'utf8',
    ),
  );
  pieces.push(
    typeof input.content === 'string' ? Buffer.from(input.content, 'utf8') : Buffer.from(input.content),
  );
  pieces.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));
  return {
    payload: Buffer.concat(pieces),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

function countWords(body: string): number {
  return body.replace(/\s+/gu, '').length;
}

describe('S1-API-03 导出/导入（真库）', () => {
  let db: TestDb;
  let app: FastifyInstance;
  let runtime: TransferRuntime;
  let authoring: AuthoringStore;
  let chapters: ChapterStore;
  let dataDir = '';
  let baseUrl = '';
  let exportWorkId = '';
  let exportChapterIds: string[] = [];
  let exportBodies: string[] = [];
  let exportWordCount = 0;

  const api = async (
    method: string,
    path: string,
    body?: Record<string, unknown>,
  ): Promise<{ status: number; body: { code: number | string; data: unknown; message: string } }> => {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return {
      status: response.status,
      body: (await response.json()) as { code: number | string; data: unknown; message: string },
    };
  };

  const dataOf = (result: { body: { data: unknown } }): Record<string, unknown> =>
    result.body.data as Record<string, unknown>;

  const download = async (exportId: string): Promise<{ buffer: Buffer; headers: Headers }> => {
    const response = await fetch(`${baseUrl}/exports/${exportId}/download`);
    expect(response.status).toBe(200);
    return {
      buffer: Buffer.from(await response.arrayBuffer()),
      headers: response.headers,
    };
  };

  const uploadImport = async (
    fileName: string,
    content: string | Uint8Array,
  ): Promise<{ status: number; body: { code: number | string; data: unknown } }> => {
    const form = multipartFile({ filename: fileName, content });
    const response = await fetch(`${baseUrl}/imports`, {
      method: 'POST',
      headers: form.headers,
      body: form.payload,
    });
    return {
      status: response.status,
      body: (await response.json()) as { code: number | string; data: unknown },
    };
  };

  beforeAll(async () => {
    db = await withTestDb();
    const base = loadConfig();
    dataDir = await mkdtemp(join(tmpdir(), 'novel-transfer-api-'));
    const config: AppConfig = { ...base, fakeModel: true, dataDir };
    authoring = createAuthoringStore(db.pool as never);
    chapters = createChapterStore(db.pool as never);
    runtime = createTransferRuntime({ config, logger, pool: db.pool });
    app = Fastify({ logger: false });
    await app.register(transferRoutes, { prefix: '/api/v1', runtime, logger });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${String(address.port)}/api/v1`;

    const work = await authoring.createWork({ title: '导出测试作品' });
    exportWorkId = work.work.id;
    for (let chapterNo = 1; chapterNo <= 20; chapterNo += 1) {
      const created = await chapters.createChapter({
        workId: exportWorkId,
        chapterNo,
        title: `标题${String(chapterNo)}`,
      });
      exportChapterIds.push(created.id);
      const body = `第${String(chapterNo)}章正文标记-${String(chapterNo)}。${'雨落在瓦上，风穿过长廊。'.repeat(12)}`;
      exportBodies.push(body);
      await chapters.saveVersion({ chapterId: created.id, body, origin: 'human' });
    }
    exportWordCount = exportBodies.reduce((sum, body) => sum + countWords(body), 0);
  });

  afterAll(async () => {
    await runtime.drain();
    await app.close();
    await db.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  it('导出 epub：mimetype/OPF/目录顺序/字数一致/无内部 ID', async () => {
    const created = await api('POST', `/works/${exportWorkId}/export`, { format: 'epub' });
    expect(created.status).toBe(202);
    const exportId = String(dataOf(created).exportId);
    await runtime.drain();

    const record = await api('GET', `/exports/${exportId}`);
    expect(record.status).toBe(200);
    expect(dataOf(record).status).toBe('completed');
    expect(dataOf(record).progress).toBe(100);
    expect(dataOf(record).wordCount).toBe(exportWordCount);

    const { buffer, headers } = await download(exportId);
    expect(headers.get('content-type')).toContain('application/epub+zip');
    expect(headers.get('content-disposition')).toContain('attachment');

    const zip = await JSZip.loadAsync(buffer);
    expect(await zip.file('mimetype')?.async('string')).toBe('application/epub+zip');
    const container = await zip.file('META-INF/container.xml')?.async('string');
    expect(container).toContain('OEBPS/content.opf');
    const opf = await zip.file('OEBPS/content.opf')?.async('string');
    expect(opf).toContain('<dc:language>zh-CN</dc:language>');
    const spineIds = [...(opf?.matchAll(/<itemref idref="([^"]+)"\/>/gu) ?? [])].map((match) => match[1]);
    expect(spineIds).toHaveLength(21); // 20 章 + AI 说明
    expect(spineIds.slice(0, 20)).toEqual(
      Array.from({ length: 20 }, (_, index) => `ch${String(index + 1)}`),
    );
    const chapterHtml = await Promise.all(
      Array.from({ length: 20 }, (_, index) => zip.file(`OEBPS/chapter-${String(index + 1).padStart(3, '0')}.xhtml`)?.async('string')),
    );
    for (let index = 0; index < 20; index += 1) {
      expect(chapterHtml[index]).toContain(`正文标记-${String(index + 1)}`);
    }
    const joined = `${opf ?? ''}${chapterHtml.join('')}`;
    expect(joined).not.toContain(exportWorkId);
    for (const chapterId of exportChapterIds) expect(joined).not.toContain(chapterId);
  });

  it('导出 docx：Heading1 层级、章节顺序、无内部 ID；导出 txt 与范围导出', async () => {
    const docxCreated = await api('POST', `/works/${exportWorkId}/export`, { format: 'docx' });
    expect(docxCreated.status).toBe(202);
    const docxId = String(dataOf(docxCreated).exportId);
    await runtime.drain();
    const docxZip = await JSZip.loadAsync((await download(docxId)).buffer);
    const documentXml = await docxZip.file('word/document.xml')?.async('string');
    expect(documentXml).toBeDefined();
    const headings = [...(documentXml?.matchAll(/<w:pStyle w:val="Heading1"\/>/gu) ?? [])];
    expect(headings).toHaveLength(20);
    const markerOrder = [...(documentXml?.matchAll(/正文标记-(\d+)/gu) ?? [])].map((match) => Number(match[1]));
    expect(markerOrder).toEqual(Array.from({ length: 20 }, (_, index) => index + 1));
    expect(documentXml).not.toContain(exportWorkId);
    for (const chapterId of exportChapterIds) expect(documentXml).not.toContain(chapterId);

    const txtCreated = await api('POST', `/works/${exportWorkId}/export`, { format: 'txt' });
    expect(txtCreated.status).toBe(202);
    const txtId = String(dataOf(txtCreated).exportId);
    await runtime.drain();
    const txt = (await download(txtId)).buffer.toString('utf8');
    expect(txt).toContain('AI 辅助创作');
    expect(txt).toContain('正文标记-20');
    expect(txt).not.toContain(exportWorkId);

    const rangeCreated = await api('POST', `/works/${exportWorkId}/export`, {
      format: 'txt',
      scope: { scope: 'range', fromChapter: 5, toChapter: 9 },
    });
    expect(rangeCreated.status).toBe(202);
    const rangeId = String(dataOf(rangeCreated).exportId);
    await runtime.drain();
    const rangeRecord = await api('GET', `/exports/${rangeId}`);
    const expectedRangeWords = exportBodies
      .slice(4, 9)
      .reduce((sum, body) => sum + countWords(body), 0);
    expect(dataOf(rangeRecord).wordCount).toBe(expectedRangeWords);
    const rangeTxt = (await download(rangeId)).buffer.toString('utf8');
    expect(rangeTxt).toContain('正文标记-5');
    expect(rangeTxt).toContain('正文标记-9');
    expect(rangeTxt).not.toContain('正文标记-4');
    expect(rangeTxt).not.toContain('正文标记-10');
  });

  it('导出 print：A4/宋体/1.5 行距/章起新页/页脚页码，文件名带「打印稿」', async () => {
    const created = await api('POST', `/works/${exportWorkId}/export`, { format: 'print' });
    expect(created.status).toBe(202);
    const exportId = String(dataOf(created).exportId);
    await runtime.drain();

    const record = await api('GET', `/exports/${exportId}`);
    expect(dataOf(record).status).toBe('completed');
    const { buffer, headers } = await download(exportId);
    expect(headers.get('content-type')).toContain('wordprocessingml');
    expect(headers.get('content-disposition')).toContain(encodeURIComponent('打印稿'));

    const zip = await JSZip.loadAsync(buffer);
    const documentXml = await zip.file('word/document.xml')?.async('string');
    const styles = await zip.file('word/styles.xml')?.async('string');
    const footer = await zip.file('word/footer1.xml')?.async('string');
    expect(documentXml).toContain('w:pgSz w:w="11906" w:h="16838"');
    expect(documentXml).toContain('footerReference');
    // 章起新页：每个 Heading1 都带 pageBreakBefore（样式层定义一次即可）
    expect(styles).toContain('<w:pageBreakBefore/>');
    expect(styles).toContain('w:eastAsia="宋体"');
    expect(styles).toContain('w:line="360"');
    // 页码是域，不是写死的数字
    expect(footer).toContain('PAGE');
    expect(footer).toContain('第 ');
    const headings = [...(documentXml?.matchAll(/<w:pStyle w:val="Heading1"\/>/gu) ?? [])];
    expect(headings).toHaveLength(20);
    expect(documentXml).not.toContain(exportWorkId);
  });

  it('可读全量导出：README/work/章节 md/统计/版本索引，且不含内部 ID', async () => {
    const response = await fetch(`${baseUrl}/works/${exportWorkId}/readable-export`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/zip');
    expect(decodeURIComponent(response.headers.get('content-disposition') ?? '')).toContain('可读备份');
    const zip = await JSZip.loadAsync(Buffer.from(await response.arrayBuffer()));

    expect(await zip.file('README.md')?.async('string')).toContain('不能');
    const work = JSON.parse(await zip.file('work.json')!.async('string')) as {
      title: string; chapterCount: number; wordCount: number;
    };
    expect(work.title).toBe('导出测试作品');
    expect(work.chapterCount).toBe(20);
    expect(work.wordCount).toBe(exportWordCount);

    const stats = JSON.parse(await zip.file('stats.json')!.async('string')) as {
      chapterCount: number; byVolume: { volumeNo: number }[];
    };
    expect(stats.chapterCount).toBe(20);
    expect(stats.byVolume.map((item) => item.volumeNo)).toEqual([1]);

    const chapterFiles = Object.keys(zip.files).filter((name) => name.startsWith('chapters/') && name.endsWith('.md'));
    expect(chapterFiles).toHaveLength(20);
    const first = await zip.file(chapterFiles.sort()[0] as string)?.async('string');
    expect(first).toContain('# 第 1 章 标题1');
    expect(first).toContain('正文标记-1');

    const versionIndex = JSON.parse(await zip.file('versions/index.json')!.async('string')) as unknown[];
    expect(versionIndex.length).toBeGreaterThanOrEqual(20);
    // 不泄露任何内部 ID
    const allText = (await Promise.all(
      Object.keys(zip.files)
        .filter((name) => !zip.files[name]?.dir)
        .map((name) => zip.file(name)?.async('string') ?? ''),
    )).join('\n');
    expect(allText).not.toContain(exportWorkId);
    for (const chapterId of exportChapterIds) expect(allText).not.toContain(chapterId);
  });

  it('可读包可选导出全部历史版本（默认跳过自动保存的中间稿）', async () => {
    // 给第 1 章追加一个「非当前、非里程碑」的人工版本（等价于自动保存的中间稿）
    const firstChapterId = exportChapterIds[0] as string;
    await chapters.saveVersion({ chapterId: firstChapterId, body: '第1章旧草稿-中间稿。', origin: 'human' });
    await chapters.saveVersion({ chapterId: firstChapterId, body: '第1章正文标记-1。', origin: 'human' });

    const readZip = async (url: string): Promise<JSZip> => {
      const response = await fetch(url);
      expect(response.status).toBe(200);
      return JSZip.loadAsync(Buffer.from(await response.arrayBuffer()));
    };
    const readIndex = async (zip: JSZip): Promise<{ chapterNo: number; versionNo: number }[]> =>
      JSON.parse(await zip.file('versions/index.json')!.async('string')) as { chapterNo: number; versionNo: number }[];

    const milestoneZip = await readZip(`${baseUrl}/works/${exportWorkId}/readable-export`);
    const milestone = (await readIndex(milestoneZip)).filter((item) => item.chapterNo === 1);
    expect(milestone).toHaveLength(1); // 只有当前版

    const allZip = await readZip(`${baseUrl}/works/${exportWorkId}/readable-export?allVersions=1`);
    const all = (await readIndex(allZip)).filter((item) => item.chapterNo === 1);
    expect(all.length).toBeGreaterThan(milestone.length);
    expect(all.map((item) => item.versionNo)).toEqual([1, 2, 3]);
    expect(await allZip.file('README.md')?.async('string')).toContain('全部历史版本');
  });

  it('导出错误码：空作品 409、非法格式 400、下载不存在 404', async () => {
    const empty = await authoring.createWork({ title: '空作品' });
    const conflict = await api('POST', `/works/${empty.work.id}/export`, { format: 'txt' });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('E_STATE_CONFLICT');

    const invalid = await api('POST', `/works/${exportWorkId}/export`, { format: 'pdf' });
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('E_VALIDATION');

    const missing = await api('GET', `/exports/${randomUUID()}`);
    expect(missing.status).toBe(404);
    const missingDownload = await api('GET', `/exports/${randomUUID()}/download`);
    expect(missingDownload.status).toBe(404);
  });

  it('导入 15 万字旧稿：解析 20 章 → 手工调章 → 提交自动体检 ≥8/12', async () => {
    const fixture = generateManuscriptFixture();
    expect(fixture.gold.wordCount).toBeGreaterThanOrEqual(150_000);
    const uploaded = await uploadImport('manuscript.txt', fixture.text);
    expect(uploaded.status).toBe(201);
    const importId = String(dataOf(uploaded).importId);
    const workId = String(dataOf(uploaded).workId);

    const parsed = await api('POST', `/imports/${importId}/parse`);
    expect(parsed.status).toBe(200);
    expect(dataOf(parsed).strategy).toBe('heading');
    expect(dataOf(parsed).detectedChapters).toBe(20);
    expect(dataOf(parsed).wordCount).toBeGreaterThanOrEqual(150_000);

    const detail = await api('GET', `/imports/${importId}`);
    const chapterList = dataOf(detail).chapters as { no: number; title: string }[];
    const edited = chapterList.map((chapter) =>
      chapter.no === 1 ? { ...chapter, title: '改过的第一章' } : chapter,
    );
    const patched = await api('PATCH', `/imports/${importId}/chapters`, { chapters: edited });
    expect(patched.status).toBe(200);

    const committed = await api('POST', `/imports/${importId}/commit`);
    expect(committed.status).toBe(201);
    const commitData = dataOf(committed);
    expect(commitData.chapterCount).toBe(20);
    const consistency = commitData.consistency as { issues: number; detected: number; taskStatus: string };
    expect(consistency.taskStatus).toBe('completed');
    expect(consistency.detected).toBeGreaterThanOrEqual(8);
    expect(consistency.issues).toBe(consistency.detected);

    const issues = await api('GET', `/works/${workId}/consistency-issues`);
    expect(issues.status).toBe(200);
    const issueItems = dataOf(issues).items as Record<string, unknown>[];
    expect(issueItems.length).toBeGreaterThanOrEqual(8);
    const normalize = (text: string): string => text.replace(/[。！？!?；;]/gu, '');
    const serialized = normalize(JSON.stringify(issueItems));
    const matched = fixture.gold.contradictions.filter(
      (item) =>
        serialized.includes(normalize(item.first.quote)) &&
        serialized.includes(normalize(item.later.quote)),
    );
    expect(matched.length).toBeGreaterThanOrEqual(8);

    const chapterRows = await db.pool.query<{ title: string }>(
      'SELECT title FROM chapters WHERE work_id = $1 AND chapter_no = 1',
      [workId],
    );
    expect(chapterRows.rows[0]?.title).toBe('改过的第一章');
    const archive = await db.pool.query<{ source_kind: string }>(
      'SELECT source_kind FROM archives WHERE work_id = $1 ORDER BY version DESC LIMIT 1',
      [workId],
    );
    expect(archive.rows[0]?.source_kind).toBe('own_manuscript');
    const task = await db.pool.query<{ type: string; status: string }>(
      'SELECT type, status FROM tasks WHERE id = $1',
      [String(commitData.taskId)],
    );
    expect(task.rows[0]).toMatchObject({ type: 'consistency_check', status: 'completed' });

    const again = await api('POST', `/imports/${importId}/commit`);
    expect(again.status).toBe(409);
    const reparse = await api('POST', `/imports/${importId}/parse`);
    expect(reparse.status).toBe(409);
  });

  it('导入降级（EX-19）：无标题 15 万字按 3000 字切分并写 import_degraded 事件', async () => {
    const fixture = generateManuscriptFixture({ withHeadings: false });
    const uploaded = await uploadImport('no-headings.txt', fixture.text);
    expect(uploaded.status).toBe(201);
    const importId = String(dataOf(uploaded).importId);
    const parsed = await api('POST', `/imports/${importId}/parse`);
    expect(parsed.status).toBe(200);
    expect(dataOf(parsed).strategy).toBe('char_count');
    expect(dataOf(parsed).detectedChapters).toBe(Math.ceil(fixture.text.length / 3000));
    const events = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM events WHERE name = 'import_degraded' AND work_id = $1`,
      [String(dataOf(uploaded).workId)],
    );
    expect(events.rows[0]?.n ?? 0).toBe(1);
  });

  it('导入错误码：未解析 commit 409、非法格式 415、空文件 422', async () => {
    const fixture = generateManuscriptFixture();
    const uploaded = await uploadImport('pending.txt', fixture.text);
    const pendingId = String(dataOf(uploaded).importId);
    const earlyCommit = await api('POST', `/imports/${pendingId}/commit`);
    expect(earlyCommit.status).toBe(409);

    const pdf = await uploadImport('bad.pdf', '%PDF-1.7');
    expect(pdf.status).toBe(415);
    expect(pdf.body.code).toBe('E_UNSUPPORTED_FORMAT');

    const empty = await uploadImport('empty.txt', '');
    expect(empty.status).toBe(201);
    const emptyId = String(dataOf(empty).importId);
    const emptyParse = await api('POST', `/imports/${emptyId}/parse`);
    expect(emptyParse.status).toBe(422);
    expect(emptyParse.body.code).toBe('E_REF_PARSE_FAILED');
    const emptyDetail = await api('GET', `/imports/${emptyId}`);
    expect(dataOf(emptyDetail).status).toBe('failed');
  });
});
