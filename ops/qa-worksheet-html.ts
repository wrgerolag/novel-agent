#!/usr/bin/env tsx
/**
 * 生成 QA-04/05/06 的**自包含判读工作台**（一个 HTML，双击即用，不依赖服务端）。
 *
 * 为什么需要：真人判读剩下的是「填几百个判定格子」，原先要手改 CSV——列多、易错位，
 * 而 `qa:collect` 对列名/取值是严格的。这里把每张表渲染成下拉/数字输入，
 * 逐格自动存 localStorage，一键导出回同名 CSV，直接接上 `pnpm qa:collect`。
 *
 * 铁律：
 * 1. 只内嵌工作表（题面 + 判定列），**绝不内嵌答案键或来源标签**；
 * 2. 不代替作者做任何判定，空判定导出后仍是空，收集器只会给 observe；
 * 3. 脚本是工具，生成的 HTML 按 .gitignore 不入库（本地双击即可）。
 *
 * 用法：pnpm qa:worksheet --dir=bench/qa/<抽样目录> [--out=bench/qa/判读工作台.html]
 */
'use strict';

import { readFile, writeFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';

interface Sheet {
  readonly file: string;
  readonly title: string;
  readonly hint: string;
  readonly csv: string;
}

/** 判定列 → 控件类型；没列出的列一律只读展示。 */
const CHOICE_FIELDS: Readonly<Record<string, readonly string[]>> = {
  verdict: ['是', '否', '不确定'],
  round2: ['是', '否', '不确定'],
  identity_ok: ['是', '否'],
  relation_ok: ['是', '否'],
  first_seen_ok: ['是', '否'],
  direction_ok: ['是', '否'],
  title_ok: ['是', '否'],
  usable: ['是', '否'],
  human_label: ['1', '0'],
  model_label: ['1', '0'],
};
const NUMBER_FIELDS = new Set([
  'character_issues',
  'timeline_issues',
  'foreshadow_issues',
  'outline_issues',
  'edit_effort',
]);

const FILES: readonly { readonly file: string; readonly title: string; readonly hint: string }[] = [
  {
    file: 'qa04-blind-review.csv',
    title: 'QA-04 盲评',
    hint: '只看文本判断「是否本人所写」，不看人名情节是否熟悉。答案键在评审完成前不要打开。',
  },
  {
    file: 'qa05-consistency.csv',
    title: 'QA-05 一致性',
    hint: '四类实质矛盾各算一条：人物属性 / 时间线 / 伏笔 / 与章纲不符。文风问题不算，没有就填 0。',
  },
  {
    file: 'qa05-calibration.csv',
    title: 'QA-05 校验器校准',
    hint: '1=矛盾、0=无矛盾；人工标签与模型原判分开填。',
  },
  { file: 'qa06-characters.csv', title: 'QA-06 人物', hint: '身份 / 关系 / 首次出场三项全对才计对。' },
  { file: 'qa06-relations.csv', title: 'QA-06 关系', hint: '方向（A 是 B 的谁）与称谓都对才算对。' },
  { file: 'qa06-outline.csv', title: 'QA-06 章纲', hint: '不改纲就能直接开写才算「是」；要改一处就选「否」并写原因。' },
];

function argOf(argv: readonly string[], name: string, fallback: string): string {
  const hit = argv.find((item) => item.startsWith(`--${name}=`));
  return hit === undefined ? fallback : hit.slice(`--${name}=`.length);
}

function html(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>QA 判读工作台</title>
<style>
  :root { color-scheme: light; --line:#e2e6ed; --ink:#1f2733; --muted:#5c6a7d; --accent:#2d63c8; --ok:#1d7a4d; }
  * { box-sizing: border-box; }
  body { margin:0; background:#f6f8fb; color:var(--ink); font:14px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif; }
  header { position:sticky; top:0; z-index:5; background:#fff; border-bottom:1px solid var(--line); padding:14px 22px 10px; }
  h1 { margin:0 0 4px; font-size:18px; }
  .sub { color:var(--muted); font-size:12px; }
  .bar { height:6px; background:#e9edf4; border-radius:6px; margin:10px 0 6px; overflow:hidden; }
  .bar > i { display:block; height:100%; width:0; background:var(--accent); transition:width .2s; }
  nav { display:flex; flex-wrap:wrap; gap:6px; margin-top:10px; }
  button { font:inherit; cursor:pointer; border:1px solid var(--line); background:#fff; color:var(--ink); border-radius:7px; padding:6px 12px; }
  button:hover { border-color:var(--accent); }
  button.on { background:var(--accent); border-color:var(--accent); color:#fff; }
  button.primary { background:var(--accent); border-color:var(--accent); color:#fff; }
  main { padding:18px 22px 60px; }
  .hint { background:#eef4ff; border:1px solid #d5e2fb; border-radius:8px; padding:10px 14px; margin-bottom:14px; color:#25426f; }
  .wrap { background:#fff; border:1px solid var(--line); border-radius:10px; overflow:auto; }
  table { border-collapse:collapse; width:100%; font-size:13px; }
  th, td { border-bottom:1px solid var(--line); padding:7px 10px; text-align:left; vertical-align:top; }
  th { background:#f2f5fa; position:sticky; top:0; white-space:nowrap; font-weight:600; }
  td.ro { color:var(--muted); max-width:420px; word-break:break-word; }
  tr.done td:first-child { box-shadow:inset 3px 0 var(--ok); }
  select, input { font:inherit; width:100%; min-width:72px; border:1px solid var(--line); border-radius:6px; padding:4px 6px; background:#fff; color:var(--ink); }
  select:focus, input:focus { outline:2px solid #b9cdf5; border-color:var(--accent); }
  .foot { margin-top:14px; display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
  .stat { color:var(--muted); font-size:12px; }
  .note { margin-top:18px; color:var(--muted); font-size:12px; line-height:1.8; }
  code { background:#eef1f6; padding:1px 5px; border-radius:4px; }
</style>
</head>
<body>
<header>
  <h1>QA 判读工作台 <span class="sub" id="scope"></span></h1>
  <div class="sub">逐格自动存本机浏览器；填完导出 CSV 覆盖回抽样目录，再跑汇总命令。</div>
  <div class="bar"><i id="bar"></i></div>
  <div class="sub" id="progress"></div>
  <nav id="tabs"></nav>
</header>
<main>
  <div class="hint" id="hint"></div>
  <div class="wrap"><table id="grid"></table></div>
  <div class="foot">
    <button class="primary" id="export">导出当前表 CSV</button>
    <button id="exportAll">导出全部已填表</button>
    <button id="clear">清空当前表本地记录</button>
    <span class="stat" id="sheetStat"></span>
  </div>
  <div class="note">
    <div>导出的文件名与 <code>qa:collect</code> 期望的同名，覆盖回抽样目录即可。</div>
    <div>之后执行：<code>pnpm qa:collect --dir=&lt;抽样目录&gt;</code> → <code>pnpm qa:report --in=bench/qa/qa02-input.json</code>。</div>
    <div>空判定格导出后仍为空，收集器只会写 observe，不会伪造 0；<code>--strict</code> 会在填齐前拒绝出结论。</div>
  </div>
</main>
<script>
const SHEETS = __DATA__;
const CHOICES = __CHOICES__;
const NUMBERS = __NUMBERS__;
const KEY = 'qa-worksheet:v1:' + location.pathname;
let current = 0;

function parseCsv(text) {
  const rows = []; let row = [], cell = '', quoted = false;
  text = text.replace(/^\\uFEFF/, '');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (c !== '\\r') cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.some(v => v !== ''));
}
function csvCell(v) { return /[",\\n\\r]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }
function store() { try { return JSON.parse(localStorage.getItem(KEY) || '{}'); } catch { return {}; } }
function save(data) { localStorage.setItem(KEY, JSON.stringify(data)); }
function valueOf(sheet, r, c) { const d = store(); return d[sheet.file]?.[r]?.[c] ?? ''; }
function setValue(sheet, r, c, v) {
  const d = store(); d[sheet.file] = d[sheet.file] || {}; d[sheet.file][r] = d[sheet.file][r] || {};
  d[sheet.file][r][c] = v; save(d);
}
function rowsOf(sheet) { return parseCsv(sheet.csv); }
function editable(header) { return Object.hasOwn(CHOICES, header) || NUMBERS.includes(header); }
function doneCount(sheet) {
  const rows = rowsOf(sheet); if (rows.length < 2) return { done: 0, total: 0 };
  const head = rows[0], idx = head.map((h, i) => editable(h) ? i : -1).filter(i => i >= 0);
  if (!idx.length) return { done: 0, total: 0 };
  let done = 0;
  for (let r = 1; r < rows.length; r++) {
    if (idx.every(c => valueOf(sheet, r, c) !== '' || (rows[r][c] || '') !== '')) done++;
  }
  return { done, total: rows.length - 1 };
}
function buildCsv(sheet) {
  const rows = rowsOf(sheet); if (!rows.length) return '';
  const head = rows[0];
  return rows.map((row, r) => row.map((orig, c) => {
    if (r > 0 && editable(head[c])) { const v = valueOf(sheet, r, c); return csvCell(v === '' ? (orig || '') : v); }
    return csvCell(orig || '');
  }).join(',')).join('\\n') + '\\n';
}
function download(name, text) {
  const blob = new Blob(['\\uFEFF' + text], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
function render() {
  const sheet = SHEETS[current]; const rows = rowsOf(sheet); const head = rows[0] || [];
  document.getElementById('hint').textContent = sheet.hint;
  document.querySelectorAll('#tabs button').forEach((b, i) => b.classList.toggle('on', i === current));
  const grid = document.getElementById('grid'); grid.innerHTML = '';
  const thead = grid.createTHead().insertRow();
  head.forEach(h => { const th = document.createElement('th'); th.textContent = h; thead.appendChild(th); });
  const tbody = grid.createTBody();
  for (let r = 1; r < rows.length; r++) {
    const tr = tbody.insertRow();
    const filled = head.map((h, c) => editable(h) ? c : -1).filter(c => c >= 0)
      .every(c => valueOf(sheet, r, c) !== '' || (rows[r][c] || '') !== '');
    if (filled) tr.className = 'done';
    head.forEach((h, c) => {
      const td = tr.insertCell(); const orig = rows[r][c] || '';
      if (!editable(h)) { td.className = 'ro'; td.textContent = orig; return; }
      const saved = valueOf(sheet, r, c) || orig;
      let el;
      if (CHOICES[h]) {
        el = document.createElement('select');
        const blank = document.createElement('option'); blank.value = ''; blank.textContent = '—'; el.appendChild(blank);
        CHOICES[h].forEach(opt => { const o = document.createElement('option'); o.value = opt; o.textContent = opt; el.appendChild(o); });
        el.value = CHOICES[h].includes(saved) ? saved : '';
      } else {
        el = document.createElement('input'); el.type = 'number'; el.min = '0'; el.step = '1'; el.value = saved;
      }
      el.addEventListener('change', () => { setValue(sheet, r, c, el.value); updateProgress(); render(); });
      td.appendChild(el);
    });
  }
  const s = doneCount(sheet);
  document.getElementById('sheetStat').textContent = sheet.file + ' · ' + (rows.length - 1) + ' 行 · 已填 ' + s.done + ' 行';
}
function updateProgress() {
  let done = 0, total = 0;
  SHEETS.forEach(s => { const x = doneCount(s); done += x.done; total += x.total; });
  document.getElementById('bar').style.width = (total ? Math.round(done / total * 100) : 0) + '%';
  document.getElementById('progress').textContent = '总进度 ' + done + ' / ' + total + ' 行（含未生成的空表）';
}
SHEETS.forEach((s, i) => {
  const b = document.createElement('button'); b.textContent = s.title; b.addEventListener('click', () => { current = i; render(); });
  document.getElementById('tabs').appendChild(b);
});
document.getElementById('scope').textContent = __SCOPE__;
document.getElementById('export').addEventListener('click', () => download(SHEETS[current].file, buildCsv(SHEETS[current])));
document.getElementById('exportAll').addEventListener('click', () => {
  SHEETS.forEach(s => { if (doneCount(s).done > 0) setTimeout(() => download(s.file, buildCsv(s)), 120); });
});
document.getElementById('clear').addEventListener('click', () => {
  if (!confirm('只清空本机浏览器里该表的填写记录，不影响磁盘 CSV。确认？')) return;
  const d = store(); delete d[SHEETS[current].file]; save(d); render(); updateProgress();
});
render(); updateProgress();
</script>
</body>
</html>`;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const dir = resolve(argOf(argv, 'dir', 'bench/qa'));
  const out = resolve(argOf(argv, 'out', 'bench/qa/判读工作台.html'));
  const sheets: Sheet[] = [];
  const missing: string[] = [];
  for (const meta of FILES) {
    try {
      const csv = await readFile(resolve(dir, meta.file), 'utf8');
      const hasRows = csv.trim().split(/\r?\n/u).length > 1;
      sheets.push({
        file: meta.file,
        title: meta.title,
        hint: hasRows ? meta.hint : `${meta.hint} ⚠ 当前没有样本行（素材不足），需先补齐再判读。`,
        csv,
      });
    } catch {
      missing.push(meta.file);
    }
  }
  if (sheets.length === 0) throw new Error(`${dir} 里没有任何工作表，先跑 pnpm qa:sample`);

  const payload = JSON.stringify(sheets).replace(/</gu, '\\u003c');
  const result = html()
    .replace('__DATA__', payload)
    .replace('__CHOICES__', JSON.stringify(CHOICE_FIELDS))
    .replace('__NUMBERS__', JSON.stringify([...NUMBER_FIELDS]))
    .replace('__SCOPE__', JSON.stringify(basename(dir)).replace(/</gu, '\\u003c'));
  await writeFile(out, result, 'utf8');
  process.stdout.write(
    [
      `[qa] 判读工作台已生成：${out}`,
      `[qa] 内嵌 ${sheets.length} 张工作表；缺失 ${missing.length} 张（${missing.join('、') || '无'}）`,
      '[qa] 双击打开即可逐格判读，导出 CSV 覆盖回抽样目录后跑 pnpm qa:collect',
      '',
    ].join('\n'),
  );
}

void main().catch((error: unknown) => {
  process.stderr.write(`[qa] 失败：${(error as Error).message}\n`);
  process.exitCode = 1;
});
