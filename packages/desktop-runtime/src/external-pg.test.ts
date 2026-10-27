/**
 * 附着外部 PostgreSQL 的判定（ADR-21 改向）。
 *
 * 全离线：`run` / `tcpOpen` 都是注入点，所以这里断言的是**分类与调用形状**
 * （包括「密码绝不进 argv」这条安全边界），不是某台机器上的库连不连得上。
 * 真连接在 `external-pg.integration.test.ts`。
 */
import { describe, expect, it } from 'vitest';

import {
  attachExternalPostgres,
  buildDatabaseUrl,
  classifyPsqlFailure,
  parseIdentityRow,
  validateExternalPgTarget,
  REQUIRED_EXTENSIONS,
  type ExternalPgTarget,
} from './external-pg';
import { WINDOWS_MISSING_DLL_EXIT_CODE } from './plan';
import { classifyStartupError } from './startup-fault';

const TARGET: ExternalPgTarget = {
  host: '127.0.0.1',
  port: 5432,
  user: 'postgres',
  database: 'novel_agent',
  password: 'p@ss:w/rd',
};

/** psql 的 `-tA` 输出：制表符分隔的一行。 */
const IDENTITY_OK = 'novel_agent\t5432\t16.10\tC:/Program Files/PostgreSQL/16/data\r\n';

interface Calls {
  readonly sqls: string[];
  readonly argv: string[][];
}

/** 按 SQL 特征回包，同时把每次调用的 argv 全量记下来供断言。 */
function fakePsql(responses: Partial<Record<'identity' | 'installed' | 'available', string>>, calls: Calls) {
  return async (_exe: string, args: readonly string[]): Promise<string> => {
    calls.argv.push([...args]);
    const sql = args[args.length - 1] ?? '';
    calls.sqls.push(sql);
    if (sql.includes('current_database()')) return responses.identity ?? IDENTITY_OK;
    if (sql.includes('FROM pg_extension')) return responses.installed ?? '';
    if (sql.includes('FROM pg_available_extensions')) return responses.available ?? '';
    throw new Error(`未预期的 SQL：${sql.slice(0, 60)}`);
  };
}

/** 「没有密码」= 属性缺席（trust 实例），不是 `password: undefined`。 */
const PASSWORDLESS = { host: TARGET.host, port: TARGET.port, user: TARGET.user, database: TARGET.database };

describe('validateExternalPgTarget', () => {
  it('去掉首尾空白后接受常规参数', () => {
    expect(
      validateExternalPgTarget({ ...TARGET, host: ' 127.0.0.1 ', database: ' novel_agent ' }),
    ).toMatchObject({ host: '127.0.0.1', database: 'novel_agent', port: 5432 });
  });

  it('无密码的目标保持属性缺席', () => {
    expect('password' in validateExternalPgTarget(PASSWORDLESS)).toBe(false);
  });

  it.each([
    [{ ...TARGET, host: '' }, '主机为空'],
    [{ ...TARGET, host: '127. 0.0.1' }, '主机不得含空白或换行'],
    [{ ...TARGET, host: '-h' }, '主机不得以 - 开头'],
    [{ ...TARGET, port: 0 }, '端口必须是'],
    [{ ...TARGET, port: 70_000 }, '端口必须是'],
    [{ ...TARGET, port: 5432.5 }, '端口必须是'],
    [{ ...TARGET, user: '  ' }, '用户名为空'],
    [{ ...TARGET, database: 'a b' }, '库名不得含空白或换行'],
    [{ ...TARGET, password: 'a\nb' }, '密码不得含换行'],
  ])('拒绝 %j', (input, reason) => {
    expect(() => validateExternalPgTarget(input)).toThrow(reason);
  });

  it('非法参数带 E_PG_TARGET 码，故障页据此给恢复路径', () => {
    const error = (() => {
      try {
        validateExternalPgTarget({ ...TARGET, database: '' });
        return null;
      } catch (caught) {
        return caught as Error & { code?: string };
      }
    })();
    expect(error?.code).toBe('E_PG_TARGET');
  });
});

describe('buildDatabaseUrl', () => {
  it('密码里的分隔符不会把 URL 解析到别的 host 或库', () => {
    expect(buildDatabaseUrl(TARGET)).toBe(
      'postgres://postgres:p%40ss%3Aw%2Frd@127.0.0.1:5432/novel_agent',
    );
  });

  it('无密码时不留空凭证段（trust 认证的随包实例就是这个形状）', () => {
    expect(buildDatabaseUrl(PASSWORDLESS)).toBe('postgres://postgres@127.0.0.1:5432/novel_agent');
  });
});

describe('parseIdentityRow', () => {
  it('解析自证四元组', () => {
    expect(parseIdentityRow(IDENTITY_OK)).toEqual({
      database: 'novel_agent',
      serverPort: 5432,
      version: '16.10',
      dataDirectory: 'C:/Program Files/PostgreSQL/16/data',
    });
  });

  it('端口不是数字即判解析失败，不返回 NaN 让下游静默连错端口', () => {
    expect(() => parseIdentityRow('novel_agent\tnot-a-port\t16.10\t')).toThrow(/无法解析/u);
  });
});

describe('attachExternalPostgres', () => {
  const open = async (): Promise<boolean> => true;
  const closed = async (): Promise<boolean> => false;

  it('端口不通时先报「不可达」，不去跑 psql', async () => {
    const calls: Calls = { sqls: [], argv: [] };
    await expect(
      attachExternalPostgres(TARGET, { psqlPath: 'psql.exe', run: fakePsql({}, calls), tcpOpen: closed }),
    ).rejects.toThrow(/不可达/u);
    expect(calls.sqls).toEqual([]);
  });

  it('成功时给出身份与可用 URL', async () => {
    const calls: Calls = { sqls: [], argv: [] };
    const result = await attachExternalPostgres(
      TARGET,
      {
        psqlPath: 'psql.exe',
        tcpOpen: open,
        run: fakePsql(
          {
            identity: IDENTITY_OK,
            installed: 'vector,pg_trgm,pgcrypto',
            available: 'vector,pg_trgm,pgcrypto',
          },
          calls,
        ),
      },
      ['vector'],
    );
    expect(result.identity.database).toBe('novel_agent');
    expect(result.identity.serverPort).toBe(5432);
    expect(result.identity.dataDirectory).toBe('C:/Program Files/PostgreSQL/16/data');
    expect(result.databaseUrl).toContain('@127.0.0.1:5432/novel_agent');
    // 两个目录视图列名不同：写成 extname 查 available 会直接报错（集成测试实测踩过）。
    expect(calls.sqls.some((sql) => /FROM pg_extension WHERE extname IN/u.test(sql))).toBe(true);
    expect(
      calls.sqls.some((sql) => /FROM pg_available_extensions WHERE name IN/u.test(sql)),
    ).toBe(true);
  });

  it('密码只经 PGPASSWORD 环境变量传递，绝不进命令行', async () => {
    const seenArgs: string[][] = [];
    const seenEnvs: NodeJS.ProcessEnv[] = [];
    await attachExternalPostgres(TARGET, {
      psqlPath: 'psql.exe',
      tcpOpen: open,
      run: async (_exe, args, env) => {
        seenArgs.push([...args]);
        seenEnvs.push(env);
        const sql = args[args.length - 1] ?? '';
        return sql.includes('current_database()') ? IDENTITY_OK : REQUIRED_EXTENSIONS.join(',');
      },
    });
    expect(seenArgs.some((args) => args.includes('p@ss:w/rd'))).toBe(false);
    expect(seenEnvs[0]?.PGPASSWORD).toBe('p@ss:w/rd');
    // 连接参数逐项成对传递，杜绝「拼进一条命令字符串」那种会被 shell 解释的写法。
    expect(seenArgs[0]).toEqual([
      '-h',
      '127.0.0.1',
      '-p',
      '5432',
      '-U',
      'postgres',
      '-d',
      'novel_agent',
      '-tA',
      '-P',
      'fieldsep=\t',
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      expect.stringContaining('current_database()'),
    ]);
    // SQL 必须由 -c 引出：裸位置参数在 psql 里是**库名**，漏掉 -c 等于把 SQL 当dbname 传，
    // 集成测试实测过一次（报 extra command-line argument ignored）。
    expect(seenArgs[0]?.[seenArgs[0].length - 2]).toBe('-c');
  });

  it('连到的库名与请求不一致时报错，不静默用别的库起来', async () => {
    await expect(
      attachExternalPostgres(TARGET, {
        psqlPath: 'psql.exe',
        tcpOpen: open,
        run: fakePsql({ identity: 'postgres\t5432\t16.10\t' }, { sqls: [], argv: [] }),
      }),
    ).rejects.toThrow(/不是预期的库/u);
  });

  it('扩展「装了」或「装得上」都算过——迁移里是 CREATE EXTENSION IF NOT EXISTS', async () => {
    const calls: Calls = { sqls: [], argv: [] };
    const result = await attachExternalPostgres(
      TARGET,
      {
        psqlPath: 'psql.exe',
        tcpOpen: open,
        // 一个都没装，但三个都可用：0000_extensions.sql 会在服务启动时建。
        run: fakePsql({ installed: '', available: REQUIRED_EXTENSIONS.join(',') }, calls),
      },
      REQUIRED_EXTENSIONS,
    );
    expect(result.identity.installedExtensions).toEqual([]);
    expect(result.identity.availableExtensions).toHaveLength(3);
  });

  it('扩展既没装也装不上时硬拦，报错点名缺哪几个', async () => {
    await expect(
      attachExternalPostgres(
        TARGET,
        {
          psqlPath: 'psql.exe',
          tcpOpen: open,
          run: fakePsql({ installed: '', available: 'pg_trgm' }, { sqls: [], argv: [] }),
        },
        REQUIRED_EXTENSIONS,
      ),
    ).rejects.toThrow(/缺扩展：vector、pgcrypto/u);
  });

  it('库不存在与认证失败各自成类（判据是 psql 的 stderr）', () => {
    expect(classifyPsqlFailure(new Error('exit 2')).code).toBe('E_PG_CONNECT');
    expect(
      classifyPsqlFailure({ stderr: 'psql: error: database "novel_agent" does not exist' }).code,
    ).toBe('E_PG_NO_DB');
    const auth = classifyPsqlFailure({
      stderr: 'FATAL: password authentication failed for user "postgres"',
    });
    expect(auth.code).toBe('E_PG_AUTH');
    expect(auth.message).toMatch(/认证失败/u);
  });

  it('认证失败要认本地化文案里的 ASCII 关键字：中文 psql 的整句会被 GBK 解码成乱码', () => {
    // 本机实测 stderr：`psql: 错误: 连接到"127.0.0.1"上的服务器，端口5432失败：致命错误:  用户 "postgres" Password 认证失败`
    const localized = classifyPsqlFailure({
      stderr: 'psql: 错误: 连接到"127.0.0.1"上的服务器 · 致命错误: 用户 "postgres" Password 认证失败',
      code: 2,
    });
    expect(localized.code).toBe('E_PG_AUTH');
    expect(classifyPsqlFailure({ stderr: 'fe_sendauth: no password supplied', code: 2 }).code).toBe('E_PG_AUTH');
  });

  it('到点被杀且无输出：按「没填密码」上报，并给出填密码的动作（现场实测就是这个形态）', () => {
    const stalled = classifyPsqlFailure({ message: 'Command failed: psql …', killed: true, stderr: '' });
    expect(stalled.code).toBe('E_PG_AUTH');
    expect(stalled.message).toContain('没有任何输出');
    expect(stalled.message).toContain('库密码');
    expect(classifyStartupError(stalled).kind).toBe('db_connect');
  });

  it('psql 的 stderr 尾部要留在报错里，否则现场无从定位', () => {
    const error = classifyPsqlFailure({ stderr: 'FATAL: database system is starting up' });
    expect(error.message).toContain('database system is starting up');
  });

  it('依赖 DLL 缺失：Windows 只给 0xC0000135、stderr 全空 → 单独判 E_PG_NO_BINARY，不许混进「连不上」', () => {
    // 现场复现：随包 psql.exe 没带 libpq.dll，用户双击快捷方式（PATH 里没有系统 PG 的 bin）时的原始错误
    const dllMissing = classifyPsqlFailure({
      message: 'Command failed: …\\psql.exe -h 127.0.0.1 -p 5432 …',
      code: WINDOWS_MISSING_DLL_EXIT_CODE,
      stderr: '',
    });
    expect(dllMissing.code).toBe('E_PG_NO_BINARY');
    expect(dllMissing.message).toContain('0xC0000135');

    const notFound = classifyPsqlFailure(Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
    expect(notFound.code).toBe('E_PG_NO_BINARY');

    const cygwinStyle = classifyPsqlFailure({
      stderr: 'error while loading shared libraries: libpq.dll: cannot open shared object file',
    });
    expect(cygwinStyle.code).toBe('E_PG_NO_BINARY');

    // 分类不能反向误伤：普通非零退出（stderr 空）仍是连接失败，且要带退出码而不是只留一句 Command failed
    const plain = classifyPsqlFailure({ message: 'Command failed: psql …', code: 2, stderr: '' });
    expect(plain.code).toBe('E_PG_CONNECT');
    expect(plain.message).toContain('退出码 0x2');
    expect(classifyStartupError(plain).kind).toBe('db_connect');
    expect(classifyStartupError(dllMissing).kind).toBe('db_binary');
  });
});

describe('classifyStartupError 的附着故障', () => {
  const withCode = (code: string): Error & { code: string } => Object.assign(new Error(code), { code });
  const cases = [
    ['E_PG_UNREACHABLE', 'db_connect'],
    ['E_PG_AUTH', 'db_connect'],
    ['E_PG_CONNECT', 'db_connect'],
    ['E_PG_TARGET', 'db_target'],
    ['E_PG_NO_BINARY', 'db_binary'],
    ['E_PG_NO_DB', 'db_no_db'],
    ['E_PG_MISMATCH', 'db_mismatch'],
    ['E_PG_EXTENSION', 'db_extension'],
  ] as const;

  it.each(cases)('%s → %s', (code, kind) => {
    expect(classifyStartupError(withCode(code)).kind).toBe(kind);
  });

  it('每条都带可恢复路径，且都不落到 unknown（S3-APP-01 验收④的字面要求）', () => {
    for (const [code] of cases) {
      const fault = classifyStartupError(withCode(code));
      expect(fault.recovery.length).toBeGreaterThan(10);
      expect(fault.title).not.toBe('本地服务启动失败');
    }
  });

  it('不可达报错里带「超时」字样时仍归 db_connect，不被超时分类抢走', () => {
    const error = Object.assign(new Error('外部 PostgreSQL 不可达：127.0.0.1:5432（超时）'), {
      code: 'E_PG_UNREACHABLE',
    });
    expect(classifyStartupError(error).kind).toBe('db_connect');
  });
});
