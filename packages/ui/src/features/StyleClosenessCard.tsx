/**
 * 「像不像」贴合度卡片（P0-3；设计文档 §5 的 observe 报告）。
 *
 * 与「文风风险分」并排但口径完全不同：
 * - 风险分问「像不像模型 / 像不像你自己」；
 * - 贴合度问「这一章的声线像不像当前文风锚那本参考书」。
 *
 * 只观察、不拦截：不进门禁，不改采纳可用性，不写正文。数据按需算（纯统计、零模型调用），
 * 所以改完正文点「重新对比」就能立刻看到变化。
 */
'use strict';

import { useCallback, useEffect, useState, type ReactElement } from 'react';

import { api, ApiError, type StyleClosenessView } from '../api/client';
import { Badge, Button } from '../components';

const VERDICT_LABELS: Readonly<Record<StyleClosenessView['verdict'], string>> = {
  close: '贴近',
  drift: '有偏离',
  far: '偏离较大',
  insufficient: '样本不足',
  no_anchor: '无文风锚',
};

const VERDICT_TONES: Readonly<Record<StyleClosenessView['verdict'], 'green' | 'amber' | 'neutral' | 'accent'>> = {
  close: 'green',
  drift: 'amber',
  far: 'accent',
  insufficient: 'neutral',
  no_anchor: 'neutral',
};

/** 比率型维度按百分比，句长按字数；其它按原始小数展示 3 位。 */
function formatValue(key: string, value: number): string {
  if (key === 'avgSentenceLen') return `${value.toFixed(1)} 字`;
  if (key === 'dialogueRatio' || key === 'shortSentenceRate' || key === 'longSentenceRate') {
    return `${(value * 100).toFixed(1)}%`;
  }
  return value.toFixed(3);
}

export function StyleClosenessCard({ chapterId }: { readonly chapterId: string }): ReactElement | null {
  const [view, setView] = useState<StyleClosenessView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    if (chapterId === '') return;
    let cancelled = false;
    setBusy(true);
    setError('');
    void Promise.resolve()
      .then(() => api.getStyleCloseness(chapterId))
      .then((next) => {
        if (!cancelled) setView(next);
      })
      .catch((catchError: unknown) => {
        if (!cancelled) setError(catchError instanceof ApiError ? catchError.message : '贴合度计算失败');
      })
      .finally(() => {
        if (!cancelled) setBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [chapterId, nonce]);

  const reload = useCallback(() => setNonce((value) => value + 1), []);

  if (chapterId === '') return null;

  return (
    <div className="stack" data-testid="style-closeness-card">
      <div className="ui-rule"><span>仿写贴合度（像不像参考书）</span></div>
      <p className="muted" data-testid="style-closeness-note">
        只观察、不拦截：对比本章与文风锚参考书的句长、节奏、对话占比等声线统计量，不作为采纳门槛。
      </p>
      <div className="row">
        <Button size="sm" variant="ghost" onClick={reload} disabled={busy} data-testid="style-closeness-reload">
          {busy ? '对比中…' : '重新对比'}
        </Button>
        {error === '' ? null : (
          <span role="alert" data-testid="style-closeness-error" style={{ color: 'var(--accent-ink)' }}>{error}</span>
        )}
      </div>

      {view === null ? null : (
        <div data-testid="style-closeness-report">
          {view.score === null ? (
            <p role="status" data-testid="style-closeness-no-score">
              <Badge tone={VERDICT_TONES[view.verdict]}>{VERDICT_LABELS[view.verdict]}</Badge>{' '}
              <span className="muted">{view.note}</span>
            </p>
          ) : (
            <>
              <p>
                贴合度{' '}
                <span className="mono" data-testid="style-closeness-score">{String(view.score)}</span>
                <span className="muted">/100 · </span>
                <Badge tone={VERDICT_TONES[view.verdict]}>{VERDICT_LABELS[view.verdict]}</Badge>
                {view.targetRefTitle === '' ? null : (
                  <span className="muted">{` · 对照《${view.targetRefTitle}》`}</span>
                )}
              </p>
              <p className="muted" data-testid="style-closeness-report-note">{view.note}</p>
              <ul className="list-plain" aria-label="逐维贴合度">
                {view.dimensions.map((dim) => (
                  <li key={dim.key} data-testid="style-closeness-dim">
                    <span>
                      {dim.label}
                      {dim.inBand ? (
                        <span className="muted"> · 在参考书波动带内</span>
                      ) : (
                        <span style={{ color: 'var(--amber-ink)' }} data-testid="style-closeness-out-of-band"> · 带外</span>
                      )}
                    </span>
                    <span className="muted mono">
                      {`本章 ${formatValue(dim.key, dim.chapter)} / 参考 ${formatValue(dim.key, dim.reference)} · 贴合 ${(dim.closeness * 100).toFixed(0)}%`}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </div>
  );
}
