/**
 * 服务子进程占位（S3-INF-01 ①：只证明 fork + 就绪探测可用）。
 *
 * S3-APP-01 会把这里替换成真正的服务宿主：拉起随包 PG/Redis → 迁移 → 起 Fastify →
 * 回报就绪。现在绑定随机端口（0），子进程把实际端口通过 IPC 报给主进程。
 */
import { createServer } from 'node:http';

const server = createServer((request, response) => {
  if (request.url === '/healthz') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ status: 'ok', pid: process.pid }));
    return;
  }
  response.writeHead(404, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ error: 'not_found' }));
});

server.listen(0, '127.0.0.1', () => {
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  process.send?.({ type: 'ready', port });
});

process.on('message', (message: unknown) => {
  if ((message as { type?: string } | null)?.type === 'shutdown') {
    server.close(() => {
      process.exit(0);
    });
  }
});
