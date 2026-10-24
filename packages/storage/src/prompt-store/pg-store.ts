/**
 * 提示词版本库 PG 实现（S2-AI-02）。
 */
'use strict';

import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { StateConflictError } from '../repository/errors';
import type {
  PromptAbTestRecord,
  PromptCalibrationRecord,
  PromptLayerCode,
  PromptStore,
  PromptTemplateRecord,
  PromptVersionRecord,
  ResolvedPromptLayer,
} from './types';

interface Queryable {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<{ rows: R[]; rowCount: number | null }>;
}

interface TemplateRow extends Record<string, unknown> {
  id: string;
  layer: PromptLayerCode;
  key: string;
  name: string | null;
  scope: 'global' | 'work';
  work_id: string | null;
  status: 'active' | 'archived';
  current_version_id: string | null;
  created_at: Date;
  updated_at: Date;
}

interface VersionRow extends Record<string, unknown> {
  id: string;
  template_id: string;
  version_no: number;
  content: string;
  content_hash: string;
  params_json: Record<string, unknown> | null;
  purity_result_json: Record<string, unknown> | null;
  created_by: 'user' | 'seed' | 'import';
  created_at: Date;
}

const toTemplate = (row: TemplateRow): PromptTemplateRecord => ({
  id: row.id,
  layer: row.layer,
  key: row.key,
  name: row.name,
  scope: row.scope,
  workId: row.work_id,
  status: row.status,
  currentVersionId: row.current_version_id,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const toVersion = (row: VersionRow): PromptVersionRecord => ({
  id: row.id,
  templateId: row.template_id,
  versionNo: row.version_no,
  content: row.content,
  contentHash: row.content_hash,
  params: row.params_json,
  purityResult: row.purity_result_json,
  createdBy: row.created_by,
  createdAt: row.created_at,
});

function contentHashOf(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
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

async function readVersion(q: Queryable, id: string): Promise<PromptVersionRecord | null> {
  const result = await q.query<VersionRow>('SELECT * FROM prompt_versions WHERE id = $1', [id]);
  const row = result.rows[0];
  return row === undefined ? null : toVersion(row);
}

export function createPromptStore(pool: Pool): PromptStore {
  return {
    async listTemplates(workId) {
      const result = await pool.query<TemplateRow>(
        `SELECT * FROM prompt_templates
          WHERE scope = 'global' OR ($1::uuid IS NOT NULL AND work_id = $1)
          ORDER BY layer, scope DESC, key`,
        [workId ?? null],
      );
      const items = [];
      for (const row of result.rows) {
        const template = toTemplate(row);
        const currentVersion =
          template.currentVersionId === null ? null : await readVersion(pool, template.currentVersionId);
        items.push({ ...template, currentVersion });
      }
      return { items };
    },

    async getTemplate(id) {
      const result = await pool.query<TemplateRow>('SELECT * FROM prompt_templates WHERE id = $1', [id]);
      const row = result.rows[0];
      return row === undefined ? null : toTemplate(row);
    },

    async createTemplate(input) {
      const result = await pool.query<TemplateRow>(
        `INSERT INTO prompt_templates (layer, key, name, scope, work_id)
         VALUES ($1, $2, $3, $4, $5) RETURNING *`,
        [input.layer, input.key, input.name ?? null, input.scope, input.workId ?? null],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('prompt_templates', '模板插入失败');
      return toTemplate(row);
    },

    async listVersions(templateId) {
      const result = await pool.query<VersionRow>(
        'SELECT * FROM prompt_versions WHERE template_id = $1 ORDER BY version_no DESC',
        [templateId],
      );
      return result.rows.map(toVersion);
    },

    async getVersion(id) {
      return readVersion(pool, id);
    },

    async createVersion(input) {
      return inTransaction(pool, async (client) => {
        const templateResult = await client.query<TemplateRow>(
          'SELECT * FROM prompt_templates WHERE id = $1 FOR UPDATE',
          [input.templateId],
        );
        const template = templateResult.rows[0];
        if (template === undefined) {
          throw new StateConflictError('prompt_templates', `模板 ${input.templateId} 不存在`);
        }
        const hash = contentHashOf(input.content);
        // 内容完全相同 → 复用已有版本（不制造重复版本）。
        const existing = await client.query<VersionRow>(
          'SELECT * FROM prompt_versions WHERE template_id = $1 AND content_hash = $2',
          [input.templateId, hash],
        );
        const reusable = existing.rows[0];
        if (reusable !== undefined) {
          if (input.activate !== false) {
            await client.query(
              'UPDATE prompt_templates SET current_version_id = $2, updated_at = now() WHERE id = $1',
              [input.templateId, reusable.id],
            );
          }
          return toVersion(reusable);
        }
        const inserted = await client.query<VersionRow>(
          `INSERT INTO prompt_versions
             (template_id, version_no, content, content_hash, params_json, purity_result_json, created_by)
           SELECT $1, COALESCE(MAX(version_no), 0) + 1, $2, $3, $4::jsonb, $5::jsonb, $6
             FROM prompt_versions WHERE template_id = $1
           RETURNING *`,
          [
            input.templateId,
            input.content,
            hash,
            input.params === undefined || input.params === null ? null : JSON.stringify(input.params),
            input.purityResult === undefined || input.purityResult === null
              ? null
              : JSON.stringify(input.purityResult),
            input.createdBy ?? 'user',
          ],
        );
        const version = inserted.rows[0];
        if (version === undefined) throw new StateConflictError('prompt_versions', '版本插入失败');
        if (input.activate !== false) {
          await client.query(
            'UPDATE prompt_templates SET current_version_id = $2, updated_at = now() WHERE id = $1',
            [input.templateId, version.id],
          );
        }
        return toVersion(version);
      });
    },

    async setCurrentVersion(templateId, versionId) {
      return inTransaction(pool, async (client) => {
        const version = await client.query<VersionRow>(
          'SELECT * FROM prompt_versions WHERE id = $1 AND template_id = $2',
          [versionId, templateId],
        );
        if (version.rows[0] === undefined) {
          throw new StateConflictError('prompt_versions', `版本 ${versionId} 不属于模板 ${templateId}`);
        }
        const updated = await client.query<TemplateRow>(
          'UPDATE prompt_templates SET current_version_id = $2, updated_at = now() WHERE id = $1 RETURNING *',
          [templateId, versionId],
        );
        const row = updated.rows[0];
        if (row === undefined) throw new StateConflictError('prompt_templates', `模板 ${templateId} 不存在`);
        return toTemplate(row);
      });
    },

    async resolveLayers(workId) {
      // 作品模板优先：同 (layer,key) 有 work 版本时覆盖 global。
      // 只解析「每层的主模板」——L4 还有 outline/continuation 等任务模板，
      // 若不按 key 过滤，DISTINCT ON (layer,key) 的多行会按 layer 互相覆盖，
      // 章节正文会拿到章纲模板（批次 3 已踩过）。任务模板请用 listTemplates 按 key 取。
      const result = await pool.query<TemplateRow & { version_no: number; content: string; params_json: Record<string, unknown> | null }>(
        `SELECT DISTINCT ON (t.layer, t.key)
                t.*, v.version_no, v.content, v.params_json
           FROM prompt_templates t
           JOIN prompt_versions v ON v.id = t.current_version_id
          WHERE t.status = 'active'
            AND t.key IN ('L1.system', 'L2.style', 'L3.samples', 'L4.chapter_draft',
                          'L5.negative', 'L6.detection', 'L7.eval')
            AND (t.scope = 'global' OR t.work_id = $1)
          ORDER BY t.layer, t.key,
                   CASE WHEN t.scope = 'work' THEN 0 ELSE 1 END`,
        [workId],
      );
      const layers: Partial<Record<PromptLayerCode, ResolvedPromptLayer>> = {};
      for (const row of result.rows) {
        layers[row.layer] = {
          templateId: row.id,
          versionId: row.current_version_id as string,
          versionNo: row.version_no,
          content: row.content,
          params: row.params_json,
          scope: row.scope,
        };
      }
      return layers;
    },

    async listCalibrations(modelId) {
      const result = await pool.query<{
        model_id: string;
        layer: PromptLayerCode;
        version_id: string | null;
        temperature: string | null;
        top_p: string | null;
        negative_list_version: string | null;
        score: string | null;
        updated_at: Date;
      }>(
        `SELECT model_id, layer, version_id, temperature::text, top_p::text,
                negative_list_version, score::text, updated_at
           FROM prompt_calibrations WHERE model_id = $1 ORDER BY layer`,
        [modelId],
      );
      return result.rows.map(
        (row): PromptCalibrationRecord => ({
          modelId: row.model_id,
          layer: row.layer,
          versionId: row.version_id,
          temperature: row.temperature === null ? null : Number(row.temperature),
          topP: row.top_p === null ? null : Number(row.top_p),
          negativeListVersion: row.negative_list_version,
          score: row.score === null ? null : Number(row.score),
          updatedAt: row.updated_at,
        }),
      );
    },

    async upsertCalibration(input) {
      const result = await pool.query<{
        model_id: string;
        layer: PromptLayerCode;
        version_id: string | null;
        temperature: string | null;
        top_p: string | null;
        negative_list_version: string | null;
        score: string | null;
        updated_at: Date;
      }>(
        `INSERT INTO prompt_calibrations
           (model_id, layer, version_id, temperature, top_p, negative_list_version, score)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (model_id, layer) DO UPDATE SET
           version_id = COALESCE(EXCLUDED.version_id, prompt_calibrations.version_id),
           temperature = COALESCE(EXCLUDED.temperature, prompt_calibrations.temperature),
           top_p = COALESCE(EXCLUDED.top_p, prompt_calibrations.top_p),
           negative_list_version = COALESCE(EXCLUDED.negative_list_version, prompt_calibrations.negative_list_version),
           score = COALESCE(EXCLUDED.score, prompt_calibrations.score),
           updated_at = now()
         RETURNING model_id, layer, version_id, temperature::text, top_p::text,
                   negative_list_version, score::text, updated_at`,
        [
          input.modelId,
          input.layer,
          input.versionId ?? null,
          input.temperature ?? null,
          input.topP ?? null,
          input.negativeListVersion ?? null,
          input.score ?? null,
        ],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('prompt_calibrations', '校准写入失败');
      return {
        modelId: row.model_id,
        layer: row.layer,
        versionId: row.version_id,
        temperature: row.temperature === null ? null : Number(row.temperature),
        topP: row.top_p === null ? null : Number(row.top_p),
        negativeListVersion: row.negative_list_version,
        score: row.score === null ? null : Number(row.score),
        updatedAt: row.updated_at,
      };
    },

    async createAbTest(input) {
      const result = await pool.query<AbRow>(
        `INSERT INTO prompt_ab_tests (chapter_id, version_a, version_b)
         VALUES ($1, $2, $3) RETURNING *`,
        [input.chapterId, input.versionA, input.versionB],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('prompt_ab_tests', 'A/B 记录插入失败');
      return toAb(row);
    },

    async setAbGenerations(id, input) {
      const result = await pool.query<AbRow>(
        `UPDATE prompt_ab_tests
            SET result_a_generation_id = COALESCE($2, result_a_generation_id),
                result_b_generation_id = COALESCE($3, result_b_generation_id)
          WHERE id = $1 RETURNING *`,
        [id, input.a ?? null, input.b ?? null],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('prompt_ab_tests', `A/B 记录 ${id} 不存在`);
      return toAb(row);
    },

    async chooseAb(id, input) {
      const result = await pool.query<AbRow>(
        `UPDATE prompt_ab_tests SET chosen = $2, reason = $3 WHERE id = $1 RETURNING *`,
        [id, input.chosen, input.reason ?? null],
      );
      const row = result.rows[0];
      if (row === undefined) throw new StateConflictError('prompt_ab_tests', `A/B 记录 ${id} 不存在`);
      return toAb(row);
    },

    async getAbTest(id) {
      const result = await pool.query<AbRow>('SELECT * FROM prompt_ab_tests WHERE id = $1', [id]);
      const row = result.rows[0];
      return row === undefined ? null : toAb(row);
    },
  };
}

interface AbRow extends Record<string, unknown> {
  id: string;
  chapter_id: string;
  version_a: string | null;
  version_b: string | null;
  result_a_generation_id: string | null;
  result_b_generation_id: string | null;
  chosen: boolean | null;
  reason: string | null;
  created_at: Date;
}

const toAb = (row: AbRow): PromptAbTestRecord => ({
  id: row.id,
  chapterId: row.chapter_id,
  versionA: row.version_a,
  versionB: row.version_b,
  resultAGenerationId: row.result_a_generation_id,
  resultBGenerationId: row.result_b_generation_id,
  chosen: row.chosen,
  reason: row.reason,
  createdAt: row.created_at,
});
