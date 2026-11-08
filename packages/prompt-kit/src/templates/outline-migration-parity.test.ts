/**
 * 迁移里的模板内容与 prompt-kit 内置常量必须逐字一致。
 *
 * 项目口径是「库里有模板走库，缺失才回落内置常量」，两处一旦漂移，
 * 新机（走迁移）与老机（走回落）拿到的提示词就不一样，而这类差异只在生成结果里才暴露。
 * 这里做纯文本比对：按 key 取**最后一次**播种它的迁移（倒序扫 migrations），
 * 再还原 E'' 转义与常量逐字对比——新增迁移只改模板时无需再改本文件。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  L4_CONTINUATION_TEMPLATE_V2,
  L4_OUTLINE_CANDIDATES_TEMPLATE_V1,
  L4_OUTLINE_EXPAND_TEMPLATE_V1,
  L4_OUTLINE_REFINE_TEMPLATE_V1,
  L4_OUTLINE_TEMPLATE_V2,
  L4_SUGGEST_TEMPLATES,
} from './l1-l5';

/** 相对本文件定位迁移目录（测试的工作目录随运行方式变化，不能依赖 cwd）。 */
const migrationsDir = fileURLToPath(
  new URL('../../../../packages/storage/src/migrations/', import.meta.url),
);

/** 文件名倒序 = 新迁移优先；只认 `.sql`，README 等不参与。 */
const migrationFiles = readdirSync(migrationsDir)
  .filter((name) => name.endsWith('.sql'))
  .sort()
  .reverse();

/**
 * E'...' 还原：\n 转换行、\' 转单引号、\\\\ 转反斜杠（与生成脚本同一逆运算）。
 * 行尾一律按 LF 比：TS 源里混有 CRLF，而迁移播种写的是 LF——`\r\n` 与 `\n` 对模型等价，
 * 真正要比的是文字与条数，不能让编辑器行尾设置把这条门禁变成随机红。
 */
function unescapePgE(raw: string): string {
  return raw.replace(/\\n/g, '\n').replace(/\\'/g, "'").replace(/\\\\/g, '\\').replace(/\r\n/g, '\n');
}

/** 按 VALUES 元组定位：key → 模板名 → E'...'，避免文件头 down 注释里的同名 key 抢先匹配。 */
function contentForKey(key: string): string {
  for (const file of migrationFiles) {
    const sql = readFileSync(join(migrationsDir, file), 'utf8');
    const pattern = new RegExp(`'${key}',\\s*'[^']*',\\s*E'((?:\\\\.|[^'])*)'`, 'u');
    const match = pattern.exec(sql);
    if (match !== null) return unescapePgE(match[1] ?? '');
  }
  throw new Error(`所有迁移里都找不到 ${key} 的播种内容`);
}

/** 与 contentForKey 同一行尾口径，供常量侧比较前归一。 */
function lf(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

describe('迁移与内置常量逐字一致（取最后一次播种）', () => {
  it('L4.outline', () => {
    expect(contentForKey('L4.outline')).toBe(lf(L4_OUTLINE_TEMPLATE_V2));
  });

  it('L4.outline_candidates', () => {
    expect(contentForKey('L4.outline_candidates')).toBe(lf(L4_OUTLINE_CANDIDATES_TEMPLATE_V1));
  });

  it('L4.outline_refine', () => {
    expect(contentForKey('L4.outline_refine')).toBe(lf(L4_OUTLINE_REFINE_TEMPLATE_V1));
  });

  it('L4.outline_expand', () => {
    expect(contentForKey('L4.outline_expand')).toBe(lf(L4_OUTLINE_EXPAND_TEMPLATE_V1));
  });

  it('L4.continuation', () => {
    expect(contentForKey('L4.continuation')).toBe(lf(L4_CONTINUATION_TEMPLATE_V2));
  });

  it('L4.suggest_next_beats', () => {
    expect(contentForKey('L4.suggest_next_beats')).toBe(lf(L4_SUGGEST_TEMPLATES.next_beats.content));
  });

  it('L4.suggest_add_action', () => {
    expect(contentForKey('L4.suggest_add_action')).toBe(lf(L4_SUGGEST_TEMPLATES.add_action.content));
  });

  it('大纲族四条保留了中文与 4000 字口径，且带上了章末收束的新口径（防止只改常量漏改迁移）', () => {
    for (const key of ['L4.outline', 'L4.outline_candidates', 'L4.outline_refine', 'L4.outline_expand']) {
      const content = contentForKey(key);
      expect(content).toContain('简体中文');
      expect(content).toContain('4000');
    }
    expect(contentForKey('L4.outline')).toContain('章末收束');
    expect(contentForKey('L4.outline')).not.toContain('必须是未解答的问题');
  });
});
