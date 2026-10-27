/**
 * 出包自足性检查用的「干净 PATH」（S3-INF-01 补的口径）。
 *
 * 随包二进制必须只靠**自己目录里的文件**跑起来。开发机的 PATH 里常有
 * `C:\Program Files\PostgreSQL\16\bin` 与 git-bash 的运行库，于是「校验脚本全绿、
 * 用户双击报错」：psql.exe 借到了系统里的 libpq.dll，而快捷方式启动的进程没有那条目。
 * Windows 上依赖 DLL 缺失不写 stderr，只给退出码 `0xC0000135`，所以靠读日志是查不出来的。
 *
 * 这里把 PATH 收到只剩系统目录，其余环境变量原样保留——目标是复现「双击启动」，
 * 不是复现「空环境」。
 */
'use strict';

/** 复现登录会话双击时的最小 PATH；其它变量继承，避免 initdb 因缺 TEMP/SYSTEMROOT 而假失败。 */
export function withSterilePath(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const systemRoot = env.SystemRoot ?? env.SYSTEMROOT ?? env.windir ?? 'C:\\Windows';
  return { ...env, PATH: `${systemRoot}\\System32;${systemRoot}` };
}

/**
 * 判定一次 spawn 失败是不是「二进制本身跑不起来」而不是「程序逻辑失败」。
 *
 * 退出码 `0xC0000135`（STATUS_DLL_NOT_FOUND）与 ENOENT 都属前者：
 * 这种情况下报「连接数据库失败」是误导，用户会去查密码和防火墙。
 */
export function isBinaryUnusable(error: unknown): boolean {
  const err = error as { code?: string | number; stderr?: string } | null;
  if (err === null) return false;
  if (err.code === 'ENOENT') return true;
  if (typeof err.code === 'number' && err.code === 3221225781) return true;
  return /error while loading shared libraries|STATUS_DLL_NOT_FOUND|0xC0000135/iu.test(
    typeof err.stderr === 'string' ? err.stderr : '',
  );
}
