/**
 * S3-AI-03 ①②③：`style_findings` 审查项与反馈回流真库测试（FR-23 / #63）。
 *
 * 覆盖：证据落库幂等、忽略后同键不再提示、忽略必须 reason、
 * TP/FP/unsure 回流聚合、按章趋势、low 档不产审查项。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildAiStyleCalibration, type AiStyleCalibration, type AiStyleSample } from '@novel/ai-engine';
import { createAuthoringStore, createChapterStore } from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createChapterRuntime, type ChapterRuntime } from './runtime';
import { loadConfig } from '../config';
import { createLogger } from '../logger';

const logger = createLogger('style-findings-it', 'error');

const OPENERS = ['老周把信推到桌边', '沈砚数着檐下的水', '掌柜的熄了第二盏灯', '河风掀开半页稿纸', '她把玉佩搁在盐罐旁'];
const MIDS = ['指尖沿着潮湿的木面滑了半寸', '门外那条巷子被雨洗得发白', '碗底剩一层冷茶', '有人在隔壁说话', '灯芯爆了一下又稳住'];

function humanText(index: number): string {
  const sentences = 2 + (index % 5);
  const parts: string[] = [];
  for (let s = 0; s < sentences; s += 1) {
    parts.push(`${OPENERS[(index + s) % OPENERS.length]}，${MIDS[(index * 3 + s * 2) % MIDS.length]}。`);
  }
  if (index % 3 === 0) parts.push('“风不对？”她问。');
  if (index % 4 === 0) parts.push('盐味、湿木味，还有灯油烧久了的苦味混在一起。');
  const chunks: string[] = [];
  for (let p = 0; p < 1 + (index % 3); p += 1) chunks.push(parts.slice(p * 2, p * 2 + 2).join(''));
  return chunks.filter((chunk) => chunk !== '').join('\n\n');
}

const RISKY_TEXT = `她看见雨落在青石板上。她看见风吹过长巷里。她看见灯影落在桌边。她看见灰尘落在信纸。她看见夜色落在窗前。

就在这时，她心中五味杂陈。空气仿佛凝固了。她感到一阵难以言喻的悲伤。她知道，从这一刻起，一切都不同了。

她向前走了一步。她停住了脚步。她转过身去。她低下了头。她闭上了眼睛。

综上所述，这是一次艰难的抉择。毫无疑问，她必须做出决定。命运的车轮开始转动。`.repeat(3);

/** 与基线第 3 号样本同形 → 分位落在中段，应为 low 档。 */
const LOW_TEXT = humanText(3);

let db: TestDb;
let chapters: ReturnType<typeof createChapterStore>;
let authoring: ReturnType<typeof createAuthoringStore>;
let runtime: ChapterRuntime;
let dataDir = '';
let workId = '';
let chapterId = '';
let lowChapterId = '';
let calibration: AiStyleCalibration;

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-style-findings-'));
  chapters = createChapterStore(db.pool as never);
  authoring = createAuthoringStore(db.pool as never);

  // 基线要够大才有真实展布：只有 8 段时 P95≈最大值，任何文本都会顶格 very_high（误伤）。
  const samples: AiStyleSample[] = Array.from({ length: 24 }, (_, index) => ({
    id: `human-${String(index)}`,
    label: 'human',
    workId: `baseline-${String(index)}`,
    text: humanText(index + 1),
  }));
  calibration = buildAiStyleCalibration(samples, { corpusHash: 'sha256:findings' });

  const work = await authoring.createWork({ title: '审查项回流作品' });
  workId = work.work.id;
  chapterId = (await chapters.createChapter({ workId, chapterNo: 1, title: '齐整章' })).id;
  lowChapterId = (await chapters.createChapter({ workId, chapterNo: 2, title: '基线形章' })).id;
  await chapters.saveVersion({ chapterId, body: RISKY_TEXT, origin: 'import' });
  await chapters.saveVersion({ chapterId: lowChapterId, body: LOW_TEXT, origin: 'import' });

  runtime = createChapterRuntime({
    config: { ...loadConfig(), fakeModel: false, dataDir },
    logger,
    pool: db.pool as never,
    store: chapters,
    authoringStore: authoring,
    aiStyleCalibrationProvider: () => calibration,
  });
});

afterAll(async () => {
  await runtime.drain();
  await db.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('S3-AI-03 文风风险审查项与反馈回流', () => {
  it('high/very_high 证据落审查项；同版本重算不产生第二条', async () => {
    const first = (await runtime.runAiStyleCheck(chapterId)) as { status: string; findings: number; report: { band: string } };
    expect(first.status).toBe('completed');
    expect(first.report.band === 'high' || first.report.band === 'very_high').toBe(true);
    expect(first.findings).toBeGreaterThan(0);

    const list = (await runtime.listStyleFindings(workId, {})) as {
      items: { id: string; issueKey: string; status: string; kind: string; severity: string; span: number[] }[];
    };
    expect(list.items).toHaveLength(first.findings);
    expect(list.items.every((item) => item.status === 'open')).toBe(true);
    expect(list.items.every((item) => item.severity === 'warn')).toBe(true);
    expect(new Set(list.items.map((item) => item.issueKey)).size).toBe(list.items.length);
    expect(list.items[0]?.span.length).toBe(2);

    const again = (await runtime.runAiStyleCheck(chapterId)) as { findings: number };
    expect(again.findings).toBe(first.findings);
    const after = await db.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM style_findings WHERE work_id = $1',
      [workId],
    );
    expect(after.rows[0]?.n).toBe(first.findings);
  });

  it('忽略必填 reason；被忽略的同键重算不再写回，其余保持原状', async () => {
    const before = (await runtime.listStyleFindings(workId, {})) as {
      items: { id: string; issueKey: string; status: string }[];
    };
    expect(before.items).toHaveLength(3);
    const target = before.items[0] as { id: string; issueKey: string };

    await expect(runtime.updateStyleFinding(target.id, { status: 'ignored', reason: '  ' })).rejects.toMatchObject({
      code: 'E_VALIDATION',
    });

    const ignored = (await runtime.updateStyleFinding(target.id, {
      status: 'ignored',
      reason: '这段节奏是我故意的',
    })) as { status: string; ignoreReason: string; issueKey: string };
    expect(ignored).toMatchObject({ status: 'ignored', ignoreReason: '这段节奏是我故意的', issueKey: target.issueKey });

    // 重算：被忽略的键被过滤掉，所以只写回剩下的 2 条；总数仍是 3，不产生重复行。
    const again = (await runtime.runAiStyleCheck(chapterId)) as { findings: number };
    expect(again.findings).toBe(2);

    const after = (await runtime.listStyleFindings(workId, {})) as {
      items: { id: string; status: string; ignoreReason: string | null }[];
    };
    expect(after.items).toHaveLength(3);
    const sameKey = after.items.find((item) => item.id === target.id);
    expect(sameKey?.status).toBe('ignored');
    expect(sameKey?.ignoreReason).toBe('这段节奏是我故意的');
    expect(after.items.filter((item) => item.status === 'open')).toHaveLength(2);
  });

  it('判定回流 tp/fp/unsure 汇成精确率与忽略原因分布', async () => {
    const list = (await runtime.listStyleFindings(workId, {})) as {
      items: { id: string; status: string }[];
    };
    const open = list.items.filter((item) => item.status === 'open');
    const first = open[0] as { id: string };
    const second = open[1] as { id: string };
    await runtime.updateStyleFinding(first.id, { label: 'fp' });
    await runtime.updateStyleFinding(second.id, { label: 'tp' });
    await runtime.updateStyleFinding(second.id, { status: 'resolved' });

    const trend = (await runtime.getStyleFindingTrend(workId)) as {
      detectorVersion: string;
      items: { chapterNo: number; score: number | null; band: string | null; findings: number; openFindings: number }[];
      calibration: {
        tp: number;
        fp: number;
        unsure: number;
        ignored: number;
        precision: number | null;
        reasons: { kind: string; reason: string; count: number }[];
      };
    };
    expect(trend.detectorVersion).toBe('ai-style-v1');
    const chapter1 = trend.items.find((row) => row.chapterNo === 1);
    expect(chapter1?.findings).toBe(3);
    // 3 条里：1 ignored + 1 open(仅判定 fp) + 1 resolved → 只剩 1 条待处理。
    expect(chapter1?.openFindings).toBe(1);
    expect(chapter1?.band === 'high' || chapter1?.band === 'very_high').toBe(true);
    expect(chapter1?.score).not.toBeNull();

    expect(trend.calibration.fp).toBe(1);
    expect(trend.calibration.tp).toBe(1);
    expect(trend.calibration.unsure).toBe(0);
    expect(trend.calibration.ignored).toBe(1);
    expect(trend.calibration.precision).toBe(0.5);
    expect(trend.calibration.reasons).toEqual([
      { kind: expect.any(String), reason: '这段节奏是我故意的', count: 1 },
    ]);

    const events = await db.pool.query<{ props_json: { findings?: number } }>(
      "SELECT props_json FROM events WHERE work_id = $1 AND name = 'style_risk_computed' ORDER BY ts DESC LIMIT 1",
      [workId],
    );
    expect(typeof events.rows[0]?.props_json.findings).toBe('number');
  });

  it('low 档不产审查项（没东西可审就不打扰作者）', async () => {
    const result = (await runtime.runAiStyleCheck(lowChapterId)) as {
      status: string;
      findings: number;
      report: { band: string };
    };
    expect(result.status).toBe('completed');
    expect(result.report.band).toBe('low');
    expect(result.findings).toBe(0);
    const listed = (await runtime.listStyleFindings(workId, { chapterId: lowChapterId })) as { items: unknown[] };
    expect(listed.items).toHaveLength(0);
  });

  it('撤销忽略回到 open；非法 status/label 明确拒绝', async () => {
    const list = (await runtime.listStyleFindings(workId, {})) as { items: { id: string }[] };
    const id = (list.items[0] as { id: string }).id;
    await runtime.updateStyleFinding(id, { status: 'ignored', reason: '先放着' });
    const reopened = (await runtime.updateStyleFinding(id, { status: 'open' })) as {
      status: string;
      ignoreReason: string | null;
    };
    expect(reopened.status).toBe('open');
    expect(reopened.ignoreReason).toBeNull();
    await expect(runtime.updateStyleFinding(id, { status: 'bogus' })).rejects.toMatchObject({ code: 'E_VALIDATION' });
    await expect(runtime.updateStyleFinding(id, { label: 'maybe' })).rejects.toMatchObject({ code: 'E_VALIDATION' });
    await expect(runtime.updateStyleFinding(id, {})).rejects.toMatchObject({ code: 'E_VALIDATION' });
  });
});
