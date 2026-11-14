/**
 * 测试前置探活（P1-B）。
 *
 * 为什么需要：仓里有 78 个 `*.integration.test.ts`，其中 75 个要连 5433 独立测试库。
 * 环境没起时 `pnpm test` 会同时红 78 个文件、刷 78 遍同一句「先跑 pnpm test:env-up」，
 * 真正的原因（环境没起）被埋在 3000 行报错里。这里在跑测试前用一次 TCP 探活把它挑出来。
 *
 * 边界：
 * - 只探测，不启动、不建库、不碰 5432 生产实例（启动测试库仍由 `pnpm test:env-up` 负责）；
 * - 探不通就退出 1，并给出三条明确出路（起环境 / 只跑单元 / 全量）；
 * - 连得上就直接退出 0，不打印任何噪声（CI 日志要干净）。
 */
'use strict';

import { createConnection } from 'node:net';

/** 与 `with-test-db.ts` 的 ENV_KEY_BY_KIND 保持一致：显式 URL 优先，否则用默认 5433。 */
const ENV_KEYS = ['DATABASE_URL_TEST', 'DATABASE_URL_E2E'] as const;
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 5433;
const PROBE_TIMEOUT_MS = 1_500;

interface Target {
  readonly host: string;
  readonly port: number;
  readonly source: string;
}

function targetOf(): Target {
  for (const key of ENV_KEYS) {
    const raw = process.env[key];
    if (raw === undefined || raw.trim() === '') continue;
    try {
      const url = new URL(raw);
      return {
        host: url.hostname === '' ? DEFAULT_HOST : url.hostname,
        port: url.port === '' ? 5432 : Number(url.port),
        source: key,
      };
    } catch {
      return { host: DEFAULT_HOST, port: DEFAULT_PORT, source: key };
    }
  }
  return { host: DEFAULT_HOST, port: DEFAULT_PORT, source: '默认 5433' };
}

function probe(target: Target): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: target.host, port: target.port });
    const done = (ok: boolean): void => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(PROBE_TIMEOUT_MS);
    socket.once('connect', () => {
      done(true);
    });
    socket.once('timeout', () => {
      done(false);
    });
    socket.once('error', () => {
      done(false);
    });
  });
}

const target = targetOf();
const reachable = await probe(target);
if (reachable) {
  process.exit(0);
}

const lines = [
  '',
  '✗ 集成测试库连不上：' + `${target.host}:${String(target.port)}（来源：${target.source}）`,
  '',
  '  这 78 个 *.integration.test.ts 需要独立的 5433 测试库，不会碰你的 5432 生产库。',
  '',
  '  三条出路：',
  '    1) 起测试环境后跑全量：pnpm test:env-up && pnpm test',
  '    2) 只跑单元测试（不需要数据库）：pnpm test:unit',
  '    3) 一步到位：pnpm test:all',
  '',
];
process.stderr.write(`${lines.join('\n')}\n`);
process.exit(1);
