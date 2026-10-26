/**
 * 桌面壳能力探测（只在 Electron 里存在）。
 *
 * 只读 preload 注入的 `globalThis.novelDesktop`，不 import 任何包：架构 §3.2 规则①要求
 * UI 只能通过 HTTP 与本地服务说话，而「收进托盘 / 退出应用」是**壳**的能力，不是服务的能力，
 * 走 preload 是唯一正确的通道。浏览器里打开同一份 UI（Playwright E2E 就是）时它不存在，
 * 据此把按钮隐藏——所以这里判的是「函数在不在」，不是「像不像 Electron」。
 */
export interface DesktopShell {
  /** 窗口收回托盘，同时停掉服务子进程与本应用起的运行时（外部 PostgreSQL 不受影响）。 */
  closeToTray(): void;
  /** 完全退出应用。 */
  quitApp(): void;
}

export function desktopShell(): DesktopShell | null {
  const injected = (globalThis as { novelDesktop?: Partial<DesktopShell> }).novelDesktop;
  if (typeof injected?.closeToTray !== 'function' || typeof injected.quitApp !== 'function') return null;
  return { closeToTray: injected.closeToTray, quitApp: injected.quitApp };
}
