import type {
  Pool,
  PoolClient,
} from 'pg';
import {
  isPlainObject,
  parseJsonColumn,
} from '../lib/json-column';
import {
  RowVersionConflictError,
  StateConflictError,
} from '../repository/errors';
import type { MemoryFileState } from '../repository/ports';
import type {
  ArchiveInput,
  ArchiveRecord,
  AuthoringStore,
  BibleCharacterRecord,
  BibleEntity,
  BibleForeshadowRecord,
  BibleRecord,
  BibleTimelineRecord,
  BibleWorldRecord,
  CreateMaterialInput,
  CreateEntityProposalsInput,
  CreateExtractionRunInput,
  CreateOutlineCandidateBatchInput,
  CreateFusionPlanInput,
  CreateOutlineInput,
  EntityProposalRecord,
  ForeshadowDraftInput,
  KnowledgeHit,
  ListMaterialsInput,
  ListWorksInput,
  ManuscriptSummaryRecord,
  MaterialRecord,
  OutlineChapterInput,
  CreateOutlineChangeInput,
  DecideOutlineChangeInput,
  OutlineCascadeResult,
  MaterializeChaptersResult,
  OutlineDetailRecord,
  OutlineRecord,
  Page,
  RecordExtractionStepInput,
  RefChapterRecord,
  RefChapterSpanRecord,
  RefProfileCountsRecord,
  RefProfileHitRecord,
  RefProfileRecord,
  RefProfileSourceRecord,
  RefStyleChunkRecord,
  ResearchItemInput,
  CreateResearchBatchInput,
  UpdateResearchBatchInput,
  CreateVerificationInput,
  UpdateVerificationInput,
  VerificationItemInput,
  SequelSourceRecord,
  UpdateMaterialInput,
  UpdateFusionPlanInput,
  UpdateOutlineCandidateBatchInput,
  UpdateOutlineInput,
  UpdateWorkPatch,
  UpdateWorkSettingsPatch,
  WorkDetailRecord,
  WorkListRecord,
} from './types';
import {
  REF_PROFILE_EXCERPT_SLOTS,
  REF_PROFILE_MIN_CHUNK_CHARS,
  REF_PROFILE_TITLE_SLOTS,
} from './types';
import {
  VERIFY_DECISIONS,
} from '@novel/shared-types';
import {
  encodeCursor,
  decodeCursor,
  numOrNull,
  toPgVectorLiteral,
  parseOutlineVolumes,
  resolveVolumeNo,
  type WorkRow,
  WORK_STATS_JOIN,
  WORK_DETAIL_COLUMNS,
  toWorkDetail,
  toWorkList,
  type SettingsRow,
  type QaRatingRow,
  toQaRating,
  type PersonalLexiconRow,
  LEXICON_STATUSES,
  toPersonalLexicon,
  toSettings,
  type RefRow,
  MAX_PARTICIPATING_REFS,
  toRef,
  toLibraryRef,
  type ArchiveRow,
  type ArchiveCharacterRow,
  type ArchiveRelationRow,
  type ArchiveWorldRow,
  type ArchiveStyleRow,
  toArchiveCharacter,
  toArchiveRelation,
  toArchiveWorld,
  toArchiveStyle,
  strOrNull,
  type ExtractionRunRow,
  toExtractionRun,
  type ExtractionStepRow,
  toExtractionStep,
  type EntityProposalRow,
  toEntityProposal,
  type BibleRow,
  mapEntityRow,
  type OutlineRow,
  toOutline,
  type OutlineChapterRow,
  type OutlineChapterMirrorRow,
  type MaterializedChapterRow,
  toOutlineChapter,
  type OutlineCandidateBatchRow,
  toOutlineCandidateBatch,
  type FusionPlanRow,
  toFusionPlan,
  type ResearchBatchRow,
  type ResearchItemRow,
  type ResearchProviderRow,
  toResearchBatch,
  toResearchItem,
  type VerificationRow,
  type VerificationItemRow,
  toVerificationFindings,
  toVerification,
  toVerificationItem,
  toResearchProvider,
  toChapterSnapshot,
  chapterSnapshotToJson,
  chapterKey,
  toChapterInput,
  type OutlineChangeRow,
  toOutlineChange,
  type MaterialRow,
  toMaterial,
  BIBLE_ENTITY_ORDER,
  BIBLE_ENTITY_TABLE,
  BIBLE_ENTITY_COPY_COLUMNS,
  biblePatchPairs,
} from './pg-store-mappers';
export { parseOutlineVolumes, resolveVolumeNo } from './pg-store-mappers';


interface Queryable {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<{ rows: R[]; rowCount: number | null }>;
}

async function inTransaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** 写完作品后按同一口径回读；`db` 允许是 pool 或事务里的 client。 */
async function fetchWorkDetail(
  db: { query<T>(sql: string, params?: readonly unknown[]): Promise<{ rows: T[] }> },
  id: string,
): Promise<WorkDetailRecord | null> {
  const result = await db.query<WorkRow>(
    `SELECT ${WORK_DETAIL_COLUMNS}
       FROM works w
       ${WORK_STATS_JOIN}
      WHERE w.id = $1 AND w.deleted_at IS NULL`,
    [id],
  );
  return result.rows[0] === undefined ? null : toWorkDetail(result.rows[0]);
}

/**
 * 本书的下一版本号：跨本不互相占号。
 * `IS NOT DISTINCT FROM` 让 `ref_id IS NULL`（合并档案/自有稿件）也自成序列。
 */
async function nextArchiveVersion(q: Queryable, workId: string, refId: string | null): Promise<number> {
  const result = await q.query<{ version: number }>(
    `SELECT COALESCE(MAX(version), 0) + 1 AS version
       FROM archives
      WHERE work_id = $1 AND ref_id IS NOT DISTINCT FROM $2::uuid`,
    [workId, refId],
  );
  return result.rows[0]?.version ?? 1;
}

async function readArchive(q: Queryable, id: string): Promise<ArchiveRecord | null> {
  const base = await q.query<ArchiveRow>('SELECT * FROM archives WHERE id = $1', [id]);
  const row = base.rows[0];
  if (row === undefined) return null;
  // 顺序查询：q 可能是事务内单个 client（Promise.all 会触发并发告警）。
  const characters = await q.query<ArchiveCharacterRow>(
    'SELECT * FROM archive_characters WHERE archive_id = $1 ORDER BY created_at, id',
    [id],
  );
  const relations = await q.query<ArchiveRelationRow>(
    'SELECT * FROM archive_relations WHERE archive_id = $1 ORDER BY created_at, id',
    [id],
  );
  const world = await q.query<ArchiveWorldRow>(
    'SELECT * FROM archive_world WHERE archive_id = $1 ORDER BY created_at, id',
    [id],
  );
  const style = await q.query<ArchiveStyleRow>('SELECT * FROM archive_style WHERE archive_id = $1 LIMIT 1', [id]);
  return {
    id: row.id,
    workId: row.work_id,
    refId: row.ref_id ?? null,
    version: row.version,
    sourceKind: row.source_kind,
    status: row.status,
    plotSummary: row.plot_summary,
    rowVersion: row.row_version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    characters: characters.rows.map(toArchiveCharacter),
    relations: relations.rows.map(toArchiveRelation),
    world: world.rows.map(toArchiveWorld),
    style: toArchiveStyle(style.rows[0]),
  };
}

async function insertArchiveChildren(
  q: Queryable,
  archiveId: string,
  input: ArchiveInput,
): Promise<void> {
  for (const character of input.characters ?? []) {
    await q.query(
      `INSERT INTO archive_characters
         (archive_id, name, aliases_json, role, identity, traits, speech, first_chapter_no, confidence, evidence_json)
       VALUES ($1,$2,$3::jsonb,$4,$5,$6,$7,$8,$9,$10::jsonb)`,
      [
        archiveId,
        character.name,
        character.aliases === undefined || character.aliases === null
          ? null
          : JSON.stringify(character.aliases),
        character.role ?? null,
        character.identity ?? null,
        character.traits ?? null,
        character.speech ?? null,
        character.firstChapterNo ?? null,
        character.confidence ?? null,
        character.evidence === undefined || character.evidence === null
          ? null
          : JSON.stringify(character.evidence),
      ],
    );
  }
  for (const relation of input.relations ?? []) {
    await q.query(
      `INSERT INTO archive_relations (archive_id, from_name, relation, to_name, confidence, evidence_json)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb)`,
      [
        archiveId,
        relation.fromName,
        relation.relation,
        relation.toName,
        relation.confidence ?? null,
        relation.evidence === undefined || relation.evidence === null
          ? null
          : JSON.stringify(relation.evidence),
      ],
    );
  }
  for (const item of input.world ?? []) {
    await q.query(
      `INSERT INTO archive_world (archive_id, name, rule, taboo, evidence_json)
       VALUES ($1,$2,$3,$4,$5::jsonb)`,
      [
        archiveId,
        item.name,
        item.rule ?? null,
        item.taboo ?? null,
        item.evidence === undefined || item.evidence === null
          ? null
          : JSON.stringify(item.evidence),
      ],
    );
  }
  if (input.style !== undefined && input.style !== null) {
    const style = input.style;
    await q.query(
      `INSERT INTO archive_style
         (archive_id, avg_sentence_len, sentence_cv, dialogue_ratio, metaphor_density, idiom_density,
          pov, paragraph_rhythm, features_json, samples_json)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb)`,
      [
        archiveId,
        style.avgSentenceLen ?? null,
        style.sentenceCv ?? null,
        style.dialogueRatio ?? null,
        style.metaphorDensity ?? null,
        style.idiomDensity ?? null,
        style.pov ?? null,
        style.paragraphRhythm ?? null,
        style.features === undefined || style.features === null ? null : JSON.stringify(style.features),
        style.samples === undefined || style.samples === null ? null : JSON.stringify(style.samples),
      ],
    );
  }
}

async function copyArchiveChildren(
  q: Queryable,
  fromArchiveId: string,
  toArchiveId: string,
): Promise<void> {
  await q.query(
    `INSERT INTO archive_characters
       (archive_id, name, aliases_json, role, identity, traits, speech, first_chapter_no, confidence, evidence_json)
     SELECT $2, name, aliases_json, role, identity, traits, speech, first_chapter_no, confidence, evidence_json
       FROM archive_characters WHERE archive_id = $1`,
    [fromArchiveId, toArchiveId],
  );
  await q.query(
    `INSERT INTO archive_relations (archive_id, from_name, relation, to_name, confidence, evidence_json)
     SELECT $2, from_name, relation, to_name, confidence, evidence_json
       FROM archive_relations WHERE archive_id = $1`,
    [fromArchiveId, toArchiveId],
  );
  await q.query(
    `INSERT INTO archive_world (archive_id, name, rule, taboo, evidence_json)
     SELECT $2, name, rule, taboo, evidence_json
       FROM archive_world WHERE archive_id = $1`,
    [fromArchiveId, toArchiveId],
  );
  await q.query(
    `INSERT INTO archive_style
       (archive_id, avg_sentence_len, sentence_cv, dialogue_ratio, metaphor_density, idiom_density,
        pov, paragraph_rhythm, features_json, samples_json)
     SELECT $2, avg_sentence_len, sentence_cv, dialogue_ratio, metaphor_density, idiom_density,
            pov, paragraph_rhythm, features_json, samples_json
       FROM archive_style WHERE archive_id = $1`,
    [fromArchiveId, toArchiveId],
  );
}

/**
 * 复制圣经子表到新版本（与 updateBibleEntity 的复制口径一致——两者共用
 * `BIBLE_ENTITY_COPY_COLUMNS`，避免两份手写列清单漂移）。
 *
 * 注意保留 `created_at`：所有查询都按 `ORDER BY created_at, id` 排序，
 * 若复制时重置为 now()，同一批行的相对顺序会退化成「按随机 uuid 排」，
 * 连续多次改版后列表顺序会漂移。
 */
async function cloneBibleChildren(client: Queryable, fromId: string, toId: string): Promise<void> {
  for (const entity of BIBLE_ENTITY_ORDER) {
    const table = BIBLE_ENTITY_TABLE[entity];
    const columnList = BIBLE_ENTITY_COPY_COLUMNS[entity].join(', ');
    await client.query(
      `INSERT INTO ${table} (bible_id, created_at, ${columnList})
       SELECT $2, created_at, ${columnList} FROM ${table} WHERE bible_id = $1`,
      [fromId, toId],
    );
  }
}

async function readBible(q: Queryable, id: string): Promise<BibleRecord> {
  const base = await q.query<BibleRow>('SELECT * FROM story_bible WHERE id = $1', [id]);
  const row = base.rows[0];
  if (row === undefined) throw new StateConflictError('story_bible', `设定圣经 ${id} 不存在`);
  // 顺序查询：q 可能是事务内的单个 client，Promise.all 会触发「client 正在执行查询」的并发告警。
  const characters = await q.query<Record<string, unknown>>(
    'SELECT * FROM bible_characters WHERE bible_id = $1 ORDER BY created_at, id',
    [id],
  );
  const world = await q.query<Record<string, unknown>>(
    'SELECT * FROM bible_world_rules WHERE bible_id = $1 ORDER BY created_at, id',
    [id],
  );
  const timeline = await q.query<Record<string, unknown>>(
    'SELECT * FROM bible_timeline WHERE bible_id = $1 ORDER BY chapter_no NULLS LAST, created_at, id',
    [id],
  );
  const foreshadows = await q.query<Record<string, unknown>>(
    // 按埋设章号排：一批草稿在同一事务里写入，created_at 完全相同，
    // 只按 `created_at, id` 排就等于按随机 uuid 排——作者看到的线索顺序没有意义。
    // 与 `bible_timeline` 同一口径（chapter_no NULLS LAST 在前）。
    `SELECT * FROM bible_foreshadows WHERE bible_id = $1
      ORDER BY set_chapter_no NULLS LAST, created_at, id`,
    [id],
  );
  return {
    id: row.id,
    workId: row.work_id,
    version: row.version,
    createdAt: row.created_at,
    characters: characters.rows.map(
      (r): BibleCharacterRecord => ({
        id: String(r.id),
        name: String(r.name),
        role: (r.role as string | null) ?? null,
        appearance: (r.appearance as string | null) ?? null,
        identity: (r.identity as string | null) ?? null,
        ability: (r.ability as string | null) ?? null,
        traits: (r.traits as string | null) ?? null,
        speech: (r.speech as string | null) ?? null,
        firstChapterNo: numOrNull(r.first_chapter_no),
        status: r.status === 'dead' ? 'dead' : 'active',
        notes: (r.notes as string | null) ?? null,
        voice:
          typeof r.voice_json === 'object' && r.voice_json !== null && !Array.isArray(r.voice_json)
            ? (r.voice_json as Record<string, unknown>)
            : null,
      }),
    ),
    world: world.rows.map(
      (r): BibleWorldRecord => ({
        id: String(r.id),
        name: String(r.name),
        rule: (r.rule as string | null) ?? null,
        taboo: (r.taboo as string | null) ?? null,
      }),
    ),
    timeline: timeline.rows.map(
      (r): BibleTimelineRecord => ({
        id: String(r.id),
        label: String(r.label),
        storyTime: (r.story_time as string | null) ?? null,
        chapterNo: numOrNull(r.chapter_no),
        event: (r.event as string | null) ?? null,
        characters: r.characters_json,
      }),
    ),
    foreshadows: foreshadows.rows.map(
      (r): BibleForeshadowRecord => ({
        id: String(r.id),
        label: String(r.label),
        setChapterNo: numOrNull(r.set_chapter_no),
        plannedPayoffChapterNo: numOrNull(r.planned_payoff_chapter_no),
        status:
          r.status === 'settled' || r.status === 'abandoned'
            ? r.status
            : 'open',
        notes: (r.notes as string | null) ?? null,
        origin: r.origin === 'sequel' ? 'sequel' : 'manual',
        confirmed: r.confirmed !== false,
      }),
    ),
  };
}

/** 取最新圣经；没有就抛冲突（#17 的上游保证：作品一定已有圣经）。 */
async function latestBibleRow(
  client: Queryable,
  workId: string,
): Promise<BibleRow> {
  const latest = await client.query<BibleRow>(
    'SELECT * FROM story_bible WHERE work_id = $1 ORDER BY version DESC LIMIT 1',
    [workId],
  );
  const oldBible = latest.rows[0];
  if (oldBible === undefined) {
    throw new StateConflictError('story_bible', `作品 ${workId} 尚无设定圣经`);
  }
  return oldBible;
}

/** 开一个新圣经版本（版本号 +1）。 */
async function insertNextBible(client: Queryable, workId: string, version: number): Promise<string> {
  const inserted = await client.query<BibleRow>(
    `INSERT INTO story_bible (work_id, version) VALUES ($1, $2) RETURNING id`,
    [workId, version],
  );
  const id = inserted.rows[0]?.id;
  if (id === undefined) throw new StateConflictError('story_bible', '圣经版本插入失败');
  return id;
}

/**
 * 把**一条已锁定的待确认提案**写进指定的圣经版本（不负责建新版本）。
 *
 * 单条批准与批量批准共用这一段：两条路径若各写一份 INSERT，同一实体在不同入口下
 * 会写出不同字段（别名进 notes、缺省 status 之类），事后无从对齐。
 */
async function applyEntityProposalToBible(
  client: Queryable,
  bibleId: string,
  row: EntityProposalRow,
  patch: Record<string, unknown>,
): Promise<{ readonly entityId: string | undefined; readonly payload: Record<string, unknown> }> {
  const payload: Record<string, unknown> = { ...row.payload_json, ...patch };
  const name =
    typeof payload['name'] === 'string' && (payload['name'] as string).trim() !== ''
      ? (payload['name'] as string).trim()
      : row.name;

  if (row.kind === 'character') {
    const notes: string[] = [];
    const aliases = payload['aliases'];
    if (Array.isArray(aliases) && aliases.length > 0) {
      notes.push(`别名：${aliases.map((alias) => String(alias)).join('、')}`);
    }
    if (typeof payload['notes'] === 'string' && (payload['notes'] as string).trim() !== '') {
      notes.push((payload['notes'] as string).trim());
    }
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO bible_characters
         (bible_id, name, role, identity, traits, speech, first_chapter_no, status, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', $8)
       ON CONFLICT (bible_id, name) DO UPDATE SET
         role = COALESCE(bible_characters.role, EXCLUDED.role),
         identity = COALESCE(bible_characters.identity, EXCLUDED.identity),
         traits = COALESCE(bible_characters.traits, EXCLUDED.traits),
         speech = COALESCE(bible_characters.speech, EXCLUDED.speech),
         first_chapter_no = COALESCE(bible_characters.first_chapter_no, EXCLUDED.first_chapter_no),
         notes = COALESCE(bible_characters.notes, EXCLUDED.notes),
         updated_at = now()
       RETURNING id`,
      [
        bibleId,
        name,
        strOrNull(payload['role']),
        strOrNull(payload['identity']),
        strOrNull(payload['traits']),
        strOrNull(payload['speech']),
        numOrNull(payload['firstChapterNo']),
        notes.length === 0 ? null : notes.join('；'),
      ],
    );
    return { entityId: inserted.rows[0]?.id, payload };
  }

  const inserted = await client.query<{ id: string }>(
    `INSERT INTO bible_world_rules (bible_id, name, rule, taboo)
     SELECT $1, $2, $3, $4
      WHERE NOT EXISTS (
        SELECT 1 FROM bible_world_rules WHERE bible_id = $1 AND name = $2
      )
     RETURNING id`,
    [bibleId, name, strOrNull(payload['rule']), strOrNull(payload['taboo'])],
  );
  let entityId = inserted.rows[0]?.id;
  if (entityId === undefined) {
    const existing = await client.query<{ id: string }>(
      'SELECT id FROM bible_world_rules WHERE bible_id = $1 AND name = $2',
      [bibleId, name],
    );
    entityId = existing.rows[0]?.id;
  }
  return { entityId, payload };
}

async function insertOutlineChapters(
  q: Queryable,
  outlineId: string,
  chapters: readonly OutlineChapterInput[],
  status: 'draft' | 'confirmed',
): Promise<void> {
  for (const chapter of chapters) {
    await q.query(
      `INSERT INTO outline_chapters
         (outline_id, chapter_no, title, events_json, characters_json, info_gain, hook, word_target, "function", status)
       VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6,$7,$8,$9,$10)`,
      [
        outlineId,
        chapter.chapterNo,
        chapter.title ?? null,
        chapter.events === undefined || chapter.events === null ? null : JSON.stringify(chapter.events),
        chapter.characters === undefined || chapter.characters === null
          ? null
          : JSON.stringify(chapter.characters),
        chapter.infoGain ?? null,
        chapter.hook ?? null,
        chapter.wordTarget ?? null,
        chapter.function ?? null,
        status,
      ],
    );
  }
}

/**
 * 插入一版大纲（createOutline 与候选采用共用）。
 *
 * 两处必须完全同语义：同层旧 draft → superseded、版本号 MAX+1、章节同事务写入。
 * 抽成 helper 是为了避免「采用候选」另写一份后悄悄漂移。
 */
async function insertOutline(
  q: Queryable,
  input: CreateOutlineInput,
): Promise<OutlineRecord> {
  let parentId = input.parentId ?? null;
  if (input.level !== 'L0' && parentId === null) {
    const parentLevel = input.level === 'L1' ? 'L0' : 'L1';
    const parent = await q.query<{ id: string }>(
      `SELECT id FROM outlines
        WHERE work_id = $1 AND level = $2 AND status = 'confirmed'
        ORDER BY version DESC LIMIT 1`,
      [input.workId, parentLevel],
    );
    parentId = parent.rows[0]?.id ?? null;
  }
  await q.query(
    `UPDATE outlines SET status = 'superseded', updated_at = now()
      WHERE work_id = $1 AND level = $2 AND status = 'draft'`,
    [input.workId, input.level],
  );
  const versionResult = await q.query<{ version: number }>(
    'SELECT COALESCE(MAX(version), 0) + 1 AS version FROM outlines WHERE work_id = $1 AND level = $2',
    [input.workId, input.level],
  );
  const version = versionResult.rows[0]?.version ?? 1;
  const inserted = await q.query<OutlineRow>(
    `INSERT INTO outlines (work_id, level, version, status, parent_id, payload_json, outline_version_tag)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)
     RETURNING *`,
    [
      input.workId,
      input.level,
      version,
      input.status ?? 'draft',
      parentId,
      input.payload === undefined || input.payload === null
        ? null
        : JSON.stringify(input.payload),
      `${input.level}-v${String(version)}`,
    ],
  );
  const row = inserted.rows[0];
  if (row === undefined) throw new StateConflictError('outlines', '大纲插入失败');
  await insertOutlineChapters(q, row.id, input.chapters ?? [], input.status ?? 'draft');
  return toOutline(row);
}

/** 上级大纲更新/采用后，下级 draft/confirmed 全部标记失效，并同步章纲条目状态。 */
async function invalidateDescendantOutlines(
  q: Queryable,
  workId: string,
  level: 'L0' | 'L1' | 'L2',
): Promise<void> {
  const descendantLevels =
    level === 'L0' ? (['L1', 'L2'] as const) : level === 'L1' ? (['L2'] as const) : [];
  for (const descendant of descendantLevels) {
    await q.query(
      `UPDATE outlines SET status = 'invalidated', invalidated_reason = 'parent_outline_changed', updated_at = now()
        WHERE work_id = $1 AND level = $2 AND status IN ('draft', 'confirmed')`,
      [workId, descendant],
    );
    await q.query(
      `UPDATE outline_chapters oc SET status = 'invalidated', updated_at = now()
         FROM outlines o
        WHERE oc.outline_id = o.id AND o.work_id = $1 AND o.level = $2 AND o.status = 'invalidated'`,
      [workId, descendant],
    );
  }
}

/**
 * 版本复制后「旧 id → 新 id」（S-07）。
 *
 * `INSERT ... SELECT` 不带 RETURNING 就只知道复制了几行、不知道哪行对应哪行，
 * 所以这里用**复制时保留下来的 `created_at` + 自然键**把新旧两版配对：
 * 同一次复制里 `created_at` 原样带过去，而自然键（characters/world = name，
 * timeline/foreshadows = label）在同一版本内本就是业务主键。
 *
 * 被改动的那一行用 `overrides` 显式指定（它的自然键可能刚好被改掉，配不上）。
 * 配对不唯一时**宁可不给**：返回一个错的 id 比让界面重新加载更糟。
 */
async function bibleIdMapOf(
  q: Queryable,
  oldBibleId: string,
  newBibleId: string,
  overrides: readonly { readonly entity: BibleEntity; readonly oldId: string; readonly newId: string }[],
): Promise<Record<BibleEntity, Record<string, string>>> {
  const map: Record<BibleEntity, Record<string, string>> = {
    characters: {},
    world: {},
    timeline: {},
    foreshadows: {},
  };
  for (const entity of BIBLE_ENTITY_ORDER) {
    const table = BIBLE_ENTITY_TABLE[entity];
    const keyColumn = entity === 'characters' || entity === 'world' ? 'name' : 'label';
    const result = await q.query<{ old_id: string; new_id: string }>(
      `SELECT o.id::text AS old_id, n.id::text AS new_id
         FROM ${table} o
         JOIN ${table} n
           ON n.bible_id = $2
          AND o.bible_id = $1
          AND n.created_at = o.created_at
          AND n.${keyColumn} = o.${keyColumn}`,
      [oldBibleId, newBibleId],
    );
    // 一对多说明配对不唯一（同 created_at + 同名），这种情况整条丢掉
    const seen = new Map<string, string | null>();
    for (const row of result.rows) {
      const previous = seen.get(row.old_id);
      seen.set(row.old_id, previous === undefined || previous === row.new_id ? row.new_id : null);
    }
    const bucket = map[entity] ?? {};
    for (const entry of seen) {
      if (entry[1] !== null) bucket[entry[0]] = entry[1];
    }
    map[entity] = bucket;
  }
  for (const override of overrides) {
    const bucket = map[override.entity] ?? {};
    bucket[override.oldId] = override.newId;
    map[override.entity] = bucket;
  }
  return map;
}

/** 构造存储实现。 */
export function createAuthoringStore(pool: Pool): AuthoringStore {
  return {
    async listWorks(input: ListWorksInput = {}) {
      const limit = Math.min(Math.max(input.limit ?? 20, 1), 100);
      const cursor = decodeCursor(input.cursor);
      const result = await pool.query<WorkRow>(
        `SELECT ${WORK_DETAIL_COLUMNS}, ws.style_preset, ws.beat_mode
           FROM works w
           ${WORK_STATS_JOIN}
           LEFT JOIN work_settings ws ON ws.work_id = w.id
          WHERE w.deleted_at IS NULL
            AND ($1::text IS NULL OR w.status = $1)
            AND ($2::boolean OR w.status <> 'archived' OR $1 = 'archived')
            AND ($3::text IS NULL OR w.title ILIKE '%' || $3 || '%')
            AND ($4::timestamptz IS NULL OR (w.updated_at, w.id) < ($4, $5::uuid))
          ORDER BY w.updated_at DESC, w.id DESC
          LIMIT $6`,
        [
          input.status ?? null,
          input.includeArchived === true,
          input.q ?? null,
          cursor?.[0] ?? null,
          cursor?.[1] ?? '00000000-0000-0000-0000-000000000000',
          limit,
        ],
      );
      const items = result.rows.map(toWorkList);
      const last = result.rows[result.rows.length - 1];
      return {
        items,
        nextCursor:
          result.rows.length === limit && last !== undefined
            ? encodeCursor([last.updated_at.toISOString(), last.id])
            : null,
      } satisfies Page<WorkListRecord>;
    },

    async createWork(input) {
      return inTransaction(pool, async (client) => {
        const workResult = await client.query<{ id: string }>(
          `INSERT INTO works (title, genre, target_length)
           VALUES ($1, $2, $3)
           RETURNING id`,
          [input.title, input.genre ?? null, input.targetLength ?? null],
        );
        const workId = (workResult.rows[0] as { id: string }).id;
        const work = await fetchWorkDetail(client, workId);
        if (work === null) throw new Error(`新建作品回读失败：${workId}`);
        // 继承最近配置过的作品的创作口径（档位/文风预设/仿写强度/自主档/参考书数）：
        // 新作品回落列默认（direct/无预设）会让用户改过的设置静默丢失——
        // 实测新建作品直接开跑，refined 与文风预设全部没接上。
        // fusion_plan_id / style_baseline / experiments 是作品级数据，不继承。
        const prevResult = await client.query<SettingsRow>(
          'SELECT * FROM work_settings WHERE work_id <> $1 ORDER BY updated_at DESC LIMIT 1',
          [work.id],
        );
        const prev = prevResult.rows[0];
        const settingsResult =
          prev === undefined
            ? await client.query<SettingsRow>(
                'INSERT INTO work_settings (work_id) VALUES ($1) RETURNING *',
                [work.id],
              )
            : await client.query<SettingsRow>(
                `INSERT INTO work_settings
                   (work_id, ref_count, imitation_strength, autonomy_mode, auto_revise,
                    embedding_mode, style_preset, beat_mode)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                 RETURNING *`,
                [
                  work.id,
                  prev.ref_count,
                  prev.imitation_strength,
                  prev.autonomy_mode,
                  prev.auto_revise,
                  prev.embedding_mode,
                  prev.style_preset,
                  prev.beat_mode,
                ],
              );
        return { work, settings: toSettings(settingsResult.rows[0] as SettingsRow) };
      });
    },

    async getWork(id) {
      return fetchWorkDetail(pool, id);
    },

    async updateWork(id, expectedRowVersion, patch: UpdateWorkPatch) {
      const hasGenre = Object.prototype.hasOwnProperty.call(patch, 'genre');
      const hasTarget = Object.prototype.hasOwnProperty.call(patch, 'targetLength');
      const hasPov = Object.prototype.hasOwnProperty.call(patch, 'pov');
      const result = await pool.query<WorkRow>(
        `UPDATE works
            SET title = COALESCE($3::text, title),
                genre = CASE WHEN $4::boolean THEN $5::text ELSE genre END,
                target_length = CASE WHEN $6::boolean THEN $7::int ELSE target_length END,
                pov = CASE WHEN $8::boolean THEN $9::text ELSE pov END,
                status = COALESCE($10::text, status),
                row_version = row_version + 1,
                updated_at = now()
          WHERE id = $1 AND row_version = $2 AND deleted_at IS NULL
          RETURNING id`,
        [
          id,
          expectedRowVersion,
          patch.title ?? null,
          hasGenre,
          patch.genre ?? null,
          hasTarget,
          patch.targetLength ?? null,
          hasPov,
          patch.pov ?? null,
          patch.status ?? null,
        ],
      );
      if (result.rows[0] === undefined) throw new RowVersionConflictError('works', id, expectedRowVersion);
      const work = await fetchWorkDetail(pool, id);
      if (work === null) throw new RowVersionConflictError('works', id, expectedRowVersion);
      return work;
    },

    async setWorkArchived(id, archived) {
      const result = await pool.query<{ id: string }>(
        `UPDATE works
            SET status = CASE WHEN $2::boolean THEN 'archived' ELSE 'draft' END,
                row_version = row_version + 1, updated_at = now()
          WHERE id = $1 AND deleted_at IS NULL
          RETURNING id`,
        [id, archived],
      );
      if (result.rows[0] === undefined) throw new StateConflictError('works', `作品 ${id} 不存在或已删除`);
      const work = await fetchWorkDetail(pool, id);
      if (work === null) throw new StateConflictError('works', `作品 ${id} 不存在或已删除`);
      return work;
    },

    async setWorkSequelSource(workId, source: SequelSourceRecord) {
      const result = await pool.query<{ id: string }>(
        `UPDATE works
            SET origin_kind = 'sequel',
                sequel_source_json = $2::jsonb,
                row_version = row_version + 1,
                updated_at = now()
          WHERE id = $1 AND deleted_at IS NULL
          RETURNING id`,
        [workId, JSON.stringify(source)],
      );
      return result.rows[0] === undefined ? null : fetchWorkDetail(pool, workId);
    },

    async getManuscriptSummary(workId) {
      // 只数未软删的章；`has_body` 看当前版本，`imported` 看那一版的来源。
      // 用 current_version_id 反连而不是 EXISTS(origin)：回退过稿的章，来源应以生效那版为准。
      const result = await pool.query<{
        chapter_no: number;
        has_body: boolean;
        imported: boolean;
      }>(
        `SELECT c.chapter_no,
                c.current_version_id IS NOT NULL AS has_body,
                EXISTS (
                  SELECT 1 FROM chapter_versions v
                   WHERE v.id = c.current_version_id AND v.origin = 'import'
                ) AS imported
           FROM chapters c
          WHERE c.work_id = $1 AND c.deleted_at IS NULL
          ORDER BY c.chapter_no`,
        [workId],
      );
      const rows = result.rows;
      let lastBody: number | null = null;
      for (const row of rows) {
        if (row.has_body) lastBody = row.chapter_no;
      }
      return {
        chapterCount: rows.length,
        maxChapterNo: rows.length === 0 ? 0 : (rows[rows.length - 1]?.chapter_no ?? 0),
        lastBodyChapterNo: lastBody,
        chapterNos: rows.map((row) => row.chapter_no),
        importedCount: rows.filter((row) => row.imported).length,
      } satisfies ManuscriptSummaryRecord;
    },

    async getManuscriptTail(workId, maxChars) {
      const limit = Math.min(Math.max(Math.trunc(maxChars), 1), 4_000);
      const result = await pool.query<{ body: string }>(
        `SELECT v.body
           FROM chapters c
           JOIN chapter_versions v ON v.id = c.current_version_id
          WHERE c.work_id = $1 AND c.deleted_at IS NULL AND btrim(v.body) <> ''
          ORDER BY c.chapter_no DESC
          LIMIT 1`,
        [workId],
      );
      const body = result.rows[0]?.body;
      if (body === undefined) return null;
      return body.length <= limit ? body : body.slice(body.length - limit);
    },

    async saveChapterSummaries(workId, items) {
      // 先取本作品真实存在的章号：给不存在的章写梗概会撞外键，而且没人会看见这件事。
      const existing = await pool.query<{ chapter_no: number }>(
        `SELECT chapter_no FROM chapters WHERE work_id = $1 AND deleted_at IS NULL`,
        [workId],
      );
      const known = new Set(existing.rows.map((row) => row.chapter_no));
      const usable: { chapterNo: number; summary: string; wordCount: number; keyEvents: unknown }[] = [];
      const missingChapterNos: number[] = [];
      let blankSkipped = 0;
      for (const item of items) {
        const summary = (item.summary ?? '').trim();
        if (!Number.isInteger(item.chapterNo) || !known.has(item.chapterNo)) {
          missingChapterNos.push(item.chapterNo);
          continue;
        }
        if (summary === '') {
          blankSkipped += 1;
          continue;
        }
        // 同一章给了两条：后一条覆盖前一条。留到 SQL 层会让 `ON CONFLICT DO UPDATE`
        // 报「cannot affect row a second time」，整批一条都写不进去。
        const previous = usable.findIndex((row) => row.chapterNo === item.chapterNo);
        const row = { chapterNo: item.chapterNo, summary, wordCount: item.wordCount ?? 0, keyEvents: item.keyEvents ?? null };
        if (previous >= 0) usable[previous] = row;
        else usable.push(row);
      }
      if (usable.length === 0) return { written: 0, missingChapterNos, blankSkipped };

      const result = await pool.query<{ chapter_id: string }>(
        `INSERT INTO chapter_summaries (chapter_id, summary, key_events_json, word_count, level, updated_at)
         SELECT c.id, item.summary, item.key_events, item.word_count, 'chapter', now()
           FROM jsonb_to_recordset($2::jsonb) AS item(
             chapter_no int, summary text, key_events jsonb, word_count int)
           JOIN chapters c ON c.work_id = $1 AND c.chapter_no = item.chapter_no AND c.deleted_at IS NULL
         ON CONFLICT (chapter_id) DO UPDATE
            SET summary = EXCLUDED.summary,
                key_events_json = EXCLUDED.key_events_json,
                word_count = EXCLUDED.word_count,
                updated_at = now()
         RETURNING chapter_id`,
        [
          workId,
          JSON.stringify(
            usable.map((item) => ({
              chapter_no: item.chapterNo,
              summary: item.summary,
              key_events: item.keyEvents,
              word_count: item.wordCount,
            })),
          ),
        ],
      );
      return { written: result.rows.length, missingChapterNos, blankSkipped };
    },

    async listChapterSummaries(workId, input) {
      const from = Number.isInteger(input.fromChapterNo) ? (input.fromChapterNo as number) : 1;
      const limit = Math.min(Math.max(input.limit ?? 40, 1), 200);
      const result = await pool.query<{ chapter_no: number; summary: string }>(
        `SELECT c.chapter_no, s.summary
           FROM chapter_summaries s
           JOIN chapters c ON c.id = s.chapter_id
          WHERE c.work_id = $1 AND c.deleted_at IS NULL AND s.level = 'chapter'
            AND c.chapter_no >= $2
          ORDER BY c.chapter_no
          LIMIT $3`,
        [workId, from, limit],
      );
      return result.rows.map((row) => ({ chapterNo: row.chapter_no, summary: row.summary }));
    },

    async listChaptersWithoutSummaries(workId, limit) {
      const bounded = Math.min(Math.max(Math.trunc(limit), 1), 200);
      const result = await pool.query<{ chapter_no: number; title: string | null; body: string }>(
        `SELECT c.chapter_no, c.title, v.body
           FROM chapters c
           JOIN chapter_versions v ON v.id = c.current_version_id
          WHERE c.work_id = $1 AND c.deleted_at IS NULL
            AND btrim(v.body) <> ''
            AND NOT EXISTS (
              SELECT 1 FROM chapter_summaries s WHERE s.chapter_id = c.id AND btrim(s.summary) <> ''
            )
          ORDER BY c.chapter_no
          LIMIT $2`,
        [workId, bounded],
      );
      return result.rows.map((row) => ({ chapterNo: row.chapter_no, title: row.title, body: row.body }));
    },

    async countChapterSummaries(workId) {
      // 与 `listChapterSummaries` 同一组谓词，只是取 COUNT：列表有 200 条上限，数进度不能用它。
      const result = await pool.query<{ n: string }>(
        `SELECT count(*)::text AS n
           FROM chapter_summaries s
           JOIN chapters c ON c.id = s.chapter_id
          WHERE c.work_id = $1 AND c.deleted_at IS NULL AND s.level = 'chapter'`,
        [workId],
      );
      return Number.parseInt(result.rows[0]?.n ?? '0', 10);
    },

    async countChaptersWithoutSummaries(workId) {
      const result = await pool.query<{ n: string }>(
        `SELECT count(*)::text AS n
           FROM chapters c
           JOIN chapter_versions v ON v.id = c.current_version_id
          WHERE c.work_id = $1 AND c.deleted_at IS NULL
            AND btrim(v.body) <> ''
            AND NOT EXISTS (
              SELECT 1 FROM chapter_summaries s WHERE s.chapter_id = c.id AND btrim(s.summary) <> ''
            )`,
        [workId],
      );
      return Number.parseInt(result.rows[0]?.n ?? '0', 10);
    },

    async setSequelProgress(workId, progress) {
      const recap =
        progress.recap === undefined
          ? null
          : typeof progress.recap === 'object' && !Array.isArray(progress.recap)
            ? JSON.stringify(progress.recap)
            : null;
      const result = await pool.query<{ id: string }>(
        `UPDATE works
            SET sequel_analyzed_chapter_no = GREATEST(sequel_analyzed_chapter_no, $2),
                sequel_recap_json = CASE WHEN $3::text IS NULL THEN sequel_recap_json ELSE $3::jsonb END,
                updated_at = now()
          WHERE id = $1 AND deleted_at IS NULL
          RETURNING id`,
        [workId, Math.max(0, Math.trunc(progress.analyzedChapterNo)), recap],
      );
      return result.rows[0] === undefined ? null : fetchWorkDetail(pool, workId);
    },

    async createBibleTimelineFacts(workId, facts) {
      const keyOf = (value: string): string => value.replace(/\s+/gu, '').toLocaleLowerCase('zh-CN');
      const wanted: { chapterNo: number | null; event: string }[] = [];
      const seen = new Set<string>();
      for (const fact of facts) {
        const event = (fact.event ?? '').trim();
        if (event === '') continue;
        const key = keyOf(event);
        if (seen.has(key)) continue;
        seen.add(key);
        wanted.push({
          event,
          chapterNo: Number.isInteger(fact.chapterNo) ? (fact.chapterNo as number) : null,
        });
      }
      return inTransaction(pool, async (client) => {
        const latest = await client.query<BibleRow>(
          'SELECT * FROM story_bible WHERE work_id = $1 ORDER BY version DESC LIMIT 1',
          [workId],
        );
        const current = latest.rows[0];
        if (wanted.length === 0) {
          if (current === undefined) throw new StateConflictError('story_bible', `作品 ${workId} 尚无设定圣经`);
          return { bible: await readBible(client, current.id), created: 0, skipped: facts.length };
        }
        const taken = new Set<string>();
        if (current !== undefined) {
          const existing = await client.query<{ event: string | null }>(
            'SELECT event FROM bible_timeline WHERE bible_id = $1',
            [current.id],
          );
          for (const row of existing.rows) {
            if (typeof row.event === 'string') taken.add(keyOf(row.event));
          }
        }
        const fresh = wanted.filter((item) => !taken.has(keyOf(item.event)));
        // `skipped` 的口径是「作者给了几条、真正新增几条」，所以同批内的重复也要算进去：
        // 只数「库里已有」会让界面显示「3 条事实，落了 2 条」，那 1 条去哪了没人说得清。
        const skipped = facts.length - fresh.length;
        if (fresh.length === 0 && current !== undefined) {
          return { bible: await readBible(client, current.id), created: 0, skipped };
        }
        const newId = await insertNextBible(client, workId, (current?.version ?? 0) + 1);
        if (current !== undefined) await cloneBibleChildren(client, current.id, newId);
        for (const item of fresh) {
          await client.query(
            `INSERT INTO bible_timeline (bible_id, label, chapter_no, event)
             VALUES ($1, $2, $3, $4)`,
            [newId, item.event.slice(0, 40), item.chapterNo, item.event],
          );
        }
        return { bible: await readBible(client, newId), created: fresh.length, skipped };
      });
    },

    async deleteWork(id, expectedRowVersion) {
      return inTransaction(pool, async (client) => {
        // 先在同一事务里锁行并取出远端记忆文件登记：物理删除后 works 行不再存在，
        // 外部资源清理只能靠这份快照，否则会漏删远端文件。
        const locked = await client.query<{
          memory_file_json: MemoryFileState | null;
          memory_model_id: string | null;
        }>(
          `SELECT w.memory_file_json,
                  ws.pipeline_json -> 'roles' ->> 'memory' AS memory_model_id
             FROM works w
             LEFT JOIN work_settings ws ON ws.work_id = w.id
            WHERE w.id = $1 AND w.row_version = $2 AND w.deleted_at IS NULL
            FOR UPDATE OF w`,
          [id, expectedRowVersion],
        );
        const row = locked.rows[0];
        if (row === undefined) {
          throw new RowVersionConflictError('works', id, expectedRowVersion);
        }
        /**
         * 真删除。关联数据由库内外键处理，不在这里逐表枚举：
         * - ON DELETE CASCADE：chapters / chapter_versions / outlines / archives /
         *   story_bible / tasks / qa_ratings / work_refs / work_settings / chunk_vec(work 段) 等；
         * - ON DELETE SET NULL：events / usage_ledger 保留审计与用量痕迹。
         * 参考书（refs）与 scope='ref' 的向量不带 work_id，属于库级共享资产，不受影响。
         */
        await client.query('DELETE FROM works WHERE id = $1', [id]);
        return { memoryFile: row.memory_file_json, memoryModelId: row.memory_model_id };
      });
    },

    async getWorkSettings(workId) {
      const result = await pool.query<SettingsRow>(
        'SELECT * FROM work_settings WHERE work_id = $1',
        [workId],
      );
      const row = result.rows[0];
      // 行缺失 ≠ 关闭所有开关：回落到与列定义一致的默认值（2026-11-09 修）。
      // 之前返回 null，调用方 `settings?.autoRevise ?? false` 会把列默认 true
      // 读成 false——新建作品从没进过设置页时，自动文风修订从未生效过。
      return row === undefined
        ? {
            workId,
            refCount: 3,
            imitationStrength: 'medium' as const,
            autonomyMode: 'auto_after_outline' as const,
            autoRevise: true,
            embeddingMode: 'remote' as const,
            fusionPlanId: null,
            researchEnabled: false,
            stylePreset: null,
            beatMode: 'direct' as const,
            experiments: {},
            styleBaseline: null,
            updatedAt: new Date(),
          }
        : toSettings(row);
    },

    async putWorkStyleBaseline(workId, baseline) {
      await pool.query(
        `INSERT INTO work_settings (work_id, style_baseline) VALUES ($1, $2::jsonb)
         ON CONFLICT (work_id) DO UPDATE
           SET style_baseline = EXCLUDED.style_baseline, updated_at = now()`,
        [workId, baseline === null ? null : JSON.stringify(baseline)],
      );
    },

    async saveQaRating(input) {
      const result = await pool.query<QaRatingRow>(
        `INSERT INTO qa_ratings
           (work_id, pair_id, left_ref, right_ref, winner, confidence, rater_id, duration_ms,
            left_label, right_label, left_score, right_score)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING *`,
        [
          input.workId,
          input.pairId,
          input.leftRef,
          input.rightRef,
          input.winner,
          input.confidence ?? 'medium',
          input.raterId ?? 'owner',
          input.durationMs ?? 0,
          input.leftLabel ?? null,
          input.rightLabel ?? null,
          input.leftScore ?? null,
          input.rightScore ?? null,
        ],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('qa_ratings', '盲评写入失败');
      return toQaRating(row);
    },

    async listQaRatings(workId, input) {
      const limit = Math.min(Math.max(input?.limit ?? 500, 1), 2000);
      const result = await pool.query<QaRatingRow>(
        'SELECT * FROM qa_ratings WHERE work_id = $1 ORDER BY created_at DESC, id LIMIT $2',
        [workId, limit],
      );
      return result.rows.map(toQaRating);
    },

    // ── D3 个人词表 ──────────────────────────────────────────────────
    async upsertPersonalLexiconProposals(workId, items) {
      // 证据只累加、状态不回退：回炼任务反复跑，已经 confirmed 的条目不能被拖回 proposed；
      // dismissed 的也保持 dismissed（作者说不要，就别再提）。
      let inserted = 0;
      let updated = 0;
      for (const item of items) {
        const phrase = item.phrase.trim();
        if (phrase === '') continue;
        const result = await pool.query<{ created: boolean }>(
          `INSERT INTO style_personal_lexicon
             (work_id, phrase, tier, deleted_count, kept_count, sample_json)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb)
           ON CONFLICT (work_id, phrase) DO UPDATE SET
             deleted_count = style_personal_lexicon.deleted_count + EXCLUDED.deleted_count,
             kept_count = style_personal_lexicon.kept_count + EXCLUDED.kept_count,
             sample_json = CASE
               WHEN jsonb_array_length(style_personal_lexicon.sample_json) < 3
                 THEN EXCLUDED.sample_json
               ELSE style_personal_lexicon.sample_json
             END,
             updated_at = now()
           RETURNING (xmax = 0) AS created`,
          [
            workId,
            phrase,
            item.tier,
            Math.max(0, Math.trunc(item.deletedCount)),
            Math.max(0, Math.trunc(item.keptCount)),
            JSON.stringify(item.samples ?? []),
          ],
        );
        if (result.rows[0]?.created === true) inserted += 1;
        else updated += 1;
      }
      return { inserted, updated };
    },

    async listPersonalLexicon(workId, input) {
      const status = input?.status;
      if (status !== undefined && (LEXICON_STATUSES as readonly string[]).includes(status)) {
        const result = await pool.query<PersonalLexiconRow>(
          'SELECT * FROM style_personal_lexicon WHERE work_id = $1 AND status = $2 ORDER BY deleted_count DESC, phrase',
          [workId, status],
        );
        return result.rows.map(toPersonalLexicon);
      }
      const result = await pool.query<PersonalLexiconRow>(
        'SELECT * FROM style_personal_lexicon WHERE work_id = $1 ORDER BY deleted_count DESC, phrase',
        [workId],
      );
      return result.rows.map(toPersonalLexicon);
    },

    async setPersonalLexiconStatus(workId, phrases, status) {
      const list = [...new Set(phrases.map((phrase) => phrase.trim()).filter((phrase) => phrase !== ''))];
      if (list.length === 0) return { updated: 0 };
      const result = await pool.query(
        `UPDATE style_personal_lexicon
            SET status = $3, updated_at = now()
          WHERE work_id = $1 AND phrase = ANY($2::text[])`,
        [workId, list, status],
      );
      return { updated: result.rowCount ?? 0 };
    },

    async getPipeline(workId) {
      const result = await pool.query<{ pipeline_json: unknown }>(
        'SELECT pipeline_json FROM work_settings WHERE work_id = $1',
        [workId],
      );
      return parseJsonColumn(result.rows[0]?.pipeline_json, {
        label: 'work_settings.pipeline_json',
        guard: isPlainObject,
        fallback: null,
      });
    },

    async putPipeline(workId, config) {
      await pool.query(
        `INSERT INTO work_settings (work_id, pipeline_json) VALUES ($1, $2::jsonb)
         ON CONFLICT (work_id) DO UPDATE SET pipeline_json = EXCLUDED.pipeline_json, updated_at = now()`,
        [workId, config === null ? null : JSON.stringify(config)],
      );
    },

    async updateWorkSettings(workId, patch: UpdateWorkSettingsPatch) {
      // fusion_plan_id 不能用 COALESCE：`null` 在这里是"清掉方案"的有效值，
      // 用 COALESCE 会把"清掉"和"没传"当成同一件事（其它几列也都不是可空列，才敢那么写）。
      const hasFusionPlan = Object.prototype.hasOwnProperty.call(patch, 'fusionPlanId');
      // style_preset 与 fusion_plan_id 同口径：传 null = 清掉预设，不传 = 不动。
      const hasStylePreset = Object.prototype.hasOwnProperty.call(patch, 'stylePreset');
      // experiments（S-12）同款守卫：传对象才覆盖，不传不动（键值白名单在 authoring 层校验）。
      const hasExperiments = Object.prototype.hasOwnProperty.call(patch, 'experiments');
      const result = await pool.query<SettingsRow>(
        `INSERT INTO work_settings
           (work_id, ref_count, imitation_strength, autonomy_mode, auto_revise, embedding_mode, fusion_plan_id, research_enabled, style_preset, experiments, beat_mode)
         VALUES ($1, COALESCE($2, 3), COALESCE($3, 'medium'), COALESCE($4, 'auto_after_outline'),
                 COALESCE($5, true), COALESCE($6, 'remote'), $8::uuid, COALESCE($9, false), CASE WHEN $10::boolean THEN $11::text ELSE NULL END,
                 COALESCE($13::jsonb, '{}'::jsonb), COALESCE($14, 'direct'))
         ON CONFLICT (work_id) DO UPDATE
           SET ref_count = COALESCE($2, work_settings.ref_count),
               imitation_strength = COALESCE($3, work_settings.imitation_strength),
               autonomy_mode = COALESCE($4, work_settings.autonomy_mode),
               auto_revise = COALESCE($5, work_settings.auto_revise),
               embedding_mode = COALESCE($6, work_settings.embedding_mode),
               fusion_plan_id = CASE WHEN $7::boolean THEN $8::uuid ELSE work_settings.fusion_plan_id END,
               research_enabled = COALESCE($9, work_settings.research_enabled),
               style_preset = CASE WHEN $10::boolean THEN $11::text ELSE work_settings.style_preset END,
               experiments = CASE WHEN $12::boolean THEN $13::jsonb ELSE work_settings.experiments END,
               beat_mode = COALESCE($14, work_settings.beat_mode),
               updated_at = now()
         RETURNING *`,
        [
          workId,
          patch.refCount ?? null,
          patch.imitationStrength ?? null,
          patch.autonomyMode ?? null,
          patch.autoRevise ?? null,
          patch.embeddingMode ?? null,
          hasFusionPlan,
          patch.fusionPlanId ?? null,
          patch.researchEnabled ?? null,
          hasStylePreset,
          patch.stylePreset ?? null,
          hasExperiments,
          hasExperiments ? JSON.stringify(patch.experiments ?? {}) : null,
          patch.beatMode ?? null,
        ],
      );
      return toSettings(result.rows[0] as SettingsRow);
    },

    async listRefs(workId) {
      const result = await pool.query<RefRow>(
        `SELECT r.id, r.title, r.format, r.file_path, r.size_bytes, r.word_count, r.chapter_count,
                r.status, r.error_code, r.created_at, wr.participate,
                (SELECT count(*)::int FROM ref_chapters rc
                  WHERE rc.ref_id = r.id AND rc.role <> 'content') AS excluded_chapters
           FROM work_refs wr
           JOIN refs r ON r.id = wr.ref_id
          WHERE wr.work_id = $1
          ORDER BY r.created_at, r.id`,
        [workId],
      );
      return result.rows.map(toRef);
    },

    async countRefs(workId) {
      const result = await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM work_refs WHERE work_id = $1',
        [workId],
      );
      return result.rows[0]?.n ?? 0;
    },

    async listLibraryRefs(workId, input = {}) {
      const limit = Math.min(Math.max(input.limit ?? 30, 1), 100);
      const offset = Math.max(input.offset ?? 0, 0);
      const q = input.q?.trim();
      // 标题里的 % 与 _ 是 ILIKE 通配符，必须转义，否则搜「50%」会命中整库
      const pattern = q === undefined || q === '' ? null : `%${q.replace(/[\\%_]/g, '\\$&')}%`;
      const countFilter = pattern === null ? '' : `WHERE r.title ILIKE $1 ESCAPE '\\'`;
      const listFilter = pattern === null ? '' : `WHERE r.title ILIKE $2 ESCAPE '\\'`;

      const countResult = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM refs r ${countFilter}`,
        pattern === null ? [] : [pattern],
      );
      const result = await pool.query<RefRow & { attached: boolean; work_count: number }>(
        `SELECT r.id, r.title, r.format, r.file_path, r.size_bytes, r.word_count, r.chapter_count,
                r.status, r.error_code, r.created_at,
                COALESCE(wr.participate, false) AS participate,
                (wr.ref_id IS NOT NULL) AS attached,
                (SELECT count(*)::int FROM work_refs w2 WHERE w2.ref_id = r.id) AS work_count,
                (SELECT count(*)::int FROM ref_chapters rc
                  WHERE rc.ref_id = r.id AND rc.role <> 'content') AS excluded_chapters
           FROM refs r
           LEFT JOIN work_refs wr ON wr.ref_id = r.id AND wr.work_id = $1
           ${listFilter}
          ORDER BY (wr.ref_id IS NOT NULL) DESC, r.created_at DESC, r.id DESC
          LIMIT ${String(limit)} OFFSET ${String(offset)}`,
        pattern === null ? [workId] : [workId, pattern],
      );
      return {
        items: result.rows.map(toLibraryRef),
        total: countResult.rows[0]?.n ?? 0,
      };
    },

    async listPoolRefs(input = {}) {
      const limit = Math.min(Math.max(input.limit ?? 30, 1), 100);
      const offset = Math.max(input.offset ?? 0, 0);
      const q = input.q?.trim();
      // 与 listLibraryRefs 同一条转义规矩：标题里的 % 与 _ 是 ILIKE 通配符
      const pattern = q === undefined || q === '' ? null : `%${q.replace(/[\\%_]/g, '\\$&')}%`;
      const filter = pattern === null ? '' : `WHERE r.title ILIKE $1 ESCAPE '\\'`;

      const countResult = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM refs r ${filter}`,
        pattern === null ? [] : [pattern],
      );
      const result = await pool.query<RefRow & { work_count: number; vector_chunks: number }>(
        `SELECT r.id, r.title, r.format, r.file_path, r.size_bytes, r.word_count, r.chapter_count,
                r.status, r.error_code, r.created_at,
                (SELECT count(*)::int FROM work_refs w2 WHERE w2.ref_id = r.id) AS work_count,
                (SELECT count(*)::int FROM chunk_vec cv
                  WHERE cv.scope = 'ref' AND cv.scope_id = r.id) AS vector_chunks,
                (SELECT count(*)::int FROM ref_chapters rc
                  WHERE rc.ref_id = r.id AND rc.role <> 'content') AS excluded_chapters
           FROM refs r
           ${filter}
          ORDER BY r.created_at DESC, r.id DESC
          LIMIT ${String(limit)} OFFSET ${String(offset)}`,
        pattern === null ? [] : [pattern],
      );
      // 挂载关系单独一次查询取回，避免每本一个子查询（一页最多 100 本）
      const ids = result.rows.map((row) => row.id);
      const mountResult = ids.length === 0
        ? { rows: [] as { ref_id: string; work_ids: string[] }[] }
        : await pool.query<{ ref_id: string; work_ids: string[] }>(
            `SELECT ref_id, array_agg(work_id::text)::text[] AS work_ids
               FROM work_refs
              WHERE ref_id = ANY($1::uuid[])
              GROUP BY ref_id`,
            [ids],
          );
      const mounts = new Map(mountResult.rows.map((row) => [row.ref_id, row.work_ids]));
      return {
        items: result.rows.map((row) => ({
          ...toRef(row),
          workCount: Number(row.work_count),
          vectorChunks: Number(row.vector_chunks),
          workIds: mounts.get(row.id) ?? [],
        })),
        total: countResult.rows[0]?.n ?? 0,
      };
    },

    async listRefFiles() {
      const result = await pool.query<{
        id: string;
        title: string;
        format: string;
        file_path: string;
        file_hash: string;
        size_bytes: number;
      }>(
        `SELECT id, title, format, file_path, file_hash, size_bytes
           FROM refs
          ORDER BY created_at, id`,
      );
      return result.rows.map((row) => ({
        id: row.id,
        title: row.title,
        format: row.format,
        filePath: row.file_path,
        fileHash: row.file_hash,
        sizeBytes: Number(row.size_bytes),
      }));
    },

    async setRefFilePath(id, filePath) {
      const result = await pool.query<{ id: string }>(
        `UPDATE refs SET file_path = $2, updated_at = now() WHERE id = $1 RETURNING id`,
        [id, filePath],
      );
      return result.rows[0] !== undefined;
    },

    async setRefParticipate(workId, refId, participate) {
      const result = await pool.query<{ ref_id: string }>(
        `UPDATE work_refs SET participate = $3
          WHERE work_id = $1 AND ref_id = $2
          RETURNING ref_id`,
        [workId, refId, participate],
      );
      return result.rows[0] !== undefined;
    },

    async listParticipatingRefIds(workId) {
      // ref_count 是硬上限：勾选超过上限时按导入顺序取前 N 本，
      // 而不是悄悄关掉某本书的开关（用户自己的选择不能被程序改掉）。
      const capResult = await pool.query<{ ref_count: number }>(
        'SELECT ref_count FROM work_settings WHERE work_id = $1',
        [workId],
      );
      const cap = capResult.rows[0]?.ref_count ?? MAX_PARTICIPATING_REFS;
      const result = await pool.query<{ id: string }>(
        `SELECT r.id
           FROM work_refs wr
           JOIN refs r ON r.id = wr.ref_id
          WHERE wr.work_id = $1 AND wr.participate AND r.status = 'ready'
          ORDER BY r.created_at, r.id
          LIMIT ${String(Math.max(1, cap))}`,
        [workId],
      );
      return result.rows.map((row) => row.id);
    },

    async getRef(id) {
      // participate 属于「作品×书」：这里不带上，调用方要用时走 listRefs/setRefParticipate
      const result = await pool.query<RefRow>(
        `SELECT r.id, r.title, r.format, r.file_path, r.size_bytes, r.word_count, r.chapter_count,
                r.status, r.error_code, r.created_at, false AS participate,
                0 AS excluded_chapters
           FROM refs r WHERE r.id = $1`,
        [id],
      );
      const row = result.rows[0];
      return row === undefined ? null : toRef(row);
    },

    async setRefParsing(id) {
      await pool.query(
        `UPDATE refs SET status = 'parsing', error_code = NULL, updated_at = now() WHERE id = $1`,
        [id],
      );
    },

    async listRefChapters(refId, input = {}) {
      const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
      const cursor = decodeCursor(input.cursor);
      const after = cursor === null ? -1 : Number(cursor[0]);
      const result = await pool.query<{
        id: string;
        idx: number;
        title: string | null;
        word_count: number;
        role: 'content' | 'notice' | 'front_matter';
      }>(
        `SELECT id, idx, title, word_count, role FROM ref_chapters
          WHERE ref_id = $1 AND idx > $2
          ORDER BY idx LIMIT $3`,
        [refId, Number.isFinite(after) ? after : -1, limit],
      );
      const last = result.rows[result.rows.length - 1];
      return {
        items: result.rows.map(
          (row): RefChapterRecord => ({
            id: row.id,
            idx: row.idx,
            title: row.title,
            wordCount: row.word_count,
            role: row.role,
          }),
        ),
        nextCursor:
          result.rows.length === limit && last !== undefined
            ? encodeCursor([last.idx])
            : null,
      };
    },

    async listRefChapterSpans(refId) {
      const result = await pool.query<{
        idx: number;
        title: string | null;
        char_start: number;
        char_end: number;
        word_count: number;
      }>(
        `SELECT idx, title, char_start, char_end, word_count FROM ref_chapters
          WHERE ref_id = $1 AND role = 'content'
          ORDER BY idx`,
        [refId],
      );
      return result.rows.map(
        (row): RefChapterSpanRecord => ({
          idx: row.idx,
          title: row.title,
          charStart: row.char_start,
          charEnd: row.char_end,
          wordCount: row.word_count,
        }),
      );
    },

    async listRefStyleChunks(refIds, input = {}) {
      if (refIds.length === 0) return [];
      const perRef = Math.min(Math.max(input.perRef ?? 3, 1), 10);
      const minChars = Math.max(input.minChars ?? 120, 0);
      // `width_bucket` 把每本书的块按顺序切成 perRef 个桶，每桶只取第一块：
      // 一次查询拿到「开头/中间/结尾」的位置样本，不用先 count 再算 OFFSET。
      const result = await pool.query<{ chunk_id: string; ref_id: string; body: string }>(
        `WITH scoped AS (
           SELECT c.id AS chunk_id, c.ref_id, c.body,
                  row_number() OVER (PARTITION BY c.ref_id ORDER BY c.idx) AS rn,
                  count(*) OVER (PARTITION BY c.ref_id) AS total
             FROM ref_chunks c
             JOIN ref_chapters rc ON rc.id = c.ref_chapter_id
            WHERE c.ref_id = ANY($1::uuid[])
              AND rc.role = 'content'
              AND c.char_len >= $3
         ), bucketed AS (
           SELECT chunk_id, ref_id, body, rn,
                  width_bucket(rn, 1, total + 1, $2) AS bucket
             FROM scoped
         ), picked AS (
           SELECT DISTINCT ON (ref_id, bucket) chunk_id, ref_id, body, rn, bucket
             FROM bucketed
            ORDER BY ref_id, bucket, rn
         )
         SELECT chunk_id, ref_id, body FROM picked ORDER BY ref_id, bucket`,
        [refIds, perRef, minChars],
      );
      return result.rows.map(
        (row): RefStyleChunkRecord => ({
          refId: row.ref_id,
          chunkId: row.chunk_id,
          body: row.body,
        }),
      );
    },

    async deleteRef(id) {
      return inTransaction(pool, async (client) => {
        // chunk_vec 是多态主键（无外键），必须先按 scope 与 chunk_id 两个方向清，
        // 否则删书后向量会变成孤儿，检索仍能命中已删除的内容。
        await client.query(
          `DELETE FROM chunk_vec
            WHERE (scope = 'ref' AND scope_id = $1)
               OR chunk_id IN (SELECT id FROM ref_chunks WHERE ref_id = $1)`,
          [id],
        );
        const result = await client.query<{ file_path: string }>(
          'DELETE FROM refs WHERE id = $1 RETURNING file_path',
          [id],
        );
        return result.rows[0]?.file_path ?? null;
      });
    },

    // ── 参考书书籍画像（0052_ref_profiles.sql）───────────────────────────
    // 与 chunk_vec 同一条纪律：pgvector 参数是文本形式，必须显式 ::halfvec(2560)。
    // 本表第一版不建 HNSW（128 本实测精确扫描 1.5ms），因此不走 withVectorSession。

    async getRefProfileSource(refId) {
      const refResult = await pool.query<{ id: string; title: string }>(
        'SELECT id, title FROM refs WHERE id = $1',
        [refId],
      );
      const ref = refResult.rows[0];
      if (ref === undefined) return null;
      // 章节标题：width_bucket 把章按顺序切成 N 个桶，每桶取第一章的标题——
      // 与 listRefStyleChunks 同一招，「开头/中间/结尾」都有代表，不只取前几章。
      const titlesResult = await pool.query<{ title: string }>(
        `WITH scoped AS (
           SELECT title, row_number() OVER (ORDER BY idx) AS rn, count(*) OVER () AS total
             FROM ref_chapters
            WHERE ref_id = $1 AND role = 'content' AND COALESCE(title, '') <> ''
         ), bucketed AS (
           SELECT title, rn, width_bucket(rn, 1, total + 1, $2) AS bucket FROM scoped
         ), picked AS (
           SELECT DISTINCT ON (bucket) title, bucket FROM bucketed ORDER BY bucket, rn
         )
         SELECT title FROM picked ORDER BY bucket`,
        [refId, REF_PROFILE_TITLE_SLOTS],
      );
      // 正文节选：同上，但取块正文；碎块（<120 字）不进画像——
      // 它们多是标题行或残段，嵌进去只会稀释题材信号。
      const excerptResult = await pool.query<{ body: string }>(
        `WITH scoped AS (
           SELECT c.body, row_number() OVER (ORDER BY c.idx) AS rn, count(*) OVER () AS total
             FROM ref_chunks c
             JOIN ref_chapters rc ON rc.id = c.ref_chapter_id
            WHERE c.ref_id = $1 AND rc.role = 'content' AND c.char_len >= $2
         ), bucketed AS (
           SELECT body, rn, width_bucket(rn, 1, total + 1, $3) AS bucket FROM scoped
         ), picked AS (
           SELECT DISTINCT ON (bucket) body, bucket FROM bucketed ORDER BY bucket, rn
         )
         SELECT body FROM picked ORDER BY bucket`,
        [refId, REF_PROFILE_MIN_CHUNK_CHARS, REF_PROFILE_EXCERPT_SLOTS],
      );
      return {
        refId: ref.id,
        title: ref.title,
        chapterTitles: titlesResult.rows.map((row) => row.title),
        excerpts: excerptResult.rows.map((row) => row.body),
      } satisfies RefProfileSourceRecord;
    },

    async getRefProfile(refId) {
      const result = await pool.query<{
        ref_id: string;
        profile_text: string;
        dim: number;
        model_id: string | null;
        source_hash: string;
        embedded_at: Date;
        updated_at: Date;
      }>(
        `SELECT ref_id, profile_text, dim, model_id, source_hash, embedded_at, updated_at
           FROM ref_profiles WHERE ref_id = $1`,
        [refId],
      );
      const row = result.rows[0];
      if (row === undefined) return null;
      return {
        refId: row.ref_id,
        profileText: row.profile_text,
        dim: Number(row.dim),
        modelId: row.model_id,
        sourceHash: row.source_hash,
        embeddedAt: row.embedded_at,
        updatedAt: row.updated_at,
      } satisfies RefProfileRecord;
    },

    async upsertRefProfile(refId, input) {
      if (input.embedding.length !== input.dim) {
        throw new StateConflictError(
          'ref_profiles',
          `画像向量维度 ${String(input.embedding.length)} ≠ 声明 ${String(input.dim)}（ref ${refId}）`,
        );
      }
      await pool.query(
        `INSERT INTO ref_profiles (ref_id, profile_text, embedding, dim, model_id, source_hash)
         VALUES ($1::uuid, $2, $3::halfvec(2560), $4, $5::uuid, $6)
         ON CONFLICT (ref_id) DO UPDATE SET
           profile_text = EXCLUDED.profile_text,
           embedding = EXCLUDED.embedding,
           dim = EXCLUDED.dim,
           model_id = EXCLUDED.model_id,
           source_hash = EXCLUDED.source_hash,
           embedded_at = now(),
           updated_at = now()`,
        [refId, input.profileText, toPgVectorLiteral(input.embedding), input.dim, input.modelId, input.sourceHash],
      );
    },

    async listRefsNeedingProfile(modelId, limit) {
      const result = await pool.query<{ id: string; title: string }>(
        `SELECT r.id, r.title
           FROM refs r
           LEFT JOIN ref_profiles rp ON rp.ref_id = r.id AND rp.model_id IS NOT DISTINCT FROM $1::uuid
          WHERE r.status = 'ready' AND rp.ref_id IS NULL
          ORDER BY r.created_at, r.id
          LIMIT ${String(Math.max(1, limit))}`,
        [modelId],
      );
      return result.rows;
    },

    async searchRefProfiles(input) {
      if (input.embedding.length !== 2560) {
        throw new StateConflictError(
          'ref_profiles',
          `查询向量维度 ${String(input.embedding.length)} ≠ 列类型 halfvec(2560)`,
        );
      }
      const result = await pool.query<{
        id: string;
        title: string;
        format: string;
        word_count: number;
        chapter_count: number;
        work_count: number;
        score: number | string;
      }>(
        `SELECT r.id, r.title, r.format, r.word_count, r.chapter_count,
                (SELECT count(*)::int FROM work_refs w2 WHERE w2.ref_id = r.id) AS work_count,
                1 - (rp.embedding <=> $1::halfvec(2560)) AS score
           FROM ref_profiles rp
           JOIN refs r ON r.id = rp.ref_id
          WHERE r.status = 'ready'
            AND rp.model_id IS NOT DISTINCT FROM $2::uuid
            AND NOT EXISTS (
              SELECT 1 FROM work_refs wr
               WHERE wr.ref_id = r.id AND wr.work_id = $3::uuid
            )
            AND NOT (r.id = ANY($4::uuid[]))
          ORDER BY rp.embedding <=> $1::halfvec(2560), r.created_at, r.id
          LIMIT ${String(Math.max(1, input.limit))}`,
        [toPgVectorLiteral(input.embedding), input.modelId, input.excludeWorkId, input.excludeRefIds],
      );
      return result.rows.map(
        (row): RefProfileHitRecord => ({
          refId: row.id,
          title: row.title,
          format: row.format,
          wordCount: row.word_count,
          chapterCount: row.chapter_count,
          workCount: Number(row.work_count),
          score: Number(row.score),
        }),
      );
    },

    async getRefProfileCounts(modelId) {
      const result = await pool.query<{
        total_refs: number;
        ready_refs: number;
        profiled_refs: number;
        missing_refs: number;
        parsing_refs: number;
      }>(
        `SELECT count(*)::int AS total_refs,
                count(*) FILTER (WHERE r.status = 'ready')::int AS ready_refs,
                count(*) FILTER (WHERE r.status = 'ready' AND rp.ref_id IS NOT NULL)::int AS profiled_refs,
                count(*) FILTER (WHERE r.status = 'ready' AND rp.ref_id IS NULL)::int AS missing_refs,
                count(*) FILTER (WHERE r.status IN ('pending', 'parsing'))::int AS parsing_refs
           FROM refs r
           LEFT JOIN ref_profiles rp ON rp.ref_id = r.id AND rp.model_id IS NOT DISTINCT FROM $1::uuid`,
        [modelId],
      );
      const row = result.rows[0];
      return {
        totalRefs: row?.total_refs ?? 0,
        readyRefs: row?.ready_refs ?? 0,
        profiledRefs: row?.profiled_refs ?? 0,
        missingRefs: row?.missing_refs ?? 0,
        parsingRefs: row?.parsing_refs ?? 0,
      } satisfies RefProfileCountsRecord;
    },

    async getLatestArchive(workId, refId) {
      // 按书分档后 `version` 只在同本内可比，跨本的「最新」必须按时间取
      const result =
        refId === undefined
          ? await pool.query<{ id: string }>(
              `SELECT id FROM archives
                WHERE work_id = $1
                ORDER BY created_at DESC, id DESC
                LIMIT 1`,
              [workId],
            )
          : await pool.query<{ id: string }>(
              `SELECT id FROM archives
                WHERE work_id = $1 AND ref_id IS NOT DISTINCT FROM $2::uuid
                ORDER BY version DESC
                LIMIT 1`,
              [workId, refId],
            );
      const id = result.rows[0]?.id;
      return id === undefined ? null : readArchive(pool, id);
    },

    async getLatestOwnArchive(workId) {
      const result = await pool.query<{ id: string }>(
        `SELECT id FROM archives
          WHERE work_id = $1 AND ref_id IS NULL AND source_kind = 'own_manuscript'
          ORDER BY version DESC
          LIMIT 1`,
        [workId],
      );
      const id = result.rows[0]?.id;
      return id === undefined ? null : readArchive(pool, id);
    },

    async listLatestArchives(workId) {
      const none = `'00000000-0000-0000-0000-000000000000'::uuid`;
      const result = await pool.query<{ id: string }>(
        `SELECT DISTINCT ON (COALESCE(ref_id, ${none})) id
           FROM archives
          WHERE work_id = $1
          ORDER BY COALESCE(ref_id, ${none}), version DESC`,
        [workId],
      );
      const out: ArchiveRecord[] = [];
      for (const row of result.rows) {
        const archive = await readArchive(pool, row.id);
        if (archive !== null) out.push(archive);
      }
      return out.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    },

    async getArchive(id) {
      return readArchive(pool, id);
    },

    async setArchiveStatus(archiveId, status) {
      const result = await pool.query<{ id: string }>(
        `UPDATE archives SET status = $2, updated_at = now() WHERE id = $1 RETURNING id`,
        [archiveId, status],
      );
      return result.rows[0] === undefined ? null : readArchive(pool, archiveId);
    },

    async getWorkStateFacts(workId) {
      const result = await pool.query<{
        archive_confirmed: boolean;
        l2_confirmed: boolean;
        active_task_count: number;
      }>(
        `SELECT EXISTS (
                 SELECT 1 FROM archives a WHERE a.work_id = $1 AND a.status = 'confirmed'
               ) AS archive_confirmed,
               EXISTS (
                 SELECT 1 FROM outlines o
                  WHERE o.work_id = $1 AND o.level = 'L2' AND o.status = 'confirmed'
               ) AS l2_confirmed,
               (SELECT count(*)::int FROM tasks t
                 WHERE t.work_id = $1 AND t.status IN ('queued', 'running', 'paused')) AS active_task_count`,
        [workId],
      );
      const row = result.rows[0] as {
        archive_confirmed: boolean;
        l2_confirmed: boolean;
        active_task_count: number;
      };
      return {
        archiveConfirmed: row.archive_confirmed,
        l2Confirmed: row.l2_confirmed,
        activeTaskCount: row.active_task_count,
      };
    },

    async createArchive(workId, input: ArchiveInput) {
      return inTransaction(pool, async (client) => {
        const refId = input.refId ?? null;
        const version = await nextArchiveVersion(client, workId, refId);
        const inserted = await client.query<{ id: string }>(
          `INSERT INTO archives (work_id, ref_id, version, source_kind, status, plot_summary)
           VALUES ($1, $2, $3, $4, 'draft', $5) RETURNING id`,
          [workId, refId, version, input.sourceKind ?? 'reference', input.plotSummary ?? null],
        );
        const id = inserted.rows[0]?.id;
        if (id === undefined) throw new StateConflictError('archives', '档案插入未返回 id');
        await insertArchiveChildren(client, id, input);
        const archive = await readArchive(client, id);
        if (archive === null) throw new StateConflictError('archives', `档案 ${id} 读取失败`);
        return archive;
      });
    },

    async saveArchiveVersion(archiveId, expectedRowVersion, input) {
      return inTransaction(pool, async (client) => {
        const baseResult = await client.query<ArchiveRow>(
          'SELECT * FROM archives WHERE id = $1 FOR UPDATE',
          [archiveId],
        );
        const base = baseResult.rows[0];
        if (base === undefined) throw new StateConflictError('archives', `档案 ${archiveId} 不存在`);
        if (base.row_version !== expectedRowVersion) {
          throw new RowVersionConflictError('archives', archiveId, expectedRowVersion);
        }
        const version = await nextArchiveVersion(client, base.work_id, base.ref_id ?? null);
        const inserted = await client.query<{ id: string }>(
          `INSERT INTO archives (work_id, ref_id, version, source_kind, status, plot_summary)
           VALUES ($1, $2, $3, $4, 'draft', $5) RETURNING id`,
          [
            base.work_id,
            base.ref_id ?? null,
            version,
            input.sourceKind ?? base.source_kind,
            input.plotSummary === undefined ? base.plot_summary : input.plotSummary,
          ],
        );
        const newId = inserted.rows[0]?.id;
        if (newId === undefined) throw new StateConflictError('archives', '档案版本插入未返回 id');
        await copyArchiveChildren(client, archiveId, newId);
        // 覆盖式更新：显式给出的子表整体替换（人工编辑页提交的是完整四类）
        if (input.characters !== undefined) {
          await client.query('DELETE FROM archive_characters WHERE archive_id = $1', [newId]);
        }
        if (input.relations !== undefined) {
          await client.query('DELETE FROM archive_relations WHERE archive_id = $1', [newId]);
        }
        if (input.world !== undefined) {
          await client.query('DELETE FROM archive_world WHERE archive_id = $1', [newId]);
        }
        if (input.style !== undefined) {
          await client.query('DELETE FROM archive_style WHERE archive_id = $1', [newId]);
        }
        await insertArchiveChildren(client, newId, input);
        const archive = await readArchive(client, newId);
        if (archive === null) throw new StateConflictError('archives', `档案版本 ${newId} 读取失败`);
        return archive;
      });
    },

    async createExtractionRun(input: CreateExtractionRunInput) {
      const result = await pool.query<ExtractionRunRow>(
        `INSERT INTO archive_extraction_runs (work_id, task_id, source, total_chapters)
         VALUES ($1, $2, $3, $4) RETURNING *`,
        [input.workId, input.taskId ?? null, input.source ?? null, input.totalChapters],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('archive_extraction_runs', '抽取运行插入失败');
      return toExtractionRun(row);
    },

    async recordExtractionStep(input: RecordExtractionStepInput) {
      // 注意：ref_id 可为 NULL（参考书删除后收据仍在），而 PG 的 UNIQUE 不约束 NULL，
      // 因此不能用 ON CONFLICT —— 先 UPDATE，未命中再 INSERT。
      const updated = await pool.query(
        `UPDATE archive_extraction_steps
            SET status = $4, attempt = $5, items_json = $6::jsonb,
                tokens_in = $7, tokens_out = $8, duration_ms = $9, error_code = $10,
                content_hash = $11, version_id = $12,
                updated_at = now()
          WHERE run_id = $1
            AND ref_id IS NOT DISTINCT FROM $2
            AND chapter_no = $3`,
        [
          input.runId,
          input.refId,
          input.chapterNo,
          input.status,
          input.attempt,
          input.items === undefined || input.items === null ? null : JSON.stringify(input.items),
          input.tokensIn ?? 0,
          input.tokensOut ?? 0,
          input.durationMs ?? null,
          input.errorCode ?? null,
          input.contentHash ?? null,
          input.versionId ?? null,
        ],
      );
      if ((updated.rowCount ?? 0) > 0) return;
      await pool.query(
        `INSERT INTO archive_extraction_steps
           (run_id, ref_id, chapter_no, status, attempt, items_json, tokens_in, tokens_out, duration_ms, error_code, content_hash, version_id)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12)`,
        [
          input.runId,
          input.refId,
          input.chapterNo,
          input.status,
          input.attempt,
          input.items === undefined || input.items === null ? null : JSON.stringify(input.items),
          input.tokensIn ?? 0,
          input.tokensOut ?? 0,
          input.durationMs ?? null,
          input.errorCode ?? null,
          input.contentHash ?? null,
          input.versionId ?? null,
        ],
      );
    },

    async finishExtractionRun(id, input) {
      const result = await pool.query<ExtractionRunRow>(
        `UPDATE archive_extraction_runs
            SET status = $2, done_chapters = $3, skipped_chapters = $4,
                error_code = $5, finished_at = now()
          WHERE id = $1
          RETURNING *`,
        [id, input.status, input.doneChapters, input.skippedChapters, input.errorCode ?? null],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('archive_extraction_runs', `抽取运行 ${id} 不存在`);
      return toExtractionRun(row);
    },

    async getExtractionRun(id) {
      const run = await pool.query<ExtractionRunRow>(
        'SELECT * FROM archive_extraction_runs WHERE id = $1',
        [id],
      );
      const row = run.rows[0];
      if (row === undefined) return null;
      const steps = await pool.query<ExtractionStepRow>(
        `SELECT * FROM archive_extraction_steps
          WHERE run_id = $1
          ORDER BY chapter_no, ref_id`,
        [id],
      );
      return { run: toExtractionRun(row), steps: steps.rows.map(toExtractionStep) };
    },

    async getLatestExtractionRun(workId) {
      const result = await pool.query<ExtractionRunRow>(
        `SELECT * FROM archive_extraction_runs
          WHERE work_id = $1
          ORDER BY created_at DESC
          LIMIT 1`,
        [workId],
      );
      const row = result.rows[0];
      return row === undefined ? null : toExtractionRun(row);
    },

    async resumeExtractionRun(id, input) {
      const result = await pool.query<ExtractionRunRow>(
        `UPDATE archive_extraction_runs
            SET status = 'running', finished_at = NULL,
                total_chapters = $2, task_id = $3
          WHERE id = $1
          RETURNING *`,
        [id, input.totalChapters, input.taskId],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('archive_extraction_runs', `抽取运行 ${id} 不存在`);
      return toExtractionRun(row);
    },

    async createEntityProposals(input: CreateEntityProposalsInput) {
      const rows: EntityProposalRecord[] = [];
      const items = [
        ...input.characters.map((item) => ({ kind: 'character' as const, ...item })),
        ...input.world.map((item) => ({ kind: 'world' as const, ...item })),
      ];
      for (const item of items) {
        const result = await pool.query<EntityProposalRow>(
          `INSERT INTO entity_proposals (work_id, run_id, ref_id, kind, name, payload_json)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb)
           ON CONFLICT (work_id, ref_id, kind, name) DO UPDATE SET
             payload_json = entity_proposals.payload_json || EXCLUDED.payload_json,
             run_id = EXCLUDED.run_id
           WHERE entity_proposals.status = 'pending'
           RETURNING *`,
          [
            input.workId,
            input.runId ?? null,
            input.refId ?? null,
            item.kind,
            item.name,
            JSON.stringify(item.payload),
          ],
        );
        const row = result.rows[0];
        if (row !== undefined) rows.push(toEntityProposal(row));
      }
      return rows;
    },

    async listEntityProposals(workId, status = 'pending') {
      const result = await pool.query<EntityProposalRow>(
        `SELECT * FROM entity_proposals
          WHERE work_id = $1 AND status = $2
          ORDER BY created_at, id`,
        [workId, status],
      );
      return result.rows.map(toEntityProposal);
    },

    async decideEntityProposal(id, decision, patch = {}) {
      return inTransaction(pool, async (client) => {
        const found = await client.query<EntityProposalRow>(
          'SELECT * FROM entity_proposals WHERE id = $1 FOR UPDATE',
          [id],
        );
        const row = found.rows[0];
        if (row === undefined) throw new StateConflictError('entity_proposals', `提案 ${id} 不存在`);
        if (row.status !== 'pending') {
          throw new StateConflictError('entity_proposals', `提案 ${id} 已处理（${row.status}）`);
        }
        if (decision === 'reject') {
          const updated = await client.query<EntityProposalRow>(
            `UPDATE entity_proposals SET status = 'rejected', decided_at = now()
              WHERE id = $1 RETURNING *`,
            [id],
          );
          return { proposal: toEntityProposal(updated.rows[0] as EntityProposalRow), bible: null };
        }

        const latest = await client.query<BibleRow>(
          'SELECT * FROM story_bible WHERE work_id = $1 ORDER BY version DESC LIMIT 1',
          [row.work_id],
        );
        const old = latest.rows[0];
        let bibleId: string;
        if (old === undefined) {
          const created = await client.query<BibleRow>(
            `INSERT INTO story_bible (work_id, version) VALUES ($1, 1) RETURNING *`,
            [row.work_id],
          );
          bibleId = (created.rows[0] as BibleRow).id;
        } else {
          const created = await client.query<BibleRow>(
            `INSERT INTO story_bible (work_id, version) VALUES ($1, $2) RETURNING *`,
            [row.work_id, old.version + 1],
          );
          bibleId = (created.rows[0] as BibleRow).id;
          await cloneBibleChildren(client, old.id, bibleId);
        }

        const payloadResult = await applyEntityProposalToBible(client, bibleId, row, patch);
        const updated = await client.query<EntityProposalRow>(
          `UPDATE entity_proposals
              SET status = 'approved', resolved_entity_id = $2, decided_at = now(), payload_json = $3::jsonb
            WHERE id = $1
            RETURNING *`,
          [id, payloadResult.entityId ?? null, JSON.stringify(payloadResult.payload)],
        );
        const bible = await readBible(client, bibleId);
        return { proposal: toEntityProposal(updated.rows[0] as EntityProposalRow), bible };
      });
    },

    /**
     * 批量裁决：批准 N 条只产出**一个**新圣经版本。
     *
     * 单条路径每次批准都克隆一版（`cloneBibleChildren` 四张子表全抄），
     * 面对 168 条待确认就是 168 份全量克隆——版本历史被审批动作灌满，
     * 作者想回退到「审批前」要翻上百版，库也白长。批量把 N 条写进同一版，
     * 历史里「一次审批 = 一版」才是人能读的粒度。
     */
    async decideEntityProposals(ids, decision) {
      const uniqueIds = [...new Set(ids)];
      if (uniqueIds.length === 0) {
        throw new StateConflictError('entity_proposals', '没有点名的提案');
      }
      return inTransaction(pool, async (client) => {
        const found = await client.query<EntityProposalRow>(
          `SELECT * FROM entity_proposals
            WHERE id = ANY($1::uuid[])
            ORDER BY created_at
            FOR UPDATE`,
          [uniqueIds],
        );
        const missing = uniqueIds.length - found.rows.length;
        if (missing > 0) {
          throw new StateConflictError('entity_proposals', `${String(missing)} 条提案已不存在（书或运行被删过）`);
        }
        const pending = found.rows.filter((row) => row.status === 'pending');
        const skipped = found.rows.length - pending.length;
        if (pending.length === 0) {
          return { approved: 0, rejected: 0, skipped, bible: null };
        }
        const workId = (pending[0] as EntityProposalRow).work_id;
        if (pending.some((row) => row.work_id !== workId)) {
          throw new StateConflictError('entity_proposals', '一次批量裁决只能处理同一作品的提案');
        }

        if (decision === 'reject') {
          await client.query(
            `UPDATE entity_proposals SET status = 'rejected', decided_at = now()
              WHERE id = ANY($1::uuid[])`,
            [pending.map((row) => row.id)],
          );
          return { approved: 0, rejected: pending.length, skipped, bible: null };
        }

        const latest = await client.query<BibleRow>(
          'SELECT * FROM story_bible WHERE work_id = $1 ORDER BY version DESC LIMIT 1',
          [workId],
        );
        const old = latest.rows[0];
        const bibleId =
          old === undefined
            ? await insertNextBible(client, workId, 1)
            : await (async () => {
                const id = await insertNextBible(client, workId, old.version + 1);
                await cloneBibleChildren(client, old.id, id);
                return id;
              })();

        for (const row of pending) {
          const { entityId, payload } = await applyEntityProposalToBible(client, bibleId, row, {});
          await client.query(
            `UPDATE entity_proposals
                SET status = 'approved', resolved_entity_id = $2, decided_at = now(), payload_json = $3::jsonb
              WHERE id = $1`,
            [row.id, entityId ?? null, JSON.stringify(payload)],
          );
        }
        const bible = await readBible(client, bibleId);
        return { approved: pending.length, rejected: 0, skipped, bible };
      });
    },

    async getLatestBible(workId) {
      const result = await pool.query<{ id: string }>(
        'SELECT id FROM story_bible WHERE work_id = $1 ORDER BY version DESC LIMIT 1',
        [workId],
      );
      const id = result.rows[0]?.id;
      return id === undefined ? null : readBible(pool, id);
    },

    async putCharacterVoices(workId, voices) {
      if (voices.length === 0) return { updated: 0 };
      // 只认「当前最新圣经」里的人物：拿旧版本的 id 来写，会把声音卡写进一个
      // 作者已经看不到的版本，看起来成功、实际永远不生效。
      const latest = await pool.query<{ id: string }>(
        'SELECT id FROM story_bible WHERE work_id = $1 ORDER BY version DESC LIMIT 1',
        [workId],
      );
      const bibleId = latest.rows[0]?.id;
      if (bibleId === undefined) return { updated: 0 };
      let updated = 0;
      for (const entry of voices) {
        const result = await pool.query(
          'UPDATE bible_characters SET voice_json = $3, updated_at = now() WHERE id = $1 AND bible_id = $2',
          [entry.characterId, bibleId, entry.voice === null ? null : JSON.stringify(entry.voice)],
        );
        updated += result.rowCount ?? 0;
      }
      return { updated };
    },

    async updateBibleEntity(workId, entity, entityId, patch) {
      return inTransaction(pool, async (client) => {
        const oldBible = await latestBibleRow(client, workId);
        const table = BIBLE_ENTITY_TABLE[entity];
        const source = await client.query<{ id: string }>(
          `SELECT id FROM ${table} WHERE id = $1 AND bible_id = $2`,
          [entityId, oldBible.id],
        );
        if (source.rows[0] === undefined) {
          // S-07：每次写都会复制整本圣经，旧 id 立刻失效。错误信息要直接告诉调用方怎么办。
          throw new StateConflictError('story_bible', `${entity}(${entityId}) 不在最新圣经版本中：设定圣经每次编辑都会复制出新版本，旧 id 已失效。请用上一次响应里的 idMap 换新 id，或重新 GET /works/:id/bible`);
        }
        const pairs = biblePatchPairs(entity, patch);
        if (pairs.columns.length === 0) {
          throw new StateConflictError('story_bible', `没有可更新的字段：${Object.keys(patch).join(',')}`);
        }
        const newId = await insertNextBible(client, workId, oldBible.version + 1);
        // 复制四张子表到新版本：被修改的那行**单独复制**，用单行 INSERT ... RETURNING
        // 可靠地拿到它的新 id。
        //
        // 旧实现在这里是用 `label`（characters/world 用 `name`）定位的，一旦同一作品里
        // 出现两个同名条目——比如两条都叫「父亲的怀表」的伏笔——更新就会打到先 RETURNING
        // 出来的那一行，静默改错数据。多行 INSERT...SELECT 的 RETURNING 顺序在 PG 中
        // 未定义，同样不能用来做新旧行配对，所以必须靠单行 INSERT 拿 id。
        let newEntityId: string | undefined;
        for (const copyEntity of BIBLE_ENTITY_ORDER) {
          const copyTable = BIBLE_ENTITY_TABLE[copyEntity];
          const columnList = BIBLE_ENTITY_COPY_COLUMNS[copyEntity].join(', ');
          if (copyEntity === entity) {
            // 其余行照常复制；created_at 一并带上，保住列表的稳定顺序。
            await client.query(
              `INSERT INTO ${copyTable} (bible_id, created_at, ${columnList})
               SELECT $2, created_at, ${columnList}
                 FROM ${copyTable} WHERE bible_id = $1 AND id <> $3`,
              [oldBible.id, newId, entityId],
            );
            const copied = await client.query<{ id: string }>(
              `INSERT INTO ${copyTable} (bible_id, created_at, ${columnList})
               SELECT $2, created_at, ${columnList}
                 FROM ${copyTable} WHERE bible_id = $1 AND id = $3
               RETURNING id`,
              [oldBible.id, newId, entityId],
            );
            newEntityId = copied.rows[0]?.id;
          } else {
            await client.query(
              `INSERT INTO ${copyTable} (bible_id, created_at, ${columnList})
               SELECT $2, created_at, ${columnList}
                 FROM ${copyTable} WHERE bible_id = $1`,
              [oldBible.id, newId],
            );
          }
        }
        if (newEntityId === undefined) {
          throw new StateConflictError('story_bible', '实体复制失败');
        }
        const setSql = pairs.columns.map((column, index) => `${column} = $${index + 2}`);
        const update = await client.query<Record<string, unknown>>(
          `UPDATE ${table} SET ${setSql.join(', ')}, updated_at = now()
            WHERE id = $1
          RETURNING *`,
          [newEntityId, ...pairs.values],
        );
        const updatedRow = update.rows[0];
        if (updatedRow === undefined) throw new StateConflictError('story_bible', '实体更新失败');
        // S-07：整本圣经被复制，其它条目的 id 也全变了——不给出映射，界面下一个字段就会 409
        const idMap = await bibleIdMapOf(client, oldBible.id, newId, [
          { entity, oldId: entityId, newId: newEntityId },
        ]);
        const bible = await readBible(client, newId);
        return { bible, entity: mapEntityRow(updatedRow), idMap };
      });
    },

    async createBibleEntity(workId, entity, input) {
      return inTransaction(pool, async (client) => {
        const oldBible = await latestBibleRow(client, workId);
        const table = BIBLE_ENTITY_TABLE[entity];
        const keyColumn = entity === 'characters' || entity === 'world' ? 'name' : 'label';
        const title = input[keyColumn === 'name' ? 'name' : 'label'];
        if (typeof title !== 'string' || title.trim() === '') {
          throw new StateConflictError('story_bible', `${keyColumn} 必填且不能为空`);
        }
        // 列白名单与 PATCH 共用同一份，避免两处口径漂移。
        const pairs = biblePatchPairs(entity, input);
        if (!pairs.columns.includes(keyColumn)) {
          throw new StateConflictError('story_bible', `缺少必填字段：${keyColumn}`);
        }
        const newId = await insertNextBible(client, workId, oldBible.version + 1);
        await cloneBibleChildren(client, oldBible.id, newId);
        const placeholders = pairs.columns.map((_, index) => `$${index + 2}`);
        const created = await client.query<Record<string, unknown>>(
          `INSERT INTO ${table} (bible_id, ${pairs.columns.join(', ')})
           VALUES ($1, ${placeholders.join(', ')})
           RETURNING *`,
          [newId, ...pairs.values],
        );
        const entityRow = created.rows[0];
        if (entityRow === undefined) throw new StateConflictError('story_bible', '实体插入失败');
        // 新增同样会复制整本：已有条目的 id 也变了，返回映射免得界面拿着旧 id 继续改
        const idMap = await bibleIdMapOf(client, oldBible.id, newId, []);
        return { bible: await readBible(client, newId), entity: mapEntityRow(entityRow), idMap };
      });
    },

    async createBibleForeshadowDrafts(workId, items: readonly ForeshadowDraftInput[]) {
      // label 的比较键：去空白 + 小写。模型两次扫同一坑通常只差一个空格或全角标点位置。
      const keyOf = (value: string): string => value.replace(/\s+/gu, '').toLocaleLowerCase('zh-CN');
      // 先去重再动库：同一批里模型可能把同一句坑写成两条。
      const wanted: { label: string; setChapterNo: number | null; plannedPayoffChapterNo: number | null; notes: string | null; origin: 'manual' | 'sequel' }[] = [];
      const seen = new Set<string>();
      for (const item of items) {
        const label = (item.label ?? '').trim();
        if (label === '') continue;
        const key = keyOf(label);
        if (seen.has(key)) continue;
        seen.add(key);
        wanted.push({
          label,
          setChapterNo: Number.isInteger(item.setChapterNo) ? (item.setChapterNo as number) : null,
          plannedPayoffChapterNo: Number.isInteger(item.plannedPayoffChapterNo)
            ? (item.plannedPayoffChapterNo as number)
            : null,
          notes: typeof item.notes === 'string' && item.notes.trim() !== '' ? item.notes.trim() : null,
          origin: item.origin === 'manual' ? 'manual' : 'sequel',
        });
      }

      return inTransaction(pool, async (client) => {
        const oldBible = await client.query<BibleRow>(
          'SELECT * FROM story_bible WHERE work_id = $1 ORDER BY version DESC LIMIT 1',
          [workId],
        );
        const current = oldBible.rows[0];
        if (wanted.length === 0) {
          // 一条都没有也直接返回：续写分析可能整本扫完没找到坑，这不是错误
          if (current === undefined) throw new StateConflictError('story_bible', `作品 ${workId} 尚无设定圣经`);
          return { bible: await readBible(client, current.id), created: 0, skipped: items.length };
        }
        const taken = new Set<string>();
        if (current !== undefined) {
          const existing = await client.query<{ label: string }>(
            'SELECT label FROM bible_foreshadows WHERE bible_id = $1',
            [current.id],
          );
          for (const row of existing.rows) taken.add(keyOf(String(row.label)));
        }
        const fresh = wanted.filter((item) => !taken.has(keyOf(item.label)));
        // 口径 = 「给了几条 - 真正新增几条」，同批重复与库里已有都算 skipped
        const skipped = items.length - fresh.length;
        if (fresh.length === 0 && current !== undefined) {
          return { bible: await readBible(client, current.id), created: 0, skipped };
        }
        // 全部重复也不该留一个空版本：那会让圣经版本号白白 +1，历史列表里全是没内容的版
        const newId = await insertNextBible(client, workId, (current?.version ?? 0) + 1);
        if (current !== undefined) await cloneBibleChildren(client, current.id, newId);
        for (const item of fresh) {
          await client.query(
            `INSERT INTO bible_foreshadows (bible_id, label, set_chapter_no, planned_payoff_chapter_no, status, notes, origin, confirmed)
             VALUES ($1, $2, $3, $4, 'open', $5, $6, false)`,
            [newId, item.label, item.setChapterNo, item.plannedPayoffChapterNo, item.notes, item.origin],
          );
        }
        return { bible: await readBible(client, newId), created: fresh.length, skipped };
      });
    },

    async confirmBibleForeshadows(workId, input) {
      return inTransaction(pool, async (client) => {
        const latest = await client.query<BibleRow>(
          'SELECT * FROM story_bible WHERE work_id = $1 ORDER BY version DESC LIMIT 1',
          [workId],
        );
        const current = latest.rows[0];
        if (current === undefined) throw new StateConflictError('story_bible', `作品 ${workId} 尚无设定圣经`);
        const rows = await client.query<{ id: string; label: string; confirmed: boolean }>(
          'SELECT id, label, confirmed FROM bible_foreshadows WHERE bible_id = $1',
          [current.id],
        );
        const wantedIds =
          input?.ids === undefined || input?.ids === null || input.ids.length === 0
            ? null
            : new Set(input.ids);
        const targets = rows.rows.filter((row) => !row.confirmed && (wantedIds === null || wantedIds.has(row.id)));
        if (targets.length === 0) return { bible: await readBible(client, current.id), confirmed: 0 };
        const newId = await insertNextBible(client, workId, current.version + 1);
        await cloneBibleChildren(client, current.id, newId);
        // 克隆出来的行是**新 id**，所以只能按 label 定位；这也是"逐条点确认"必炸的原因。
        await client.query(
          `UPDATE bible_foreshadows SET confirmed = true, updated_at = now()
            WHERE bible_id = $1 AND confirmed = false AND label = ANY($2::text[])`,
          [newId, targets.map((row) => row.label)],
        );
        return { bible: await readBible(client, newId), confirmed: targets.length };
      });
    },

    async deleteBibleEntity(workId, entity, entityId) {
      return inTransaction(pool, async (client) => {
        const oldBible = await latestBibleRow(client, workId);
        const table = BIBLE_ENTITY_TABLE[entity];
        const source = await client.query<{ id: string }>(
          `SELECT id FROM ${table} WHERE id = $1 AND bible_id = $2`,
          [entityId, oldBible.id],
        );
        if (source.rows[0] === undefined) {
          // S-07：每次写都会复制整本圣经，旧 id 立刻失效。错误信息要直接告诉调用方怎么办。
          throw new StateConflictError('story_bible', `${entity}(${entityId}) 不在最新圣经版本中：设定圣经每次编辑都会复制出新版本，旧 id 已失效。请用上一次响应里的 idMap 换新 id，或重新 GET /works/:id/bible`);
        }
        const newId = await insertNextBible(client, workId, oldBible.version + 1);
        for (const copyEntity of BIBLE_ENTITY_ORDER) {
          const copyTable = BIBLE_ENTITY_TABLE[copyEntity];
          const columnList = BIBLE_ENTITY_COPY_COLUMNS[copyEntity].join(', ');
          // 目标表的待删行跳过复制即可；其余表照常整份复制。
          const skip = copyEntity === entity ? ' AND id <> $3' : '';
          const params = copyEntity === entity ? [oldBible.id, newId, entityId] : [oldBible.id, newId];
          await client.query(
            `INSERT INTO ${copyTable} (bible_id, created_at, ${columnList})
             SELECT $2, created_at, ${columnList}
               FROM ${copyTable} WHERE bible_id = $1${skip}`,
            params,
          );
        }
        const bible = await readBible(client, newId);
        return bible;
      });
    },

    async listOutlines(workId, level) {
      const result = await pool.query<OutlineRow>(
        `SELECT * FROM outlines
          WHERE work_id = $1 AND ($2::text IS NULL OR level = $2)
          ORDER BY level, version DESC`,
        [workId, level ?? null],
      );
      return result.rows.map(toOutline);
    },

    async getOutline(id, input = {}) {
      const result = await pool.query<OutlineRow>('SELECT * FROM outlines WHERE id = $1', [id]);
      const row = result.rows[0];
      if (row === undefined) return null;
      const limit = Math.min(Math.max(input.chapterLimit ?? 200, 1), 500);
      const cursor = decodeCursor(input.chapterCursor);
      const after = cursor === null ? 0 : Number(cursor[0]);
      const chapters = await pool.query<OutlineChapterRow>(
        `SELECT * FROM outline_chapters
          WHERE outline_id = $1 AND chapter_no > $2
          ORDER BY chapter_no LIMIT $3`,
        [id, Number.isFinite(after) ? after : 0, limit],
      );
      const last = chapters.rows[chapters.rows.length - 1];
      return {
        ...toOutline(row),
        chapters: chapters.rows.map(toOutlineChapter),
        nextChapterCursor:
          chapters.rows.length === limit && last !== undefined
            ? encodeCursor([last.chapter_no])
            : null,
      } satisfies OutlineDetailRecord;
    },

    async createOutline(input: CreateOutlineInput) {
      return inTransaction(pool, (client) => insertOutline(client, input));
    },

    async updateOutline(id, input: UpdateOutlineInput) {
      return inTransaction(pool, async (client) => {
        const existing = await client.query<OutlineRow>(
          'SELECT * FROM outlines WHERE id = $1 FOR UPDATE',
          [id],
        );
        const old = existing.rows[0];
        if (old === undefined) throw new StateConflictError('outlines', `大纲 ${id} 不存在`);
        const versionResult = await client.query<{ version: number }>(
          'SELECT COALESCE(MAX(version), 0) + 1 AS version FROM outlines WHERE work_id = $1 AND level = $2',
          [old.work_id, old.level],
        );
        const version = versionResult.rows[0]?.version ?? old.version + 1;
        const payload = input.payload ?? old.payload_json;
        const inserted = await client.query<OutlineRow>(
          `INSERT INTO outlines (work_id, level, version, status, parent_id, payload_json, outline_version_tag)
           VALUES ($1,$2,$3,'draft',$4,$5::jsonb,$6) RETURNING *`,
          [
            old.work_id,
            old.level,
            version,
            old.parent_id,
            payload === null ? null : JSON.stringify(payload),
            `${old.level}-v${String(version)}`,
          ],
        );
        const row = inserted.rows[0];
        if (row === undefined) throw new StateConflictError('outlines', '大纲版本插入失败');
        if (input.chapters === undefined) {
          await client.query(
            `INSERT INTO outline_chapters
               (outline_id, chapter_no, title, events_json, characters_json, info_gain, hook, word_target, "function", status)
             SELECT $2, chapter_no, title, events_json, characters_json, info_gain, hook, word_target, "function", 'draft'
               FROM outline_chapters WHERE outline_id = $1`,
            [id, row.id],
          );
        } else {
          await insertOutlineChapters(client, row.id, input.chapters, 'draft');
        }
        await client.query(
          `UPDATE outlines SET status = 'superseded', updated_at = now() WHERE id = $1`,
          [id],
        );
        await invalidateDescendantOutlines(client, old.work_id, old.level);
        return toOutline(row);
      });
    },

    async confirmOutline(id) {
      return inTransaction(pool, async (client) => {
        const existing = await client.query<OutlineRow>(
          'SELECT * FROM outlines WHERE id = $1 FOR UPDATE',
          [id],
        );
        const row = existing.rows[0];
        if (row === undefined) throw new StateConflictError('outlines', `大纲 ${id} 不存在`);
        if (row.status === 'confirmed') return toOutline(row);
        if (row.status === 'invalidated' || row.status === 'superseded') {
          throw new StateConflictError('outlines', `大纲 ${id} 已失效（${row.status}），不能确认`);
        }
        if (row.level !== 'L0') {
          const expectedParent = row.level === 'L1' ? 'L0' : 'L1';
          if (row.parent_id === null) {
            throw new StateConflictError('outlines', `${row.level} 缺少上级 ${expectedParent}，不能确认`);
          }
          const parent = await client.query<{ status: string; level: string }>(
            'SELECT status, level FROM outlines WHERE id = $1',
            [row.parent_id],
          );
          const parentRow = parent.rows[0];
          if (parentRow === undefined || parentRow.status !== 'confirmed') {
            throw new StateConflictError(
              'outlines',
              `${row.level} 的上级 ${expectedParent} 尚未确认，不能确认本级`,
            );
          }
        }
        await client.query(
          `UPDATE outlines SET status = 'superseded', updated_at = now()
            WHERE work_id = $1 AND level = $2 AND status = 'confirmed' AND id <> $3`,
          [row.work_id, row.level, id],
        );
        const updated = await client.query<OutlineRow>(
          `UPDATE outlines SET status = 'confirmed', confirmed_at = now(), updated_at = now()
            WHERE id = $1 RETURNING *`,
          [id],
        );
        if (row.level === 'L2') {
          await client.query(
            `UPDATE outline_chapters SET status = 'confirmed', updated_at = now() WHERE outline_id = $1`,
            [id],
          );
        }
        return toOutline(updated.rows[0] as OutlineRow);
      });
    },

    async materializeChaptersFromOutline(outlineId): Promise<MaterializeChaptersResult> {
      return inTransaction(pool, async (client) => {
        const outlineResult = await client.query<OutlineRow>(
          'SELECT * FROM outlines WHERE id = $1',
          [outlineId],
        );
        const outline = outlineResult.rows[0];
        if (outline === undefined) {
          throw new StateConflictError('outlines', `大纲 ${outlineId} 不存在，无法落成章节`);
        }
        if (outline.level !== 'L2') {
          throw new StateConflictError(
            'outlines',
            `大纲 ${outlineId} 是 ${outline.level}，只有 L2 章纲能落成章节`,
          );
        }
        if (outline.status !== 'confirmed') {
          throw new StateConflictError('outlines', `L2 章纲 ${outlineId} 尚未确认，不能落成章节`);
        }
        const workId = outline.work_id;

        // 卷号来自已确认 L1 的区间；没有 L1 或区间对不上时一律第 1 卷，不因此拒绝建章。
        const l1Result = await client.query<OutlineRow>(
          `SELECT * FROM outlines
            WHERE work_id = $1 AND level = 'L1' AND status = 'confirmed'
            ORDER BY version DESC LIMIT 1`,
          [workId],
        );
        const volumes = parseOutlineVolumes(l1Result.rows[0]?.payload_json ?? null);

        const chapterResult = await client.query<OutlineChapterMirrorRow>(
          `SELECT oc.id, oc.chapter_no, oc.title,
                  EXISTS (
                    SELECT 1 FROM chapters c
                     WHERE c.work_id = $2 AND c.chapter_no = oc.chapter_no
                  ) AS has_chapter
             FROM outline_chapters oc
            WHERE oc.outline_id = $1
            ORDER BY oc.chapter_no`,
          [outlineId, workId],
        );
        const rows = chapterResult.rows;
        const missing = rows.filter((row) => row.has_chapter === false);
        if (missing.length === 0) {
          return { workId, outlineId, outlineChapterCount: rows.length, created: [] };
        }
        const inserted = await client.query<MaterializedChapterRow>(
          `INSERT INTO chapters (work_id, chapter_no, title, volume_no, order_index, status, outline_chapter_id)
           SELECT $1::uuid, item.chapter_no, item.title, item.volume_no, item.chapter_no, 'planned',
                  item.outline_chapter_id
             FROM jsonb_to_recordset($2::jsonb) AS item(
               chapter_no int, title text, volume_no int, outline_chapter_id uuid)
           ON CONFLICT (work_id, chapter_no) DO NOTHING
           RETURNING id, chapter_no, title, volume_no, order_index`,
          [
            workId,
            JSON.stringify(
              missing.map((row) => ({
                chapter_no: row.chapter_no,
                title: row.title,
                volume_no: resolveVolumeNo(row.chapter_no, volumes),
                outline_chapter_id: row.id,
              })),
            ),
          ],
        );
        return {
          workId,
          outlineId,
          outlineChapterCount: rows.length,
          created: inserted.rows.map((row) => ({
            id: row.id,
            chapterNo: Number(row.chapter_no),
            title: row.title ?? null,
            volumeNo: Number(row.volume_no),
            orderIndex: Number(row.order_index),
          })),
        };
      });
    },

    async appendOutlineChapters(outlineId, chapters): Promise<number> {
      if (chapters.length === 0) return 0;
      return inTransaction(pool, async (client) => {
        const outlineResult = await client.query<OutlineRow>('SELECT * FROM outlines WHERE id = $1', [outlineId]);
        const outline = outlineResult.rows[0];
        if (outline === undefined) {
          throw new StateConflictError('outlines', `大纲 ${outlineId} 不存在，无法补章纲`);
        }
        if (outline.level !== 'L2') {
          throw new StateConflictError('outlines', `大纲 ${outlineId} 是 ${outline.level}，只有 L2 章纲能补章`);
        }
        if (outline.status !== 'confirmed') {
          throw new StateConflictError('outlines', `L2 章纲 ${outlineId} 尚未确认，不能补章`);
        }
        // 幂等：已存在的章号跳过（DO NOTHING）。事件字段直接放原值（嵌套 JSON），
        // 不能先 stringify 再放进 recordset——那会 double-encode 成 jsonb 字符串。
        const inserted = await client.query<{ id: string }>(
          `INSERT INTO outline_chapters
             (outline_id, chapter_no, title, events_json, characters_json, info_gain, hook, word_target, "function", status)
           SELECT $1::uuid, item.chapter_no, item.title, item.events_json, item.characters_json,
                  item.info_gain, item.hook, item.word_target, item.function, 'confirmed'
             FROM jsonb_to_recordset($2::jsonb) AS item(
               chapter_no int, title text, events_json jsonb, characters_json jsonb,
               info_gain text, hook text, word_target int, "function" text)
           ON CONFLICT (outline_id, chapter_no) DO NOTHING
           RETURNING id`,
          [
            outlineId,
            JSON.stringify(
              chapters.map((chapter) => ({
                chapter_no: chapter.chapterNo,
                title: chapter.title ?? null,
                events_json: chapter.events ?? null,
                characters_json: chapter.characters ?? null,
                info_gain: chapter.infoGain ?? null,
                hook: chapter.hook ?? null,
                word_target: chapter.wordTarget ?? null,
                function: chapter.function ?? null,
              })),
            ),
          ],
        );
        return inserted.rows.length;
      });
    },

    async syncChaptersWithConfirmedOutline(workId): Promise<OutlineCascadeResult> {      return inTransaction(pool, async (client) => {
        const confirmed = await client.query<{ id: string }>(
          `SELECT o.id FROM outlines o
            WHERE o.work_id = $1 AND o.level = 'L2' AND o.status = 'confirmed'
            ORDER BY o.version DESC LIMIT 1`,
          [workId],
        );
        const confirmedId = confirmed.rows[0]?.id;
        // 没有已确认 L2 就没什么可对照的：一次都不动，绝不把全部章节集体标脏。
        if (confirmedId === undefined) return { markedStale: 0, unbound: 0, rebound: 0 };

        /**
         * 章纲条目的内容指纹：主笔从一条章纲里读到的就是这六个字段，任一变动都意味着
         * 已写的正文要重看。`word_target` 也计入是刻意的——章号没动、要求从 2000 字改成
         * 4000 字，同样属于「这一章得重写」。
         */
        const fingerprint = (alias: string): string =>
          `md5(concat_ws('#', coalesce(${alias}.title, ''), coalesce(${alias}.events_json::text, ''),
               coalesce(${alias}.characters_json::text, ''), coalesce(${alias}.info_gain, ''),
               coalesce(${alias}.hook, ''), coalesce(${alias}.word_target::text, '')))`;

        // ① 标脏：必须先于改绑。绑定一旦换到新版，就没有「作者当初是按哪一版章纲写的」这个对照物了。
        //    只动「已有正文」的章——planned 章本来就还没写，重写它不叫返工。
        //    已经绑在当前已确认 L2 上的章跳过（bound_entries 明确排除该 outline 的条目），
        //    所以同一版重复执行是 0 行（幂等）。
        //    注意：PG 不允许在 UPDATE ... FROM 的 JOIN 条件里引用被更新表 ch，
        //    所以「哪几章中招」先在 victims 里算完，外层只负责写。
        const stale = await client.query<{ id: string }>(
          `WITH new_entries AS (
             SELECT oc.id, oc.chapter_no, ${fingerprint('oc')} AS fp
               FROM outline_chapters oc
              WHERE oc.outline_id = $2
           ),
           bound_entries AS (
             SELECT oc.id, oc.chapter_no, ${fingerprint('oc')} AS fp
               FROM outline_chapters oc
              WHERE oc.outline_id <> $2
           ),
           victims AS (
             SELECT ch.id AS chapter_id
               FROM chapters ch
               LEFT JOIN new_entries n ON n.chapter_no = ch.chapter_no
               LEFT JOIN bound_entries b ON b.id = ch.outline_chapter_id
              WHERE ch.work_id = $1
                AND ch.deleted_at IS NULL
                AND ch.current_version_id IS NOT NULL
                -- 两种都得重看：① 最新章纲已经不覆盖这一章（区间缩短或整段替换后它成了孤儿）；
                -- ② 作者当初绑的那一版章纲与新版内容不一致。
                AND (n.id IS NULL OR (b.id IS NOT NULL AND b.fp <> n.fp))
           )
           UPDATE chapters ch
              SET stale_at = COALESCE(ch.stale_at, now()),
                  stale_reason = 'outline_changed',
                  updated_at = now()
             FROM victims v
            WHERE ch.id = v.chapter_id
            RETURNING ch.id`,
          [workId, confirmedId],
        );

        // ② 解绑：新版章纲里已经没有这一章（区间缩短或整段替换），留着旧绑定会假装章纲还在。
        const unbound = await client.query<{ id: string }>(
          `UPDATE chapters ch
              SET outline_chapter_id = NULL, updated_at = now()
            WHERE ch.work_id = $1
              AND ch.deleted_at IS NULL
              AND ch.outline_chapter_id IS NOT NULL
              AND ch.current_version_id IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM outline_chapters oc WHERE oc.id = ch.outline_chapter_id AND oc.outline_id = $2)
              AND NOT EXISTS (SELECT 1 FROM outline_chapters oc WHERE oc.outline_id = $2 AND oc.chapter_no = ch.chapter_no)
            RETURNING ch.id`,
          [workId, confirmedId],
        );

        // ③ 改绑：按章号对上新版章纲条目的全部章节（含 planned），内容没变的只换版本指针。
        const rebound = await client.query<{ id: string }>(
          `UPDATE chapters ch
              SET outline_chapter_id = oc.id, updated_at = now()
             FROM outline_chapters oc
            WHERE oc.outline_id = $2
              AND ch.work_id = $1
              AND ch.deleted_at IS NULL
              AND ch.chapter_no = oc.chapter_no
              AND ch.outline_chapter_id IS DISTINCT FROM oc.id
            RETURNING ch.id`,
          [workId, confirmedId],
        );

        return {
          markedStale: stale.rows.length,
          unbound: unbound.rows.length,
          rebound: rebound.rows.length,
        };
      });
    },

    async expirePendingEntityProposals(workId) {
      const result = await pool.query<{ id: string }>(
        `UPDATE entity_proposals
            SET status = 'expired', decided_at = now()
          WHERE work_id = $1 AND status = 'pending'
          RETURNING id`,
        [workId],
      );
      return { expired: result.rows.length };
    },

    async regenerateOutline(id) {
      return inTransaction(pool, async (client) => {
        const existing = await client.query<OutlineRow>(
          'SELECT * FROM outlines WHERE id = $1 FOR UPDATE',
          [id],
        );
        const old = existing.rows[0];
        if (old === undefined) throw new StateConflictError('outlines', `大纲 ${id} 不存在`);
        const versionResult = await client.query<{ version: number }>(
          'SELECT COALESCE(MAX(version), 0) + 1 AS version FROM outlines WHERE work_id = $1 AND level = $2',
          [old.work_id, old.level],
        );
        const version = versionResult.rows[0]?.version ?? old.version + 1;
        const inserted = await client.query<OutlineRow>(
          `INSERT INTO outlines (work_id, level, version, status, parent_id, payload_json, outline_version_tag)
           VALUES ($1,$2,$3,'draft',$4,$5::jsonb,$6) RETURNING *`,
          [
            old.work_id,
            old.level,
            version,
            old.parent_id,
            old.payload_json === null ? null : JSON.stringify(old.payload_json),
            `${old.level}-v${String(version)}`,
          ],
        );
        const row = inserted.rows[0];
        if (row === undefined) throw new StateConflictError('outlines', '大纲重生成失败');
        await client.query(
          `INSERT INTO outline_chapters
             (outline_id, chapter_no, title, events_json, characters_json, info_gain, hook, word_target, "function", status)
           SELECT $2, chapter_no, title, events_json, characters_json, info_gain, hook, word_target, "function", 'draft'
             FROM outline_chapters WHERE outline_id = $1`,
          [id, row.id],
        );
        await client.query(
          `UPDATE outlines SET status = 'superseded', updated_at = now() WHERE id = $1`,
          [id],
        );
        return toOutline(row);
      });
    },

    async getLatestConfirmedOutline(workId, level) {
      const result = await pool.query<OutlineRow>(
        `SELECT * FROM outlines
          WHERE work_id = $1 AND level = $2 AND status = 'confirmed'
          ORDER BY version DESC LIMIT 1`,
        [workId, level],
      );
      const row = result.rows[0];
      return row === undefined ? null : toOutline(row);
    },

    async createOutlineCandidateBatch(input: CreateOutlineCandidateBatchInput) {
      const result = await pool.query<OutlineCandidateBatchRow>(
        `INSERT INTO outline_candidate_batches
           (work_id, level, kind, parent_outline_id, base_outline_id, prompt_text, source_json)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)
         RETURNING *`,
        [
          input.workId,
          input.level,
          input.kind ?? 'generate',
          input.parentOutlineId ?? null,
          input.baseOutlineId ?? null,
          input.prompt,
          JSON.stringify(input.source ?? {}),
        ],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('outline_candidate_batches', '候选批次插入失败');
      return toOutlineCandidateBatch(row);
    },

    async getOutlineCandidateBatch(id) {
      const result = await pool.query<OutlineCandidateBatchRow>(
        'SELECT * FROM outline_candidate_batches WHERE id = $1',
        [id],
      );
      const row = result.rows[0];
      return row === undefined ? null : toOutlineCandidateBatch(row);
    },

    async getLatestOutlineCandidateBatch(workId, level, kind = 'generate') {
      const result = await pool.query<OutlineCandidateBatchRow>(
        `SELECT * FROM outline_candidate_batches
          WHERE work_id = $1 AND level = $2 AND kind = $3
          ORDER BY created_at DESC, id DESC LIMIT 1`,
        [workId, level, kind],
      );
      const row = result.rows[0];
      return row === undefined ? null : toOutlineCandidateBatch(row);
    },

    async getLatestOutlineRefinement(baseOutlineId) {
      const result = await pool.query<OutlineCandidateBatchRow>(
        `SELECT * FROM outline_candidate_batches
          WHERE base_outline_id = $1 AND kind = 'refine'
          ORDER BY created_at DESC, id DESC LIMIT 1`,
        [baseOutlineId],
      );
      const row = result.rows[0];
      return row === undefined ? null : toOutlineCandidateBatch(row);
    },

    async getLatestOutlineExpansion(baseOutlineId) {
      const result = await pool.query<OutlineCandidateBatchRow>(
        `SELECT * FROM outline_candidate_batches
          WHERE base_outline_id = $1 AND kind = 'expand'
          ORDER BY created_at DESC, id DESC LIMIT 1`,
        [baseOutlineId],
      );
      const row = result.rows[0];
      return row === undefined ? null : toOutlineCandidateBatch(row);
    },

    async updateOutlineCandidateBatch(id, input: UpdateOutlineCandidateBatchInput) {
      const hasCandidates = Object.prototype.hasOwnProperty.call(input, 'candidates');
      const hasSource = Object.prototype.hasOwnProperty.call(input, 'source');
      const hasTask = Object.prototype.hasOwnProperty.call(input, 'taskId');
      const result = await pool.query<OutlineCandidateBatchRow>(
        `UPDATE outline_candidate_batches
            SET candidates_json = CASE WHEN $2::boolean THEN $3::jsonb ELSE candidates_json END,
                source_json = CASE WHEN $4::boolean THEN $5::jsonb ELSE source_json END,
                task_id = CASE WHEN $6::boolean THEN $7::uuid ELSE task_id END,
                updated_at = now()
          WHERE id = $1
          RETURNING *`,
        [
          id,
          hasCandidates,
          JSON.stringify(input.candidates ?? []),
          hasSource,
          JSON.stringify(input.source ?? {}),
          hasTask,
          input.taskId ?? null,
        ],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('outline_candidate_batches', `候选批次 ${id} 不存在`);
      return toOutlineCandidateBatch(row);
    },

    async expireOutlineCandidateBatches(workId, level, exceptId) {
      await pool.query(
        `UPDATE outline_candidate_batches
            SET status = 'expired', updated_at = now()
          WHERE work_id = $1 AND level = $2 AND status = 'proposed' AND id <> $3`,
        [workId, level, exceptId],
      );
    },

    async selectOutlineCandidate(batchId, ordinal) {
      return inTransaction(pool, async (client) => {
        const found = await client.query<OutlineCandidateBatchRow>(
          'SELECT * FROM outline_candidate_batches WHERE id = $1 FOR UPDATE',
          [batchId],
        );
        const row = found.rows[0];
        if (row === undefined) {
          throw new StateConflictError('outline_candidate_batches', `候选批次 ${batchId} 不存在`);
        }
        if (row.status !== 'proposed') {
          throw new StateConflictError('outline_candidate_batches', `候选批次已${row.status === 'selected' ? '采用' : '失效'}，不能重复采用`);
        }
        const batch = toOutlineCandidateBatch(row);
        const candidate = batch.candidates.find((item) => item.ordinal === ordinal);
        if (candidate === undefined) {
          throw new StateConflictError('outline_candidate_batches', `候选 ${String(ordinal)} 不存在`);
        }
        const outline = await insertOutline(client, {
          workId: batch.workId,
          level: batch.level,
          ...(batch.parentOutlineId === null ? {} : { parentId: batch.parentOutlineId }),
          payload: candidate.payload,
          chapters: candidate.chapters,
          status: 'draft',
        });
        await invalidateDescendantOutlines(client, batch.workId, batch.level);
        await client.query(
          `UPDATE outline_candidate_batches
              SET status = 'selected', selected_ordinal = $2, outline_id = $3, updated_at = now()
            WHERE id = $1`,
          [batchId, ordinal, outline.id],
        );
        await client.query(
          `UPDATE outline_candidate_batches
              SET status = 'expired', updated_at = now()
            WHERE work_id = $1 AND level = $2 AND status = 'proposed' AND id <> $3`,
          [batch.workId, batch.level, batchId],
        );
        const updated = await client.query<OutlineCandidateBatchRow>(
          'SELECT * FROM outline_candidate_batches WHERE id = $1',
          [batchId],
        );
        return {
          batch: toOutlineCandidateBatch(updated.rows[0] as OutlineCandidateBatchRow),
          outline,
        };
      });
    },

    async discardOutlineCandidateBatch(id) {
      const result = await pool.query<OutlineCandidateBatchRow>(
        `UPDATE outline_candidate_batches
            SET status = 'expired', updated_at = now()
          WHERE id = $1 AND status = 'proposed'
          RETURNING *`,
        [id],
      );
      const row = result.rows[0];
      if (row === undefined) {
        const current = await pool.query<OutlineCandidateBatchRow>(
          'SELECT * FROM outline_candidate_batches WHERE id = $1',
          [id],
        );
        const existing = current.rows[0];
        if (existing === undefined) {
          throw new StateConflictError('outline_candidate_batches', `候选批次 ${id} 不存在`);
        }
        throw new StateConflictError(
          'outline_candidate_batches',
          `候选批次已${existing.status === 'selected' ? '采用' : '失效'}，不能放弃`,
        );
      }
      return toOutlineCandidateBatch(row);
    },

    async createFusionPlan(input: CreateFusionPlanInput) {
      const result = await pool.query<FusionPlanRow>(
        `INSERT INTO fusion_plans (work_id, prompt_text, source_json, plans_json)
         VALUES ($1, $2, COALESCE($3::jsonb, '{}'::jsonb), '[]'::jsonb)
         RETURNING *`,
        [input.workId, input.prompt, JSON.stringify(input.source ?? {})],
      );
      return toFusionPlan(result.rows[0] as FusionPlanRow);
    },

    async getFusionPlan(id) {
      const result = await pool.query<FusionPlanRow>('SELECT * FROM fusion_plans WHERE id = $1', [id]);
      const row = result.rows[0];
      return row === undefined ? null : toFusionPlan(row);
    },

    async getLatestFusionPlan(workId) {
      const result = await pool.query<FusionPlanRow>(
        'SELECT * FROM fusion_plans WHERE work_id = $1 ORDER BY created_at DESC LIMIT 1',
        [workId],
      );
      const row = result.rows[0];
      return row === undefined ? null : toFusionPlan(row);
    },

    async getAdoptedFusionPlan(workId) {
      const result = await pool.query<FusionPlanRow>(
        `SELECT fp.* FROM fusion_plans fp
           JOIN work_settings ws ON ws.work_id = fp.work_id
          WHERE ws.work_id = $1 AND ws.fusion_plan_id = fp.id
          LIMIT 1`,
        [workId],
      );
      const row = result.rows[0];
      return row === undefined ? null : toFusionPlan(row);
    },

    async updateFusionPlan(id, input: UpdateFusionPlanInput) {
      const hasPlans = Object.prototype.hasOwnProperty.call(input, 'plans');
      const hasSource = Object.prototype.hasOwnProperty.call(input, 'source');
      const hasTask = Object.prototype.hasOwnProperty.call(input, 'taskId');
      const result = await pool.query<FusionPlanRow>(
        `UPDATE fusion_plans
            SET plans_json = CASE WHEN $2::boolean THEN $3::jsonb ELSE plans_json END,
                source_json = CASE WHEN $4::boolean THEN $5::jsonb ELSE source_json END,
                task_id = CASE WHEN $6::boolean THEN $7::uuid ELSE task_id END,
                updated_at = now()
          WHERE id = $1
          RETURNING *`,
        [
          id,
          hasPlans,
          JSON.stringify(input.plans ?? []),
          hasSource,
          JSON.stringify(input.source ?? {}),
          hasTask,
          input.taskId ?? null,
        ],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('fusion_plans', `融合方案 ${id} 不存在`);
      return toFusionPlan(row);
    },

    async expireFusionPlans(workId, exceptId) {
      const result = await pool.query<{ id: string }>(
        `UPDATE fusion_plans SET status = 'expired', updated_at = now()
          WHERE work_id = $1 AND status = 'proposed' AND id <> $2
          RETURNING id`,
        [workId, exceptId],
      );
      return result.rows.length;
    },

    async adoptFusionPlan(id, ordinal, patch) {
      if (!Number.isInteger(ordinal) || ordinal <= 0) {
        throw new StateConflictError('fusion_plans', 'ordinal 必须是正整数');
      }
      return inTransaction(pool, async (client) => {
        const found = await client.query<FusionPlanRow>(
          'SELECT * FROM fusion_plans WHERE id = $1 FOR UPDATE',
          [id],
        );
        const row = found.rows[0];
        if (row === undefined) throw new StateConflictError('fusion_plans', `融合方案 ${id} 不存在`);
        if (row.status !== 'proposed') {
          throw new StateConflictError(
            'fusion_plans',
            `这批方案已${row.status === 'adopted' ? '生效' : '失效'}，不能重复采用`,
          );
        }
        const plan = toFusionPlan(row);
        const chosen = plan.plans.find((item) => item.ordinal === ordinal);
        if (chosen === undefined) throw new StateConflictError('fusion_plans', `方案 ${String(ordinal)} 不存在`);

        const settings = await client.query<SettingsRow>(
          'SELECT * FROM work_settings WHERE work_id = $1 FOR UPDATE',
          [plan.workId],
        );
        const current = settings.rows[0];
        const previousPlanId = current?.fusion_plan_id ?? null;

        const adopted = await client.query<FusionPlanRow>(
          `UPDATE fusion_plans
              SET status = 'adopted', selected_ordinal = $2, adopted_at = now(), updated_at = now()
            WHERE id = $1
            RETURNING *`,
          [id, ordinal],
        );
        // 同作品其它待选方案一次作废：留两批「待选」在库里，界面就无法回答"现在生效的是哪份"
        await client.query(
          `UPDATE fusion_plans SET status = 'expired', updated_at = now()
            WHERE work_id = $1 AND status = 'proposed' AND id <> $2`,
          [plan.workId, id],
        );
        if (current === undefined) {
          throw new StateConflictError('work_settings', `作品 ${plan.workId} 缺少设置行`);
        }
        const nextSettings = await client.query<SettingsRow>(
          `UPDATE work_settings
              SET fusion_plan_id = $2,
                  imitation_strength = COALESCE($3, imitation_strength),
                  updated_at = now()
            WHERE work_id = $1
            RETURNING *`,
          [plan.workId, id, patch.imitationStrength ?? null],
        );
        return {
          plan: toFusionPlan(adopted.rows[0] as FusionPlanRow),
          previousPlanId,
          settings: toSettings(nextSettings.rows[0] as SettingsRow),
        };
      });
    },

    async discardFusionPlan(id) {
      const result = await pool.query<FusionPlanRow>(
        `UPDATE fusion_plans SET status = 'expired', updated_at = now()
          WHERE id = $1 AND status = 'proposed'
          RETURNING *`,
        [id],
      );
      const row = result.rows[0];
      if (row === undefined) {
        const current = await pool.query<FusionPlanRow>('SELECT * FROM fusion_plans WHERE id = $1', [id]);
        const existing = current.rows[0];
        if (existing === undefined) throw new StateConflictError('fusion_plans', `融合方案 ${id} 不存在`);
        throw new StateConflictError(
          'fusion_plans',
          `这批方案已${existing.status === 'adopted' ? '生效' : '失效'}，不能放弃`,
        );
      }
      return toFusionPlan(row);
    },

    async createResearchBatch(input: CreateResearchBatchInput) {
      const result = await pool.query<ResearchBatchRow>(
        `INSERT INTO research_batches (work_id, provider, queries_json, fingerprint, task_id)
         VALUES ($1, $2, $3::jsonb, $4, $5::uuid)
         RETURNING *`,
        [
          input.workId,
          input.provider,
          JSON.stringify(input.queries),
          input.fingerprint ?? null,
          input.taskId ?? null,
        ],
      );
      return toResearchBatch(result.rows[0] as ResearchBatchRow);
    },

    async getResearchBatch(id) {
      const result = await pool.query<ResearchBatchRow>('SELECT * FROM research_batches WHERE id = $1', [id]);
      const row = result.rows[0];
      return row === undefined ? null : toResearchBatch(row);
    },

    async getLatestResearchBatch(workId) {
      const result = await pool.query<ResearchBatchRow>(
        'SELECT * FROM research_batches WHERE work_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1',
        [workId],
      );
      const row = result.rows[0];
      return row === undefined ? null : toResearchBatch(row);
    },

    async getAdoptedResearchBatch(workId) {
      const result = await pool.query<ResearchBatchRow>(
        `SELECT * FROM research_batches
          WHERE work_id = $1 AND status = 'adopted'
          ORDER BY adopted_at DESC NULLS LAST, created_at DESC LIMIT 1`,
        [workId],
      );
      const row = result.rows[0];
      return row === undefined ? null : toResearchBatch(row);
    },

    async getAdoptedResearchBatchByFingerprint(workId, fingerprint) {
      const result = await pool.query<ResearchBatchRow>(
        `SELECT * FROM research_batches
          WHERE work_id = $1 AND fingerprint = $2 AND status = 'adopted'
          ORDER BY created_at DESC LIMIT 1`,
        [workId, fingerprint],
      );
      const row = result.rows[0];
      return row === undefined ? null : toResearchBatch(row);
    },

    async updateResearchBatch(id, input: UpdateResearchBatchInput) {
      const hasBrief = Object.prototype.hasOwnProperty.call(input, 'brief');
      const hasQueries = Object.prototype.hasOwnProperty.call(input, 'queries');
      const hasFingerprint = Object.prototype.hasOwnProperty.call(input, 'fingerprint');
      const hasTask = Object.prototype.hasOwnProperty.call(input, 'taskId');
      const result = await pool.query<ResearchBatchRow>(
        `UPDATE research_batches
            SET brief_json = CASE WHEN $2::boolean THEN $3::jsonb ELSE brief_json END,
                queries_json = CASE WHEN $4::boolean THEN $5::jsonb ELSE queries_json END,
                fingerprint = CASE WHEN $6::boolean THEN $7 ELSE fingerprint END,
                task_id = CASE WHEN $8::boolean THEN $9::uuid ELSE task_id END,
                updated_at = now()
          WHERE id = $1
          RETURNING *`,
        [
          id,
          hasBrief,
          JSON.stringify(input.brief ?? null),
          hasQueries,
          JSON.stringify(input.queries ?? []),
          hasFingerprint,
          input.fingerprint ?? null,
          hasTask,
          input.taskId ?? null,
        ],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('research_batches', `查资料批 ${id} 不存在`);
      return toResearchBatch(row);
    },

    async expireResearchBatches(workId, exceptId) {
      const result = await pool.query<{ id: string }>(
        `UPDATE research_batches SET status = 'expired', updated_at = now()
          WHERE work_id = $1 AND status = 'pending' AND id <> $2
          RETURNING id`,
        [workId, exceptId],
      );
      return result.rows.length;
    },

    async addResearchItems(batchId, items: readonly ResearchItemInput[]) {
      return inTransaction(pool, async (client) => {
        const batch = await client.query<{ id: string }>(
          'SELECT id FROM research_batches WHERE id = $1 FOR UPDATE',
          [batchId],
        );
        if (batch.rows[0] === undefined) {
          throw new StateConflictError('research_batches', `查资料批 ${batchId} 不存在`);
        }
        for (const item of items) {
          await client.query(
            `INSERT INTO research_items (batch_id, idx, query, title, url, snippet)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [batchId, item.idx, item.query, item.title, item.url, item.snippet],
          );
        }
        const result = await client.query<ResearchItemRow>(
          'SELECT * FROM research_items WHERE batch_id = $1 ORDER BY idx',
          [batchId],
        );
        return result.rows.map(toResearchItem);
      });
    },

    async listResearchItems(batchId) {
      const result = await pool.query<ResearchItemRow>(
        'SELECT * FROM research_items WHERE batch_id = $1 ORDER BY idx',
        [batchId],
      );
      return result.rows.map(toResearchItem);
    },

    async decideResearchItems(batchId, decisions) {
      return inTransaction(pool, async (client) => {
        const batch = await client.query<{ id: string }>(
          'SELECT id FROM research_batches WHERE id = $1 FOR UPDATE',
          [batchId],
        );
        if (batch.rows[0] === undefined) {
          throw new StateConflictError('research_batches', `查资料批 ${batchId} 不存在`);
        }
        const existing = await client.query<{ idx: number }>(
          'SELECT idx FROM research_items WHERE batch_id = $1',
          [batchId],
        );
        const valid = new Set(existing.rows.map((row) => row.idx));
        // 全有或全无：任一 idx 不存在就整批拒绝，避免"改了一半"的脏裁决。
        for (const decision of decisions) {
          if (!valid.has(decision.idx)) {
            throw new StateConflictError('research_items', `来源 ${String(decision.idx)} 不属于本批`);
          }
        }
        for (const decision of decisions) {
          await client.query(
            'UPDATE research_items SET kept = $3 WHERE batch_id = $1 AND idx = $2',
            [batchId, decision.idx, decision.kept],
          );
        }
        const result = await client.query<ResearchItemRow>(
          'SELECT * FROM research_items WHERE batch_id = $1 ORDER BY idx',
          [batchId],
        );
        return result.rows.map(toResearchItem);
      });
    },

    async adoptResearchBatch(id) {
      return inTransaction(pool, async (client) => {
        const found = await client.query<ResearchBatchRow>(
          'SELECT * FROM research_batches WHERE id = $1 FOR UPDATE',
          [id],
        );
        const row = found.rows[0];
        if (row === undefined) throw new StateConflictError('research_batches', `查资料批 ${id} 不存在`);
        if (row.status !== 'pending') {
          throw new StateConflictError(
            'research_batches',
            `这批简报已${row.status === 'adopted' ? '采纳' : '失效'}，不能重复采纳`,
          );
        }
        const adopted = await client.query<ResearchBatchRow>(
          `UPDATE research_batches
              SET status = 'adopted', adopted_at = now(), updated_at = now()
            WHERE id = $1
            RETURNING *`,
          [id],
        );
        // 同作品其它待裁决批一次作废：注入只认最新采纳批，留两批 pending 界面无法回答"现在生效哪份"。
        await client.query(
          `UPDATE research_batches SET status = 'expired', updated_at = now()
            WHERE work_id = $1 AND status = 'pending' AND id <> $2`,
          [row.work_id, id],
        );
        return toResearchBatch(adopted.rows[0] as ResearchBatchRow);
      });
    },

    async getResearchProvider(provider) {
      const result = await pool.query<ResearchProviderRow>(
        'SELECT * FROM research_providers WHERE provider = $1',
        [provider],
      );
      const row = result.rows[0];
      return row === undefined ? null : toResearchProvider(row);
    },

    async listResearchProviders() {
      const result = await pool.query<ResearchProviderRow>(
        'SELECT * FROM research_providers ORDER BY provider',
      );
      return result.rows.map(toResearchProvider);
    },

    async upsertResearchProvider(input) {
      const result = await pool.query<ResearchProviderRow>(
        `INSERT INTO research_providers (provider, key_cipher, key_last4, config_json)
         VALUES ($1, $2, $3, COALESCE($4::jsonb, '{}'::jsonb))
         ON CONFLICT (provider) DO UPDATE
           SET key_cipher = EXCLUDED.key_cipher,
               key_last4 = EXCLUDED.key_last4,
               config_json = COALESCE($4::jsonb, research_providers.config_json),
               updated_at = now()
         RETURNING *`,
        [
          input.provider,
          input.keyCipher ?? null,
          input.keyLast4 ?? null,
          input.config === undefined ? null : JSON.stringify(input.config),
        ],
      );
      return toResearchProvider(result.rows[0] as ResearchProviderRow);
    },

    // ── 大纲核实（FR-24.1；迁移 0054）─────────────────────────────────

    async createVerification(input: CreateVerificationInput) {
      const result = await pool.query<VerificationRow>(
        `INSERT INTO research_verifications (work_id, provider, outline_id, task_id)
         VALUES ($1, $2, $3::uuid, $4::uuid)
         RETURNING *`,
        [input.workId, input.provider, input.outlineId ?? null, input.taskId ?? null],
      );
      return toVerification(result.rows[0] as VerificationRow);
    },

    async getVerification(id) {
      const result = await pool.query<VerificationRow>(
        'SELECT * FROM research_verifications WHERE id = $1',
        [id],
      );
      const row = result.rows[0];
      return row === undefined ? null : toVerification(row);
    },

    async getLatestVerification(workId) {
      const result = await pool.query<VerificationRow>(
        `SELECT * FROM research_verifications
          WHERE work_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
        [workId],
      );
      const row = result.rows[0];
      return row === undefined ? null : toVerification(row);
    },

    async updateVerification(id, input: UpdateVerificationInput) {
      const hasAssertions = Object.prototype.hasOwnProperty.call(input, 'assertions');
      const hasFindings = Object.prototype.hasOwnProperty.call(input, 'findings');
      const hasStatus = Object.prototype.hasOwnProperty.call(input, 'status');
      const hasTask = Object.prototype.hasOwnProperty.call(input, 'taskId');
      const result = await pool.query<VerificationRow>(
        `UPDATE research_verifications
            SET assertions_json = CASE WHEN $2::boolean THEN $3::jsonb ELSE assertions_json END,
                findings_json = CASE WHEN $4::boolean THEN $5::jsonb ELSE findings_json END,
                status = CASE WHEN $6::boolean THEN $7 ELSE status END,
                task_id = CASE WHEN $8::boolean THEN $9::uuid ELSE task_id END,
                updated_at = now()
          WHERE id = $1
          RETURNING *`,
        [
          id,
          hasAssertions,
          JSON.stringify(input.assertions ?? []),
          hasFindings,
          JSON.stringify(input.findings ?? null),
          hasStatus,
          input.status ?? 'running',
          hasTask,
          input.taskId ?? null,
        ],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('research_verifications', `核实批 ${id} 不存在`);
      return toVerification(row);
    },

    async addVerificationItems(verificationId, items: readonly VerificationItemInput[]) {
      return inTransaction(pool, async (client) => {
        const verification = await client.query<{ id: string }>(
          'SELECT id FROM research_verifications WHERE id = $1 FOR UPDATE',
          [verificationId],
        );
        if (verification.rows[0] === undefined) {
          throw new StateConflictError('research_verifications', `核实批 ${verificationId} 不存在`);
        }
        for (const item of items) {
          await client.query(
            `INSERT INTO verification_items (verification_id, idx, query, title, url, snippet)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [verificationId, item.idx, item.query, item.title, item.url, item.snippet],
          );
        }
        const result = await client.query<VerificationItemRow>(
          'SELECT * FROM verification_items WHERE verification_id = $1 ORDER BY idx',
          [verificationId],
        );
        return result.rows.map(toVerificationItem);
      });
    },

    async listVerificationItems(verificationId) {
      const result = await pool.query<VerificationItemRow>(
        'SELECT * FROM verification_items WHERE verification_id = $1 ORDER BY idx',
        [verificationId],
      );
      return result.rows.map(toVerificationItem);
    },

    async decideVerificationFindings(verificationId, decisions) {
      return inTransaction(pool, async (client) => {
        const verification = await client.query<VerificationRow>(
          'SELECT * FROM research_verifications WHERE id = $1 FOR UPDATE',
          [verificationId],
        );
        const row = verification.rows[0];
        if (row === undefined) {
          throw new StateConflictError('research_verifications', `核实批 ${verificationId} 不存在`);
        }
        const findings = toVerificationFindings(row.findings_json);
        if (findings === null) {
          throw new StateConflictError(
            'research_verifications',
            '核实还没完成（没有发现清单），不能裁决',
          );
        }
        // 全有或全无：任一 assertionId 不在 findings 里 → 整批拒绝零副作用。
        const byId = new Map(findings.map((finding) => [finding.assertionId, finding]));
        for (const decision of decisions) {
          if (!byId.has(decision.assertionId)) {
            throw new StateConflictError(
              'research_verifications',
              `发现 ${decision.assertionId} 不属于本次核实，全部裁决未保存`,
            );
          }
          if (!(VERIFY_DECISIONS as readonly string[]).includes(decision.decision)) {
            throw new StateConflictError(
              'research_verifications',
              `裁决必须是 ${VERIFY_DECISIONS.join('/')}，全部裁决未保存`,
            );
          }
        }
        const updated = findings.map((finding) => {
          const hit = decisions.find((decision) => decision.assertionId === finding.assertionId);
          return hit === undefined ? finding : { ...finding, decision: hit.decision };
        });
        await client.query(
          `UPDATE research_verifications SET findings_json = $2::jsonb, updated_at = now() WHERE id = $1`,
          [verificationId, JSON.stringify(updated)],
        );
        return updated;
      });
    },

    async createOutlineChange(input: CreateOutlineChangeInput) {
      return inTransaction(pool, async (client) => {
        // 同作品同时只留一条待裁决：两条区可能重叠，采纳哪条都会覆盖另一条的假设。
        const pending = await client.query<{ id: string }>(
          `SELECT id FROM outline_change_requests WHERE work_id = $1 AND status = 'pending' LIMIT 1`,
          [input.workId],
        );
        if (pending.rows[0] !== undefined) {
          throw new StateConflictError(
            'outline_change_requests',
            '该作品已有一条待确认的改纲提案，请先裁决它再提新的',
          );
        }
        const inserted = await client.query<OutlineChangeRow>(
          `INSERT INTO outline_change_requests
             (work_id, proposed_at_chapter, original_json, proposed_json, affected_from_chapter, affected_to_chapter)
           VALUES ($1,$2,$3::jsonb,$4::jsonb,$5,$6) RETURNING *`,
          [
            input.workId,
            input.proposedAtChapter ?? null,
            JSON.stringify(chapterSnapshotToJson(input.original)),
            JSON.stringify(chapterSnapshotToJson(input.proposed)),
            input.affectedFromChapter,
            input.affectedToChapter,
          ],
        );
        const row = inserted.rows[0];
        if (row === undefined) throw new StateConflictError('outline_change_requests', '改纲提案插入失败');
        return toOutlineChange(row);
      });
    },

    async listOutlineChanges(workId, status) {
      const result =
        status === undefined
          ? await pool.query<OutlineChangeRow>(
              `SELECT * FROM outline_change_requests WHERE work_id = $1 ORDER BY created_at, id`,
              [workId],
            )
          : await pool.query<OutlineChangeRow>(
              `SELECT * FROM outline_change_requests WHERE work_id = $1 AND status = $2 ORDER BY created_at, id`,
              [workId, status],
            );
      return result.rows.map(toOutlineChange);
    },

    async getOutlineChange(id) {
      const result = await pool.query<OutlineChangeRow>(
        'SELECT * FROM outline_change_requests WHERE id = $1',
        [id],
      );
      const row = result.rows[0];
      return row === undefined ? null : toOutlineChange(row);
    },

    /**
     * 裁决改纲提案（FR-06.4：提议 → 确认 → 更新后续章纲 → 继续）。
     *
     * 采纳走的是与 `updateOutline` 相同的路子——**新建一个 draft 版本 + 把旧版标 superseded**，
     * 而不是就地改章纲：章纲是逐章执行的输入，覆盖式修改会让「改纲前正在写的那一版」消失。
     * 旧版的 `superseded` 与 L2 无下级需要失效（`updateOutline` 里 L2 的 descendantLevels 为空）
     * 这两点在这里同样成立。
     *
     * `original_json` 在这里第二次发挥作用：它是**采纳基线**。区间内容已与它不符，说明提案
     * 生成之后有人又动过纲，此时拒绝而不是拿提案覆盖别人的编辑——那正是 FR-06.4 要避免的事故。
     */
    async decideOutlineChange(id, input: DecideOutlineChangeInput) {
      return inTransaction(pool, async (client) => {
        const found = await client.query<OutlineChangeRow>(
          'SELECT * FROM outline_change_requests WHERE id = $1 FOR UPDATE',
          [id],
        );
        const request = found.rows[0];
        if (request === undefined) {
          throw new StateConflictError('outline_change_requests', `改纲提案 ${id} 不存在`);
        }
        if (request.status !== 'pending') {
          throw new StateConflictError('outline_change_requests', `提案 ${id} 已处理（${request.status}）`);
        }

        if (input.decision === 'reject') {
          const rejected = await client.query<OutlineChangeRow>(
            `UPDATE outline_change_requests
                SET status = 'rejected', decided_at = now(), updated_at = now()
              WHERE id = $1 RETURNING *`,
            [id],
          );
          const row = rejected.rows[0];
          if (row === undefined) throw new StateConflictError('outline_change_requests', '裁决回写失败');
          return toOutlineChange(row);
        }

        const applied =
          input.decision === 'partial'
            ? toChapterSnapshot(input.applied ?? [])
            : toChapterSnapshot(request.proposed_json);
        if (applied.length === 0) {
          throw new StateConflictError(
            'outline_change_requests',
            input.decision === 'partial' ? 'partial 采纳需要至少一条章纲' : '提案的 proposed 为空，无内容可采纳',
          );
        }

        const from = request.affected_from_chapter ?? 0;
        const to = request.affected_to_chapter ?? 0;
        if (to < from) {
          throw new StateConflictError(
            'outline_change_requests',
            `受影响区间不合法（${String(from)} → ${String(to)}）`,
          );
        }

        // 基线：作品当前的 L2 章纲（draft/confirmed 里版本最高的一份）。
        const baseResult = await client.query<OutlineRow>(
          `SELECT * FROM outlines
            WHERE work_id = $1 AND level = 'L2' AND status IN ('draft','confirmed')
            ORDER BY version DESC LIMIT 1`,
          [request.work_id],
        );
        const base = baseResult.rows[0];
        if (base === undefined) {
          throw new StateConflictError('outlines', '该作品还没有 L2 章纲，无法采纳改纲');
        }
        const chapters = await client.query<OutlineChapterRow>(
          'SELECT * FROM outline_chapters WHERE outline_id = $1 ORDER BY chapter_no',
          [base.id],
        );
        const inRange = chapters.rows.filter((row) => row.chapter_no >= from && row.chapter_no <= to);
        if (chapterKey(inRange.map(toChapterInput)) !== chapterKey(toChapterSnapshot(request.original_json))) {
          throw new StateConflictError(
            'outline_change_requests',
            `第 ${String(from)}–${String(to)} 章的章纲在提案之后被改动过，提案基线已不成立；请对照最新章纲重新提案`,
          );
        }

        // 区间语义按裁决分两种，混用会丢章：
        // · `accept` 整段换成提案——提案比区间短就是「删掉后面那几章」，这是改纲的正当操作；
        // · `partial` 只覆盖作者点名的章号，区间内他没提的章**保持原样**
        //   （partial 的含义是「我只接受一部分」，把没提的删掉等于替他做了他没做的决定）。
        // 两种情况下 applied 里出现的章号都以 applied 为准，否则 UNIQUE(outline_id, chapter_no) 会撞。
        const replaceRange = input.decision === 'accept';
        const appliedNos = new Set(applied.map((chapter) => chapter.chapterNo));
        const kept = chapters.rows.filter(
          (row) =>
            !(replaceRange && row.chapter_no >= from && row.chapter_no <= to) &&
            !appliedNos.has(row.chapter_no),
        );
        const merged = [...kept.map(toChapterInput), ...applied].sort(
          (left, right) => left.chapterNo - right.chapterNo,
        );

        const versionResult = await client.query<{ version: number }>(
          'SELECT COALESCE(MAX(version), 0) + 1 AS version FROM outlines WHERE work_id = $1 AND level = $2',
          [request.work_id, 'L2'],
        );
        const nextVersion = versionResult.rows[0]?.version ?? base.version + 1;
        const inserted = await client.query<OutlineRow>(
          `INSERT INTO outlines (work_id, level, version, status, parent_id, payload_json, outline_version_tag)
           VALUES ($1,'L2',$2,'draft',$3,$4::jsonb,$5) RETURNING *`,
          [
            request.work_id,
            nextVersion,
            base.parent_id,
            base.payload_json === null ? null : JSON.stringify(base.payload_json),
            `L2-v${String(nextVersion)}`,
          ],
        );
        const next = inserted.rows[0];
        if (next === undefined) throw new StateConflictError('outlines', '新章纲版本插入失败');
        await insertOutlineChapters(client, next.id, merged, 'draft');
        await client.query(`UPDATE outlines SET status = 'superseded', updated_at = now() WHERE id = $1`, [
          base.id,
        ]);

        const decided = await client.query<OutlineChangeRow>(
          `UPDATE outline_change_requests
              SET status = $2, applied_json = $3::jsonb, outline_id = $4, decided_at = now(), updated_at = now()
            WHERE id = $1 RETURNING *`,
          [
            id,
            input.decision === 'accept' ? 'accepted' : 'partial',
            JSON.stringify(chapterSnapshotToJson(applied)),
            next.id,
          ],
        );
        const row = decided.rows[0];
        if (row === undefined) throw new StateConflictError('outline_change_requests', '裁决回写失败');
        return toOutlineChange(row);
      });
    },

    async listMaterials(input: ListMaterialsInput) {
      const limit = Math.min(Math.max(input.limit ?? 20, 1), 100);
      const cursor = decodeCursor(input.cursor);
      const result = await pool.query<MaterialRow>(
        `SELECT * FROM materials
          WHERE work_id = $1 AND deleted_at IS NULL
            AND ($2::text IS NULL OR kind = $2)
            AND ($3::text[] IS NULL OR tags_json ?| $3::text[])
            AND ($4::timestamptz IS NULL OR (created_at, id) < ($4, $5::uuid))
          ORDER BY created_at DESC, id DESC LIMIT $6`,
        [
          input.workId,
          input.kind ?? null,
          input.tags === undefined || input.tags.length === 0 ? null : [...input.tags],
          cursor?.[0] ?? null,
          cursor?.[1] ?? '00000000-0000-0000-0000-000000000000',
          limit,
        ],
      );
      const last = result.rows[result.rows.length - 1];
      return {
        items: result.rows.map(toMaterial),
        nextCursor:
          result.rows.length === limit && last !== undefined
            ? encodeCursor([last.created_at.toISOString(), last.id])
            : null,
      } satisfies Page<MaterialRecord>;
    },

    async getMaterial(id) {
      const result = await pool.query<MaterialRow>(
        'SELECT * FROM materials WHERE id = $1 AND deleted_at IS NULL',
        [id],
      );
      const row = result.rows[0];
      return row === undefined ? null : toMaterial(row);
    },

    async createMaterial(input: CreateMaterialInput) {
      const result = await pool.query<MaterialRow>(
        `INSERT INTO materials (work_id, kind, title, content, tags_json, source_json)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb) RETURNING *`,
        [
          input.workId,
          input.kind,
          input.title ?? null,
          input.content,
          JSON.stringify(input.tags ?? []),
          input.source === undefined || input.source === null ? null : JSON.stringify(input.source),
        ],
      );
      return toMaterial(result.rows[0] as MaterialRow);
    },

    async updateMaterial(id, patch: UpdateMaterialInput) {
      const hasTitle = Object.prototype.hasOwnProperty.call(patch, 'title');
      const hasTags = Object.prototype.hasOwnProperty.call(patch, 'tags');
      const hasSource = Object.prototype.hasOwnProperty.call(patch, 'source');
      const result = await pool.query<MaterialRow>(
        `UPDATE materials
            SET kind = COALESCE($2::text, kind),
                title = CASE WHEN $3::boolean THEN $4::text ELSE title END,
                content = COALESCE($5::text, content),
                tags_json = CASE WHEN $6::boolean THEN $7::jsonb ELSE tags_json END,
                source_json = CASE WHEN $8::boolean THEN $9::jsonb ELSE source_json END,
                updated_at = now()
          WHERE id = $1 AND deleted_at IS NULL RETURNING *`,
        [
          id,
          patch.kind ?? null,
          hasTitle,
          patch.title ?? null,
          patch.content ?? null,
          hasTags,
          JSON.stringify(patch.tags ?? []),
          hasSource,
          patch.source === undefined || patch.source === null ? null : JSON.stringify(patch.source),
        ],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('materials', `素材 ${id} 不存在`);
      return toMaterial(row);
    },

    async deleteMaterial(id) {
      const result = await pool.query(
        'UPDATE materials SET deleted_at = now(), updated_at = now() WHERE id = $1 AND deleted_at IS NULL',
        [id],
      );
      if ((result.rowCount ?? 0) === 0) {
        throw new StateConflictError('materials', `素材 ${id} 不存在`);
      }
    },

    async getAppSettings() {
      const result = await pool.query<{ key: string; value_json: unknown }>(
        'SELECT key, value_json FROM app_settings ORDER BY key',
      );
      const settings: Record<string, unknown> = {};
      for (const row of result.rows) settings[row.key] = row.value_json;
      return settings;
    },

    async putAppSettings(patch) {
      return inTransaction(pool, async (client) => {
        for (const [key, value] of Object.entries(patch)) {
          await client.query(
            `INSERT INTO app_settings (key, value_json, updated_at) VALUES ($1, $2::jsonb, now())
             ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = now()`,
            [key, JSON.stringify(value)],
          );
        }
        const result = await client.query<{ key: string; value_json: unknown }>(
          'SELECT key, value_json FROM app_settings ORDER BY key',
        );
        const settings: Record<string, unknown> = {};
        for (const row of result.rows) settings[row.key] = row.value_json;
        return settings;
      });
    },

    async searchKnowledge(workId, query, limit) {
      const pattern = `%${query}%`;
      const result = await pool.query<{
        id: string;
        kind: KnowledgeHit['kind'];
        title: string;
        snippet: string;
        updated_at: Date;
      }>(
        `WITH latest_bible AS (
           SELECT id FROM story_bible WHERE work_id = $1 ORDER BY version DESC LIMIT 1
         )
         SELECT id, kind, title, snippet, updated_at FROM (
           SELECT bc.id, 'bible_character'::text AS kind, bc.name AS title,
                  COALESCE(bc.identity, '') || ' ' || COALESCE(bc.traits, '') AS snippet, bc.updated_at
             FROM bible_characters bc JOIN latest_bible lb ON lb.id = bc.bible_id
            WHERE bc.name ILIKE $2 OR bc.identity ILIKE $2 OR bc.traits ILIKE $2
           UNION ALL
           SELECT bw.id, 'bible_world', bw.name,
                  COALESCE(bw.rule, '') || ' ' || COALESCE(bw.taboo, ''), bw.updated_at
             FROM bible_world_rules bw JOIN latest_bible lb ON lb.id = bw.bible_id
            WHERE bw.name ILIKE $2 OR bw.rule ILIKE $2 OR bw.taboo ILIKE $2
           UNION ALL
           SELECT bt.id, 'bible_timeline', bt.label,
                  COALESCE(bt.event, ''), bt.updated_at
             FROM bible_timeline bt JOIN latest_bible lb ON lb.id = bt.bible_id
            WHERE bt.label ILIKE $2 OR bt.event ILIKE $2
           UNION ALL
           SELECT m.id, 'material', COALESCE(m.title, left(m.content, 24)),
                  left(m.content, 120), m.updated_at
             FROM materials m
            WHERE m.work_id = $1 AND m.deleted_at IS NULL
              AND (m.title ILIKE $2 OR m.content ILIKE $2)
         ) hits
         ORDER BY updated_at DESC LIMIT $3`,
        [workId, pattern, limit],
      );
      return result.rows.map(
        (row): KnowledgeHit => ({
          id: row.id,
          kind: row.kind,
          title: row.title,
          snippet: row.snippet,
          updatedAt: row.updated_at,
        }),
      );
    },
  };
}

