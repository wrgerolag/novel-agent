/**
 * 契约测试（审查 S-09）：错误码与事件名必须在登记表内。
 *
 * 扫描的是源码字面量，不是运行期调用——目的是让「随手新造一个 E_XXX」在 PR 阶段失败，
 * 而不是等到前端把内部术语显示给作者时才发现。
 *
 * 两条断言：
 * 1. `packages/**` 内所有 `'E_XXX'` 字面量都能在 `ERROR_CODES` 找到；
 * 2. `events.record({ name: 'xxx' })` 的事件名都在 `EVENT_NAMES` 内。
 */
'use strict';

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ERROR_CODES, EVENT_NAMES } from '@novel/shared-types';

/** 本文件在 packages/server/src/contracts/ → 仓库根往上四级。 */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const PACKAGES_DIR = join(REPO_ROOT, 'packages');
const REGISTRY_FILE = join('shared-types', 'src', 'contracts', 'registry.ts');

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist' || entry === '.turbo') continue;
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      sourceFiles(full, out);
      continue;
    }
    if (!entry.endsWith('.ts')) continue;
    if (entry.endsWith('.test.ts') || entry.endsWith('.d.ts')) continue;
    out.push(full);
  }
  return out;
}

describe('错误码 / 事件名契约', () => {
  const files = sourceFiles(PACKAGES_DIR);

  it('源码里的 E_XXX 字面量全部已登记', () => {
    const registered = new Set(Object.keys(ERROR_CODES));
    const unknown = new Map<string, string[]>();
    for (const file of files) {
      if (file.endsWith(REGISTRY_FILE)) continue;
      const text = readFileSync(file, 'utf8');
      for (const match of text.matchAll(/'E_[A-Z0-9_]+'/gu)) {
        const code = match[0].slice(1, -1);
        if (registered.has(code)) continue;
        const list = unknown.get(code) ?? [];
        if (list.length < 3) list.push(file.replace(REPO_ROOT, ''));
        unknown.set(code, list);
      }
    }
    expect([...unknown.entries()]).toEqual([]);
  });

  it('events.record 的事件名全部已登记', () => {
    const registered = new Set<string>(EVENT_NAMES);
    const unknown = new Map<string, string[]>();
    for (const file of files) {
      if (file.endsWith(REGISTRY_FILE)) continue;
      const text = readFileSync(file, 'utf8');
      // 只认 `record({ ... name: 'xxx' ... })` 这一段；其它 name 字段（模型名、库名）不在此列。
      for (const block of text.matchAll(/record\(\{[\s\S]{0,400}?name:\s*'([a-z][a-z0-9_]*)'/gu)) {
        const name = block[1] as string;
        if (registered.has(name)) continue;
        const list = unknown.get(name) ?? [];
        if (list.length < 3) list.push(file.replace(REPO_ROOT, ''));
        unknown.set(name, list);
      }
    }
    expect([...unknown.entries()]).toEqual([]);
  });
});
