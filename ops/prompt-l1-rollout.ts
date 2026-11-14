#!/usr/bin/env tsx
/**
 * ops/prompt-l1-rollout —— L1 / L2 新版本的按作品灰度开关（P0-2 + 3c）。
 *
 * 0068（L1.system v2）与 0069（L2.style v2）都只插版本、不切全局 current（风格漂移止损）。
 * 本脚本提供三种动作（`--layer=L1|L2`，默认 L1）：
 *   1) 无参数 / --status              ：打印全局两版与各作品 work 级状态（只读）
 *   2) --work-id=<uuid>                ：按作品灰度，插入 work 级模板并指向 v2 内容
 *   3) --work-id=<uuid> --rollback     ：该作品 work 级切回 v1 口径（L1=内置 v1 常量；L2=全局当前版本内容，不删历史版本）
 *   4) --activate-global               ：把全局 current 切到 v2（全量生效，UI 可一键回滚）
 *
 * 所有写操作都按 content_hash 幂等；不删除任何历史版本。
 *
 * 用法：
 *   pnpm tsx ops/prompt-l1-rollout.ts --target=dev --work-id=<uuid>
 *   pnpm tsx ops/prompt-l1-rollout.ts --target=dev --layer=L2 --work-id=<uuid>
 */
'use strict';

import { loadConfig } from '@novel/server';
import { createPgPool, type PgPool } from '@novel/storage';
import { L1_SYSTEM_TEMPLATE, L2_STYLE_TEMPLATE_V2 } from '@novel/prompt-kit';

import { parseTarget, resolveTargetUrl } from './lib/db-target';

const V1_L1_CONTENT = '你是小说主笔，只写当前章节；保持人物、时间线与世界观一致。';

interface TemplateRow {
  readonly id: string;
  readonly scope: string;
  readonly work_id: string | null;
  readonly current_version_id: string | null;
}
interface VersionRow {
  readonly id: string;
  readonly version_no: number;
  readonly content: string;
}

function arg(name: string): string | null {
  const hit = process.argv.slice(2).find((item) => item.startsWith(`--${name}=`));
  return hit === undefined ? null : hit.slice(`--${name}=`.length);
}
function has(name: string): boolean {
  return process.argv.slice(2).includes(`--${name}`);
}

/** 层参数 → 该层的 key / v2 内容 / work 级模板名。只支持 L1、L2（其它层没有「v2 灰度」语义）。 */
function resolveLayer(): { layer: 'L1' | 'L2'; key: string; v2Content: string; workName: string } {
  const layer = arg('layer') ?? 'L1';
  if (layer === 'L2') {
    return { layer, key: 'L2.style', v2Content: L2_STYLE_TEMPLATE_V2, workName: '文风（作品灰度 v2）' };
  }
  if (layer === 'L1') {
    return { layer, key: 'L1.system', v2Content: L1_SYSTEM_TEMPLATE, workName: '系统提示（主笔 · 作品灰度 v2）' };
  }
  throw new Error(`--layer 只支持 L1 或 L2（收到 ${layer}）`);
}

async function globalTemplate(pool: PgPool, key: string): Promise<TemplateRow | null> {
  return pool
    .query<TemplateRow>(
      "SELECT id, scope, work_id, current_version_id FROM prompt_templates WHERE scope='global' AND key=$1 LIMIT 1",
      [key],
    )
    .then((result) => result.rows[0] ?? null);
}

async function versionsOf(pool: PgPool, templateId: string): Promise<VersionRow[]> {
  return pool
    .query<VersionRow>(
      'SELECT id, version_no, content FROM prompt_versions WHERE template_id = $1 ORDER BY version_no',
      [templateId],
    )
    .then((result) => result.rows);
}

async function workTemplate(pool: PgPool, key: string, workId: string): Promise<TemplateRow | null> {
  return pool
    .query<TemplateRow>(
      "SELECT id, scope, work_id, current_version_id FROM prompt_templates WHERE scope='work' AND work_id=$1 AND key=$2 LIMIT 1",
      [workId, key],
    )
    .then((result) => result.rows[0] ?? null);
}

async function ensureWorkVersion(pool: PgPool, templateId: string, content: string): Promise<string> {
  const hashResult = await pool.query<{ hash: string }>(
    'SELECT encode(digest($1::text, \'sha256\'), \'hex\') AS hash',
    [content],
  );
  const hash = hashResult.rows[0]?.hash ?? '';
  const existing = await pool.query<{ id: string }>(
    'SELECT id FROM prompt_versions WHERE template_id=$1 AND content_hash=$2 LIMIT 1',
    [templateId, hash],
  );
  const found = existing.rows[0];
  if (found !== undefined) return found.id;
  const inserted = await pool.query<{ id: string }>(
    `INSERT INTO prompt_versions (template_id, version_no, content, content_hash, created_by)
     VALUES ($1, COALESCE((SELECT max(version_no) FROM prompt_versions WHERE template_id=$1),0)+1, $2, $3, 'import')
     RETURNING id`,
    [templateId, content, hash],
  );
  const row = inserted.rows[0];
  if (row === undefined) throw new Error('插入 prompt_versions 失败');
  return row.id;
}

async function main(): Promise<void> {
  const target = parseTarget(process.argv.slice(2));
  const { layer, key, v2Content, workName } = resolveLayer();
  const config = loadConfig();
  const pool = createPgPool(resolveTargetUrl(config, target));
  try {
    const global = await globalTemplate(pool, key);
    if (global === null) throw new Error(`全局 ${key} 模板不存在（先跑 0068/0069 对应迁移）`);
    const versions = await versionsOf(pool, global.id);
    const v2 = versions.find((row) => row.content === v2Content) ?? null;
    const current = versions.find((row) => row.id === global.current_version_id) ?? null;

    const workId = arg('work-id');
    if (has('activate-global')) {
      if (v2 === null) throw new Error(`未找到 ${key} 的 v2 版本（先跑对应迁移）`);
      await pool.query('UPDATE prompt_templates SET current_version_id=$1, updated_at=now() WHERE id=$2', [
        v2.id,
        global.id,
      ]);
      process.stdout.write(
        `${JSON.stringify({ ok: true, action: 'activate-global', layer, versionNo: v2.version_no }, null, 2)}\n`,
      );
      return;
    }

    if (workId !== null && has('rollback')) {
      const work = await workTemplate(pool, key, workId);
      if (work === null) {
        process.stdout.write(
          `${JSON.stringify({ ok: true, action: 'rollback', note: `无 work 级 ${key}，本就走全局` }, null, 2)}\n`,
        );
        return;
      }
      // 回滚目标口径：L1 用内置 v1 常量；L2 用**全局当前版本的内容**（L2 没有「唯一 v1 常量」，
      // 全局 current 就是作者此前在用的那份口径）
      const rollbackContent = layer === 'L2' ? (current?.content ?? '') : V1_L1_CONTENT;
      if (rollbackContent === '') throw new Error('全局 current 无内容，无法回滚');
      const rollbackVersionId = await ensureWorkVersion(pool, work.id, rollbackContent);
      await pool.query('UPDATE prompt_templates SET current_version_id=$1, updated_at=now() WHERE id=$2', [
        rollbackVersionId,
        work.id,
      ]);
      process.stdout.write(
        `${JSON.stringify({ ok: true, action: 'rollback', layer, workId, versionId: rollbackVersionId }, null, 2)}\n`,
      );
      return;
    }

    if (workId !== null) {
      if (v2 === null) throw new Error(`未找到 ${key} 的 v2 版本（先跑对应迁移）`);
      let work = await workTemplate(pool, key, workId);
      if (work === null) {
        const inserted = await pool.query<{ id: string }>(
          `INSERT INTO prompt_templates (layer, key, name, scope, work_id, status)
           VALUES ($1, $2, $3, 'work', $4, 'active')
           ON CONFLICT DO NOTHING RETURNING id`,
          [layer, key, workName, workId],
        );
        work = await workTemplate(pool, key, workId);
        if (work === null && inserted.rows[0] === undefined) {
          throw new Error(`创建 work 级 ${key} 模板失败`);
        }
      }
      if (work === null) throw new Error(`创建 work 级 ${key} 模板后仍查不到`);
      const versionId = await ensureWorkVersion(pool, work.id, v2Content);
      await pool.query('UPDATE prompt_templates SET current_version_id=$1, updated_at=now() WHERE id=$2', [
        versionId,
        work.id,
      ]);
      process.stdout.write(
        `${JSON.stringify({ ok: true, action: 'rollout', layer, workId, templateId: work.id, versionId }, null, 2)}\n`,
      );
      return;
    }

    // 默认只读状态
    const workRows = await pool.query<{ work_id: string }>(
      "SELECT work_id FROM prompt_templates WHERE scope='work' AND key=$1",
      [key],
    );
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          action: 'status',
          layer,
          key,
          target,
          globalCurrentVersionNo: current?.version_no ?? null,
          globalV2Present: v2 !== null,
          globalV2IsCurrent: v2?.id === global.current_version_id,
          workLevelCount: workRows.rows.length,
          note: 'v2 默认不生效；按作品用 --work-id，全量用 --activate-global，回退用 --rollback 或 UI 版本历史',
        },
        null,
        2,
      )}\n`,
    );
  } finally {
    await pool.end().catch(() => undefined);
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(`prompt-l1-rollout 失败：${(error as Error).message}\n`);
  process.exit(1);
});
