/**
 * Redis 开发实例库单测（锁定路径 + conf 纪律）。
 */
import { describe, expect, it } from 'vitest';
import {
  REDIS_863_DIR,
  REDIS_CLI,
  REDIS_DEV_DBFILENAME,
  REDIS_DEV_PORT,
  REDIS_EXPECTED_VERSION,
  REDIS_SERVER,
  redisConfContent,
} from './redis-dev';

describe('Redis 8.6.3 锁定路径（PATH 3.0.504 是陷阱）', () => {
  it('绝对路径与版本锁定', () => {
    expect(REDIS_863_DIR).toBe(
      'D:/RedisGo/Redis-8.6.3-Windows-x64-cygwin/Redis-8.6.3-Windows-x64-cygwin',
    );
    expect(REDIS_CLI.endsWith('redis-cli.exe')).toBe(true);
    expect(REDIS_SERVER.endsWith('redis-server.exe')).toBe(true);
    expect(REDIS_EXPECTED_VERSION).toBe('8.6.3');
  });
});

describe('redis-dev.conf 内容纪律', () => {
  const conf = redisConfContent();
  it('只监听回环 + 端口 6379', () => {
    expect(conf).toContain(`port ${REDIS_DEV_PORT}`);
    expect(conf).toContain('bind 127.0.0.1');
  });
  it('AOF 开启且 everysec（ADR-20 问题 6）', () => {
    expect(conf).toContain('appendonly yes');
    expect(conf).toContain('appendfsync everysec');
  });
  it('dir 指向项目外临时目录 + 独立 dbfilename + 正斜杠', () => {
    expect(conf).toMatch(/dir [^\\]+novel-redis-dev/);
    expect(conf).not.toContain('\\');
    expect(conf).toContain(`dbfilename ${REDIS_DEV_DBFILENAME}`);
    expect(conf).toContain('save ""');
  });
});
