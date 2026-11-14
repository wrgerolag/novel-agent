/**
 * 文风仪表盘（P0-1 / P1-4 / P1-5 / P0-2）。
 *
 * 仿写演进中长出了四套都在「管文风」的独立旋钮（风格卡 / 仿写强度 / 检索规划 / 融合方案），
 * 此前作者在任何一页都看不到「当前到底哪一组合在生效」。这里把它们聚合成一份可读态，
 * 并暴露两类此前静默的问题：
 * - 风格卡 ↔ 融合方案 双重约束同一批维度（P0-1）；
 * - 融合方案把参与书全标成 avoid、实际未生效（P1-5）。
 *
 * 三个出口共用同一份数据与告警口径：
 * - `StyleDashboardPanel`：设置页「创作参数」里的完整视图（P1-4）；
 * - `StyleDashboardSummary`：仿写面板顶部的紧凑条，让风格卡与告警在**配方案的当下**就可见（P0-1/P0-2/P1-5）；
 * - `StyleDashboardAlerts`：只渲染告警，供前两者复用。
 *
 * 纯展示 + 观察态告警，不改动任何生成行为。
 */
'use strict';

import { useCallback, useEffect, useState, type ReactElement } from 'react';

import { api, ApiError, type StyleDashboardView } from '../api/client';
import { Badge, Button, Panel } from '../components';
import { imitationStrengthLabel } from '../lib/imitation-strength';

const PLANNING_LABELS: Readonly<Record<StyleDashboardView['referencePlanning'], string>> = {
  off: '关闭',
  auto: '自动（仅重档）',
  always: '总是',
};

const SLOT_LABELS: Readonly<Record<string, string>> = {
  sentence: '句长',
  dialogue: '对话',
  figures: '比喻',
  paragraph: '段落',
};

function slotLabels(slots: readonly string[]): string {
  return slots.map((slot) => SLOT_LABELS[slot] ?? slot).join('、');
}

interface DashboardState {
  readonly view: StyleDashboardView | null;
  readonly loading: boolean;
  readonly error: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.find((item) => item === value) ?? fallback;
}

/**
 * 边界归一化：HTTP 声明的是强类型，但运行时仍可能拿到缺字段的对象
 * （老服务端、降级桩、测试 fetch 兜底 `{}`）。这里补齐缺省，避免整页因读 `.name` 崩掉。
 */
export function normalizeStyleDashboard(raw: unknown): StyleDashboardView | null {
  if (!isRecord(raw)) return null;
  const presetRaw = raw['stylePreset'];
  const preset = isRecord(presetRaw)
    ? {
        id: String(presetRaw['id'] ?? ''),
        name: String(presetRaw['name'] ?? ''),
        overriddenSlots: Array.isArray(presetRaw['overriddenSlots'])
          ? presetRaw['overriddenSlots'].map(String)
          : [],
      }
    : null;
  const planRaw = raw['fusionPlan'];
  const fusionPlan = isRecord(planRaw)
    ? {
        orientation: String(planRaw['orientation'] ?? ''),
        hasStyleRole: planRaw['hasStyleRole'] === true,
        styleAnchorTitle: typeof planRaw['styleAnchorTitle'] === 'string' ? planRaw['styleAnchorTitle'] : null,
        avoidCollapsed: planRaw['avoidCollapsed'] === true,
        avoidedRefTitles: Array.isArray(planRaw['avoidedRefTitles'])
          ? planRaw['avoidedRefTitles'].map(String)
          : [],
      }
    : null;
  const conflictsRaw = Array.isArray(raw['styleConflicts']) ? raw['styleConflicts'] : [];
  const styleConflicts = conflictsRaw.filter(isRecord).map((item) => ({
    presetId: String(item['presetId'] ?? ''),
    presetName: String(item['presetName'] ?? ''),
    dimensions: Array.isArray(item['dimensions']) ? item['dimensions'].map(String) : [],
    message: String(item['message'] ?? ''),
  }));
  return {
    stylePreset: preset,
    imitationStrength: oneOf(raw['imitationStrength'], ['light', 'medium', 'heavy'] as const, 'medium'),
    referencePlanning: oneOf(raw['referencePlanning'], ['off', 'auto', 'always'] as const, 'auto'),
    fusionPlan,
    styleConflicts,
  };
}

/** 单一取数口径：设置页与仿写面板读的是同一个 `/works/:id/style-dashboard`。 */
export function useStyleDashboard(
  workId: string,
  refreshSignal = 0,
): DashboardState & { readonly refresh: () => void } {
  const [state, setState] = useState<DashboardState>({ view: null, loading: true, error: '' });
  const [nonce, setNonce] = useState(0);
  const refresh = useCallback(() => setNonce((value) => value + 1), []);

  useEffect(() => {
    if (workId === '') return;
    let cancelled = false;
    setState((prev) => ({ ...prev, loading: true, error: '' }));
    // 包一层 Promise：万一取数函数本身同步抛错（旧构建 / mock 缺方法），也走同一条错误分支。
    void Promise.resolve()
      .then(() => api.getStyleDashboard(workId))
      .then((next) => {
        if (!cancelled) setState({ view: normalizeStyleDashboard(next), loading: false, error: '' });
      })
      .catch((catchError: unknown) => {
        if (!cancelled) {
          setState({
            view: null,
            loading: false,
            error: catchError instanceof ApiError ? catchError.message : '文风仪表盘读取失败',
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [workId, nonce, refreshSignal]);

  return { ...state, refresh };
}

/**
 * 两类观察态告警（P0-1 冲突 / P1-5 avoid 静默兜底）。
 * 无告警时返回 null，不占版面、不画空格子。
 */
export function StyleDashboardAlerts({ view }: { readonly view: StyleDashboardView | null }): ReactElement | null {
  if (view === null) return null;
  const conflict = view.styleConflicts[0] ?? null;
  const avoidCollapsed = view.fusionPlan?.avoidCollapsed ?? false;
  if (conflict === null && !avoidCollapsed) return null;
  return (
    <div className="stack" data-testid="style-dashboard-alerts">
      {conflict !== null ? (
        <div role="alert" data-testid="style-dashboard-conflict" style={{ color: 'var(--amber-ink)' }}>
          <strong>⚠ 风格卡与融合方案冲突</strong>
          <p>{conflict.message}</p>
        </div>
      ) : null}
      {avoidCollapsed ? (
        <div role="alert" data-testid="style-dashboard-avoid" style={{ color: 'var(--amber-ink)' }}>
          <strong>⚠ 融合方案未生效（规避列表覆盖了全部参与书）</strong>
          <p>
            参与书全部被标成「规避」，已自动退回完整参考集合——方案实际没有生效。
            {(view.fusionPlan?.avoidedRefTitles ?? []).length > 0
              ? `被剔除的：${(view.fusionPlan?.avoidedRefTitles ?? []).map((title) => `《${title}》`).join('、')}。`
              : ''}
            请检查融合方案的规避列表。
          </p>
        </div>
      ) : null}
    </div>
  );
}

/**
 * 仿写面板顶部的紧凑条（P0-2 / P0-1 / P1-5）。
 *
 * 作者走仿写流程时根本不经过设置页，风格卡此前完全不可见；这里把当前风格卡、
 * 强度、检索规划、方案取向各露一行，并给出直达创作参数的入口。
 */
export function StyleDashboardSummary({
  workId,
  refreshSignal = 0,
}: {
  readonly workId: string;
  /** 采用/放弃方案后 +1，让紧凑条重取（否则显示的还是采用前的组合态）。 */
  readonly refreshSignal?: number;
}): ReactElement | null {
  const { view, loading, error } = useStyleDashboard(workId, refreshSignal);
  if (loading) return <p className="muted" data-testid="style-dashboard-loading">读取文风配置…</p>;
  if (error !== '') return <p role="alert" data-testid="style-dashboard-error" style={{ color: 'var(--accent-ink)' }}>{error}</p>;
  if (view === null) return null;
  return (
    <div className="stack" data-testid="style-dashboard-summary">
      <div className="row">
        <span>
          风格卡：
          {view.stylePreset === null ? (
            <span className="muted">默认链路（未选平台风格）</span>
          ) : (
            <Badge tone="neutral">{view.stylePreset.name}</Badge>
          )}
        </span>
        <span className="muted">{`强度 ${imitationStrengthLabel(view.imitationStrength)}`}</span>
        <span className="muted">{`检索规划 ${PLANNING_LABELS[view.referencePlanning]}`}</span>
        <span className="muted">{`融合 ${view.fusionPlan === null ? '未启用' : view.fusionPlan.orientation}`}</span>
        <Button
          variant="ghost"
          data-testid="style-dashboard-goto-settings"
          onClick={() => {
            window.location.hash = '#/settings/params';
          }}
        >
          创作参数设置
        </Button>
      </div>
      <StyleDashboardAlerts view={view} />
      <p className="muted">
        方案管「向谁仿哪一维」，风格卡与强度管「用什么口吻、仿多深」；
        风格卡在创作参数里选，选了带 style 角色的方案时会与它在句长/对话/比喻上重叠（上方会提示）。
      </p>
    </div>
  );
}

/** 设置页「创作参数」里的完整视图（P1-4）。 */
export function StyleDashboardPanel({ workId }: { readonly workId: string }): ReactElement {
  const { view, loading, error } = useStyleDashboard(workId);

  if (loading) return <p className="muted" data-testid="style-dashboard-loading">读取文风配置…</p>;
  if (error !== '') return <p role="alert" data-testid="style-dashboard-error" style={{ color: 'var(--accent-ink)' }}>{error}</p>;
  if (view === null) return <p className="muted">暂无文风配置。</p>;

  return (
    <Panel title="文风仪表盘（当前生效）" data-testid="style-dashboard">
      <div className="stack">
        <ul className="list-plain" data-testid="style-dashboard-config">
          <li>
            <span>风格卡</span>
            <span>
              {view.stylePreset === null ? (
                <span className="muted">默认链路（未选平台风格）</span>
              ) : (
                <>
                  <Badge tone="neutral">{view.stylePreset.name}</Badge>
                  <span className="muted">{`接管：${slotLabels(view.stylePreset.overriddenSlots)}`}</span>
                </>
              )}
            </span>
          </li>
          <li>
            <span>仿写强度</span>
            <span>{imitationStrengthLabel(view.imitationStrength)}</span>
          </li>
          <li>
            <span>检索规划</span>
            <span>{PLANNING_LABELS[view.referencePlanning]}</span>
          </li>
          <li>
            <span>融合方案</span>
            <span>
              {view.fusionPlan === null ? (
                <span className="muted">未启用</span>
              ) : (
                <>
                  <Badge tone={view.fusionPlan.hasStyleRole ? 'accent' : 'neutral'}>
                    {view.fusionPlan.orientation === '' ? '已采用' : view.fusionPlan.orientation}
                  </Badge>
                  {view.fusionPlan.hasStyleRole && view.fusionPlan.styleAnchorTitle !== null ? (
                    <span className="muted">{`文风锚：《${view.fusionPlan.styleAnchorTitle}》`}</span>
                  ) : null}
                </>
              )}
            </span>
          </li>
        </ul>

        <StyleDashboardAlerts view={view} />

        <p className="muted">
          四套旋钮组合态：风格卡 {view.stylePreset === null ? '默认' : `《${view.stylePreset.name}》`} ·
          强度 {imitationStrengthLabel(view.imitationStrength)} ·
          检索规划 {PLANNING_LABELS[view.referencePlanning]} ·
          融合 {view.fusionPlan === null ? '未启用' : view.fusionPlan.orientation}。
        </p>
      </div>
    </Panel>
  );
}
