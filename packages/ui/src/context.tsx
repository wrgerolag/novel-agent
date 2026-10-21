/**
 * 页面级命令注册 + 全局 Toast（S1-UI-01）。
 *
 * 命令面板的命令 = 全局导航命令 + 当前页面通过 `usePageCommands` 注册的命令；
 * 页面卸载时自动清空，避免切页后执行上一页的动作。
 */
'use strict';

import { createContext, useContext, useEffect, useMemo, useRef, type ReactElement, type ReactNode } from 'react';
import { ToastRegion, type ToastMessage } from './components';

export interface PageCommand {
  readonly id: string;
  readonly label: string;
  readonly hint?: string;
  readonly run: () => void;
}

interface CommandRegistry {
  readonly setProvider: (provider: () => readonly PageCommand[]) => void;
}

const CommandRegistryContext = createContext<CommandRegistry | null>(null);

export function usePageCommands(commands: readonly PageCommand[]): void {
  const registry = useContext(CommandRegistryContext);
  const latest = useRef(commands);
  latest.current = commands;
  useEffect(() => {
    if (registry === null) return;
    registry.setProvider(() => latest.current);
    return () => registry.setProvider(() => []);
  }, [registry]);
}

interface ToastApi {
  readonly notify: (title: string, message?: string, variant?: 'success' | 'error') => void;
}

const ToastContext = createContext<ToastApi | null>(null);

export function useToast(): ToastApi {
  const api = useContext(ToastContext);
  return api ?? { notify: () => undefined };
}

export function AppProviders({
  children,
  setPageCommandProvider,
  notify,
  toasts,
  dismissToast,
}: {
  readonly children: ReactNode;
  readonly setPageCommandProvider: (provider: () => readonly PageCommand[]) => void;
  readonly notify: ToastApi['notify'];
  readonly toasts: readonly ToastMessage[];
  readonly dismissToast: (id: number) => void;
}): ReactElement {
  const registry = useMemo<CommandRegistry>(
    () => ({ setProvider: setPageCommandProvider }),
    [setPageCommandProvider],
  );
  const toastApi = useMemo<ToastApi>(() => ({ notify }), [notify]);
  return (
    <CommandRegistryContext.Provider value={registry}>
      <ToastContext.Provider value={toastApi}>
        {children}
        <ToastRegion toasts={toasts} onDismiss={dismissToast} />
      </ToastContext.Provider>
    </CommandRegistryContext.Provider>
  );
}
