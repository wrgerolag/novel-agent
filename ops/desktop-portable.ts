/**
 * 免安装的便携版：出一份 `win-unpacked` 到仓库外，并在桌面建一个快捷方式。
 *
 * 为什么需要它：安装版每次改动都要走 NSIS 重装一遍，而前期改动频繁；便携版把
 * 「更新」降级成「覆盖同一批文件」，快捷方式不用动，也不碰注册表与卸载登记。
 *
 * 便携版与安装版的运行时行为**一致**：`win-unpacked/NovelAgent.exe` 的 `app.isPackaged`
 * 为真，会自己起后端、走库来源判定、弹首启向导（零参数启动已实测：/doctor 200、
 * 附着指向正确、退出不停外部 PG）。
 *
 * 用法：
 *   pnpm desktop:portable
 *   pnpm desktop:portable --dest="D:/write/NovelAgent-app" --no-shortcut
 *
 * 输出目录必须在仓库外：electron-builder 在仓库内路径上做 `rename win-unpacked.tmp`
 * 会被杀软与在位句柄卡成 EPERM/EBUSY（见《S3-INF-01》§5）。
 */
'use strict';

import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

interface Args {
  readonly dest: string;
  readonly shortcut: boolean;
  readonly skipBundle: boolean;
  /** 只重建快捷方式（出包成功但快捷方式失败时，不必再等一遍 electron-builder）。 */
  readonly shortcutOnly: boolean;
}

function parseArgs(argv: readonly string[]): Args {
  const read = (flag: string): string | null => {
    const hit = argv.find((item) => item.startsWith(`--${flag}=`));
    return hit === undefined ? null : hit.slice(flag.length + 3);
  };
  return {
    dest: read('dest') ?? 'D:/write/NovelAgent-app',
    shortcut: !argv.includes('--no-shortcut'),
    skipBundle: argv.includes('--skip-bundle'),
    shortcutOnly: argv.includes('--shortcut-only'),
  };
}

function run(command: string, args: readonly string[], cwd: string): void {
  console.log(`$ ${command} ${args.join(' ')}`);
  const result = spawnSync(command, [...args], { cwd, stdio: 'inherit', shell: true });
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} 失败（退出码 ${String(result.status)}）`);
}

/**
 * 便携目录里有 NovelAgent.exe 正在跑时，electron-builder 覆盖会 EBUSY，
 * 而且失败点在一堆输出里很难读。先说清楚，让人去关，而不是留下半个目录。
 */
function assertNotRunning(exePath: string): void {
  if (!existsSync(exePath)) return;
  const probe = spawnSync('powershell.exe', [
    '-NoProfile',
    '-Command',
    `@(Get-CimInstance Win32_Process -Filter "Name='NovelAgent.exe'" | Where-Object { $_.ExecutablePath -eq '${exePath.replace(/'/gu, "''")}' }).Count`,
  ], { encoding: 'utf8' });
  const count = Number((probe.stdout ?? '').trim());
  if (Number.isFinite(count) && count > 0) {
    throw new Error(
      `便携版正在运行（${String(count)} 个进程）。先退出它——包括托盘里的图标——再重新出包，否则覆盖会失败。`,
    );
  }
}

/** 用 WScript.Shell 建 .lnk；图标取 exe 自身，所以快捷方式与任务栏图标一致。 */
function createShortcut(exePath: string, destDir: string): string {
  const desktop = spawnSync('powershell.exe', [
    '-NoProfile',
    '-Command',
    '[Environment]::GetFolderPath("Desktop")',
  ], { encoding: 'utf8' }).stdout.trim();
  if (desktop === '') throw new Error('拿不到桌面路径');

  const lnk = join(desktop, 'Novel Agent.lnk');
  const script = join(tmpdir(), `novel-shortcut-${String(Date.now())}.ps1`);
  // 参数走单引号包裹并转义内部单引号，不拼进可被解释的字符串里。
  const quote = (value: string): string => `'${value.replace(/'/gu, "''")}'`;
  // 必须带 UTF-8 BOM：`powershell.exe -File` 在没有 BOM 时按系统 ANSI（本机 GBK）读脚本，
  // 中文描述会变成乱码并把字符串引号吃掉，整个脚本直接语法失败（实测过一次）。
  writeFileSync(
    script,
    `\uFEFF${[
      '$ws = New-Object -ComObject WScript.Shell',
      `$sc = $ws.CreateShortcut(${quote(lnk)})`,
      `$sc.TargetPath = ${quote(exePath)}`,
      `$sc.WorkingDirectory = ${quote(destDir)}`,
      `$sc.IconLocation = ${quote(`${exePath},0`)}`,
      "$sc.Description = 'Novel Agent 便携版（免安装，更新只需重新出包覆盖）'",
      '$sc.Save()',
    ].join('\r\n')}\r\n`,
    'utf8',
  );
  const result = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], {
    encoding: 'utf8',
  });
  rmSync(script, { force: true });
  if (!existsSync(lnk)) {
    throw new Error(`快捷方式创建失败：${(result.stderr ?? result.stdout).slice(0, 200)}`);
  }
  return lnk;
}

function main(): void {
  const args = parseArgs(process.argv);
  const repoRoot = process.cwd();
  const exePath = join(args.dest, 'win-unpacked', 'NovelAgent.exe').split('/').join('\\');
  const winUnpacked = join(args.dest, 'win-unpacked').split('/').join('\\');

  if (args.shortcutOnly) {
    if (!existsSync(exePath)) throw new Error(`便携版不存在：${exePath}（先跑一次 pnpm desktop:portable）`);
    console.log(`便携版：${exePath}`);
    console.log(`桌面快捷方式：${createShortcut(exePath, winUnpacked)}`);
    return;
  }

  assertNotRunning(exePath);

  if (!args.skipBundle) {
    run('pnpm', ['run', 'bundle:runtime'], repoRoot);
    run('pnpm', ['--filter', '@novel/ui', 'build'], repoRoot);
  }
  run('pnpm', ['--filter', '@novel/desktop', 'build'], repoRoot);
  // electronDist 指向 node_modules 里已解包的 Electron：便携版本质是「把本地文件重排一份」，
  // 不该为了拿一份已经在磁盘上的发行包去连 GitHub（实测断网时 packaging 直接 ETIMEDOUT）。
  // 顺带保证打包用的 Electron 与依赖里的 `electron` 版本严格一致。
  run(
    'npx',
    [
      'electron-builder',
      '--win',
      '--dir',
      `--config.electronDist=${join(repoRoot, 'node_modules', 'electron', 'dist')}`,
      `--config.directories.output=${args.dest}`,
    ],
    join(repoRoot, 'apps', 'desktop'),
  );

  if (!existsSync(exePath)) throw new Error(`出包后找不到 ${exePath}`);
  console.log(`\n便携版：${exePath}`);

  if (args.shortcut) {
    console.log(`桌面快捷方式：${createShortcut(exePath, winUnpacked)}`);
  }
  console.log(
    '\n以后更新只需再跑一次 `pnpm desktop:portable`（先退出托盘里的实例）；' +
      '快捷方式与首启已存的配置（数据目录、库来源、DPAPI 密码）都不受影响。',
  );
}

try {
  main();
} catch (error) {
  console.error(`✗ ${(error as Error).message}`);
  process.exit(1);
}
