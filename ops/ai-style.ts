/**
 * S3-AI-01 / S3-AI-02：AI 文风风险离线入口（FR-23）。
 *
 * 用法：
 *   pnpm style:check   --text=fixtures/style/golden-01.txt --calibration=bench/style/calibration-v1.json
 *   pnpm style:baseline --corpus=bench/style/corpus-v1 --out=bench/style/calibration-v1.json
 *   pnpm eval:style    --corpus=bench/style/corpus-v1 [--previous=bench/reports/<date>-ai-style-v1.json]
 *
 * 默认不因指标 fail 退出 1；只有 `--strict` 才把 fail 当门禁。P0 只报告，P1 只跑回归门禁。
 */
'use strict';

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { basename, dirname, resolve } from 'node:path';

import {
  buildAiStyleCalibration,
  computeAiStyleReport,
  scoreAiStyleSamples,
} from '../packages/ai-engine/src/style/ai-style';
import type { AiStyleCalibration, AiStyleSample } from '../packages/ai-engine/src/style/ai-style';
import {
  ADVERSARIAL_TRANSFORMS,
  correlateStyleScores,
  computeStyleMetricsSummary,
  computeStyleSlices,
  judgeStyleGates,
  judgeStyleRegressions,
  parseCorpusManifest,
  renderAdversarialReport,
  renderStyleCorrelationReport,
  renderStyleReport,
  summarizeDegradation,
} from '../packages/eval/src/aistyle';
import { backTranslate } from '../packages/eval/src/aistyle';
import type {
  AdversarialCase,
  BackTranslator,
  StyleCorrelationRow,
  StyleMetrics,
} from '../packages/eval/src/aistyle';

function argOf(name: string, fallback = ''): string {
  const prefix = `--${name}=`;
  const found = process.argv.find((item) => item.startsWith(prefix));
  return found === undefined ? fallback : found.slice(prefix.length);
}

function mode(): 'check' | 'baseline' | 'eval' | 'adversarial' | 'correlation' {
  const value = argOf('mode', 'eval');
  if (value === 'check' || value === 'baseline' || value === 'eval' || value === 'adversarial' || value === 'correlation') {
    return value;
  }
  throw new Error(`未知 mode：${value}`);
}

function readPhrases(path: string): string[] | undefined {
  if (path === '') return undefined;
  const parsed: unknown = JSON.parse(readFileSync(resolve(process.cwd(), path), 'utf8'));
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
    throw new Error(`词表必须是 JSON 字符串数组：${path}`);
  }
  return parsed as string[];
}

function corpusPath(): string {
  const manifest = argOf('manifest');
  if (manifest !== '') return resolve(process.cwd(), manifest);
  const corpus = argOf('corpus');
  if (corpus === '') return '';
  const absolute = resolve(process.cwd(), corpus);
  return absolute.toLowerCase().endsWith('.json') ? absolute : resolve(absolute, 'manifest.json');
}

function loadCorpus(): { readonly hash: string; readonly samples: readonly AiStyleSample[] } {
  const absolute = corpusPath();
  if (absolute === '') throw new Error('请提供 --manifest= 或 --corpus=');
  const manifest = parseCorpusManifest(JSON.parse(readFileSync(absolute, 'utf8')));
  const loaded: AiStyleSample[] = manifest.samples.map((sample) => ({
    id: sample.id,
    label: sample.label,
    workId: sample.workId,
    text: readFileSync(resolve(dirname(absolute), sample.textFile), 'utf8'),
    ...(sample.genre === undefined ? {} : { genre: sample.genre }),
    ...(sample.model === undefined ? {} : { model: sample.model }),
    ...(sample.promptVersion === undefined ? {} : { promptVersion: sample.promptVersion }),
  }));
  return { hash: manifest.hash, samples: loaded };
}

function computeOptions(): {
  negativePhrases?: readonly string[];
  modelPhrases?: readonly string[];
} {
  const negativePhrases = readPhrases(argOf('negatives'));
  const modelPhrases = readPhrases(argOf('model-phrases'));
  return {
    ...(negativePhrases === undefined ? {} : { negativePhrases }),
    ...(modelPhrases === undefined ? {} : { modelPhrases }),
  };
}

function parseCalibration(raw: unknown): AiStyleCalibration {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('校准文件根节点必须是对象');
  }
  const value = raw as Record<string, unknown>;
  if (value.version !== 'ai-style-calibration-v1') {
    throw new Error('校准文件版本不符：需要 ai-style-calibration-v1（用 style:baseline 重新生成）');
  }
  if (typeof value.corpusHash !== 'string' || value.band === undefined) {
    throw new Error('校准文件缺少 corpusHash / band');
  }
  return value as unknown as AiStyleCalibration;
}

function calibrationPath(): AiStyleCalibration {
  const path = argOf('calibration', argOf('baseline'));
  if (path !== '') return parseCalibration(JSON.parse(readFileSync(resolve(process.cwd(), path), 'utf8')));
  const { hash, samples } = loadCorpus();
  return buildAiStyleCalibration(samples, { corpusHash: hash, compute: computeOptions() });
}

function writeFile(target: string, content: string): void {
  const absolute = resolve(process.cwd(), target);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content, 'utf8');
  process.stdout.write(`写入 ${basename(absolute)}\n`);
}

function runCheck(): void {
  const textPath = argOf('text');
  if (textPath === '') throw new Error('--text= 必填');
  const text = readFileSync(resolve(process.cwd(), textPath), 'utf8');
  const report = computeAiStyleReport(text, calibrationPath(), computeOptions());
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  const out = argOf('out');
  if (out === '') process.stdout.write(serialized);
  else writeFile(out, serialized);
}

function runBaseline(): void {
  const { hash, samples } = loadCorpus();
  const calibration = buildAiStyleCalibration(samples, { corpusHash: hash, compute: computeOptions() });
  writeFile(argOf('out', 'bench/style/calibration-v1.json'), `${JSON.stringify(calibration, null, 2)}\n`);
  process.stdout.write(
    [
      `语料 ${String(samples.length)} 段（human=${String(calibration.cv.humanN)}, ai=${String(calibration.cv.aiN)}，作品 ${String(calibration.cv.works)} 个）`,
      `打分方法：${calibration.activeMethod}`,
      `交叉验证：F0 AUC=${String(calibration.cv.aucF0 ?? '-')} → F1 AUC=${String(calibration.cv.aucF1 ?? '-')}（Δ ${String(calibration.cv.deltaAuc ?? '-')}，启用线 ${String(calibration.cv.minGain)}）`,
      `判据：${calibration.cv.note}`,
      '',
    ].join('\n'),
  );
}

function previousPath(): string {
  const explicit = argOf('previous');
  if (explicit !== '' && explicit !== 'auto') return resolve(process.cwd(), explicit);
  if (explicit !== 'auto') return '';
  // nightly：`--previous=auto` 取 bench/reports 里最新一份 *-ai-style-v1.json，
  // 避免每次手工拼日期、也避免把不存在的路径当「没有上一轮」。
  const dir = resolve(process.cwd(), 'bench/reports');
  if (!existsSync(dir)) return '';
  const candidates = readdirSync(dir)
    .filter((name) => name.endsWith('-ai-style-v1.json'))
    .sort()
    .reverse();
  const newest = candidates[0];
  return newest === undefined ? '' : resolve(dir, newest);
}

function previousMetrics(path: string): { readonly metrics: StyleMetrics; readonly corpusHash: string } | null {
  if (path === '' || !existsSync(resolve(process.cwd(), path))) return null;
  const parsed = JSON.parse(readFileSync(resolve(process.cwd(), path), 'utf8')) as {
    metrics?: StyleMetrics;
    corpusHash?: string;
  };
  if (parsed.metrics === undefined) return null;
  return { metrics: parsed.metrics, corpusHash: parsed.corpusHash ?? '' };
}

function runEval(): void {
  const { hash, samples } = loadCorpus();
  const calibration = calibrationPath();
  const scored = scoreAiStyleSamples(samples, {
    calibration,
    compute: computeOptions(),
    crossValidation: new Set(samples.map((sample) => sample.workId)).size >= 2,
  });
  const metrics = computeStyleMetricsSummary(scored);
  const gates = judgeStyleGates(scored, metrics);
  const slices = computeStyleSlices(scored);
  const previousFile = previousPath();
  const previous = previousMetrics(previousFile);
  const regressions = previous === null
    ? undefined
    : judgeStyleRegressions({
        previous: previous.metrics,
        current: metrics,
        previousCorpusHash: previous.corpusHash,
        currentCorpusHash: hash,
      });
  const generatedAt = new Date().toISOString();
  const reportPath = resolve(process.cwd(), argOf('out', `bench/reports/${generatedAt.slice(0, 10)}-ai-style-v1.md`));
  const jsonPath = resolve(process.cwd(), argOf('json-out', reportPath.replace(/\.md$/u, '.json')));
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(
    reportPath,
    renderStyleReport({
      corpusHash: hash,
      generatedAt,
      metrics,
      gates,
      slices,
      sampleCount: scored.length,
      scoringMethod: calibration.activeMethod,
      calibrationNote: calibration.cv.note,
      ...(regressions === undefined ? {} : { regressions }),
    }),
    'utf8',
  );
  writeFileSync(
    jsonPath,
    `${JSON.stringify(
      {
        corpusHash: hash,
        generatedAt,
        scoringMethod: calibration.activeMethod,
        calibrationNote: calibration.cv.note,
        metrics,
        gates,
        slices,
        ...(regressions === undefined ? {} : { regressions }),
        samples: scored,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  process.stdout.write(
    [
      `样本：${String(scored.length)}（human=${String(metrics.humanN)}, ai=${String(metrics.aiN)}）`,
      `打分方法：${calibration.activeMethod} — ${calibration.cv.note}`,
      `AUC：${String(metrics.auc ?? '-')}（${metrics.aucCi === null ? '样本不足' : metrics.aucCi.join(', ')}）`,
      `TPR@5%：${String(metrics.tprAt5 ?? '-')}`,
      `人类 high：${String(metrics.humanHighRate ?? '-')}`,
      ...(regressions === undefined
        ? [
            argOf('previous') === ''
              ? '回归门禁：未要求对比（nightly 用 --previous=auto）'
              : '回归门禁：--previous=auto 在 bench/reports 下没找到上一轮 *-ai-style-v1.json（本轮是首轮）',
          ]
        : regressions.map((row) => `回归 ${row.metric}：${row.conclusion}（${row.reason}）`)),
      `报告：${reportPath}`,
      '',
    ].join('\n'),
  );
  const failed = gates.some((gate) => gate.conclusion === 'fail') || (regressions ?? []).some((row) => row.conclusion === 'fail');
  if (process.argv.includes('--strict') && failed) process.exitCode = 1;
}

function scoreText(text: string, calibration: AiStyleCalibration): { score: number; band: string } {
  const report = computeAiStyleReport(text, calibration, computeOptions());
  return { score: report.score, band: report.band };
}

async function loadTranslator(): Promise<BackTranslator | null> {
  const path = argOf('translator');
  if (path === '') return null;
  const absolute = resolve(process.cwd(), path);
  if (!existsSync(absolute)) throw new Error(`翻译器模块不存在：${path}`);
  const module = (await import(pathToFileURL(absolute).href)) as { createTranslator?: () => BackTranslator };
  const create = module.createTranslator;
  if (create === undefined) throw new Error(`${path} 必须导出 createTranslator(): { name, toPivot, fromPivot }`);
  return create();
}

async function runAdversarial(): Promise<void> {
  const { hash, samples } = loadCorpus();
  const calibration = calibrationPath();
  const targets = samples.filter((sample) => sample.label === 'ai');
  const donors = samples.filter((sample) => sample.label === 'human');
  if (targets.length === 0 || donors.length === 0) {
    throw new Error('对抗集需要同时具备 ai 与 human 样本（donor 取 human）');
  }
  const cases: AdversarialCase[] = [];
  for (const [index, sample] of targets.entries()) {
    const before = scoreText(sample.text, calibration);
    for (const [name, transform] of Object.entries(ADVERSARIAL_TRANSFORMS)) {
      const attacked = transform(sample.text, { donor: donors[index % donors.length]?.text ?? '', seed: index + 1 });
      if (attacked.trim() === '') continue;
      const after = scoreText(attacked, calibration);
      cases.push({
        sampleId: sample.id,
        transform: name,
        before: before.score,
        after: after.score,
        beforeBand: before.band,
        afterBand: after.band,
      });
    }
  }

  // 翻译回译：只在显式注入外部翻译器时参与；否则如实标 skipped，不伪造这一族。
  const translator = await loadTranslator();
  const skipped: string[] = [];
  if (translator === null) {
    skipped.push('back_translation（需 --translator=<导出 createTranslator 的模块>，未注入即跳过，不伪造）');
  } else {
    for (const sample of targets) {
      const before = scoreText(sample.text, calibration);
      const restored = await backTranslate(sample.text, translator);
      const after = scoreText(restored, calibration);
      cases.push({
        sampleId: sample.id,
        transform: `back_translation:${translator.name}`,
        before: before.score,
        after: after.score,
        beforeBand: before.band,
        afterBand: after.band,
      });
    }
  }

  const rows = summarizeDegradation(cases);
  const generatedAt = new Date().toISOString();
  const reportPath = resolve(process.cwd(), argOf('out', `bench/reports/${generatedAt.slice(0, 10)}-ai-style-adversarial-v1.md`));
  const jsonPath = resolve(process.cwd(), argOf('json-out', reportPath.replace(/\.md$/u, '.json')));
  writeFile(reportPath, renderAdversarialReport({
    corpusHash: hash,
    generatedAt,
    scoringMethod: calibration.activeMethod,
    rows,
    skipped,
  }));
  writeFileSync(jsonPath, `${JSON.stringify({ corpusHash: hash, generatedAt, scoringMethod: calibration.activeMethod, rows, skipped, cases }, null, 2)}\n`, 'utf8');
  process.stdout.write(
    [
      `对抗样本：${String(targets.length)} 段 × ${String(Object.keys(ADVERSARIAL_TRANSFORMS).length)} 族（实际成案 ${String(cases.length)} 条）`,
      ...rows.map((row) => `${row.transform}：${String(row.meanBefore)} → ${String(row.meanAfter)}（Δ ${String(row.delta)}，仍 ≥55 占 ${String(row.keptHighRate)}）`),
      ...skipped,
      `报告：${reportPath}`,
      '',
    ].join('\n'),
  );
}

function runCorrelation(): void {
  const path = argOf('input');
  if (path === '') throw new Error('关联分析需要 --input=<章节关联数据 json>');
  const parsed = JSON.parse(readFileSync(resolve(process.cwd(), path), 'utf8')) as {
    rows?: StyleCorrelationRow[];
  } | StyleCorrelationRow[];
  const rows = Array.isArray(parsed) ? parsed : parsed.rows;
  if (!Array.isArray(rows) || rows.length === 0) throw new Error('input 里没有章节关联数据');
  const result = correlateStyleScores(rows, { ...(argOf('min-chapters') === '' ? {} : { minChapters: Number(argOf('min-chapters')) }) });
  const generatedAt = new Date().toISOString();
  const reportPath = resolve(process.cwd(), argOf('out', `bench/reports/${generatedAt.slice(0, 10)}-ai-style-correlation-v1.md`));
  writeFile(reportPath, renderStyleCorrelationReport(result, { generatedAt, corpusHash: argOf('corpus-hash', 'n/a') }));
  writeFile(
    reportPath.replace(/\.md$/u, '.json'),
    `${JSON.stringify({ generatedAt, result }, null, 2)}\n`,
  );
  process.stdout.write(
    [
      `章节：${String(result.chapters)}（修改率可比 ${String(result.withModificationRate)}，盲评可比 ${String(result.withBlindRating)}）`,
      ...result.pairs.map((pair) => `${pair.metric} ρ=${String(pair.rho ?? '-')} → ${pair.conclusion}（${pair.reason}）`),
      `代理指标：${result.proxyRisk ? '命中' : '未命中'} — ${result.proxyNote}`,
      `结论：${result.conclusion}`,
      `报告：${reportPath}`,
      '',
    ].join('\n'),
  );
  if (process.argv.includes('--strict') && result.proxyRisk) process.exitCode = 1;
}

const selected = mode();
if (selected === 'check') runCheck();
else if (selected === 'baseline') runBaseline();
else if (selected === 'correlation') runCorrelation();
else if (selected === 'adversarial') void runAdversarial();
else runEval();
