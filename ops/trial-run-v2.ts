/**
 * S2-DLV-01 试运行 2：50 章 / 约 15 万字的全流程 + 多模型流水线 + 成本/预算 + 导出。
 *
 * 模型：**本地 OpenAI 兼容 fake server**（127.0.0.1:7897），因此走真实 resolver/计价/流式链路，
 * 但**零外部网络**：
 * - writer-fast：每章 3000 字；
 * - memory-long：逐章约束包；第 25 章注入一次 500（验证「记忆降级但章节仍成功」）；
 * - auditor-pro：全书巡检返回 1 条 issue。
 *
 * 用法：pnpm exec tsx ops/trial-run-v2.ts
 * 产物：`bench/reports/{date}-trial-run-v2.md` + `.trial-run-v2.json`
 */
'use strict';

import { createServer, type Server } from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { loadConfig } from '@novel/server';
import { createChapterRuntime } from '@novel/server/chapter/runtime';
import { createLogger } from '@novel/server/logger';
import { createTransferRuntime } from '@novel/server/transfer/runtime';
import {
  MIGRATIONS_DIR,
  MemoryVault,
  createAuthoringStore,
  createRepositories,
  createTransferStore,
  runMigrations,
} from '@novel/storage';
import { Pool } from 'pg';

import { parseTarget, resolveTargetUrl } from './lib/db-target';

const CHAPTERS = 50;
// 目标：计字口径（去标点/空白）约 3000 字/章 → 50 章 ≈ 15 万字
const WORDS_PER_CHAPTER = 3_200;
const TITLE = '试运行 2 · 记忆之城';


interface Counters {
  memoryCalls: number;
  memoryDegradedInjected: boolean;
  writerCalls: number;
  auditCalls: number;
}

const counters: Counters = {
  memoryCalls: 0,
  memoryDegradedInjected: false,
  writerCalls: 0,
  auditCalls: 0,
};

function chapterText(no: number): string {
  const base = `第 ${String(no)} 章。雨落在旧档案馆的瓦上，林晚把第 ${String(no)} 份档案摊开。`;
  const body = `${base}沈鸦站在窗边，没有回头。她说，这份档案不该存在。林晚没有回答，只把灯芯挑亮了一些。`;
  return body.repeat(Math.ceil(WORDS_PER_CHAPTER / body.length)).slice(0, WORDS_PER_CHAPTER);
}

function bundleJson(chapterNo: number): string {
  return JSON.stringify({
    schemaVersion: 1,
    chapterNo,
    mustKeep: [
      {
        kind: 'character',
        subject: '林晚',
        fact: '档案馆管理员',
        evidence: { chapterNo: Math.max(1, chapterNo - 1), quote: '林晚把档案摊开' },
      },
    ],
    mustNot: [],
    timeline: [],
    openForeshadows: [],
    recentEvents: [],
    voice: { pov: '第三人称限知', tone: '克制', samples: ['雨落在瓦上。'] },
    confidence: 0.85,
    warnings: [],
  });
}

function sse(res: import('node:http').ServerResponse, text: string, usage: { in: number; out: number }): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  const chunk = (payload: unknown): void => {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };
  chunk({
    id: 'chatcmpl-trial2',
    object: 'chat.completion.chunk',
    choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
  });
  chunk({
    id: 'chatcmpl-trial2',
    object: 'chat.completion.chunk',
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    usage: { prompt_tokens: usage.in, completion_tokens: usage.out, total_tokens: usage.in + usage.out },
  });
  res.write('data: [DONE]\n\n');
  res.end();
}

/** 本地 OpenAI 兼容 fake server（零外部网络；不同模型返回不同内容）。 */
async function startFakeModelServer(): Promise<{ server: Server; base: string }> {
  const server = createServer((req, res) => {
    if (req.method !== 'POST' || !req.url?.includes('/chat/completions')) {
      res.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      let body: { model?: string; messages?: { content?: string }[] } = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as typeof body;
      } catch {
        res.writeHead(400).end();
        return;
      }
      const prompt = (body.messages ?? []).map((message) => message.content ?? '').join('\n');
      const model = body.model ?? '';
      if (model.includes('memory')) {
        counters.memoryCalls += 1;
        const chapterNo = Number(/第\s*(\d+)\s*章/u.exec(prompt)?.[1] ?? '1');
        if (chapterNo === 25 && !counters.memoryDegradedInjected) {
          counters.memoryDegradedInjected = true;
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'injected memory failure @ ch25' } }));
          return;
        }
        sse(res, bundleJson(chapterNo), { in: 2_000, out: 400 });
        return;
      }
      if (model.includes('auditor')) {
        counters.auditCalls += 1;
        sse(
          res,
          JSON.stringify({
            issues: [
              {
                dimension: 'timeline',
                severity: 'warn',
                chapterNo: null,
                quote: '雨落在旧档案馆的瓦上',
                evidence: { left: '设定：档案馆夜间开放', right: '正文：白天落雨进入' },
              },
            ],
            summary: '时间线一处待核对',
          }),
          { in: 3_000, out: 200 },
        );
        return;
      }
      counters.writerCalls += 1;
      const chapterNo = Number(/第\s*(\d+)\s*章/u.exec(prompt)?.[1] ?? '1');
      sse(res, chapterText(chapterNo), { in: 3_500, out: 1_500 });
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return { server, base: `http://127.0.0.1:${String(port)}/v1` };
}

async function main(): Promise<void> {
  const target = parseTarget(process.argv.slice(2), 'test');
  if (target !== 'test') throw new Error('trial-run-v2 会写库，只允许 --target=test');

  const fake = await startFakeModelServer();
  const MODEL_BASE = fake.base;
  const config = loadConfig();
  const logger = createLogger('trial-run-v2', 'error');
  const pool = new Pool({ connectionString: resolveTargetUrl(config, target), max: 4 });
  // 试运行只打 test 库；升级前备份由生产启动序/ops 脚本负责，这里显式跳过。
  await runMigrations(pool, MIGRATIONS_DIR, 'trial-run-v2', { beforeUpgrade: async () => undefined });
  const repos = createRepositories(pool, { dataDir: config.dataDir });
  const authoring = createAuthoringStore(pool);
  const transfers = createTransferStore(pool);
  const vault = new MemoryVault();
  const startedAt = Date.now();

  try {
    await authoring.putAppSettings({ exfiltrationAck: true });
    await pool.query('DELETE FROM works WHERE title LIKE $1', [`${TITLE}%`]);
    const work = await repos.works.create({ title: `${TITLE} ${new Date().toISOString().slice(0, 10)}` });
    const workId = work.id;
    // 模型身份唯一（测试库跨轮次复用）：名字带时间戳后缀，避免 model_configs 唯一键冲突。
    const suffix = Date.now().toString(36);
    const memoryName = `memory-long-${suffix}`;
    const writerName = `writer-fast-${suffix}`;
    const auditorName = `auditor-pro-${suffix}`;

    const memoryModel = await repos.models.create({
      mode: 'byok',
      provider: 'fake-local',
      kind: 'chat',
      modelName: memoryName,
      baseUrl: MODEL_BASE,
      keyLast4: 'm001',
      capabilities: { file_reference: true, json_schema: true },
      status: 'verified',
      priority: 9,
    });
    const writerModel = await repos.models.create({
      mode: 'byok',
      provider: 'fake-local',
      kind: 'chat',
      modelName: writerName,
      baseUrl: MODEL_BASE,
      keyLast4: 'w001',
      capabilities: { stream: true },
      status: 'verified',
      priority: 10,
    });
    const auditorModel = await repos.models.create({
      mode: 'byok',
      provider: 'fake-local',
      kind: 'chat',
      modelName: auditorName,
      baseUrl: MODEL_BASE,
      keyLast4: 'a001',
      capabilities: { json_schema: true },
      status: 'verified',
      priority: 8,
    });
    await vault.set(memoryModel.id, 'sk-memory', 'fake');
    await vault.set(writerModel.id, 'sk-writer', 'fake');
    await vault.set(auditorModel.id, 'sk-auditor', 'fake');
    await repos.prices.upsert({ modelName: writerName, inputPer1mMicro: 2_000_000n, outputPer1mMicro: 4_000_000n });
    await repos.prices.upsert({ modelName: memoryName, inputPer1mMicro: 1_000_000n, outputPer1mMicro: 2_000_000n });
    await repos.prices.upsert({ modelName: auditorName, inputPer1mMicro: 1_000_000n, outputPer1mMicro: 2_000_000n });
    await authoring.putPipeline(workId, {
      roles: { memory: memoryModel.id, writer: writerModel.id, auditor: auditorModel.id },
      mode: 'per_chapter',
      checkpointEvery: 5,
      auditEvery: 10,
      postAudit: true,
      memoryCostCapMicro: '300000',
    });

    // 档案 + 圣经（等价于用户确认）
    await authoring.createArchive(workId, {
      sourceKind: 'reference',
      plotSummary: '档案员林晚追查被机构篡改的记忆。',
      characters: [
        { name: '林晚', aliases: ['晚丫头'], role: '档案员', identity: '沈鸦旧识', traits: '克制', speech: '短句', firstChapterNo: 1, confidence: 0.92, evidence: null },
        { name: '沈鸦', aliases: null, role: '情报贩子', identity: '林晚旧识', traits: '多疑', speech: '低沉', firstChapterNo: 1, confidence: 0.88, evidence: null },
      ],
      relations: [{ fromName: '沈鸦', relation: '旧识', toName: '林晚', confidence: 0.8, evidence: null }],
      world: [{ name: '记忆档案馆', rule: '只在夜间开放', taboo: '禁止携带火种', evidence: null }],
      style: null,
    });
    const l0 = await authoring.createOutline({
      workId,
      level: 'L0',
      payload: {
        genre: '悬疑',
        theme: '记忆与身份',
        centralConflict: '档案员追查被篡改的记忆',
        ending: '保留残缺的真实',
        pov: '第三人称限知',
        pacing: '冷静克制',
        lengthTarget: '15 万字',
        mainCharacters: ['林晚', '沈鸦'],
        worldHook: '记忆可以被机构存档',
        sellingPoint: '档案馆视角的悬疑',
      },
    });
    await authoring.confirmOutline(l0.id);
    const l1 = await authoring.createOutline({ workId, level: 'L1', parentId: l0.id, payload: { volumes: [{ no: 1 }] } });
    await authoring.confirmOutline(l1.id);
    const l2 = await authoring.createOutline({
      workId,
      level: 'L2',
      parentId: l1.id,
      chapters: Array.from({ length: CHAPTERS }, (_, index) => ({
        chapterNo: index + 1,
        title: `第 ${String(index + 1)} 章`,
        events: [`事件 ${String(index + 1)}：林晚查档案`],
        hook: `钩子 ${String(index + 1)}`,
        wordTarget: WORDS_PER_CHAPTER,
      })),
    });
    await authoring.confirmOutline(l2.id);

    const chapterIds: string[] = [];
    for (let index = 0; index < CHAPTERS; index += 1) {
      const created = await repos.chapters.create({ workId, chapterNo: index + 1, title: `第 ${String(index + 1)} 章` });
      chapterIds.push(created.id);
    }
    // 预算：¥0.6，action=warn（继续写但必须触发 80%/100% 告警）
    await repos.budgets.upsert({ workId, limitMicro: 600_000n, action: 'warn' });

    const runtime = createChapterRuntime({ config, logger, pool, vault });
    let completed = 0;
    let totalWords = 0;
    const durations: number[] = [];
    let degradedChapterOk = false;

    for (let index = 0; index < chapterIds.length; index += 1) {
      const chapterId = chapterIds[index] as string;
      const started = await runtime.startGeneration(chapterId, { idempotencyKey: `trial2-${String(index + 1)}` });
      await runtime.drain();
      const generation = await runtime.getGeneration(started.generationId);
      if (generation.status === 'completed' && generation.version !== null) {
        await runtime.adopt(chapterId, generation.version.id);
        completed += 1;
        totalWords += generation.version.wordCount;
      }
      durations.push(generation.durationMs ?? 0);
      if (index + 1 === 25 && generation.status === 'completed') {
        const manifest = generation.contextManifest as { memoryDegraded?: boolean } | null;
        degradedChapterOk = manifest?.memoryDegraded === true && generation.version !== null;
      }
      if ((index + 1) % 10 === 0) {
        process.stdout.write(`  ... ${String(index + 1)}/${String(CHAPTERS)} 章（累计 ${String(totalWords)} 字）\n`);
      }
      if (generation.status !== 'completed') break;
    }

    // 导出 txt
    const transfer = createTransferRuntime({ config, logger, pool, transferStore: transfers });
    const exported = await transfer.createExport(workId, { format: 'txt', scope: { scope: 'all' } });
    await transfer.drain();
    const exportRecord = await transfer.getExport(exported.exportId);

    const byRole = await pool.query<{ role: string | null; cost: string; calls: number }>(
      `SELECT role, COALESCE(SUM(cost_micro),0)::text AS cost, count(*)::int AS calls
         FROM usage_ledger WHERE work_id = $1 GROUP BY role ORDER BY role`,
      [workId],
    );
    const generationCost = await pool.query<{ total: string }>(
      'SELECT COALESCE(SUM(cost_micro),0)::text AS total FROM generations WHERE work_id = $1',
      [workId],
    );
    const ledgerCost = await pool.query<{ total: string }>(
      'SELECT COALESCE(SUM(cost_micro),0)::text AS total FROM usage_ledger WHERE work_id = $1',
      [workId],
    );
    const alerts = await pool.query<{ props_json: Record<string, unknown> }>(
      "SELECT props_json FROM events WHERE work_id = $1 AND name = 'budget_alert' ORDER BY ts",
      [workId],
    );
    const issues = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM consistency_issues WHERE work_id = $1 AND detector = 'fullbook_llm'",
      [workId],
    );
    const statusBeforeAudit = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM chapters WHERE work_id = $1 AND status = 'adopted'",
      [workId],
    );

    const elapsedMs = Date.now() - startedAt;
    const roleCost = (role: string): string => byRole.rows.find((row) => row.role === role)?.cost ?? '0';
    const gates = {
      fiftyChapters: completed === CHAPTERS,
      wordsAtLeast150k: totalWords >= 145_000,
      unattended10: completed >= 10,
      memoryPerChapter: Number(byRole.rows.find((row) => row.role === 'memory')?.calls ?? 0) === CHAPTERS,
      memoryDegradedOnce: counters.memoryDegradedInjected && degradedChapterOk,
      auditRan: counters.auditCalls >= 1 && (issues.rows[0]?.n ?? 0) >= 1,
      auditDidNotChangeChapters: (statusBeforeAudit.rows[0]?.n ?? 0) === CHAPTERS,
      costByRoleConsistent:
        BigInt(roleCost('memory')) + BigInt(roleCost('writer')) + BigInt(roleCost('auditor')) ===
        BigInt(ledgerCost.rows[0]?.total ?? '0'),
      ledgerMatchesGenerations: BigInt(ledgerCost.rows[0]?.total ?? '0') === BigInt(generationCost.rows[0]?.total ?? '0'),
      budgetAlerts: alerts.rows.length >= 1,
      exportCompleted: exportRecord.status === 'completed',
    };
    const engineeringPass = Object.values(gates).every(Boolean);

    const report = [
      `# S2-DLV-01 试运行 2 报告（${new Date().toISOString().slice(0, 10)}）`,
      '',
      `- 作品：${TITLE} · ${String(completed)}/${String(CHAPTERS)} 章 / ${String(totalWords)} 字 · workId \`${workId}\``,
      `- 模型：本地 OpenAI 兼容 fake server（零外部网络）；三角色：memory-long / writer-fast / auditor-pro`,
      `- 流程耗时：${(elapsedMs / 1000).toFixed(1)}s · 导出：${exportRecord.status}（${exportRecord.fileName ?? '-'}，${String(exportRecord.wordCount)} 字）`,
      `- 总体结论：**${engineeringPass ? 'PASS（工程门禁）' : 'FAIL'}**；盲评/一致性/斜率等人工测量项 = observe`,
      '',
      '## 1. G4 工程硬门槛',
      '',
      '| 门禁 | 结果 | 观测 |',
      '|---|---|---|',
      `| 50 章跑完 | ${gates.fiftyChapters ? 'PASS' : 'FAIL'} | ${String(completed)}/${String(CHAPTERS)} |`,
      `| 约 15 万字 | ${gates.wordsAtLeast150k ? 'PASS' : 'FAIL'} | ${String(totalWords)} 字 |`,
      `| 无人值守 ≥10 章 | ${gates.unattended10 ? 'PASS' : 'FAIL'} | 连续 ${String(completed)} 章无中断 |`,
      `| 记忆官逐章（<20 万字） | ${gates.memoryPerChapter ? 'PASS' : 'FAIL'} | memory calls=${String(byRole.rows.find((r) => r.role === 'memory')?.calls ?? 0)} |`,
      `| 记忆降级 1 次且章节成功 | ${gates.memoryDegradedOnce ? 'PASS' : 'FAIL'} | 第 25 章注入 500；manifest.memoryDegraded=true |`,
      `| 巡检 ≥1 轮且归档 issues | ${gates.auditRan ? 'PASS' : 'FAIL'} | auditCalls=${String(counters.auditCalls)} · issues=${String(issues.rows[0]?.n ?? 0)} |`,
      `| 巡检不改变章节状态 | ${gates.auditDidNotChangeChapters ? 'PASS' : 'FAIL'} | adopted=${String(statusBeforeAudit.rows[0]?.n ?? 0)} |`,
      `| 成本按角色可拆分且与账本一致 | ${gates.costByRoleConsistent ? 'PASS' : 'FAIL'} | memory=${roleCost('memory')} writer=${roleCost('writer')} auditor=${roleCost('auditor')} |`,
      `| 账本与 generations 一致 | ${gates.ledgerMatchesGenerations ? 'PASS' : 'FAIL'} | ledger=${ledgerCost.rows[0]?.total} gen=${generationCost.rows[0]?.total} |`,
      `| 预算告警 | ${gates.budgetAlerts ? 'PASS' : 'FAIL'} | alerts=${String(alerts.rows.length)}（${alerts.rows.map((row) => (Array.isArray(row.props_json.thresholds) ? row.props_json.thresholds.join('+') : '?')).join(' / ')}%，pct=${alerts.rows.map((row) => String(row.props_json.pct)).join('/')}） |`,
      `| 导出 | ${gates.exportCompleted ? 'PASS' : 'FAIL'} | ${exportRecord.status} |`,
      '',
      '## 2. 成本（按角色）',
      '',
      '| 角色 | 调用 | 成本（微元） |',
      '|---|---|---|',
      ...byRole.rows.map((row) => `| ${row.role ?? '未标记'} | ${String(row.calls)} | ${row.cost} |`),
      '',
      '## 3. 观测（observe，需人工测量）',
      '',
      '- 盲评 100 段（QA-04）：未执行；本报告不给出通过结论。',
      '- 一致性 30 章密度与第 50/第 10 章斜率（QA-05）：未做人工判定，结论 observe。',
      '- 真实模型时延/JSON 合法率：本试运行使用本地 fake server，只证明工程链路。',
      '- 暂停 ≤5s、断网/限流恢复耗时：由 S2-QA-01/QA-07 覆盖。',
      '',
      '## 4. 缺陷与优化',
      '',
      engineeringPass ? '- 本轮工程链路未发现 P0 缺陷。' : '- 存在未达标门禁，见 §1。',
      '- 优化建议：试运行的 writer 输出为定长占位文本；真实写作质量仍需 QA-04 盲评。',
      '',
    ].join('\n');

    await mkdir(resolve('bench/reports'), { recursive: true });
    const out = resolve(`bench/reports/${new Date().toISOString().slice(0, 10)}-trial-run-v2.md`);
    await writeFile(out, report, 'utf8');
    await writeFile(
      resolve('bench/reports/.trial-run-v2.json'),
      `${JSON.stringify({ workId, completed, totalWords, elapsedMs, counters, gates, byRole: byRole.rows }, null, 2)}\n`,
      'utf8',
    );
    process.stdout.write(`\n${report}\n报告已写入 ${out}\n`);
    if (!engineeringPass) process.exitCode = 1;
  } finally {
    await pool.end().catch(() => undefined);
    await new Promise<void>((done) => fake.server.close(() => done()));
  }
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
