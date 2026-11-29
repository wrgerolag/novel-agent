/**
 * S1-UI-01 基础组件（12 个）：Button / Chip / Panel / Rule / StatStrip /
 * Skeleton / Toast / Dialog / Drawer / Tabs / VirtualList / DiffView。
 *
 * 约束：
 * - 只消费 CSS token，不写死颜色；
 * - 每个交互组件都有可见焦点与可访问名称（axe 0 critical）；
 * - 组件不依赖业务状态，页面只组合。
 */
'use strict';

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
  type ReactNode,
} from 'react';

// ── Button ────────────────────────────────────────────────────────────────
export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  readonly variant?: 'primary' | 'secondary' | 'ghost' | 'danger';
  readonly size?: 'sm' | 'md' | 'lg';
  /** 异步进行中：置 aria-busy + disabled，文案由调用方给（测试按文本断言，不改动） */
  readonly loading?: boolean;
}

export function Button({
  variant = 'secondary',
  size = 'md',
  className = '',
  type = 'button',
  loading = false,
  disabled,
  children,
  ...rest
}: ButtonProps): ReactElement {
  const variantClass = variant === 'secondary' ? '' : ` ui-button--${variant}`;
  return (
    <button
      type={type}
      className={`ui-button${variantClass}${size === 'md' ? '' : ` ui-button--${size}`}${loading ? ' ui-button--loading' : ''}${className === '' ? '' : ` ${className}`}`}
      disabled={disabled === true || loading}
      aria-busy={loading ? true : undefined}
      {...rest}
    >
      {loading ? <span className="ui-button__spinner" aria-hidden="true" /> : null}
      {children}
    </button>
  );
}

// ── Chip ─────────────────────────────────────────────────────────────────
export interface ChipProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  readonly selected?: boolean;
  readonly tone?: 'accent' | 'green' | 'amber';
}

export function Chip({
  selected = false,
  tone = 'accent',
  className = '',
  type = 'button',
  ...rest
}: ChipProps): ReactElement {
  return (
    <button
      type={type}
      aria-pressed={selected}
      className={`ui-chip${tone === 'accent' ? '' : ` ui-chip--${tone}`}${className === '' ? '' : ` ${className}`}`}
      {...rest}
    />
  );
}

// ── Badge（B1-3）：只读状态徽标。替代「为了上色被迫传 selected」的静态 Chip，
//    不可聚焦、无 aria-pressed——键盘用户不再遇到 20+ 个点了没反应的假按钮。
export interface BadgeProps {
  readonly tone?: 'accent' | 'green' | 'amber' | 'neutral';
  readonly variant?: 'pill' | 'plain';
  readonly children?: ReactNode;
}

export function Badge({ tone = 'neutral', variant = 'pill', children }: BadgeProps): ReactElement {
  const toneClass = tone === 'neutral' ? '' : ` ui-badge--${tone}`;
  const variantClass = variant === 'pill' ? '' : ' ui-badge--plain';
  return <span className={`ui-badge${toneClass}${variantClass}`}>{children}</span>;
}

// ── Panel ────────────────────────────────────────────────────────────────
export interface PanelProps {
  readonly title: ReactNode;
  readonly actions?: ReactNode;
  readonly children: ReactNode;
  readonly className?: string;
}

export function Panel({ title, actions, children, className = '' }: PanelProps): ReactElement {
  const id = useId();
  return (
    <section className={`ui-panel${className === '' ? '' : ` ${className}`}`} aria-labelledby={id}>
      <header className="ui-panel__head">
        <h2 className="ui-panel__title" id={id}>{title}</h2>
        {actions === undefined ? null : <div className="row">{actions}</div>}
      </header>
      <div className="ui-panel__body">{children}</div>
    </section>
  );
}

// ── Rule ─────────────────────────────────────────────────────────────────
export function Rule({ label }: { readonly label?: string }): ReactElement {
  return (
    <div className="ui-rule" role={label === undefined ? 'separator' : undefined}>
      {label === undefined ? <span className="visually-hidden">分隔线</span> : <span>{label}</span>}
    </div>
  );
}

// ── StatStrip ────────────────────────────────────────────────────────────
export interface StatItem {
  readonly label: string;
  readonly value: ReactNode;
  readonly hint?: string;
}

export function StatStrip({ items }: { readonly items: readonly StatItem[] }): ReactElement {
  return (
    <dl className="ui-stat-strip">
      {items.map((item) => (
        <div className="ui-stat" key={item.label}>
          <dt className="ui-stat__label">{item.label}</dt>
          <dd className="ui-stat__value">{item.value}</dd>
          {item.hint === undefined ? null : <dd className="ui-stat__hint">{item.hint}</dd>}
        </div>
      ))}
    </dl>
  );
}

// ── Skeleton ─────────────────────────────────────────────────────────────
export function Skeleton({
  width = '100%',
  height = 14,
  lines = 1,
  label = '正在加载',
}: {
  readonly width?: number | string;
  readonly height?: number;
  readonly lines?: number;
  readonly label?: string;
}): ReactElement {
  return (
    <div role="status" aria-live="polite" aria-busy="true">
      <span className="visually-hidden">{label}</span>
      {Array.from({ length: lines }, (_, index) => (
        <div
          key={index}
          className="ui-skeleton"
          style={{ width: index === lines - 1 && lines > 1 ? '62%' : width, height, marginBottom: 8 }}
        />
      ))}
    </div>
  );
}

// ── Toast ────────────────────────────────────────────────────────────────
export interface ToastMessage {
  readonly id: number;
  readonly title: string;
  readonly message?: string;
  readonly variant?: 'success' | 'error';
}

export function ToastRegion({
  toasts,
  onDismiss,
}: {
  readonly toasts: readonly ToastMessage[];
  readonly onDismiss: (id: number) => void;
}): ReactElement {
  return (
    <div className="ui-toast-region" aria-live="polite" aria-atomic="false">
      {toasts.map((toast) => (
        <div
          key={toast.id}
          className={`ui-toast${toast.variant === 'error' ? ' ui-toast--error' : ''}`}
          role={toast.variant === 'error' ? 'alert' : 'status'}
        >
          <div className="ui-toast__body">
            <div className="ui-toast__title">{toast.title}</div>
            {toast.message === undefined ? null : <div className="ui-toast__msg">{toast.message}</div>}
          </div>
          <Button size="sm" variant="ghost" onClick={() => onDismiss(toast.id)} aria-label={`关闭通知：${toast.title}`}>
            ×
          </Button>
        </div>
      ))}
    </div>
  );
}

// ── Dialog / Drawer ──────────────────────────────────────────────────────
export function useOverlayFocus(open: boolean, onClose: () => void): React.RefObject<HTMLDivElement> {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const node = ref.current;
    // 滚动锁（B1-6）：aria-modal 不该是一句空话——背景还能滚就不算模态。
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const focusables = (): HTMLElement[] =>
      node === null
        ? []
        : [...node.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')].filter(
            (element) => !element.hasAttribute('disabled'),
          );
    focusables()[0]?.focus();
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== 'Tab') return;
      const list = focusables();
      if (list.length === 0) return;
      const first = list[0];
      const last = list[list.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = previousOverflow;
      previous?.focus();
    };
  }, [open, onClose]);
  return ref;
}

export interface DialogProps {
  readonly open: boolean;
  readonly title: string;
  readonly onClose: () => void;
  readonly children: ReactNode;
  readonly footer?: ReactNode;
}

export function Dialog({ open, title, onClose, children, footer }: DialogProps): ReactElement | null {
  const id = useId();
  const ref = useOverlayFocus(open, onClose);
  if (!open) return null;
  return (
    <div className="ui-overlay ui-overlay--center">
      <div className="ui-dialog" role="dialog" aria-modal="true" aria-labelledby={id} ref={ref}>
        <div className="ui-dialog__head">
          <h2 className="ui-dialog__title" id={id}>{title}</h2>
          <Button variant="ghost" size="sm" onClick={onClose} aria-label="关闭对话框">×</Button>
        </div>
        <div className="ui-dialog__body">{children}</div>
        {footer === undefined ? null : <div className="ui-dialog__foot">{footer}</div>}
      </div>
    </div>
  );
}

export function Drawer({
  open,
  title,
  onClose,
  children,
}: {
  readonly open: boolean;
  readonly title: string;
  readonly onClose: () => void;
  readonly children: ReactNode;
}): ReactElement | null {
  const id = useId();
  const ref = useOverlayFocus(open, onClose);
  if (!open) return null;
  return (
    <div className="ui-overlay ui-overlay--right">
      <div className="ui-drawer" role="dialog" aria-modal="true" aria-labelledby={id} ref={ref}>
        <div className="ui-drawer__head">
          <h2 className="ui-drawer__title" id={id}>{title}</h2>
          <Button variant="ghost" size="sm" onClick={onClose} aria-label="关闭抽屉">×</Button>
        </div>
        <div className="ui-drawer__body">{children}</div>
      </div>
    </div>
  );
}

// ── Tabs ─────────────────────────────────────────────────────────────────
export interface TabItem {
  readonly id: string;
  readonly label: string;
  readonly content: ReactNode;
}

export function Tabs({
  items,
  label,
  initialId,
  activeId,
  onChange,
}: {
  readonly items: readonly TabItem[];
  readonly label: string;
  readonly initialId?: string;
  readonly activeId?: string;
  readonly onChange?: (id: string) => void;
}): ReactElement {
  const [internalActive, setInternalActive] = useState(initialId ?? items[0]?.id ?? '');
  const active = activeId ?? internalActive;
  const setActive = (id: string): void => {
    if (activeId === undefined) setInternalActive(id);
    onChange?.(id);
  };
  const base = useId();
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});
  const current = items.find((item) => item.id === active) ?? items[0];

  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLButtonElement>): void => {
      if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft' && event.key !== 'Home' && event.key !== 'End') {
        return;
      }
      event.preventDefault();
      const index = items.findIndex((item) => item.id === active);
      const nextIndex =
        event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? items.length - 1
            : event.key === 'ArrowRight'
              ? (index + 1) % items.length
              : (index - 1 + items.length) % items.length;
      const next = items[nextIndex];
      if (next === undefined) return;
      setActive(next.id);
      refs.current[next.id]?.focus();
    },
    [active, items],
  );

  return (
    <div>
      <div className="ui-tabs__list" role="tablist" aria-label={label}>
        {items.map((item) => (
          <button
            key={item.id}
            ref={(element) => { refs.current[item.id] = element; }}
            type="button"
            role="tab"
            className="ui-tab"
            id={`${base}-tab-${item.id}`}
            aria-controls={`${base}-panel-${item.id}`}
            aria-selected={active === item.id}
            tabIndex={active === item.id ? 0 : -1}
            onClick={() => setActive(item.id)}
            onKeyDown={onKeyDown}
          >
            {item.label}
          </button>
        ))}
      </div>
      {current === undefined ? null : (
        <div
          className="ui-tabpanel"
          role="tabpanel"
          id={`${base}-panel-${current.id}`}
          aria-labelledby={`${base}-tab-${current.id}`}
          tabIndex={0}
        >
          {current.content}
        </div>
      )}
    </div>
  );
}

// ── VirtualList ──────────────────────────────────────────────────────────
export interface VirtualListProps<T> {
  readonly items: readonly T[];
  readonly height?: number;
  readonly itemHeight?: number;
  readonly overscan?: number;
  readonly label: string;
  /** 序号栏（0001…）：自带编号的行（如「第 N 章」）关掉它，窄栏里能省回 52px。 */
  readonly showIndex?: boolean;
  readonly renderItem: (item: T, index: number) => ReactNode;
}

export function VirtualList<T>({
  items,
  height = 320,
  itemHeight = 32,
  overscan = 6,
  label,
  showIndex = true,
  renderItem,
}: VirtualListProps<T>): ReactElement {
  const [scrollTop, setScrollTop] = useState(0);
  const viewport = useRef<HTMLDivElement>(null);
  const start = Math.max(0, Math.floor(scrollTop / itemHeight) - overscan);
  const visibleCount = Math.ceil(height / itemHeight) + overscan * 2;
  const end = Math.min(items.length, start + visibleCount);
  const slice = useMemo(() => items.slice(start, end), [items, start, end]);

  return (
    /* 高度必须落在**外框**上：外框有 1px 上下边框，若把 height 给内层视口，
       外框实际高度 = height + 2px。调用方常拿「外层容器实测高度」回灌这个 height
       （工作台章节树就是），于是每轮测量都 +2px → 容器无限长高 → 页面自己一直往下滑。
       box-sizing 全局为 border-box，给外框 height 才能让「传多少就是多少」。 */
    <div className="ui-virtual" style={{ height }}>
      <div
        className="ui-virtual__viewport"
        ref={viewport}
        style={{ height: '100%' }}
        onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
        tabIndex={0}
        role="list"
        aria-label={label}
      >
        <div className="ui-virtual__spacer" style={{ height: items.length * itemHeight, position: 'relative' }}>
          {slice.map((item, offset) => {
            const index = start + offset;
            return (
              <div
                className="ui-virtual__item"
                key={index}
                role="listitem"
                aria-setsize={items.length}
                aria-posinset={index + 1}
                style={{ top: index * itemHeight, height: itemHeight }}
              >
                {showIndex ? <span className="ui-virtual__index">{String(index + 1).padStart(4, '0')}</span> : null}
                <span className="ui-virtual__content">{renderItem(item, index)}</span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

// ── DiffView ─────────────────────────────────────────────────────────────
export interface DiffRow {
  readonly left: string;
  readonly right: string;
  readonly type: 'same' | 'changed' | 'added' | 'removed';
}

export function DiffView({
  leftTitle,
  rightTitle,
  rows,
}: {
  readonly leftTitle: string;
  readonly rightTitle: string;
  readonly rows: readonly DiffRow[];
}): ReactElement {
  return (
    <div className="ui-diff" role="table" aria-label={`${leftTitle} 与 ${rightTitle} 的差异`}>
      <div className="ui-diff__row" role="row">
        <div className="ui-diff__cell" role="columnheader">{leftTitle}</div>
        <div className="ui-diff__cell" role="columnheader">{rightTitle}</div>
      </div>
      {rows.map((row, index) => (
        <div className="ui-diff__row" role="row" key={index}>
          <div
            className={`ui-diff__cell${row.type === 'changed' || row.type === 'removed' ? ' ui-diff__cell--del' : row.type === 'added' ? ' ui-diff__cell--empty' : ''}`}
            role="cell"
          >
            <span className="ui-diff__label">{row.type === 'removed' || row.type === 'changed' ? '原文' : ' '}</span>
            {row.left}
          </div>
          <div
            className={`ui-diff__cell${row.type === 'changed' || row.type === 'added' ? ' ui-diff__cell--ins' : row.type === 'removed' ? ' ui-diff__cell--empty' : ''}`}
            role="cell"
          >
            <span className="ui-diff__label">{row.type === 'added' || row.type === 'changed' ? '修订' : ' '}</span>
            {row.right}
          </div>
        </div>
      ))}
    </div>
  );
}

// ── Progress ─────────────────────────────────────────────────────────────
/**
 * 唯一的进度条。此前四种手写条各写各的（5px / 3px / 8px / 干脆没有），
 * 同一个「进度」在四个页面长得不一样。
 *
 * 形态按「单位数」自动选：≤40 用章格（能数出还剩几章，比百分比有实感），
 * 超过就降级连续细条——600 章的批量任务塞成 600 格会细到看不见。
 */
export type ProgressTone = 'accent' | 'green' | 'amber' | 'neutral';

/** 章格形态的上限：再多就不是「数得清」而是「一片噪点」了。 */
export const PROGRESS_SEGMENT_MAX = 40;

export interface ProgressProps {
  /** 已完成单位（章 / 步）。indeterminate 或 max<=0 时忽略。 */
  readonly value: number;
  /** 总单位。<=0 表示未知（大纲/解析类任务），显示不定进度。 */
  readonly max: number;
  readonly tone?: ProgressTone;
  /** auto=按 max 自动选形态；segment/line 强制。 */
  readonly variant?: 'auto' | 'segment' | 'line';
  readonly size?: 'sm' | 'md';
  /** 总量未知：横条来回跑，不承诺百分比。 */
  readonly indeterminate?: boolean;
  /** 有单位正在跑：下一格画成空心框（「正在写这一章」）。 */
  readonly active?: boolean;
  readonly label: string;
  readonly valueText?: string;
}

export function Progress({
  value,
  max,
  tone = 'accent',
  variant = 'auto',
  size = 'md',
  indeterminate = false,
  active = false,
  label,
  valueText,
}: ProgressProps): ReactElement {
  const total = Number.isFinite(max) && max > 0 ? Math.floor(max) : 0;
  const done = total === 0 ? 0 : Math.min(Math.max(Number.isFinite(value) ? Math.floor(value) : 0, 0), total);
  const unknown = indeterminate || total === 0;
  const segment = !unknown && (variant === 'segment' || (variant === 'auto' && total <= PROGRESS_SEGMENT_MAX));
  const percent = unknown ? 0 : Math.round((done / total) * 100);

  return (
    <div
      className={`ui-progress ui-progress--${tone} ui-progress--${size}${segment ? ' ui-progress--segment' : ''}`}
      role="progressbar"
      aria-label={label}
      aria-valuemin={unknown ? undefined : 0}
      aria-valuemax={unknown ? undefined : total}
      aria-valuenow={unknown ? undefined : done}
      aria-valuetext={valueText}
    >
      {unknown ? (
        <div className="ui-progress__track">
          <div className="ui-progress__fill ui-progress__fill--indeterminate" />
        </div>
      ) : segment ? (
        <div className="ui-progress__cells">
          {Array.from({ length: total }, (_, index) => (
            <span
              key={index}
              className={`ui-progress__cell${
                index < done ? ' ui-progress__cell--done' : index === done && active ? ' ui-progress__cell--now' : ''
              }`}
            />
          ))}
        </div>
      ) : (
        <div className="ui-progress__track">
          <div className="ui-progress__fill" style={{ width: `${String(percent)}%` }} />
        </div>
      )}
    </div>
  );
}

export const COMPONENT_NAMES = [
  'Button',
  'Chip',
  'Panel',
  'Rule',
  'StatStrip',
  'Skeleton',
  'Toast',
  'Dialog',
  'Drawer',
  'Tabs',
  'VirtualList',
  'DiffView',
  'Progress',
] as const;

export type ComponentName = (typeof COMPONENT_NAMES)[number];

export function componentSlug(name: string): string {
  return name.toLowerCase();
}

export function styleWidth(width: number | string): CSSProperties {
  return { width };
}
