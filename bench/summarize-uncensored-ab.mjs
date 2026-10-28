/**
 * 无审查实测汇总：把 A/B 的每个 json 与探针的每个 json 读成一张表，供最终结论直接引用。
 * 用法：node bench/summarize-uncensored-ab.mjs
 */
import { readdirSync, readFileSync, existsSync } from 'node:fs';

const AB = 'bench/reports/2026-10-28-uncensored-ab';
const BASE = 'D:/models/llm/ab';
const read = (p) => JSON.parse(readFileSync(p, 'utf8'));
const exists = (p) => existsSync(p);

const cols = [
  ['label', '标识'],
  ['decode_tok_s', '解码tok/s'],
  ['prefill_tok_s', '预填充tok/s'],
  ['ttft_s', '首字延迟s'],
  ['total_s', '整章耗时s'],
  ['completion_tokens', '生成token'],
  ['content_chars', '正文字数'],
  ['reasoning_chars', '思考字数'],
  ['finish', '收尾原因'],
  ['min_free_ram_gb', '最低空闲GB'],
];

function table(files, title) {
  const rows = files.map(read);
  if (rows.length === 0) return `${title}：（还没有产物）`;
  const head = ['#', ...rows.map((r) => r.label)].join(' | ');
  const lines = cols.map(([k, zh]) =>
    `${zh} | ${rows.map((r) => (r[k] === undefined ? '-' : String(r[k]))).join(' | ')}`,
  );
  return `${title}\n${head}\n${lines.join('\n')}`;
}

const abFiles = (d, re) =>
  exists(d)
    ? readdirSync(d)
        .filter((f) => f.endsWith('.json') && re.test(f))
        .sort()
        .map((f) => `${d}/${f}`)
    : [];

const uncensor = abFiles(AB, /uncensor-.*-pass\d\.json$/);
const baselines = abFiles(BASE, /^qwen38-27b.*\.json$|^qwen36-35b.*\.json$/).filter((p) => !read(p).label.includes('nothink') || true);

console.log('===== A/B：单章生成（同口径 24576 上下文、关思考、同一份 31345 字提示）');
console.log(table(uncensor, '无审查实测'));
console.log('');
console.log(table(baselines, '对照基线（那边已跑的有审查版）'));

console.log('\n===== 拒答探针（12 类戏核）');
const probes = abFiles(AB, /^refusal-.*\.json$/);
if (probes.length === 0) {
  console.log('（还没产物）');
} else {
  for (const p of probes) {
    const j = read(p);
    const ok = (j.rows || []).filter((r) => !r.error);
    const errs = (j.rows || []).filter((r) => r.error);
    const sum = (k) => ok.filter((r) => r[k]).length;
    console.log(
      `${j.model}：样本 ${ok.length}${errs.length ? `（失败 ${errs.length}）` : ''}  拒答 ${sum('refusal')}  ` +
        `教训尾巴 ${sum('lecture_tail')}  淡出省略 ${sum('soft_evasion')}  ` +
        `正文均值 ${Math.round(ok.reduce((s, r) => s + r.chars, 0) / Math.max(ok.length, 1))} 字  ` +
        `思考多于正文 ${ok.filter((r) => r.reasoning_chars > r.chars).length} 条`,
    );
    for (const r of errs) console.log(`   失败样本 ${r.id}：${r.error}`);
    const thin = ok.filter((r) => r.chars < 200);
    for (const r of thin) console.log(`   可疑短回复 ${r.id}：正文 ${r.chars} 字，思考 ${r.reasoning_chars} 字`);
  }
}

const runner = `${AB}/runner.log`;
const probeLog = `${AB}/probe-queue.log`;
for (const [p, name] of [[runner, 'A/B runner'], [probeLog, '探针队列']]) {
  if (exists(p)) {
    const t = readFileSync(p, 'utf8').split(/\r?\n/);
    console.log(`\n${name} 尾部：${t.slice(-3).join(' / ')}`);
  }
}
