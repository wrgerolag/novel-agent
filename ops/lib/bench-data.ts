/**
 * S1-AI-03 基准数据（QA-04 ③⑦ 的补齐部分）。
 *
 * 两个数据集：
 * 1. **5 万块延迟集**：固定 seed 的 500 字块 + 确定性 hash 嵌入；一键灌入测试库，
 *    流程严格为「DROP HNSW → 多值 INSERT → CREATE INDEX CONCURRENTLY」（ADR-05）。
 *    用于验收①（P95）与⑤（精确 vs HNSW 对拍）。
 * 2. **50 万字 POC-01 集**：直接使用 QA-04 ② 的 `fixtures/refs/ref-a-50w.txt`，
 *    嵌入后从章节开头确定性选取 50 条 query（2 字常见 / 2 字稀有 / ≥3 字），
 *    金标准 = 包含该字符串的所有块（由语料直接计算，不调用检索实现）。
 *
 * 纪律：这里生成的是**词法哈希嵌入**，只能证明检索引擎的工程正确性；
 * 语义召回质量必须用真实 API 嵌入复测，报告里不得混为一谈。
 */
'use strict';

import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

import type { Executor, PgPool, RepositorySet } from '@novel/storage';
import { createPoolExecutor, createRepositories } from '@novel/storage';

import { embedRefChunks } from '../../packages/ai-engine/src/embedding/embed-refs';
import {
  createHashEmbeddingProvider,
  HASH_EMBEDDING_DIM,
  hashEmbedding,
} from '../../packages/ai-engine/src/embedding/hash';
import { asSqlDb } from '../../packages/ai-engine/src/sql/db';
import {
  dropVectorIndex,
  rebuildVectorIndex,
  upsertChunkVectors,
} from '../../packages/ai-engine/src/vector/chunk-vec';
import { importReferenceBook } from '../../packages/ai-engine/src/refs/import-ref';

export const BENCH_WORK_TITLE = '__bench_50k__';
export const POC_WORK_TITLE = '__poc_book__';
export const BENCH_SEED = 20261021;
export const POC_FIXTURE = 'fixtures/bench/poc-book.txt';
export const POC_QUERY_FILE = 'fixtures/bench/poc-queries.json';
export const POC_BOOK_TITLE = '风起长街';

export class Rng {
  private state: number;

  constructor(seed: number) {
    this.state = seed === 0 ? 0x9e3779b9 : seed >>> 0;
  }

  next(): number {
    let x = this.state;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.state = x >>> 0;
    return this.state / 0x1_0000_0000;
  }

  pick<T>(list: readonly T[]): T {
    return list[Math.floor(this.next() * list.length)] as T;
  }

  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }
}

const SUBJECTS = [
  '沈砚', '阿绫', '老周', '掌柜的', '青衣女子', '守夜人', '骑马的客商', '小厮',
  '新来的县丞', '打更的老人', '隔壁的寡妇', '长随', '那少年', '瞎子算命的', '船夫', '药铺伙计',
];
const VERBS = [
  '把马缰收紧', '低头看着碗里的水', '把信收进袖中', '顺着墙根往前走', '停了很久才开口',
  '转身往回走', '把手按在刀柄上', '隔着雨幕望向对街', '把灯芯挑亮了些', '慢慢蹲下身',
  '数着瓦上的水痕', '把门闩拨开', '往炭盆里添了一块炭', '抬头看了看天色', '沉默了半炷香',
];
const OBJECTS = [
  '像是怕惊动了谁', '声音压得很低', '指节微微发白', '没有回头', '脸色比雨还沉',
  '脚步声在巷子里散开', '一句话也没说', '眼里却有亮的东西', '像在等一个不会来的人',
  '把话咽了回去', '指腹擦过信上的火漆', '袖口的雪化了一片',
];
const ADVERBS = [
  '屋外的雨还没有停', '天快亮了', '风从门缝里挤进来', '远处传来三更的梆子',
  '灯油快烧尽了', '街上一个人也没有', '雪下得比昨夜紧', '有人在隔壁咳嗽',
];
const CONJ = ['可是', '于是', '过了很久', '等到灯灭时', '话说到一半', '不知什么时候'];

function makeSentence(rng: Rng): string {
  const parts = [rng.pick(SUBJECTS), rng.pick(VERBS)];
  if (rng.next() < 0.4) parts.push(rng.pick(OBJECTS));
  if (rng.next() < 0.25) parts.splice(1, 0, `${rng.pick(ADVERBS)}，`);
  if (rng.next() < 0.2) parts.unshift(`${rng.pick(CONJ)}，`);
  return `${parts.join('，')}。`;
}

/**
 * 每块唯一的 8 字标记（用于延迟查询）。
 *
 * 模板语料的 6 字短语会命中上万块，`ORDER BY word_similarity` 会退化为大扫描；
 * 真实参考书的短语没有这么高的重复率。植入唯一标记后，延迟查询才是
 * 「一个有区分度的查询」而不是「一个全语料都含的高频词」。
 */
const MARKER_POOL =
  '霁岚棠蘅芷汀澜曦珩瑄瑾瑜璎珞鎏翎黛墨砚霜雪月星云雾风雨雷电山川江河湖海松柏竹梅兰菊荷桂枫柳梧桐烟霞霓虹霄汉银河玉珠玑瑶琼瑛琪琳琅玕琉珂璇玑';

export function benchMarkerAt(index: number, seed = BENCH_SEED): string {
  const rng = new Rng((seed ^ Math.imul(index + 1, 0x85ebca6b)) >>> 0);
  let marker = '';
  for (let i = 0; i < 8; i += 1) {
    marker += MARKER_POOL[rng.int(0, MARKER_POOL.length - 1)] ?? '霁';
  }
  return marker;
}

/** O(1) 生成第 index 块（固定 seed；灌库与查询采样使用同一函数）。 */
export function benchBodyAt(index: number, seed = BENCH_SEED): string {
  const rng = new Rng((seed ^ Math.imul(index + 1, 0x9e3779b9)) >>> 0);
  let body = '';
  while (body.length < 520) body += makeSentence(rng);
  const marker = benchMarkerAt(index, seed);
  // 用「。标记。」替换中段，保持 500 字长度且标记是连续中文串
  body = `${body.slice(0, 180)}。${marker}。${body.slice(190)}`;
  return body.slice(0, 500);
}

const CJK_RUN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/gu;
const CJK_CHAR = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u;

/** 从 body 的 start 位置向后找第一段连续中文，取 len 个字作查询样本。 */
export function sampleCjkQuery(body: string, start: number, len = 6): string {
  let run = '';
  for (let i = start; i < body.length; i += 1) {
    const ch = body[i] ?? '';
    if (CJK_CHAR.test(ch)) {
      run += ch;
      if (run.length === len) return run;
    } else {
      run = '';
    }
  }
  return run.length >= 3 ? run : body.slice(0, len);
}

/** 5 万块延迟集的查询（唯一 8 字标记；2 字结构性慢查询单列在 POC 集测量）。 */
export function latencyQueries(count: number, blocks: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; out.length < count && i < count * 8; i += 1) {
    const index = (i * 239) % blocks;
    const marker = benchMarkerAt(index);
    if (!seen.has(marker)) {
      seen.add(marker);
      out.push(marker);
    }
  }
  return out;
}

function executorOf(client: {
  query(sql: string, params?: unknown[]): Promise<{ rows: unknown[]; rowCount: number | null }>;
}): Executor {
  return {
    async query<R extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ) {
      const result = await client.query(sql, params === undefined ? undefined : [...params]);
      return { rows: result.rows as R[], rowCount: result.rowCount };
    },
  };
}

export interface LoadFiftyKResult {
  readonly workId: string;
  readonly refId: string;
  readonly blocks: number;
  readonly chunks: number;
  readonly vectors: number;
  readonly loadMs: number;
  readonly hashMs: number;
  readonly writeMs: number;
  readonly indexMs: number;
  readonly indexBytes: number;
}

export interface LoadFiftyKOptions {
  readonly blocks?: number;
  readonly onProgress?: (done: number, total: number) => void;
}

/**
 * 一键灌入 5 万块（可重入：按固定标题删除旧数据集后重建）。
 * 索引在灌数据前 DROP，灌完再 CONCURRENTLY 重建——逐行插 HNSW 会慢一个数量级。
 */
export async function loadFiftyK(
  pool: PgPool,
  options: LoadFiftyKOptions = {},
): Promise<LoadFiftyKResult> {
  const blocks = options.blocks ?? 50_000;
  const startedAt = Date.now();
  const poolExec = createPoolExecutor(pool);
  const chaptersCount = 100;

  // 先删索引再删旧数据：避免 HNSW 逐行删除 5 万条
  await dropVectorIndex(poolExec);
  await pool.query('DELETE FROM works WHERE title = $1', [BENCH_WORK_TITLE]);

  const workResult = await pool.query<{ id: string }>(
    "INSERT INTO works (title, status) VALUES ($1, 'draft') RETURNING id",
    [BENCH_WORK_TITLE],
  );
  const workId = workResult.rows[0]?.id;
  if (workId === undefined) throw new Error('创建基准作品失败');

  const refResult = await pool.query<{ id: string }>(
    `INSERT INTO refs (work_id, title, format, file_path, file_hash, size_bytes, word_count, chapter_count, status)
       VALUES ($1, $2, 'txt', 'bench://50k', $3, $4, $5, $6, 'ready')
       RETURNING id`,
    [workId, BENCH_WORK_TITLE, `bench-${String(BENCH_SEED)}-${String(blocks)}`, blocks * 500, blocks * 500, chaptersCount],
  );
  const refId = refResult.rows[0]?.id;
  if (refId === undefined) throw new Error('创建基准参考书失败');

  const chapterRows: string[] = [];
  const chapterParams: unknown[] = [refId];
  for (let i = 0; i < chaptersCount; i += 1) {
    const base = chapterParams.length;
    chapterRows.push(
      `($1::uuid, $${String(base + 1)}, $${String(base + 2)}, $${String(base + 3)}, $${String(base + 4)}, $${String(base + 5)})`,
    );
    chapterParams.push(i, `第${String(i + 1)}章 基准`, i * Math.ceil(blocks / chaptersCount) * 500, (i + 1) * Math.ceil(blocks / chaptersCount) * 500, Math.ceil(blocks / chaptersCount) * 500);
  }
  const insertedChapters = await pool.query<{ id: string; idx: number }>(
    `INSERT INTO ref_chapters (ref_id, idx, title, char_start, char_end, word_count)
       VALUES ${chapterRows.join(', ')} RETURNING id, idx`,
    chapterParams,
  );
  const chapterIds = insertedChapters.rows.sort((a, b) => a.idx - b.idx).map((row) => row.id);

  const client = await pool.connect();
  const executor = executorOf(client);
  const batchSize = 500;
  let hashMs = 0;
  let writeMs = 0;

  try {
    for (let offset = 0; offset < blocks; offset += batchSize) {
      const count = Math.min(batchSize, blocks - offset);
      const rows: { id: string; idx: number; body: string }[] = [];
      for (let i = 0; i < count; i += 1) {
        const idx = offset + i;
        rows.push({ id: randomUUID(), idx, body: benchBodyAt(idx) });
      }

      const hashStart = Date.now();
      const vectors = rows.map((row) => hashEmbedding(row.body, HASH_EMBEDDING_DIM));
      hashMs += Date.now() - hashStart;

      const writeStart = Date.now();
      await client.query('BEGIN');
      // 显式事务内 SET LOCAL 是正确工具（与自动提交下的 GUC 坑无关）
      await client.query('SET LOCAL synchronous_commit = off');
      const params: unknown[] = [refId, workId];
      const tuples: string[] = [];
      for (const row of rows) {
        const base = params.length;
        tuples.push(
          `($${String(base + 1)}::uuid, $1::uuid, $2::uuid, $${String(base + 2)}::uuid, $${String(base + 3)}, $${String(base + 4)}, $${String(base + 5)}, $${String(base + 6)})`,
        );
        params.push(
          row.id,
          chapterIds[row.idx % chapterIds.length],
          row.idx,
          row.body,
          row.body.length,
          Math.ceil(row.body.length / 1.7),
        );
      }
      await client.query(
        `INSERT INTO ref_chunks (id, ref_id, work_id, ref_chapter_id, idx, body, char_len, token_est)
           VALUES ${tuples.join(', ')}`,
        params,
      );
      await upsertChunkVectors(
        executor,
        HASH_EMBEDDING_DIM,
        rows.map((row, index) => ({
          chunkId: row.id,
          refId,
          workId,
          embedding: vectors[index] ?? [],
          modelId: null,
        })),
        { batchSize: 50 },
      );
      await client.query('COMMIT');
      writeMs += Date.now() - writeStart;
      options.onProgress?.(Math.min(offset + count, blocks), blocks);
    }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }

  await pool.query('ANALYZE ref_chunks');
  await pool.query('ANALYZE chunk_vec');
  // 单进程建索引：多 worker 的 HNSW 建图在这批数据上召回略低（实测 0.906 vs 0.953），
  // 且 1GB maintenance_work_mem 下两者耗时接近（~70–75s），优先选可复现的图质量。
  const index = await rebuildVectorIndex(asSqlDb(pool), {
    concurrently: true,
    force: false,
    maxParallelWorkers: 0,
  });

  const counts = await pool.query<{ chunks: number; vectors: number; index_bytes: number }>(
    `SELECT (SELECT count(*)::int FROM ref_chunks WHERE ref_id = $1) AS chunks,
            (SELECT count(*)::int FROM chunk_vec WHERE work_id = $2) AS vectors,
            (SELECT pg_relation_size(to_regclass('chunk_vec_hnsw')))::int AS index_bytes`,
    [refId, workId],
  );
  const row = counts.rows[0];

  return {
    workId,
    refId,
    blocks,
    chunks: row?.chunks ?? 0,
    vectors: row?.vectors ?? 0,
    loadMs: Date.now() - startedAt,
    hashMs,
    writeMs,
    indexMs: index.durationMs,
    indexBytes: row?.index_bytes ?? 0,
  };
}

// ── POC-01 专用 50 万字小说（固定 seed，受控稀有词） ─────────────────────────

const POC_COMMON_WORDS = [
  '雨夜', '灯下', '书房', '窗外', '长街', '旧信', '刀鞘', '足迹', '掌心', '风口',
  '石阶', '灯影', '寒意', '故人', '归途', '马车', '衣袖',
] as const;

const POC_RARE_NAMES = [
  '岳珩', '裴烬', '温峤', '陆昀', '宋祁', '谢澜', '苏澈', '萧砚', '顾棠',
  '林朔', '闻笛', '江烬', '秦昭', '柳眠', '楚珩', '程砚', '许棠',
] as const;

const POC_RARE_PHRASES = [
  '青石桥下的约定', '归雁塔的旧信', '琥珀铃响了三次', '雪夜里的刀光',
  '灯芯将尽时', '南巷第三扇门', '半枚铜钱的背面', '暴雨前的蝉鸣',
  '第七次敲钟', '断线的纸鸢', '枯井底的灯', '墨迹未干的信',
  '长廊尽头的影子', '子时三刻的钟声', '北岸渡口的船', '雪落满旧台阶',
] as const;

const POC_COMMON_LINES = [
  '雨夜的灯影落在长街，马车从窗外过去。',
  '灯下摊着一封旧信，衣袖上还带着寒意。',
  '书房窗外有人走过，足迹一直延伸到石阶。',
  '窗外是雨夜，灯影落在书房的旧信上。',
  '长街尽头停着马车，故人从灯下走来。',
  '旧信摊在灯下，掌心压着那枚铜钱。',
  '刀鞘上落着雪，石阶下没有人说话。',
  '足迹从渡口一直延伸到长街，风口的灯影摇晃。',
  '掌心攥着那封旧信，灯下的影子没有动。',
  '风口处站着一个故人，衣袖被雨夜打湿。',
  '石阶上落满雪，归途的马车还没有来。',
  '灯影摇着书房的窗，长街上一个人也没有。',
  '寒意从窗外渗进来，灯下的旧信被风吹动。',
  '故人从长街尽头走来，灯影落在衣袖上。',
  '归途上没有人说话，马车停在石阶下。',
  '马车停在书房窗外，雨夜的灯影很长。',
  '衣袖上落着雪，掌心还留着灯下的暖意。',
] as const;

const POC_TITLES = [
  '夜行', '旧事', '风声', '归人', '灯火', '石阶', '渡口', '残雪', '钟声', '纸鸢',
  '长街', '衣袖', '故人', '归途', '马车', '寒意', '书房', '窗外', '雨夜', '刀鞘',
  '足迹', '掌心', '风口', '旧信', '灯下', '南巷', '北岸', '桥头', '廊下', '井台',
] as const;

const POC_SUBJECTS = [
  '他', '她', '少年', '老人', '守夜人', '行人', '店主', '车夫', '旅人', '更夫',
  '书童', '船客', '伙计', '妇人', '过路客', '提灯的人',
] as const;

const POC_VERBS = [
  '把门推开', '低头看着脚下', '沿着墙根往前走', '停了很久才开口', '把灯挑亮了些',
  '从袖中取出一张纸', '把刀收回鞘中', '抬头看了看天色', '在石阶上坐了半晌',
  '顺着长街往回走', '把马车停在巷口', '把窗推开一条缝', '在灯下站了很久',
  '把足迹扫去', '伸手接住落雪', '把衣袖拢紧', '听见远处的钟声', '把书页合上',
  '在风口停了停', '把掌心摊开',
] as const;

const POC_PLACES = [
  '长街尽头', '旧宅门前', '石阶下', '渡口边', '南巷深处', '灯影里', '风口处',
  '书房窗外', '归途上', '雨夜里', '廊下', '桥头', '院墙外', '井台边', '码头旁', '巷口',
] as const;

const POC_OBJECTS = [
  '没有说话', '声音压得很低', '像是在等谁', '没有回头', '把话咽了回去',
  '指节微微发白', '脸色沉了下去', '目光落在远处', '良久才应了一声',
  '把手按在刀柄上', '把灯芯拨了拨', '没有再看第二眼', '像在听什么',
  '把衣襟拢好', '停了半息', '才慢慢点头',
] as const;

function pickAt<T>(list: readonly T[], index: number): T {
  return list[index % list.length] as T;
}

function countCjk(text: string): number {
  return (text.match(CJK_RUN) ?? []).reduce((sum, run) => sum + run.length, 0);
}

function makePocSentence(rng: Rng): string {
  const subject = rng.pick(POC_SUBJECTS);
  const verb = rng.pick(POC_VERBS);
  const place = rng.pick(POC_PLACES);
  const object = rng.pick(POC_OBJECTS);
  if (rng.next() < 0.4) return `${subject}${verb}，${object}。`;
  return `${place}，${subject}${verb}。`;
}

/** 生成 50 万字 POC 小说：200 章 × ~2600 字；稀有词各出现一次，常见词高频。 */
export function generatePocBook(): string {
  const chapters: string[] = [];
  const hosts: { kind: 'name' | 'phrase'; text: string }[] = [
    ...POC_RARE_NAMES.map((text) => ({ kind: 'name' as const, text })),
    ...POC_RARE_PHRASES.map((text) => ({ kind: 'phrase' as const, text })),
  ];
  const hostChapter = new Map<number, { kind: 'name' | 'phrase'; text: string }>();
  hosts.forEach((host, index) => {
    // 3, 8, 13 … 163：均匀铺开，避免所有稀有词挤在开头
    hostChapter.set(3 + index * 5, host);
  });

  for (let chapterIndex = 0; chapterIndex < 200; chapterIndex += 1) {
    const parts: string[] = [`第${String(chapterIndex + 1)}章 ${pickAt(POC_TITLES, chapterIndex)}`];
    const host = hostChapter.get(chapterIndex);
    if (host !== undefined) {
      const rng = new Rng((BENCH_SEED ^ Math.imul(chapterIndex + 1, 0x27d4eb2f)) >>> 0);
      if (host.kind === 'name') {
        parts.push(`${host.text}在${rng.pick(POC_PLACES)}停下，${rng.pick(POC_OBJECTS)}。`);
      } else {
        parts.push(`有人提起“${host.text}”，${rng.pick(POC_SUBJECTS)}${rng.pick(POC_OBJECTS)}。`);
      }
    }
    for (let offset = 0; offset < 3; offset += 1) {
      parts.push(pickAt(POC_COMMON_LINES, chapterIndex * 3 + offset));
    }

    const rng = new Rng((BENCH_SEED ^ Math.imul(chapterIndex + 1, 0x9e3779b9)) >>> 0);
    let words = countCjk(parts.join('\n'));
    while (words < 2600) {
      const sentence = makePocSentence(rng);
      parts.push(sentence);
      words += countCjk(sentence);
    }
    chapters.push(parts.join('\n'));
  }

  const text = `${chapters.join('\n\n')}\n`;
  for (const name of POC_RARE_NAMES) {
    const count = text.split(name).length - 1;
    if (count !== 1) throw new Error(`POC 稀有名字 "${name}" 出现 ${String(count)} 次（期望 1）`);
  }
  for (const phrase of POC_RARE_PHRASES) {
    const count = text.split(phrase).length - 1;
    if (count !== 1) throw new Error(`POC 稀有短语 "${phrase}" 出现 ${String(count)} 次（期望 1）`);
  }
  for (const word of POC_COMMON_WORDS) {
    const count = text.split(word).length - 1;
    if (count < 20) throw new Error(`POC 常见词 "${word}" 只出现 ${String(count)} 次（期望 ≥20）`);
  }
  if (countCjk(text) < 480_000) throw new Error(`POC 小说字数不足：${String(countCjk(text))}`);
  return text;
}

/** 生成并写入 POC 语料文件（可重复；大文件不入库）。 */
export async function ensurePocBookFile(): Promise<string> {
  const filePath = resolve(POC_FIXTURE);
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, generatePocBook(), 'utf8');
  return filePath;
}

export interface LoadPocResult {
  readonly workId: string;
  readonly refId: string;
  readonly words: number;
  readonly chapters: number;
  readonly chunks: number;
  readonly importMs: number;
  readonly embedMs: number;
  readonly totalMs: number;
}

/** 50 万字 POC-01 数据集：导入 + 嵌入 + 章节摘要（摘要只用于 (c) 粗召回）。 */
export async function loadPocBook(
  pool: PgPool,
  repos: RepositorySet,
  options: { onProgress?: (done: number, total: number) => void } = {},
): Promise<LoadPocResult> {
  const startedAt = Date.now();
  await pool.query('DELETE FROM works WHERE title = $1', [POC_WORK_TITLE]);
  const work = await repos.works.create({ title: POC_WORK_TITLE });
  const filePath = await ensurePocBookFile();

  const imported = await importReferenceBook(repos, {
    workId: work.id,
    filePath,
    title: POC_BOOK_TITLE,
  });
  if (!imported.ok) throw new Error(`POC 导入失败：${imported.code} ${imported.message}`);

  const provider = createHashEmbeddingProvider();
  const embedded = await embedRefChunks(asSqlDb(pool), {
    refId: imported.refId,
    provider,
    batchSize: 64,
    concurrency: 4,
    ...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
  });

  // 摘要 = 每章首块前 200 字；真实摘要由摘要任务产出，这里只建 POC-01 (c) 的输入形状
  await pool.query(
    `UPDATE ref_chapters rch
        SET summary = (
          SELECT left(rc.body, 200) FROM ref_chunks rc
           WHERE rc.ref_chapter_id = rch.id ORDER BY rc.idx LIMIT 1
        )
      WHERE rch.ref_id = $1`,
    [imported.refId],
  );

  const counts = await pool.query<{ chapters: number; chunks: number }>(
    `SELECT (SELECT count(*)::int FROM ref_chapters WHERE ref_id = $1) AS chapters,
            (SELECT count(*)::int FROM ref_chunks WHERE ref_id = $1) AS chunks`,
    [imported.refId],
  );

  return {
    workId: work.id,
    refId: imported.refId,
    words: imported.wordCount,
    chapters: counts.rows[0]?.chapters ?? 0,
    chunks: counts.rows[0]?.chunks ?? 0,
    importMs: imported.durationMs,
    embedMs: embedded.durationMs,
    totalMs: Date.now() - startedAt,
  };
}

// ── POC-01 查询标注 ─────────────────────────────────────────────────────────

export type PocTier = '2-common' | '2-rare' | '3+';

export interface PocQuery {
  readonly query: string;
  readonly tier: PocTier;
  readonly goldChunks: number;
  readonly source: 'opening' | 'body';
}

export interface PocQuerySet {
  readonly queries: readonly PocQuery[];
  readonly goldIds: Readonly<Record<string, readonly string[]>>;
}

interface ChunkRow extends Record<string, unknown> {
  id: string;
  ref_chapter_id: string;
  idx: number;
  body: string;
}

/**
 * 50 条受控 query：17 个 2 字常见 / 17 个 2 字稀有（语料中只出现 1 次）/ 16 个唯一短语。
 * 语料由 `generatePocBook()` 生成，稀有词在生成时就受控；这里只做**质量闸门**：
 * 稀有词命中块数必须在 1–4、常见词必须 ≥20，否则直接报错（不允许标注集注水）。
 * 金标准 = 包含该字符串的块集合（由语料直接算，不经过检索）。
 */
export async function selectPocQueries(
  pool: PgPool,
  refId: string,
): Promise<PocQuerySet> {
  const chunksResult = await pool.query<ChunkRow>(
    'SELECT id, ref_chapter_id, idx, body FROM ref_chunks WHERE ref_id = $1::uuid ORDER BY idx',
    [refId],
  );
  const chunks = chunksResult.rows;
  if (chunks.length === 0) throw new Error('POC 参考书没有分块');

  const firstChunkByChapter = new Map<string, ChunkRow>();
  for (const chunk of chunks) {
    const existing = firstChunkByChapter.get(chunk.ref_chapter_id);
    if (existing === undefined || chunk.idx < existing.idx) {
      firstChunkByChapter.set(chunk.ref_chapter_id, chunk);
    }
  }

  const goldIds: Record<string, readonly string[]> = {};
  const queries: PocQuery[] = [];

  const add = (query: string, tier: PocTier, min: number, max: number): void => {
    const ids = chunks.filter((chunk) => chunk.body.includes(query)).map((chunk) => chunk.id);
    if (ids.length < min || ids.length > max) {
      throw new Error(
        `POC 标注质量门失败：${tier} "${query}" 命中 ${String(ids.length)} 块（期望 ${String(min)}–${String(max)}）`,
      );
    }
    const idSet = new Set(ids);
    const opening = chunks.some((chunk) => {
      if (!idSet.has(chunk.id)) return false;
      const first = firstChunkByChapter.get(chunk.ref_chapter_id);
      return first !== undefined && first.body.slice(0, 200).includes(query);
    });
    goldIds[query] = ids;
    queries.push({ query, tier, goldChunks: ids.length, source: opening ? 'opening' : 'body' });
  };

  for (const word of POC_COMMON_WORDS) add(word, '2-common', 20, Number.MAX_SAFE_INTEGER);
  for (const name of POC_RARE_NAMES) add(name, '2-rare', 1, 4);
  for (const phrase of POC_RARE_PHRASES) add(phrase, '3+', 1, 3);

  return { queries, goldIds };
}

/** POC 查询文件内容（写入 fixtures/bench/poc-queries.json）。 */
export function pocQueryFilePayload(poc: LoadPocResult, set: PocQuerySet): string {
  return `${JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      book: POC_FIXTURE,
      bookTitle: POC_BOOK_TITLE,
      seed: BENCH_SEED,
      embedding: 'deterministic-hash(text) dim=1024 (lexical, not semantic)',
      method:
        '专用 50 万字生成小说（200 章）：17 个受控稀有 2 字名（各出现 1 次）+ 17 个常见词（≥20 块）+ 16 个唯一短语（各出现 1 次）；金标准=包含该字符串的所有块（由语料直接计算，不调用检索）',
      counts: { common2: 17, rare2: 17, ge3: 16 },
      stats: { words: poc.words, chapters: poc.chapters, chunks: poc.chunks },
      queries: set.queries,
    },
    null,
    2,
  )}\n`;
}

/** 便捷：装配 repositories（ops 脚本共用）。 */
export function makeRepos(pool: PgPool): RepositorySet {
  return createRepositories(pool, { dataDir: resolve('data') });
}

/** 确保索引在灌库后存在且有效（供脚本断言）。 */
export async function indexBytes(pool: PgPool): Promise<number> {
  const result = await pool.query<{ bytes: number }>(
    "SELECT pg_relation_size(to_regclass('chunk_vec_hnsw'))::int AS bytes",
  );
  return result.rows[0]?.bytes ?? 0;
}
