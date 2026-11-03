/**
 * 预加载：桌面壳暴露给页面的**全部**能力（启动页与真实 UI 共用同一个窗口，因此同一套）。
 *
 * 渲染进程开了 sandbox + contextIsolation，不注入 Node。页面能做的只有这几件事：
 * 重试启动、选数据目录、选库来源、收进托盘、完全退出。业务数据一律走本地服务的 HTTP API，
 * 不从这儿走——这条边界让 UI 在浏览器里也能跑（Playwright E2E 就是走浏览器）。
 */
import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('novelDesktop', {
  retryStartup: (): void => {
    ipcRenderer.send('novel:retry-startup');
  },
  /** 首次启动选择数据目录；返回选中的绝对路径，取消返回 null。 */
  chooseDataRoot: (): Promise<string | null> => ipcRenderer.invoke('novel:choose-data-root'),
  /** 用默认目录（%LOCALAPPDATA%/novel-agent）开始初始化。 */
  useDefaultDataRoot: (): void => {
    ipcRenderer.send('novel:use-default-data-root');
  },
  /** 用户选完目录后开始初始化。 */
  startRuntime: (): void => {
    ipcRenderer.send('novel:start-runtime');
  },
  /**
   * 保存库来源并继续启动。
   *
   * 返回值是「给用户看的错误文字」，null 表示已保存并开始启动。
   * `password` 不传 = 保持已存凭证不变；传空串 = 声明这个实例不要密码。
   */
  saveDatabase: (payload: Record<string, unknown>): Promise<string | null> =>
    ipcRenderer.invoke('novel:save-database', payload),
  /** 在资源管理器里选中这本参考书的文件；返回给用户看的错误文字，null 表示已打开。 */
  revealRefFile: (path: string): Promise<string | null> =>
    ipcRenderer.invoke('novel:reveal-ref-file', path),
  /** 当前库来源 / 数据目录 / 关闭行为等只读状态（设置页「桌面」分栏）。永不包含密码。 */
  getInfo: (): Promise<unknown> => ipcRenderer.invoke('novel:get-desktop-info'),
  /** 改偏好（关闭行为）；返回错误文字，null 表示已生效。 */
  setPreferences: (patch: Record<string, unknown>): Promise<string | null> =>
    ipcRenderer.invoke('novel:set-preferences', patch),
  /** 应用五槽模型编制：桌面主进程负责本机启停、探活、失败回滚，最后才写库。 */
  applyModelSelection: (selection: Record<string, unknown>): Promise<unknown> =>
    ipcRenderer.invoke('novel:apply-model-selection', selection),
  /** 「关闭」按钮：按设置里的偏好，收回托盘并停本地服务，或直接退出（外部 PostgreSQL 都不受影响）。 */
  closeWindow: (): void => {
    ipcRenderer.send('novel:close-window');
  },
  /** 完全退出：走正常 before-quit 收尾（停服务、停运行时、注销快捷键）。 */
  quitApp: (): void => {
    ipcRenderer.send('novel:quit-app');
  },
});
