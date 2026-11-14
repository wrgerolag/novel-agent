/**
 * 盲评（S-04）：PRD 唯一验收口径的采集与统计界面。
 *
 * 三条硬规矩：
 * 1. 界面上**没有任何来源信息**——左右由服务端按 pairId 哈希摆位，前端只拿到正文；
 * 2. 一次只给一对，键盘 1/2/3 就能判，进度自动保存（每判一次落一行，不攒到最后）；
 * 3. 报告只念四个数：点估计、Wilson 下限、重测 κ、n——这正是 PRD 的验收句式。
 */
'use strict';

import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';

import {
  api,
  type BlindPairView,
  type BlindReviewReportView,
  type BlindReviewView,
} from '../api/client';
import { Button, Panel, Skeleton, StatStrip } from '../components';
import { useResolvedWorkId } from '../hooks/useResolvedWorkId';

const BATCH_SIZE = 20;

export function BlindReviewPage({ workId }: { readonly workId?: string } = {}): ReactElement {
  const resolved = useResolvedWorkId(workId);
  const [batch, setBatch] = useState<BlindReviewView | null>(null);
  const [report, setReport] = useState<BlindReviewReportView | null>(null);
  const [index, setIndex] = useState(0);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [startedAt, setStartedAt] = useState(() => Date.now());

  const load = useCallback(
    (id: string, nextOffset: number) => {
      setLoading(true);
      Promise.all([
        api.listBlindReview(id, { limit: BATCH_SIZE, offset: nextOffset }),
        api.getBlindReviewReport(id).catch(() => null),
      ])
        .then(([nextBatch, nextReport]) => {
          setBatch(nextBatch);
          setReport(nextReport);
          setError(null);
          // 默认从第一条未评的开始：重测由「换一批」绕回来，不打断当前进度
          const firstUnrated = nextBatch.pairs.findIndex((pair) => !pair.rated);
          setIndex(firstUnrated < 0 ? 0 : firstUnrated);
          setStartedAt(Date.now());
        })
        .catch((cause: unknown) => {
          setError(cause instanceof Error ? cause.message : '加载失败');
        })
        .finally(() => setLoading(false));
    },
    [],
  );

  useEffect(() => {
    if (resolved.id !== '') load(resolved.id, offset);
  }, [resolved.id, offset, load]);

  const pairs = batch?.pairs ?? [];
  const current: BlindPairView | undefined = pairs[index];

  const submit = useCallback(
    (winner: 'left' | 'right' | 'tie') => {
      if (current === undefined || resolved.id === '' || saving) return;
      setSaving(true);
      const durationMs = Date.now() - startedAt;
      api
        .saveBlindRating(resolved.id, {
          pairId: current.pairId,
          leftRef: current.leftRef,
          rightRef: current.rightRef,
          winner,
          durationMs,
        })
        .then(() => {
          setNotice(
            winner === 'left' ? '已记：左边更像人写' : winner === 'right' ? '已记：右边更像人写' : '已记：分不出',
          );
          setIndex((previous) => Math.min(previous + 1, pairs.length));
          setStartedAt(Date.now());
          // 报告随评随更新：作者不用等整批评完才知道离验收线还有多远
          void api.getBlindReviewReport(resolved.id).then(setReport).catch(() => undefined);
        })
        .catch((cause: unknown) => {
          setError(cause instanceof Error ? cause.message : '保存失败');
        })
        .finally(() => setSaving(false));
    },
    [current, resolved.id, saving, startedAt, pairs.length],
  );

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null;
      if (target !== null && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
      if (event.key === '1') submit('left');
      else if (event.key === '2') submit('right');
      else if (event.key === '3') submit('tie');
      else if (event.key === 'ArrowRight' && index < pairs.length) setIndex(index + 1);
      else if (event.key === 'ArrowLeft' && index > 0) setIndex(index - 1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [submit, index, pairs.length]);

  const progress = useMemo(() => {
    if (batch === null) return { done: 0, total: 0 };
    return { done: batch.pairs.filter((pair) => pair.rated).length, total: batch.pairs.length };
  }, [batch]);

  if (resolved.loading) {
    return (
      <Panel title="盲评">
        <Skeleton lines={3} height={22} label="正在确定当前作品" />
      </Panel>
    );
  }

  if (resolved.id === '') {
    return (
      <div className="empty-state">
        <p>作品库里还没有作品，先新建一部再来做盲评。</p>
      </div>
    );
  }

  return (
    <div className="stack">
      <Panel
        title="盲评：哪一段更像人写的？"
        actions={
          <Button
            size="sm"
            onClick={() => {
              setOffset((previous) => previous + BATCH_SIZE);
            }}
            data-testid="blind-next-batch"
          >
            换一批
          </Button>
        }
      >
        <p className="muted">
          每对来自同一章：一段是 AI 初稿，一段是作者自己的成稿（顺序随机，界面不显示来源）。
          键盘 1 = 左边、2 = 右边、3 = 分不出；判完自动进下一对。目标是评满 100 对。
        </p>
        {loading ? <Skeleton lines={4} height={20} label="正在取样本" /> : null}
        {!loading && error !== null ? <p role="status">{error}</p> : null}
        {!loading && batch !== null && batch.total === 0 ? (
          <p className="muted">
            还没有可比的样本：需要同一章里既有 AI 初稿、又有作者成稿（各 500 字以上）。
            先在工作台生成几章并改一遍，再回来。
          </p>
        ) : null}
        {!loading && batch !== null && batch.total > 0 ? (
          <>
            <StatStrip
              items={[
                { label: '本批进度', value: `${String(progress.done)} / ${String(progress.total)}` },
                { label: '累计已评', value: batch.ratingCount, hint: `覆盖 ${String(batch.ratedTotal)} 对` },
                { label: '可比配对', value: batch.total },
                {
                  label: '已判这一对',
                  value: current === undefined ? '—' : current.rated ? '是（可重评）' : '否',
                },
              ]}
            />
            {current === undefined ? (
              <p className="muted">这一批看完了。点「换一批」继续，或直接看下面的报告。</p>
            ) : (
              <>
                <div className="blind-compare" data-testid="blind-compare">
                  <article>
                    <header>
                      <span className="blind-compare__tag">左</span>
                      <span className="muted">{current.leftChars} 字</span>
                    </header>
                    <div className="blind-compare__text">{current.leftText}</div>
                  </article>
                  <article>
                    <header>
                      <span className="blind-compare__tag">右</span>
                      <span className="muted">{current.rightChars} 字</span>
                    </header>
                    <div className="blind-compare__text">{current.rightText}</div>
                  </article>
                </div>
                <div className="row">
                  <Button variant="primary" disabled={saving} onClick={() => submit('left')} data-testid="blind-left">
                    左边更像人写（1）
                  </Button>
                  <Button variant="primary" disabled={saving} onClick={() => submit('right')} data-testid="blind-right">
                    右边更像人写（2）
                  </Button>
                  <Button disabled={saving} onClick={() => submit('tie')} data-testid="blind-tie">
                    分不出（3）
                  </Button>
                  <span className="muted" data-testid="blind-progress">
                    {`第 ${String(index + 1)} / ${String(pairs.length)} 对`}
                  </span>
                </div>
                {notice === '' ? null : (
                  <p className="muted" role="status">
                    {notice}
                  </p>
                )}
              </>
            )}
          </>
        ) : null}
      </Panel>

      <Panel
        title="验收报告"
        actions={
          <Button
            size="sm"
            disabled={loading}
            onClick={() => {
              void api.getBlindReviewReport(resolved.id).then(setReport).catch(() => undefined);
            }}
            data-testid="blind-refresh-report"
          >
            刷新
          </Button>
        }
      >
        {report === null ? (
          <p className="muted">还没有报告数据。</p>
        ) : (
          <>
            <StatStrip
              items={[
                { label: '真人感点估计', value: `${(report.point * 100).toFixed(1)}%`, hint: '目标 ≥60%' },
                { label: 'Wilson 下限', value: `${(report.wilsonLower * 100).toFixed(1)}%`, hint: '目标 ≥50%' },
                {
                  label: '重测 κ',
                  value: report.kappa === null ? '—' : report.kappa.toFixed(2),
                  hint: report.retestPairs === 0 ? '同批评两次才有' : `${String(report.retestPairs)} 对重测`,
                },
                { label: 'n', value: report.n, hint: '目标 ≥100' },
              ]}
            />
            <p data-testid="blind-verdict">{report.verdict}</p>
            <p className="muted">
              {`人赢 ${String(report.humanWins)} · AI 赢 ${String(report.aiWins)} · 平局 ${String(report.ties)}`}
              {report.aiScoreCorrelation === null
                ? ''
                : `；AI 稿的 aiStyle 分与「被判不如人」的秩相关 ${report.aiScoreCorrelation.toFixed(2)}` +
                  `（${String(report.scoredRatings)} 条有分）`}
            </p>
            {report.ignored === 0 ? null : (
              <p className="muted">{`有 ${String(report.ignored)} 条旧评分缺少来源标签，未计入 n。`}</p>
            )}
          </>
        )}
      </Panel>
    </div>
  );
}

export default BlindReviewPage;
