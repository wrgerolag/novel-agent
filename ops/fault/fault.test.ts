/**
 * S2-QA-03 故障注入工具箱单测：护栏 / 坏文件 / 502 代理 / 429 限流。
 */
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  assertPostgresTestTarget,
  assertRedisTestTarget,
  assertSafeCommand,
  databaseOf,
  planLines,
} from './guard';
import { BAD_FILE_KINDS, generateBadFiles } from './badfiles';
import { startFaultProxy } from './proxy';
import { startRateLimitServer } from './ratelimit';

let upstream: Server;
let upstreamUrl = '';

beforeAll(async () => {
  upstream = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const address = upstream.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  upstreamUrl = `http://127.0.0.1:${String(port)}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
});

describe('安全护栏（硬约束）', () => {
  it('PG 只放行 5433 + novel_agent*', () => {
    const url = assertPostgresTestTarget('postgres://postgres:1234@127.0.0.1:5433/novel_agent_test_main');
    expect(url.port).toBe('5433');
    expect(databaseOf('postgres://postgres:1234@127.0.0.1:5433/novel_agent_test_main')).toBe(
      'novel_agent_test_main',
    );
    expect(() => assertPostgresTestTarget('postgres://postgres:1234@127.0.0.1:5432/novel_agent')).toThrow(
      /5433|postgresql-x64-16/,
    );
    expect(() => assertPostgresTestTarget('postgres://postgres:1234@127.0.0.1:5433/postgres')).toThrow(/拒绝库/);
    expect(() => assertPostgresTestTarget('postgres://postgres:1234@127.0.0.1:5433/llm_helper')).toThrow(
      /拒绝库/,
    );
  });

  it('Redis 只放行 6380；6379 拒绝', () => {
    expect(assertRedisTestTarget('redis://127.0.0.1:6380/15').port).toBe('6380');
    expect(() => assertRedisTestTarget('redis://127.0.0.1:6379/0')).toThrow(/6380/);
  });

  it('拒绝系统服务与裸 pg_ctl stop；带 -D 放行', () => {
    expect(() => assertSafeCommand(['net', 'stop', 'postgresql-x64-16'])).toThrow(/postgresql-x64-16/);
    expect(() => assertSafeCommand(['pg_ctl.exe', 'stop', '-m', 'immediate'])).toThrow(/裸 pg_ctl stop/);
    expect(() =>
      assertSafeCommand(['pg_ctl.exe', '-D', 'C:/tmp/pg5433', 'stop', '-m', 'immediate']),
    ).not.toThrow();
    expect(() => assertSafeCommand(['redis-cli', 'SHUTDOWN', 'NOSAVE'])).toThrow(/6380/);
  });

  it('plan 必须列出实例/库/连接数', () => {
    const lines = planLines({
      kind: 'postgres',
      action: 'stop-immediate',
      host: '127.0.0.1',
      port: 5433,
      databases: ['novel_agent_test_main', 'novel_agent_e2e'],
      connections: 4,
    });
    const text = lines.join('\n');
    expect(text).toContain('127.0.0.1:5433');
    expect(text).toContain('novel_agent_test_main, novel_agent_e2e');
    expect(text).toContain('当前连接数：4');
    expect(text).toContain('5432/6379');
  });
});

describe('坏文件生成器（4 类）', () => {
  it('产出 empty/truncated docx/fake epub/oversize 四类', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'novel-badfiles-'));
    try {
      const files = await generateBadFiles(dir);
      expect(files.map((file) => file.kind).sort()).toEqual([...BAD_FILE_KINDS].sort());
      const empty = files.find((file) => file.kind === 'empty_txt');
      expect((await stat(empty?.path as string)).size).toBe(0);
      const docx = files.find((file) => file.kind === 'truncated_docx');
      expect((await stat(docx?.path as string)).size).toBe(4);
      const oversize = files.find((file) => file.kind === 'oversize_txt');
      expect((await stat(oversize?.path as string)).size).toBeGreaterThan(200 * 1024 * 1024);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('断网代理 / 限流注入', () => {
  it('502 模式：所有请求 502 且计数', async () => {
    const proxy = await startFaultProxy({ mode: '502', upstream: upstreamUrl });
    try {
      const response = await fetch(`${proxy.url}/v1/chat/completions`, { method: 'POST', body: '{}' });
      expect(response.status).toBe(502);
      expect(proxy.requests()).toBe(1);
    } finally {
      await proxy.close();
    }
  });

  it('pass 模式：透传到 upstream', async () => {
    const proxy = await startFaultProxy({ mode: 'pass', upstream: upstreamUrl });
    try {
      const response = await fetch(`${proxy.url}/v1/models`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { ok: boolean; path: string };
      expect(body).toEqual({ ok: true, path: '/v1/models' });
    } finally {
      await proxy.close();
    }
  });

  it('timeout 模式：延迟后 504', async () => {
    const proxy = await startFaultProxy({ mode: 'timeout', upstream: upstreamUrl, timeoutMs: 20 });
    try {
      const response = await fetch(`${proxy.url}/v1/chat/completions`, { method: 'POST', body: '{}' });
      expect(response.status).toBe(504);
    } finally {
      await proxy.close();
    }
  });

  it('限流：前 2 次 429（带 Retry-After），第 3 次成功', async () => {
    const server = await startRateLimitServer({ failFirst: 2, retryAfterSec: 1 });
    try {
      const first = await fetch(`${server.url}/v1/chat/completions`, { method: 'POST', body: '{}' });
      const second = await fetch(`${server.url}/v1/chat/completions`, { method: 'POST', body: '{}' });
      const third = await fetch(`${server.url}/v1/chat/completions`, { method: 'POST', body: '{}' });
      expect(first.status).toBe(429);
      expect(first.headers.get('retry-after')).toBe('1');
      expect(second.status).toBe(429);
      expect(third.status).toBe(200);
      const body = (await third.json()) as { choices: { message: { content: string } }[] };
      expect(body.choices[0]?.message.content).toContain('正常输出');
      expect(server.calls()).toBe(3);
    } finally {
      await server.close();
    }
  });
});
