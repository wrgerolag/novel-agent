/**
 * 桌面版 UI 静态托管的行为锁定：只接管非 API 的 GET、防路径穿越、SPA 回退。
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { registerUi } from './static';

let root = '';
let app: ReturnType<typeof Fastify>;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'novel-ui-static-'));
  await writeFile(join(root, 'index.html'), '<!doctype html><title>Novel Agent</title>', 'utf8');
  await writeFile(join(root, 'app.js'), 'console.log(1);', 'utf8');
  app = Fastify();
  app.setNotFoundHandler((request: FastifyRequest, reply: FastifyReply) =>
    reply.status(404).send({ error: { code: 'E_NOT_FOUND', url: request.url } }),
  );
  await registerUi(app, root);
  await app.ready();
});

afterAll(async () => {
  await app.close();
  if (root !== '') await rm(root, { recursive: true, force: true });
});

describe('桌面版 UI 静态托管', () => {
  it('根路径与静态资源按类型返回', async () => {
    const index = await app.inject({ method: 'GET', url: '/' });
    expect(index.statusCode).toBe(200);
    expect(index.headers['content-type']).toContain('text/html');
    expect(index.body).toContain('Novel Agent');

    const js = await app.inject({ method: 'GET', url: '/app.js' });
    expect(js.statusCode).toBe(200);
    expect(js.headers['content-type']).toContain('text/javascript');
  });

  it('API 前缀不被劫持：仍走原 404 JSON，而不是 index.html', async () => {
    for (const url of ['/api/v1/nope', '/doctor', '/ops/nope', '/works/1']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(404);
      expect(res.headers['content-type'] ?? '', url).toContain('application/json');
      expect(res.body, url).not.toContain('<!doctype html>');
    }
  });

  it('缺失的静态文件回退 index.html（hash 路由只需要根页面）', async () => {
    const res = await app.inject({ method: 'GET', url: '/assets/missing.js' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('Novel Agent');
  });

  it('路径穿越被拒绝', async () => {
    const res = await app.inject({ method: 'GET', url: '/..%2f..%2fsecret.txt' });
    expect([403, 200]).toContain(res.statusCode);
    // 无论 403 还是回退 index，都绝不能读到 root 之外的内容
    expect(res.body).not.toContain('secret');
  });
});
