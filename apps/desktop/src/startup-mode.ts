/**
 * 桌面壳启动模式的判定（纯函数，main.ts 只执行结论）。
 *
 * 单独成模块是因为这条判定出过一次严重事故：`withRuntime` 早先只认命令行参数
 * `--with-runtime`，而 NSIS 建的双击快捷方式不带任何参数——安装版启动后既不建后端
 * 也不显示「选数据目录」的表单（`shouldAskForDataRoot()` 在 `!withRuntime` 时直接返回
 * false），界面四步全灰，看着就是「卡在准备数据目录」。
 * 打包态冒烟当时是绿的，因为脚本自己传了 `--spike --with-runtime`，
 * 也就是说**验证走的是用户永远不会走的那条路**。
 */

/** 本次启动是否要起后端（随包运行时 + 服务子进程）。 */
export function shouldStartBackend(argv: readonly string[], isPackaged: boolean): boolean {
  if (argv.includes('--no-runtime')) return false;
  return isPackaged || argv.includes('--with-runtime');
}

/**
 * 是否要先问数据目录。
 *
 * 只在「要起后端 + 无人值守模式没开 + 没被环境变量指定 + 没存过 + 默认位置也没有现成集群」
 * 时问；已经跑过一次的人不该再被问第二遍。
 * `--spike` 是冒烟/无人值守路径，问了就等于把一次超时变成红灯。
 */
export function shouldAskForDataRoot(input: {
  readonly argv: readonly string[];
  readonly isPackaged: boolean;
  readonly envRoot?: string | null;
  readonly savedRoot?: string | null;
  readonly defaultClusterExists: boolean;
}): boolean {
  if (!shouldStartBackend(input.argv, input.isPackaged)) return false;
  if (input.argv.includes('--spike')) return false;
  if ((input.envRoot ?? '') !== '') return false;
  if (input.savedRoot !== undefined && input.savedRoot !== null && input.savedRoot !== '') return false;
  return !input.defaultClusterExists;
}
