/**
 * 仿写面板：多本参考书 → 三份融合方案 → 采用一份。
 *
 * 方案解决的是「主次」：现在多本书是平铺融合的（档案按导入顺序拼、样本跨本轮流截断），
 * 作者只拧得动一个全局"仿写强度"，说不出"这本借文风、那本借骨架、这本要避开"。
 * 采用后服务端会把方案用在三处：大纲提示词、`sample` 段的取样本顺序、`reference` 段的取舍与微调排序。
 *
 * 界面必须把**真实参与集合**摊开：勾了 3 本而 `ref_count=2` 时只融 2 本，
 * 不点名就会被当成"模型没学像"，作者去换模型、调温度，白花一圈钱。
 */
import { useCallback, useEffect, useState, type ReactElement } from 'react';

import {
  api,
  ApiError,
  type FusionExclusionView,
  type FusionPlanBatchView,
  type FusionPlanItemView,
  type FusionPlansView,
  type FusionRoleView,
} from '../api/client';
import { Badge, Button, Panel } from '../components';
import { useToast } from '../context';
import { imitationStrengthLabel, imitationStrengthShort } from '../lib/imitation-strength';
import { ReferencePicker } from './ReferencePicker';
import { useReferenceSelection } from './reference-selection';
import { useInflightTask } from './use-inflight-task';
import { StyleDashboardSummary } from './StyleDashboardPanel';

const ROLE_LABELS: Readonly<Record<FusionRoleView, string>> = {
  style: '文风',
  structure: '结构',
  world: '设定',
  character: '人物功能',
  tone: '氛围',
  avoid: '规避',
};

/** 徽标口径与色调按 Phase 1 视觉规范定稿：style→accent、structure→neutral、world→green。 */
const ORIENTATION_BADGES: Readonly<
  Record<FusionPlanItemView['orientation'], { readonly label: string; readonly tone: 'accent' | 'neutral' | 'green' }>
> = {
  style: { label: '文风定向', tone: 'accent' },
  structure: { label: '结构定向', tone: 'neutral' },
  world: { label: '世界定向', tone: 'green' },
};

/** 排除原因回显：图标让作者扫一眼就知道是哪一类问题，不用读完整句 hint。 */
const EXCLUSION_ICONS: Readonly<Record<FusionExclusionView['reason'], string>> = {
  not_ready: '◌',
  not_participating: '○',
  over_ref_count: '▤',
};

function exclusionReasonLabel(reason: FusionExclusionView['reason']): string {
  if (reason === 'over_ref_count') return `${EXCLUSION_ICONS.over_ref_count} 被数量上限截断`;
  if (reason === 'not_ready') return `${EXCLUSION_ICONS.not_ready} 尚未解析完成`;
  return `${EXCLUSION_ICONS.not_participating} 参与开关关着`;
}

/** 没生成出来的方案，原因写在批次的 `source_json.failures`（形如「文风锚定：漏了 1 本书…」）。 */
function fusionFailures(batch: FusionPlanBatchView | null): readonly string[] {
  if (batch === null) return [];
  const raw = (batch.source as { readonly failures?: unknown } | null)?.failures;
  return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : [];
}

/** 书名缩写（权重条后的 12px 短标）；太长截断，完整书名挂 title。 */
function refAbbreviation(refTitle: string, refId: string): string {
  if (refTitle === '') return refId.slice(0, 8);
  return refTitle.length > 6 ? `${refTitle.slice(0, 6)}…` : refTitle;
}

export function FusionPlanCard({
  plan,
  adopted,
  disabled,
  onAdopt,
}: {
  readonly plan: FusionPlanItemView;
  readonly adopted: boolean;
  readonly disabled: boolean;
  readonly onAdopt: (ordinal: number) => void;
}): ReactElement {
  const orderedRoles = [...plan.roles].sort((left, right) => right.weight - left.weight);
  // 「文风最高权重者加粗」：style 角色里权重最大的那个，让读者一眼看到这本书主学谁的声线。
  const topStyle = orderedRoles
    .filter((role) => role.role === 'style')
    .sort((left, right) => right.weight - left.weight)[0];
  const badge = ORIENTATION_BADGES[plan.orientation];
  return (
    <div className={adopted ? 'fusion-card fusion-card--adopted' : 'fusion-card'} data-testid={`fusion-plan-${String(plan.ordinal)}`}>
      <h3>
        {plan.name === '' ? badge.label : plan.name}
        <Badge tone={badge.tone}>{badge.label}</Badge>
        {adopted ? <Badge tone="green">当前生效</Badge> : null}
      </h3>
      <p>{plan.oneLiner}</p>
      <ul className="list-plain fusion-card__roles" data-testid={`fusion-roles-${String(plan.ordinal)}`}>
        {orderedRoles.map((role) => (
          <li
            key={`${role.refId}-${role.role}`}
            className={role === topStyle ? 'fusion-roles__row fusion-roles__row--top' : 'fusion-roles__row'}
          >
            <span className="muted">{`${ROLE_LABELS[role.role]}`}</span>
            <span
              className={role.role === 'style' ? 'fusion-roles__bar fusion-roles__bar--style' : 'fusion-roles__bar fusion-roles__bar--rest'}
              aria-hidden="true"
            >
              <span style={{ width: `${String(Math.max(0, Math.min(100, role.weight)))}%` }} />
            </span>
            <span className="muted" title={role.refTitle}>{refAbbreviation(role.refTitle, role.refId)}</span>
            <span className="muted">{`权重 ${String(role.weight)}`}</span>
          </li>
        ))}
      </ul>
      {plan.keep.length > 0 || plan.avoid.length > 0 ? (
        <div className="fusion-keepavoid">
          <div data-testid={`fusion-keep-${String(plan.ordinal)}`}>
            <h4>要借的维度</h4>
            <p>{plan.keep.length > 0 ? plan.keep.join('；') : '—'}</p>
          </div>
          <div className="fusion-keepavoid__avoid" data-testid={`fusion-avoid-${String(plan.ordinal)}`}>
            <h4>必避的原书标志</h4>
            <p>{plan.avoid.length > 0 ? plan.avoid.join('；') : '—'}</p>
          </div>
        </div>
      ) : null}
      {plan.differentiators.length > 0 ? (
        <p className="muted">{`差异：${plan.differentiators.join('；')}`}</p>
      ) : null}
      {plan.readerPromise !== '' ? <p className="muted">{`给读者的承诺：${plan.readerPromise}`}</p> : null}
      {plan.riskNotes.length > 0 ? (
        <p className="muted" data-testid={`fusion-risk-${String(plan.ordinal)}`}>{`风险：${plan.riskNotes.join('；')}`}</p>
      ) : null}
      <div className="row">
        <Button
          variant="primary"
          onClick={() => onAdopt(plan.ordinal)}
          disabled={disabled || adopted}
          data-testid={`fusion-adopt-${String(plan.ordinal)}`}
        >
          {adopted ? '已采用' : `采用（建议${imitationStrengthShort(plan.recommendedStrength)}档）`}
        </Button>
      </div>
    </div>
  );
}

export function FusionPlansPanel({
  workId,
  onAdopted,
}: {
  readonly workId: string;
  readonly onAdopted?: () => void;
}): ReactElement {
  const { notify } = useToast();
  const { refs, selectedRefIds, toggleRef } = useReferenceSelection(workId);
  const [view, setView] = useState<FusionPlansView | null>(null);
  const [prompt, setPrompt] = useState('');
  const [pendingAdopt, setPendingAdopt] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  /** 采用/放弃方案后 +1：让顶部文风紧凑条重取，否则显示的还是采用前的组合态。 */
  const [styleSignal, setStyleSignal] = useState(0);

  const refresh = useCallback(async (): Promise<FusionPlansView | null> => {
    if (workId === '') return null;
    setStyleSignal((value) => value + 1);
    try {
      const next = await api.getFusionPlans(workId);
      setView(next);
      return next;
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '融合方案读取失败');
      return null;
    }
  }, [workId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  /**
   * 批次行上的 `task_id` 就是「生成中」的凭据：刷新/切页后靠它接回在跑的任务，
   * 否则按钮会变回可点，再点一下撞 409。
   */
  const batchTask = view?.latest ?? null;
  const attachable = {
    taskId: batchTask?.taskId ?? null,
    status: batchTask?.status ?? 'proposed',
    candidates: [],
  } as const;

  const inflight = useInflightTask({
    key: `fusion-${workId}`,
    batch: attachable,
    onSettled: async (outcome) => {
      const next = await refresh();
      if (outcome !== 'done') return;
      const latest = next?.latest ?? null;
      const failures = fusionFailures(latest);
      if (latest === null) return;
      if (failures.length > 0) {
        notify(
          '方案部分生成',
          `${String(latest.plans.length)} 份可用，${String(failures.length)} 份被校验拦下：${failures.join('；')}`,
        );
        return;
      }
      notify('三份方案已就绪', '采用其中一份后，大纲与后续每章都会按它分配借鉴来源');
    },
  });

  const generate = async (promptOverride?: string): Promise<void> => {
    const finalPrompt = (promptOverride ?? prompt).trim();
    if (finalPrompt === '') {
      setError('先写一句你想写成什么样子（仿写不是复制，这句话决定借哪一维）');
      return;
    }
    setError('');
    try {
      const started = await api.startFusionPlans(workId, { prompt: finalPrompt, refIds: selectedRefIds });
      inflight.attach(started.taskId);
      if (started.excluded.length > 0) {
        setNotice(
          `注意：本次真正参与融合的只有 ${String(started.effectiveRefIds.length)} 本，` +
            `另有 ${String(started.excluded.length)} 本被排除（${started.excluded.map((item) => item.title).join('、')}）`,
        );
      } else {
        setNotice('');
      }
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '生成方案失败');
    }
  };

  const adopt = async (ordinal: number): Promise<void> => {
    const batch = view?.latest ?? null;
    if (batch === null) return;
    setError('');
    try {
      const result = await api.adoptFusionPlan(batch.id, ordinal);
      await refresh();
      onAdopted?.();
      notify(
        '方案已采用',
        result.previousPlanId === null
          ? `仿写强度已按建议设为「${imitationStrengthLabel(result.settings.imitationStrength)}」，可从大纲页开始生成`
          : '已替换上一份生效方案；已生成的正文不动，从下一章开始按新方案取材料',
      );
      // 替换这件事要在面板里留痕，光靠 toast 会消失：作者回过头要知道当前生效的是哪一版。
      if (result.previousPlanId !== null) setNotice('已替换上一份生效方案；已生成的正文不动，从下一章开始按新方案取材料。');
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '采用方案失败');
    }
  };

  const discard = async (): Promise<void> => {
    const batch = view?.latest ?? null;
    if (batch === null) return;
    try {
      await api.discardFusionPlan(batch.id);
      setPendingAdopt(null);
      await refresh();
      notify('已放弃这批方案', '想法与参考书都在，随时可以重新生成三份');
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '放弃这批方案失败');
    }
  };

  const batch = view?.latest ?? null;
  const adopted = view?.adopted ?? null;
  const effective = view?.effectiveRefIds ?? [];
  const promptEmpty = prompt.trim() === '';
  /** 三卡按 ordinal 排序，服务端不保证顺序。 */
  const sortedPlans = [...(batch?.plans ?? [])].sort((left, right) => left.ordinal - right.ordinal);
  const pendingAdoptPlan = pendingAdopt === null ? null : sortedPlans.find((plan) => plan.ordinal === pendingAdopt) ?? null;

  return (
    <Panel
      title="仿写：先定融合方案，再生成大纲"
      actions={(
        <div className="row">
          <Button
            variant="primary"
            onClick={() => void generate()}
            disabled={inflight.busy || selectedRefIds.length === 0 || promptEmpty}
          >
            {inflight.busy ? '生成中…' : '生成三份方案'}
          </Button>
          {batch !== null && batch.status === 'proposed' ? (
            <Button variant="ghost" disabled={inflight.busy} onClick={() => void discard()}>
              放弃这批
            </Button>
          ) : null}
        </div>
      )}
    >
      <div className="stack">
        {/* P0-2 / P0-1 / P1-5：作者配方案时就能看到当前风格卡、四旋钮组合，
            以及「风格卡↔方案冲突」「avoid 全 avoid 未生效」两类告警，不必绕去设置页。 */}
        <StyleDashboardSummary workId={workId} refreshSignal={styleSignal} />

        <div className="field">
          <label htmlFor="fusion-prompt">你的想法（决定借哪一维、换成什么）</label>
          <textarea
            id="fusion-prompt"
            data-testid="fusion-prompt"
            rows={3}
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            placeholder="例如：想要 A 那种冷峻的第一人称，但故事换成现代都市；B 的三卷式揭露节奏可以借；C 的方言脏话一律不要。"
          />
          {promptEmpty ? (
            <p className="muted" data-testid="fusion-hint">
              先写一句你想写成什么样子（仿写不是复制，这句话决定借哪一维）；写好之前生成按钮保持禁用。
            </p>
          ) : null}
        </div>

        <ReferencePicker refs={refs} selectedRefIds={selectedRefIds} onToggle={toggleRef} disabled={inflight.busy} />

        <p className="muted" data-testid="fusion-participation">
          {`本作品挂着 ${String(refs.length)} 本；设置页「参考书数量」= ${String(view?.refCount ?? 3)} 本，` +
            `本次实际参与 ${String(effective.length)} 本。`}
        </p>

        {(view?.excluded ?? []).length > 0 ? (
          <div role="status" className="fusion-excluded-bar" data-testid="fusion-excluded">
            <strong>这些书没参与本次融合：</strong>
            <ul className="list-plain">
              {(view?.excluded ?? []).map((item) => (
                <li key={item.refId}>
                  <span>{item.title === '' ? item.refId.slice(0, 8) : `《${item.title}》`}</span>
                  <span className="muted">{`${exclusionReasonLabel(item.reason)}：${item.hint}`}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {batch !== null && fusionFailures(batch).length > 0 ? (
          <div role="status" data-testid="fusion-failures">
            <strong>这些方案没生成出来（重问一次仍不合规）：</strong>
            <ul className="list-plain">
              {fusionFailures(batch).map((item) => (
                <li key={item}>
                  <span>{item}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {inflight.busy ? <p role="status" data-testid="fusion-progress">{inflight.progress}</p> : null}
        {inflight.failure !== '' ? <p role="alert" data-testid="fusion-failure">{inflight.failure}</p> : null}
        {notice !== '' ? <p role="status" data-testid="fusion-notice">{notice}</p> : null}
        {error !== '' ? <p role="alert" data-testid="fusion-error" style={{ color: 'var(--accent-ink)' }}>{error}</p> : null}

        {adopted !== null ? (
          <div className="fusion-adopted__flag" data-testid="fusion-adopted">
            <Badge tone="green">生效中</Badge>
            <span>{`仿写强度：${imitationStrengthLabel(view?.imitationStrength ?? 'medium')}`}</span>
            {adopted.adoptedAt !== null ? (
              <span className="muted">采用于 {new Date(adopted.adoptedAt).toLocaleString()}</span>
            ) : null}
          </div>
        ) : null}

        {adopted !== null && adopted.id !== batch?.id ? (
          <p className="muted" data-testid="fusion-adopted-other">
            当前生效的是另一批方案（采用新方案会立刻替换它）。
          </p>
        ) : null}

        {batch !== null && batch.status === 'expired' ? (
          <div className="fusion-expired" role="status" data-testid="fusion-expired">
            <p>方案已过期（参考书集合已变化）：这批不能再采用，按你现在的想法重新生成一份即可。</p>
            <Button
              variant="primary"
              disabled={inflight.busy}
              data-testid="fusion-regenerate"
              onClick={() => void generate(batch.prompt)}
            >
              重新生成
            </Button>
          </div>
        ) : null}

        {pendingAdoptPlan !== null && !inflight.busy ? (
          <div className="fusion-confirm" data-testid="fusion-confirm">
            <p>
              {`采用后「仿写强度」将改为该方案建议的「${imitationStrengthShort(pendingAdoptPlan.recommendedStrength)}」` +
                `（当前「${imitationStrengthShort(view?.imitationStrength ?? 'medium')}」），可在设置页改回。`}
            </p>
            <div className="row">
              <Button
                variant="primary"
                data-testid="fusion-confirm-yes"
                onClick={() => {
                  const ordinal = pendingAdopt;
                  setPendingAdopt(null);
                  if (ordinal !== null) void adopt(ordinal);
                }}
              >
                确认采用
              </Button>
              <Button variant="ghost" data-testid="fusion-confirm-no" onClick={() => setPendingAdopt(null)}>
                取消
              </Button>
            </div>
          </div>
        ) : null}

        {batch === null || batch.plans.length === 0 ? (
          <p className="muted" data-testid="fusion-empty">还没有方案批次。写清想法、勾好书，再生成三份。</p>
        ) : (
          <div className="fusion-cards">
            {sortedPlans.map((plan) => (
              <FusionPlanCard
                key={plan.ordinal}
                plan={plan}
                adopted={adopted?.id === batch.id && adopted.selectedOrdinal === plan.ordinal}
                disabled={inflight.busy || batch.status !== 'proposed'}
                onAdopt={setPendingAdopt}
              />
            ))}
          </div>
        )}

        <p className="muted">
          方案管「向谁仿哪一维」，仿写强度管「仿多深」，创作参数里的风格卡管「用什么口吻」——
          三者分属不同旋钮，但风格卡若与带 style 角色的方案并存，会在句长/对话/比喻上重叠（上方会提示，建议只留其一）；
          采用后大纲提示词、文风样本取哪本书、参考片段的取舍都会按方案走。
        </p>
      </div>
    </Panel>
  );
}

/** 供测试与非面板场景直接引用（避免调用方再抄一份类型）。 */
export type { FusionPlanBatchView };
