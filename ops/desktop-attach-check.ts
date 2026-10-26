/**
 * 桌面版附着本机已有 PostgreSQL 的只读体检（ADR-21 改向的验收脚本）。
 *
 * 回答一个问题：**桌面版连上你现有的库之后，看得到已有的书和向量吗**。
 * 全程只跑 SELECT 与目录视图查询，不建库、不迁移、不写任何数据。
 *
 * 用法：
 *   pnpm desktop:attach-check
 *   pnpm desktop:attach-check --url=postgres://user:pw@127.0.0.1:5432/novel_agent
 *
 * 密码只经 `PGPASSWORD` 传给子进程，打印出来的一律是掩码后的连接串。
 */
'use strict';

import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { URL } from 'node:url';

import { attachExternalPostgres, REQUIRED_EXTENSIONS } from '@novel/desktop-runtime';

const execFileAsync = promisify(execFile);

/** 从 .env 里取一行（ops 脚本一律直读源码运行，不引第三方 dotenv）。 */
function readEnvFile(name: string): Record<string, string> {
  if (!existsSync(name)) return {};
  const out: Record<string, string> = {};
  for (const raw of readFileSync(name, 'utf8').split(/\r?\n/u)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
}

/** 打印用：把凭证段换成星号，避免连接串进日志或终端历史。 */
function mask(url: string): string {
  return url.replace(/\/\/[^@/]*@/u, '//***@');
}

function psqlPath(): string {
  const fromEnv = process.env.NOVEL_PG_ROOT ?? '';
  const candidates = [
    fromEnv === '' ? '' : join(fromEnv, 'bin', 'psql.exe'),
    'build/runtime/pg/bin/psql.exe',
    'C:/Program Files/PostgreSQL/16/bin/psql.exe',
  ].filter((candidate) => candidate !== '');
  const found = candidates.find((candidate) => existsSync(candidate));
  if (found === undefined) throw new Error(`找不到 psql.exe（试过：${candidates.join('、')}）`);
  return found;
}

async function query(url: string, sql: string): Promise<string> {
  const parsed = new URL(url);
  const args = [
    '-h',
    parsed.hostname,
    '-p',
    parsed.port === '' ? '5432' : parsed.port,
    '-U',
    decodeURIComponent(parsed.username),
    '-d',
    decodeURIComponent(parsed.pathname.replace(/^\//u, '')),
    '-tA',
    '-v',
    'ON_ERROR_STOP=1',
    '-c',
    sql,
  ];
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (parsed.password !== '') env.PGPASSWORD = decodeURIComponent(parsed.password);
  const { stdout } = await execFileAsync(psqlPath(), args, { encoding: 'utf8', env, timeout: 60_000 });
  return stdout.replace(/\r$/u, '').trim();
}

function argValue(flag: string): string | null {
  const prefix = `--${flag}=`;
  const hit = process.argv.find((item) => item.startsWith(prefix));
  return hit === undefined ? null : hit.slice(prefix.length);
}

async function main(): Promise<number> {
  const env = readEnvFile('.env');
  const url = argValue('url') ?? env.DATABASE_URL ?? '';
  if (url === '') {
    console.error('缺少连接串：用 --url= 传，或在 .env 里写 DATABASE_URL');
    return 2;
  }
  const parsed = new URL(url);
  const target = {
    host: parsed.hostname,
    port: parsed.port === '' ? 5432 : Number(parsed.port),
    user: decodeURIComponent(parsed.username),
    database: decodeURIComponent(parsed.pathname.replace(/^\//u, '')),
    ...(parsed.password === '' ? {} : { password: decodeURIComponent(parsed.password) }),
  };

  console.log(`目标：${mask(url)}`);
  const attached = await attachExternalPostgres(target, { psqlPath: psqlPath() });
  const identity = attached.identity;
  console.log(`  自证库名    ${identity.database}`);
  console.log(`  实际端口    ${String(identity.serverPort)}`);
  console.log(`  版本        PostgreSQL ${identity.version}`);
  console.log(`  数据目录    ${identity.dataDirectory}`);
  console.log(
    `  必需扩展    已装 [${identity.installedExtensions.join(', ')}] / 可装 [${identity.availableExtensions.join(', ')}]`,
  );

  const missing = REQUIRED_EXTENSIONS.filter(
    (name) => !identity.installedExtensions.includes(name) && !identity.availableExtensions.includes(name),
  );
  if (missing.length > 0) {
    console.error(`✗ 缺扩展：${missing.join('、')}——桌面版连上也没有向量检索`);
    return 1;
  }

  // 真正要回答的是「书和向量在不在里面」，所以数一遍而不是只看连得上。
  // SQL 里的字面量必须纯 ASCII：Windows 上 psql 按控制台代码页（本机 GBK）转码 argv，
  // 中文字面量会带着非法 UTF-8 字节进服务器，直接报「无效的 UTF8 编码字节顺序」。
  const counts = await query(
    url,
    "SELECT coalesce(string_agg(scope || '=' || c, ' / '), '(empty)') FROM (SELECT scope, count(*) AS c FROM chunk_vec GROUP BY scope) t",
  );
  const size = await query(url, 'SELECT pg_size_pretty(pg_database_size(current_database()))');
  const hnsw = await query(
    url,
    "SELECT coalesce(string_agg(indexname || ' ' || sz, ' / '), '(no hnsw)') FROM (SELECT indexname, pg_size_pretty(pg_relation_size(indexname::regclass)) AS sz FROM pg_indexes WHERE tablename = 'chunk_vec' AND indexdef ILIKE '%USING hnsw%') t",
  );
  const works = await query(url, 'SELECT count(*) FROM works');
  const refs = await query(url, 'SELECT count(*) FROM refs');
  const refChapters = await query(url, 'SELECT count(*) FROM ref_chapters');

  console.log(`  作品数      ${works}`);
  console.log(`  参考书      ${refs} 本 / ${refChapters} 章`);
  console.log(`  chunk_vec   ${counts}`);
  console.log(`  HNSW 索引   ${hnsw}`);
  console.log(`  库体积      ${size}`);
  console.log('✓ 附着可用：桌面版按这条路径启动就能看到现有数据');
  return 0;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(`✗ 体检失败：${(error as Error).message}`);
    process.exit(1);
  },
);
