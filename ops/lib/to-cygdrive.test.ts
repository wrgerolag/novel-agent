/** toCygdrivePath 的口径（S3-INF-01 实测出来的坑，锁成回归）。 */
import { describe, expect, it } from 'vitest';
import { toCygdrivePath } from './desktop-bundle';

describe('cygwin Redis 路径口径', () => {
  it('反斜杠与正斜杠的绝对盘路径都转成 /cygdrive/<小写盘>/', () => {
    expect(toCygdrivePath('C:\\Users\\ASUS\\AppData\\Local\\novel-agent\\redis.conf')).toBe(
      '/cygdrive/c/Users/ASUS/AppData/Local/novel-agent/redis.conf',
    );
    expect(toCygdrivePath('C:/Users/ASUS/redis.conf')).toBe('/cygdrive/c/Users/ASUS/redis.conf');
    expect(toCygdrivePath('D:\\RedisGo\\x\\redis.conf')).toBe('/cygdrive/d/RedisGo/x/redis.conf');
  });

  it('已是 POSIX 形态与 UNC 路径不重复加工', () => {
    expect(toCygdrivePath('/cygdrive/c/tmp/redis.conf')).toBe('/cygdrive/c/tmp/redis.conf');
    expect(toCygdrivePath('/tmp/redis.conf')).toBe('/tmp/redis.conf');
    expect(toCygdrivePath('//server/share/redis.conf')).toBe('//server/share/redis.conf');
  });

  it('相对路径原样返回（开发实例走的就是这一条：ops/redis-dev.conf）', () => {
    expect(toCygdrivePath('ops/redis-dev.conf')).toBe('ops/redis-dev.conf');
    expect(toCygdrivePath('redis-dev.conf')).toBe('redis-dev.conf');
  });
});
