/**
 * UI 静态托管（桌面版）。
 *
 * Web 版由 vite 独立服务；桌面版没有第二个进程，由 Fastify 直接把
 * `packages/ui/dist` 挂在根路径。三条约束：
 * 1. **只接管非 API 的 GET**：`/api/*`、`/doctor`、`/ops/*` 等仍走原路由与 404 JSON，
 *    避免一个通配 GET 把未知 API 请求吞成 index.html；
 * 2. **路径穿越防护**：解析后必须仍在 root 之内；
 * 3. SPA 回退：找不到的文件返回 index.html（本应用是 hash 路由，只有根路径会被用到）。
 */
'use strict';

import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

/** 不该被静态接管的前缀（都是服务自己的 JSON 契约）。 */
const RESERVED_PREFIXES = ['/api/', '/doctor', '/ops/', '/healthz', '/chapters/', '/works/'];

function isReserved(url: string): boolean {
  return RESERVED_PREFIXES.some((prefix) => url === prefix || url.startsWith(prefix));
}

function sendFile(reply: FastifyReply, absolutePath: string): FastifyReply {
  reply.type(CONTENT_TYPES[extname(absolutePath).toLowerCase()] ?? 'application/octet-stream');
  reply.header('cache-control', extname(absolutePath) === '.html' ? 'no-cache' : 'public, max-age=3600');
  return reply.send(createReadStream(absolutePath));
}

export async function registerUi(app: FastifyInstance, uiRoot: string): Promise<void> {
  const root = resolve(uiRoot);
  const indexPath = resolve(root, 'index.html');
  if (!existsSync(indexPath)) {
    throw new Error(`UI 目录缺少 index.html：${indexPath}`);
  }

  app.get('/*', (request: FastifyRequest, reply: FastifyReply) => {
    if (isReserved(request.url)) return reply.callNotFound();
    const rawPath = request.url.split('?')[0] ?? '/';
    const decoded = (() => {
      try {
        return decodeURIComponent(rawPath);
      } catch {
        return '/';
      }
    })();
    const candidate = resolve(root, `.${decoded}`);
    // 路径穿越防护：解析结果必须仍在 root 之内。
    if (candidate !== root && !candidate.startsWith(`${root}${sep}`)) {
      return reply.status(403).send({ error: { code: 'E_FORBIDDEN', message: '路径越界' } });
    }
    if (decoded !== '/' && existsSync(candidate) && statSync(candidate).isFile()) {
      return sendFile(reply, candidate);
    }
    return sendFile(reply, indexPath);
  });
}
