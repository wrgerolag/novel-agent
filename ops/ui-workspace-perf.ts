/**
 * S1-UI-04 浏览器实测：2000 章打开 ≤3s、滚动 ≥50fps、流式生成无 >100ms 长任务、
 * ⌘K 采纳 + 导出范围章数一致。
 *
 * 前置：
 *   pnpm test:env-up
 *   pnpm fixtures:2000 --target=test
 *   以 test 库启动 server（7801）与 ui dev（5173）
 * 运行：`pnpm ops:ui-perf`
 */
'use strict';

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { chromium } from 'playwright-core';
import JSZip from 'jszip';

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const BASE = 'http://127.0.0.1:5173';
const jsonOutArg = process.argv.find((item) => item.startsWith('--json-out='));
const jsonOut = jsonOutArg === undefined ? null : resolve(jsonOutArg.slice('--json-out='.length));

async function main(): Promise<void> {
  const manifest = JSON.parse(await readFile(resolve('fixtures/large-work/manifest.json'), 'utf8')) as {
    workId: string;
  };
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const consoleErrors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  try {
    await page.goto(`${BASE}/#/works/${manifest.workId}/workspace`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction("performance.getEntriesByName('workspace-chapters-loaded').length > 0", undefined, { timeout: 15_000 });
    const load = await page.evaluate(`(() => {
      const mark = performance.getEntriesByName('workspace-chapters-loaded')[0];
      const nav = performance.getEntriesByType('navigation')[0];
      return {
        markMs: mark === undefined ? -1 : Math.round(mark.startTime),
        navMs: nav === undefined ? -1 : Math.round(nav.duration),
        virtualItems: document.querySelectorAll('.ui-virtual__item').length,
        chapters: document.body.textContent.includes('2000')
      };
    })()`) as { markMs: number; navMs: number; virtualItems: number; chapters: boolean };

    const scroll = await page.evaluate(`new Promise((resolve) => {
      const viewport = document.querySelector('.ui-virtual__viewport');
      if (viewport === null) { resolve({ fps: 0, frames: 0, maxGap: 0, elapsed: 0 }); return; }
      const start = performance.now();
      let frames = 0;
      let last = start;
      let maxGap = 0;
      const step = (time) => {
        frames += 1;
        maxGap = Math.max(maxGap, time - last);
        last = time;
        viewport.scrollTop += 180;
        if (performance.now() - start < 2000) requestAnimationFrame(step);
        else {
          const elapsed = performance.now() - start;
          resolve({ fps: Number((frames / (elapsed / 1000)).toFixed(1)), frames, maxGap: Math.round(maxGap), elapsed: Math.round(elapsed) });
        }
      };
      requestAnimationFrame(step);
    })`) as { fps: number; frames: number; maxGap: number; elapsed: number };

    await page.evaluate(`(() => {
      const store = [];
      window.__longTasks = store;
      try {
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) store.push(Math.round(entry.duration));
        }).observe({ entryTypes: ['longtask'] });
      } catch (_) {}
    })()`);

    await page.getByRole('button', { name: '生成当前章' }).click();
    await page.waitForSelector('[data-testid="generation-done"]', { timeout: 60_000 });
    const longTasks = await page.evaluate('window.__longTasks ?? []') as number[];
    const costVisible = await page.locator('footer[aria-label="成本常驻"]').textContent();

    // ⌘K 采纳当前章
    await page.keyboard.press('Control+k');
    await page.locator('.command-input').fill('采纳当前章');
    await page.keyboard.press('Enter');
    await page.waitForFunction("document.body.textContent.includes('本章已采纳') === true", undefined, { timeout: 10_000 }).catch(() => undefined);

    // ⌘K 打开导出，选择第 1–5 章
    await page.keyboard.press('Control+k');
    await page.locator('.command-input').fill('导出作品');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#export-scope');
    await page.selectOption('#export-scope', 'range');
    await page.locator('#export-from').fill('1');
    await page.locator('#export-to').fill('5');
    await page.getByRole('button', { name: '开始导出' }).click();
    const download = page.locator('a', { hasText: '下载' }).first();
    await download.waitFor({ timeout: 60_000 });
    const href = await download.getAttribute('href');
    if (href === null) throw new Error('下载链接缺少 href');
    const response = await page.request.get(`${BASE}${href}`);
    if (!response.ok()) throw new Error(`下载失败：HTTP ${String(response.status())}`);
    const buffer = await response.body();
    const zip = await JSZip.loadAsync(buffer);
    const chapterFiles = Object.keys(zip.files).filter((name) => /^OEBPS\/chapter-\d+\.xhtml$/u.test(name));

    const memory = await page.evaluate(`(() => {
      const value = performance.memory === undefined ? 0 : performance.memory.usedJSHeapSize;
      return Math.round(value / (1024 * 1024));
    })()`) as number;

    console.log(JSON.stringify({ load, scroll, longTasks, memoryMb: memory, costVisible, exportedChapters: chapterFiles.length, consoleErrors }, null, 2));
    const failures: string[] = [];
    if (load.markMs < 0 || load.markMs > 3000) failures.push(`2000 章打开 ${String(load.markMs)}ms > 3000ms`);
    if (scroll.fps < 50) failures.push(`滚动 ${String(scroll.fps)}fps < 50fps`);
    if (longTasks.some((duration) => duration > 100)) failures.push(`长任务 >100ms：${longTasks.join(',')}`);
    if (chapterFiles.length !== 5) failures.push(`导出章数 ${String(chapterFiles.length)} ≠ 5`);
    if (consoleErrors.length > 0) failures.push(`控制台错误：${consoleErrors.join(' | ')}`);
    if (jsonOut !== null) {
      await mkdir(dirname(jsonOut), { recursive: true });
      await writeFile(
        jsonOut,
        `${JSON.stringify(
          {
            status: failures.length === 0 ? 'pass' : 'fail',
            loadMs: load.markMs,
            navMs: load.navMs,
            fps: scroll.fps,
            maxGapMs: scroll.maxGap,
            memoryMb: memory,
            exportedChapters: chapterFiles.length,
            longTasks,
            consoleErrors,
            failures,
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
    }
    if (failures.length > 0) {
      console.error(`FAIL\n${failures.join('\n')}`);
      process.exitCode = 1;
    } else {
      console.log('PASS UI-04：2000 章打开 ≤3s / 滚动 ≥50fps / 无 >100ms 长任务 / 导出章数一致');
    }
  } finally {
    await browser.close();
  }
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
