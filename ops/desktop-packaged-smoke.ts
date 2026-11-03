/**
 * 打包态桌面冒烟：启动已打包的 NovelAgent.exe（`--spike --with-runtime`），
 * 用独立临时数据目录跑完首启，校验 spike 报告与退出后的端口/库语义。
 *
 * 用法：
 *   pnpm desktop:smoke --exe="apps/desktop/release-final/win-unpacked/NovelAgent.exe"
 *   pnpm desktop:smoke --exe=... --keep-data        # 保留临时数据目录供排查
 *   pnpm desktop:smoke --exe=... --db-source=external # 故意测附着真库那条路
 *
 * 默认把自己关进随包集群（`NOVEL_DESKTOP_DB_SOURCE=bundled`）：库来源存在全局
 * `desktop-config.json` 里，只换数据目录照样会连到用户真库上跑迁移＋整库备份。
 * 断言按库来源分支——随包要求退出后端口释放且有 pgdata；附着正相反，外部实例
 * 必须活下来（ADR-21 硬保证），且随包集群本就不该存在。
 */
'use strict';

import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import net from 'node:net';

interface SmokeReport {
  readonly spike: boolean;
  readonly startupPageReady: boolean;
  readonly coldStartMs: number | null;
  readonly residentMb: number | null;
  readonly processCount?: number;
  readonly runtime: {
    ok: boolean;
    ports: { pg: number; redis: number } | null;
    pgSource?: 'bundled' | 'external';
  } | null;
  readonly service: { ok: boolean } | null;
  readonly tUiLoadedMs: number | null;
  readonly uiApiChecks: readonly { path: string; status: number }[];
}

/**
 * ADR-15 的常驻内存线（口径 = `app.getAppMetrics()` 求和，实测只含 4 个 Electron 进程，
 * **不含 `service-host` fork 出的服务子进程**，那份额外 ~106MB 要按任务管理器口径另算）。
 * 同机同轮实测：基线包随包 354.7、新包随包 356.3、新包附着 345.9/350.9 ⇒ 未超线，不放宽。
 */
const RESIDENT_LIMIT_MB = 400;

function arg(name: string): string | undefined {
  const hit = process.argv.slice(2).find((item) => item.startsWith(`--${name}=`));
  return hit === undefined ? undefined : hit.slice(name.length + 3);
}

function flag(name: string): boolean {
  return process.argv.slice(2).includes(`--${name}`);
}

function isListening(port: number): Promise<boolean> {
  return new Promise((resolveListening) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (value: boolean): void => {
      socket.destroy();
      resolveListening(value);
    };
    socket.setTimeout(500);
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.once('timeout', () => done(false));
  });
}

function waitExit(child: ReturnType<typeof spawn>, timeoutMs: number): Promise<number | null> {
  return new Promise((resolveExit) => {
    const timer = setTimeout(() => {
      child.kill();
      resolveExit(null);
    }, timeoutMs);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolveExit(code ?? 1);
    });
  });
}

function collect(stream: NodeJS.ReadableStream | null): () => string {
  let text = '';
  stream?.on('data', (chunk: Buffer) => {
    text += chunk.toString('utf8');
    if (text.length > 20_000) text = text.slice(-20_000);
  });
  return () => text;
}

async function main(): Promise<void> {
  const exeArg = arg('exe');
  if (exeArg === undefined) throw new Error('必须提供 --exe=<NovelAgent.exe 路径>');
  const exe = resolve(exeArg);
  await stat(exe);

  const dataRoot = await mkdtemp(join(tmpdir(), 'novel-desktop-smoke-'));
  const reportPath = join(dataRoot, 'spike.json');
  const dbSource = arg('db-source') ?? 'bundled';
  if (dbSource !== 'bundled' && dbSource !== 'external') {
    throw new Error(`--db-source 只认 bundled / external，收到 ${dbSource}`);
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NOVEL_DATA_ROOT: dataRoot,
    NOVEL_SPIKE_OUT: reportPath,
  };
  // 冒烟把数据目录换成临时根，但 exe 照旧会把「给卸载器读的 data-root.txt」改成这个临时根
  // （本机实测两次），跑完不还原的话，卸载时照着已消失的临时目录找数据。
  const markerPath = process.env.APPDATA === undefined ? '' : join(process.env.APPDATA, 'NovelAgent', 'data-root.txt');
  const markerBefore = markerPath !== '' && existsSync(markerPath) ? readFileSync(markerPath, 'utf8') : null;
  // 只往「隔离」方向强制：bundled 用变量把自己关进随包集群；
  // external 不写变量，走用户存的库来源配置，再由下面的 pgSource 断言核对是否真附着上了。
  if (dbSource === 'bundled') env.NOVEL_DESKTOP_DB_SOURCE = 'bundled';
  delete env.ELECTRON_RUN_AS_NODE;
  // 附着那条路是冲用户的库去的，残留的连接串会让测量口径瞬间失真。
  if (dbSource === 'bundled') delete env.NOVEL_DATABASE_URL;

  const child = spawn(exe, ['--spike', '--with-runtime'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stdout = collect(child.stdout);
  const stderr = collect(child.stderr);
  // 附着路径上「升级前备份」是同步 pg_dump 整个真库（本机实测 134s），
  // 默认预算按这条链给，别让它因为预算太紧被判「卡在首启」。
  const code = await waitExit(child, Number(arg('timeout') ?? '300000'));

  try {
    if (code === null) throw new Error('桌面进程超时未退出（可能卡在首启/运行时）');
    if (code !== 0) {
      throw new Error(
        `桌面进程退出码 ${String(code)}\n${stderr().slice(-2000)}\n${stdout().slice(-1000)}`,
      );
    }
    const report = JSON.parse(await readFile(reportPath, 'utf8')) as SmokeReport;
    const failures: string[] = [];
    const pgSource = report.runtime?.pgSource ?? 'bundled';
    if (pgSource !== dbSource) {
      failures.push(`库来源不受控：要求 ${dbSource}，实际 ${pgSource}（这个包还不认 NOVEL_DESKTOP_DB_SOURCE？）`);
    }
    if (report.spike !== true) failures.push('spike 报告标记不正确');
    if (report.startupPageReady !== true) failures.push('启动页未就绪');
    if (report.runtime?.ok !== true) failures.push('随包运行时未就绪');
    if (report.service?.ok !== true) failures.push('服务未就绪');
    if (report.tUiLoadedMs === null) failures.push('真实 UI 未载入');
    if (report.uiApiChecks.length < 3 || report.uiApiChecks.some((item) => item.status !== 200)) {
      failures.push(`同源接口异常：${JSON.stringify(report.uiApiChecks)}`);
    }
    if (report.residentMb === null || report.residentMb > RESIDENT_LIMIT_MB) {
      failures.push(`常驻内存超 ADR-15 阈值（${String(RESIDENT_LIMIT_MB)} MB）：${String(report.residentMb)} MB`);
    }
    const ports = report.runtime?.ports;
    if (ports === null || ports === undefined) {
      failures.push('报告没有端口');
    } else {
      // 随包 Redis 是我们起的，必须停干净。
      if (await isListening(ports.redis)) failures.push(`进程退出后随包 Redis 端口 ${String(ports.redis)} 仍在监听`);
      const pgStillUp = await isListening(ports.pg);
      if (pgSource === 'external') {
        // 附着模式的硬保证：外部实例不归我们管，收尾后必须还活着。
        if (!pgStillUp) failures.push(`附着模式下收尾把外部 PG（端口 ${String(ports.pg)}）弄停了`);
      } else if (pgStillUp) {
        failures.push(`进程退出后随包 PG 端口 ${String(ports.pg)} 仍在监听`);
      }
    }
    const pgVersion = join(dataRoot, 'pgdata', 'PG_VERSION');
    if (pgSource === 'bundled') {
      await stat(pgVersion).catch(() => failures.push('数据目录没有 pgdata/PG_VERSION'));
    } else if (existsSync(pgVersion)) {
      failures.push('附着模式却存在随包集群：库来源判定串了');
    }

    console.log(
      JSON.stringify(
        {
          ok: failures.length === 0,
          exe,
          dataRoot,
          reportPath,
          dbSource: pgSource,
          coldStartMs: report.coldStartMs,
          tUiLoadedMs: report.tUiLoadedMs,
          residentMb: report.residentMb,
          residentLimitMb: RESIDENT_LIMIT_MB,
          processCount: report.processCount ?? null,
          ports,
          failures,
        },
        null,
        2,
      ),
    );
    if (failures.length > 0) {
      console.error(`\n桌面冒烟失败：${failures.join('；')}`);
      process.exitCode = 1;
    }
  } finally {
    if (markerBefore !== null && readFileSync(markerPath, 'utf8') !== markerBefore) {
      writeFileSync(markerPath, markerBefore, 'utf8');
      console.log(`data-root.txt 已还原 → ${markerBefore}`);
    }
    if (!flag('keep-data')) await rm(dataRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

void main().catch((error: unknown) => {
  console.error(`desktop:smoke 失败：${(error as Error).message}`);
  process.exitCode = 1;
});
