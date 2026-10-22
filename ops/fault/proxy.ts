/**
 * 断网 / 超时代理（S2-QA-03）。
 *
 * 三种模式：`pass`（透传）、`502`（立即网关错误）、`timeout`（延迟后 504）。
 * 用于把 `baseUrl` 指到本代理，验证 EX-04/EX-22 的「模型不可达 → 切换/降级」。
 *
 * 用法：tsx ops/fault/proxy.ts --mode=502 --port=7899 [--upstream=http://127.0.0.1:7801]
 */
'use strict';

import { createServer, type Server } from 'node:http';

export type ProxyMode = 'pass' | '502' | 'timeout';

export interface FaultProxy {
  readonly url: string;
  readonly requests: () => number;
  close(): Promise<void>;
}

export async function startFaultProxy(options: {
  readonly mode: ProxyMode;
  readonly upstream: string;
  readonly port?: number;
  readonly timeoutMs?: number;
}): Promise<FaultProxy> {
  let requests = 0;
  const delayMs = options.timeoutMs ?? 2_000;
  const server: Server = createServer((req, res) => {
    requests += 1;
    if (options.mode === '502') {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'E_UPSTREAM', message: '故障注入：502' } }));
      return;
    }
    if (options.mode === 'timeout') {
      setTimeout(() => {
        res.writeHead(504, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'E_MODEL_TIMEOUT', message: '故障注入：超时' } }));
      }, delayMs);
      return;
    }
    void forward(req, res, options.upstream);
  });

  await new Promise<void>((resolve) => server.listen(options.port ?? 0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return {
    url: `http://127.0.0.1:${String(port)}`,
    requests: () => requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      }),
  };
}

async function forward(
  req: import('node:http').IncomingMessage,
  res: import('node:http').ServerResponse,
  upstream: string,
): Promise<void> {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Buffer));
    const headers = { ...req.headers } as Record<string, string>;
    delete headers.host;
    const response = await fetch(`${upstream}${req.url ?? '/'}`, {
      method: req.method ?? 'GET',
      headers,
      ...(chunks.length === 0 ? {} : { body: Buffer.concat(chunks) }),
    });
    res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'E_UPSTREAM', message: (error as Error).message } }));
  }
}

async function main(): Promise<void> {
  const arg = (key: string, fallback: string): string => {
    const hit = process.argv.find((item) => item.startsWith(`--${key}=`));
    return hit === undefined ? fallback : hit.slice(key.length + 3);
  };
  const mode = arg('mode', '502');
  if (mode !== 'pass' && mode !== '502' && mode !== 'timeout') {
    throw new Error('--mode 必须是 pass/502/timeout');
  }
  const proxy = await startFaultProxy({
    mode,
    upstream: arg('upstream', 'http://127.0.0.1:7801'),
    port: Number(arg('port', '7899')),
    timeoutMs: Number(arg('timeout-ms', '2000')),
  });
  console.log(`[fault-proxy] mode=${mode} url=${proxy.url}（Ctrl+C 退出）`);
  process.on('SIGINT', () => {
    void proxy.close().finally(() => process.exit(0));
  });
}

const invokedDirectly = process.argv[1]?.replace(/\\/gu, '/').endsWith('ops/fault/proxy.ts') ?? false;
if (invokedDirectly) {
  void main().catch((error: unknown) => {
    console.error(`[fault-proxy] 失败：${(error as Error).message}`);
    process.exitCode = 1;
  });
}
