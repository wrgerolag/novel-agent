/**
 * ⌘K / Ctrl+K 命令面板（S1-UI-01）。
 *
 * 纯键盘：↑/↓ 选择、Enter 执行、Esc 关闭；输入框自动聚焦。
 * 命令来自全局导航 + 当前页面注册（页面切换后自动失效）。
 */
'use strict';

import { useEffect, useId, useMemo, useRef, useState, type ReactElement } from 'react';
import { useOverlayFocus } from '../components';
import type { PageCommand } from '../context';

export interface PaletteCommand extends PageCommand {
  readonly group: '页面' | '导航' | '组件';
}

export function CommandPalette({
  open,
  commands,
  onClose,
  onRun,
}: {
  readonly open: boolean;
  readonly commands: readonly PaletteCommand[];
  readonly onClose: () => void;
  readonly onRun: (command: PaletteCommand) => void;
}): ReactElement | null {
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();
  // B1-6：与 Dialog/Drawer 同一套模态纪律（Tab 陷阱 / 滚动锁 / 焦点归还）。
  const panelRef = useOverlayFocus(open, onClose);
  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (keyword === '') return commands;
    return commands.filter(
      (command) =>
        command.label.toLowerCase().includes(keyword) ||
        command.group.toLowerCase().includes(keyword) ||
        (command.hint ?? '').toLowerCase().includes(keyword),
    );
  }, [commands, query]);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setSelected(0);
  }, [open]);

  useEffect(() => {
    setSelected((current) => Math.min(current, Math.max(0, filtered.length - 1)));
  }, [filtered.length]);

  if (!open) return null;

  const runAt = (index: number): void => {
    const command = filtered[index];
    if (command === undefined) return;
    onRun(command);
  };

  return (
    <div className="command-overlay">
      <div className="command-panel" role="dialog" aria-modal="true" aria-label="命令面板" ref={panelRef}>
        <label className="visually-hidden" htmlFor={`${listId}-input`}>搜索命令</label>
        <input
          id={`${listId}-input`}
          ref={inputRef}
          className="command-input"
          value={query}
          placeholder="输入命令或页面名…"
          autoComplete="off"
          autoFocus
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={filtered[selected] === undefined ? undefined : `${listId}-${filtered[selected].id}`}
          onChange={(event) => {
            setQuery(event.target.value);
            setSelected(0);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              onClose();
            } else if (event.key === 'ArrowDown') {
              event.preventDefault();
              setSelected((current) => Math.min(filtered.length - 1, current + 1));
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              setSelected((current) => Math.max(0, current - 1));
            } else if (event.key === 'Enter') {
              event.preventDefault();
              runAt(selected);
            }
          }}
        />
        <ul className="command-list" id={listId} role="listbox" aria-label="可用命令">
          {filtered.length === 0 ? (
            <li className="command-empty">没有匹配的命令</li>
          ) : (
            filtered.map((command, index) => (
              <li
                key={command.id}
                id={`${listId}-${command.id}`}
                className="command-item"
                role="option"
                aria-selected={index === selected}
                onMouseEnter={() => setSelected(index)}
                onMouseDown={(event) => {
                  event.preventDefault();
                  runAt(index);
                }}
              >
                <span>{command.label}</span>
                <span className="command-item__hint">{command.hint ?? command.group}</span>
              </li>
            ))
          )}
        </ul>
      </div>
    </div>
  );
}
