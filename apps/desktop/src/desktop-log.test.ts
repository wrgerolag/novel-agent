/**
 * 壳日志的截尾与 console 落地（纯函数 + 注入式 io，不碰真盘）。
 *
 * 钉住两条容易坏的行为：截尾必须落在整行边界（把 JSON 从中间劈开会让下一行像「日志坏了」），
 * 以及写盘失败绝不能反过来让启动失败。
 */
import { describe, expect, it } from 'vitest';
import { DESKTOP_LOG_KEEP_BYTES, DESKTOP_LOG_MAX_BYTES, attachDesktopConsole, desktopLogPath, trimDesktopLog } from './desktop-log';

describe('desktopLogPath', () => {
  it('落在 userData（不是用户自挑的数据目录）', () => {
    // join() 在 Windows 上会把分隔符归一成反斜杠，断言按归一后的形状写
    expect(desktopLogPath('C:\\Users\\x\\AppData\\Roaming\\@novel\\desktop')).toBe(
      'C:\\Users\\x\\AppData\\Roaming\\@novel\\desktop\\desktop.log',
    );
  });
});

describe('trimDesktopLog', () => {
  const line = (n: number): string => `${'x'.repeat(100)}-${String(n)}\n`;

  it('未超限原样返回', () => {
    const text = line(1) + line(2);
    expect(trimDesktopLog(text)).toBe(text);
  });

  it('超限只留尾部，且首行必须是完整行', () => {
    const text = Array.from({ length: 8_000 }, (_, i) => line(i)).join('');
    const trimmed = trimDesktopLog(text, 4_000, 1_000);
    expect(Buffer.byteLength(trimmed, 'utf8')).toBeLessThanOrEqual(1_000);
    // 每行都以 `-${i}` 结尾且以换行收尾：首行若被切，就看不到完整前缀
    expect(trimmed.startsWith('x'.repeat(100))).toBe(true);
    expect(trimmed.endsWith('\n')).toBe(true);
    expect(trimmed.split('\n').filter((item) => item !== '').every((item) => /^x{100}-\d+$/u.test(item))).toBe(true);
    // 最近的行必须在（否则等于把最后一条故障日志丢了）
    expect(trimmed).toContain(`-${String(7_999)}`);
  });

  it('默认阈值留得下几十条启动日志', () => {
    expect(DESKTOP_LOG_MAX_BYTES).toBeGreaterThan(DESKTOP_LOG_KEEP_BYTES);
    expect(DESKTOP_LOG_KEEP_BYTES).toBeGreaterThanOrEqual(256 * 1024);
  });
});

describe('attachDesktopConsole', () => {
  it('console.log/warn/error 同时进文件，restore 后不再写（判行为，不判函数身份——测试环境里 console 是被代理的）', () => {
    const chunks: string[] = [];
    const handle = attachDesktopConsole('mem/desktop.log', {
      append: (_file, text) => chunks.push(text),
    });
    console.log('[desktop] 本机向量服务就绪');
    console.error('启动失败[E_PG_NO_BINARY]');
    expect(chunks.join('')).toContain('本机向量服务就绪');
    expect(chunks.join('')).toContain('[error] 启动失败[E_PG_NO_BINARY]');
    handle.restore();
    console.log('restore 之后这一句不该再落盘');
    expect(chunks.join('')).not.toContain('restore 之后');
  });

  it('写盘抛错被吞掉：日志不能变成启动失败的原因', () => {
    const handle = attachDesktopConsole('bad/desktop.log', {
      append() {
        throw new Error('ENOSPC: no space left on device');
      },
    });
    expect(() => console.log('照常说一句话')).not.toThrow();
    expect(() => handle.write('直接写')).not.toThrow();
    handle.restore();
  });

  it('超限的旧文件在挂载时被截尾，而不是继续无限追加', () => {
    const big = 'y'.repeat(DESKTOP_LOG_MAX_BYTES + 10);
    let stored = big;
    const writes: string[] = [];
    const handle = attachDesktopConsole('mem/desktop.log', {
      read: () => stored,
      write: (_file, text) => {
        stored = text;
        writes.push(text);
      },
      append: (_file, text) => {
        stored += text;
      },
    });
    expect(writes).toHaveLength(1);
    expect(stored.length).toBeLessThan(big.length);
    handle.restore();
  });
});
