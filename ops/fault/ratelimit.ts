/**
 * 限流注入（S2-QA-03）：前 N 次返回 429（带 Retry-After），之后返回 OpenAI 兼容的成功响应。
 * 用于验证网关的 429 分类与退避重试（EX-04）。
 *
 * 用法：tsx ops/fault/ratelimit.ts --fail-first=3 --port=7898
 */
'use strict';

import { createServer, type Server } from 'node:http';

export interface RateLimitServer {
  readonly url: string;
  readonly calls: () => number;
  close(): Promise<void>;
}

export async function startRateLimitServer(options: {
  readonly failFirst: number;
  readonly port?: number;
  readonly retryAfterSec?: number;
}): Promise<RateLimitServer> {
  let calls = 0;
  const retryAfter = options.retryAfterSec ?? 1;
  const server: Server = createServer((_req, res) => {
    calls += 1;
    if (calls <= options.failFirst) {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': String(retryAfter) });
      res.end(JSON.stringify({ error: { code: 'E_RATE_LIMIT', message: '故障注入：429 限流' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'chatcmpl-fault',
        object: 'chat.completion',
        choices: [
          { index: 0, message: { role: 'assistant', content: '限流恢复后的正常输出' }, finish_reason: 'stop' },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(options.port ?? 0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return {
    url: `http://127.0.0.1:${String(port)}`,
    calls: () => calls,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      }),
  };
}

async function main(): Promise<void> {
  const arg = (key: string, fallback: string): string => {
    const hit = process.argv.find((item) => item.startsWith(`--${key}=`));
    return hit === undefined ? fallback : hit.slice(key.length + 3);
  };
  const server = await startRateLimitServer({
    failFirst: Number(arg('fail-first', '3')),
    port: Number(arg('port', '7898')),
    retryAfterSec: Number(arg('retry-after', '1')),
  });
  console.log(`[fault-ratelimit] 前 ${arg('fail-first', '3')} 次 429；url=${server.url}（Ctrl+C 退出）`);
  process.on('SIGINT', () => {
    void server.close().finally(() => process.exit(0));
  });
}

const invokedDirectly = process.argv[1]?.replace(/\\/gu, '/').endsWith('ops/fault/ratelimit.ts') ?? false;
if (invokedDirectly) {
  void main().catch((error: unknown) => {
    console.error(`[fault-ratelimit] 失败：${(error as Error).message}`);
    process.exitCode = 1;
  });
}
