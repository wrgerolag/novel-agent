/**
 * 桌面壳能力探测（只在 Electron 里存在）。
 *
 * 只读 preload 注入的 `globalThis.novelDesktop`，不 import 任何包：架构 §3.2 规则①要求
 * UI 只能通过 HTTP 与本地服务说话，而「收进托盘 / 退出应用 / 改库来源」是**壳**的能力，
 * 不是服务的能力，走 preload 是唯一正确的通道。浏览器里打开同一份 UI（Playwright E2E
 * 就是）时它不存在，据此隐藏相关入口——所以判的是「函数在不在」，不是「像不像 Electron」。
 *
 * `getInfo` 额外做一次形状校验：开发态 `dist/preload.js` 是单独编译的产物，
 * 与页面不同步时（历史上出过「启动页按钮无桥」）宁可显示「读不到」，
 * 也不要拿半截对象去渲染设置页。
 */
import type {
  DesktopCloseAction,
  DesktopDatabaseDraft,
  DesktopInfo,
  DesktopModelApplyResult,
  ModelSlotSelection,
} from '@novel/shared-types';

export interface DesktopShell {
  /** 「关闭」按钮：收回托盘并停本地服务，或直接退出——按用户在设置里选的偏好走。 */
  closeWindow(): void;
  /** 完全退出应用。 */
  quitApp(): void;
  /** 当前库来源 / 数据目录 / 关闭行为；读不到（桥版本不匹配）时为 null。 */
  getInfo(): Promise<DesktopInfo | null>;
  /** 保存库来源；返回给用户看的错误文字，null 表示已保存。 */
  saveDatabase(draft: DesktopDatabaseDraft): Promise<string | null>;
  /** 改偏好；返回错误文字，null 表示已生效。 */
  setPreferences(patch: {
    closeAction: DesktopCloseAction;
    writerDevice?: 'gpu' | 'memory';
  }): Promise<string | null>;
  /** 应用五槽模型编制；桌面端负责本机启停与失败回滚。 */
  applyModelSelection(selection: ModelSlotSelection): Promise<DesktopModelApplyResult>;
}

interface InjectedBridge {
  closeWindow?: unknown;
  quitApp?: unknown;
  getInfo?: unknown;
  saveDatabase?: unknown;
  setPreferences?: unknown;
  applyModelSelection?: unknown;
}

function asInfo(raw: unknown): DesktopInfo | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const value = raw as Partial<DesktopInfo>;
  if (typeof value.appVersion !== 'string' || typeof value.dataRoot !== 'string') return null;
  if (value.closeAction !== 'tray' && value.closeAction !== 'quit') return null;
  if (value.databaseSource !== 'bundled' && value.databaseSource !== 'external' && value.databaseSource !== 'undecided') {
    return null;
  }
  return value as DesktopInfo;
}

export function desktopShell(): DesktopShell | null {
  const injected = (globalThis as { novelDesktop?: InjectedBridge }).novelDesktop;
  if (injected === undefined || injected === null) return null;
  const { closeWindow, quitApp, getInfo, saveDatabase, setPreferences, applyModelSelection } = injected;
  if (typeof closeWindow !== 'function' || typeof quitApp !== 'function') return null;
  const call = (fn: unknown, ...args: unknown[]): Promise<unknown> =>
    typeof fn === 'function' ? Promise.resolve((fn as (...a: unknown[]) => unknown)(...args)) : Promise.resolve(null);
  return {
    closeWindow: () => (closeWindow as () => void)(),
    quitApp: () => (quitApp as () => void)(),
    getInfo: async () => asInfo(await call(getInfo)),
    saveDatabase: async (draft) => {
      const message = await call(saveDatabase, draft);
      return typeof message === 'string' ? message : null;
    },
    setPreferences: async (patch) => {
      const message = await call(setPreferences, patch);
      return typeof message === 'string' ? message : null;
    },
    applyModelSelection: async (selection) => {
      const raw = await call(applyModelSelection, selection);
      if (typeof raw !== 'object' || raw === null) {
        return {
          ok: false,
          message: '桌面桥版本不匹配：无法应用模型编制。重启应用可恢复。',
          runtimes: [],
          conflicts: [],
        };
      }
      return raw as DesktopModelApplyResult;
    },
  };
}
