/**
 * 打包态桌面冒烟：启动已打包的 NovelAgent.exe（`--spike --with-runtime`），
 * 用独立临时数据目录跑完首启，校验 spike 报告与退出后的端口释放。
 *
 * 用法：
 *   pnpm desktop:smoke --exe="apps/desktop/release-final/win-unpacked/NovelAgent.exe"
 *   pnpm desktop:smoke --exe=... --keep-data     # 保留临时数据目录供排查
 *
 * 只做确定性断言：运行时/服务/UI 就绪、三个同源接口 200、内存 ≤400MB、
 * 报告声明的端口在进程退出后不再监听。日志与报告路径会打印出来。
 */
'use strict';

import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import net from 'node:net';

interface SmokeReport {
  readonly spike: boolean;
  readonly startupPageReady: boolean;
  readonly coldStartMs: number | null;
  readonly residentMb: number | null;
  readonly runtime: { ok: boolean; ports: { pg: number; redis: number } | null } | null;
  readonly service: { ok: boolean } | null;
  readonly tUiLoadedMs: number | null;
  readonly uiApiChecks: readonly { path: string; status: number }[];
}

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
  const env: NodeJS.ProcessEnv = { ...process.env, NOVEL_DATA_ROOT: dataRoot, NOVEL_SPIKE_OUT: reportPath };
  delete env.ELECTRON_RUN_AS_NODE;

  const child = spawn(exe, ['--spike', '--with-runtime'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stdout = collect(child.stdout);
  const stderr = collect(child.stderr);
  const code = await waitExit(child, Number(arg('timeout') ?? '180000'));

  try {
    if (code === null) throw new Error('桌面进程超时未退出（可能卡在首启/运行时）');
    if (code !== 0) {
      throw new Error(
        `桌面进程退出码 ${String(code)}\n${stderr().slice(-2000)}\n${stdout().slice(-1000)}`,
      );
    }
    const report = JSON.parse(await readFile(reportPath, 'utf8')) as SmokeReport;
    const failures: string[] = [];
    if (report.spike !== true) failures.push('spike 报告标记不正确');
    if (report.startupPageReady !== true) failures.push('启动页未就绪');
    if (report.runtime?.ok !== true) failures.push('随包运行时未就绪');
    if (report.service?.ok !== true) failures.push('服务未就绪');
    if (report.tUiLoadedMs === null) failures.push('真实 UI 未载入');
    if (report.uiApiChecks.length < 3 || report.uiApiChecks.some((item) => item.status !== 200)) {
      failures.push(`同源接口异常：${JSON.stringify(report.uiApiChecks)}`);
    }
    if (report.residentMb === null || report.residentMb > 400) {
      failures.push(`常驻内存超 ADR-15 阈值：${String(report.residentMb)} MB`);
    }
    const ports = report.runtime?.ports;
    if (ports === null || ports === undefined) {
      failures.push('报告没有端口');
    } else {
      for (const port of [ports.pg, ports.redis]) {
        if (await isListening(port)) failures.push(`进程退出后端口 ${String(port)} 仍在监听`);
      }
    }
    const pgVersion = join(dataRoot, 'pgdata', 'PG_VERSION');
    await stat(pgVersion).catch(() => failures.push('数据目录没有 pgdata/PG_VERSION'));

    console.log(
      JSON.stringify(
        {
          ok: failures.length === 0,
          exe,
          dataRoot,
          reportPath,
          coldStartMs: report.coldStartMs,
          tUiLoadedMs: report.tUiLoadedMs,
          residentMb: report.residentMb,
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
    if (!flag('keep-data')) await rm(dataRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

void main().catch((error: unknown) => {
  console.error(`desktop:smoke 失败：${(error as Error).message}`);
  process.exitCode = 1;
});
