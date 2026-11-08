/**
 * 续写面板（FR-12 增强）：把一本库内参考书落地成本作品的正文，再分析出续写要用的三本账。
 *
 * 为什么必须"落地成正文"而不是"当参考书挂着"：单章生成读的 `previous_chapter`、
 * `summary`、`recall` 三段只认作品的 `chapters`/`chapter_versions`。
 * 参考书在库里挂着只影响检索段，前文依然是空的——那样续写出来的是"另起一本新书"。
 *
 * 分析是**分轮**的：一次最多处理 40 章梗概（本机实测梗概/抽取都是十几秒到几十秒一级），
 * 一本 200 章的书要跑好几轮。所以界面必须有「还剩多少」「继续下一轮」，
 * 不能做成一个转圈到底的按钮。
 *
 * variant：'wizard'（默认，向导内挂载，保留落地流程）| 'full'（档案页挂载，
 * 正文来源早已定死——隐藏落地按钮、来源只读，作者不该在档案页再落一次地）。
 */
import { useCallback, useEffect, useState, type ReactElement } from 'react';

import { api, ApiError, type RefItem, type SequelProgressView, type WorkItem } from '../api/client';
import { Badge, Button, Panel, Progress } from '../components';
import { useToast } from '../context';
import { resolveSequelTitle, sequelTitleLabel, type SequelTitleMode } from '../lib/sequel-title';
import { useInflightTask } from './use-inflight-task';

/**
 * 续写分析没有"批次"外壳（一次运行只对应一个任务），这里给一个永不点亮
 * 「生成中」的空批次，靠面板自己的 `key` 认回在跑的那个任务。
 */
const NO_BATCH = { taskId: null, status: 'proposed', candidates: [] } as const;

/** 分轮默认值：单轮梗概章数上限（服务端还会按自己的上限再收一次）。 */
const DEFAULT_SUMMARY_BUDGET = 40;

/** 可以落地的续写来源。 */
export interface SequelSourceOption {
  readonly id: string;
  readonly title: string;
  readonly chapterCount: number;
  readonly wordCount: number;
  /** false = 只在向导第 1 步被挑中、没挂到本作品：只当正文来源，不占参考书名额、不被当范本再注入一遍。 */
  readonly attached: boolean;
}

/**
 * E_STATE_CONFLICT / E_KEY_MISSING 的 detail 里带 `actionUrl`（如 /settings/models）；
 * 形状有过两种（裸串 / 对象 / 嵌套 detail），都认一遍，认不出就不给跳转按钮。
 */
function extractActionUrl(detail: unknown): string {
  if (typeof detail === 'string') {
    if (/^\/\S+$/u.test(detail)) return detail;
    return detail.match(/actionUrl["'=:\s]+(\/[\w/.-]+)/u)?.[1] ?? '';
  }
  if (typeof detail === 'object' && detail !== null) {
    const record = detail as Record<string, unknown>;
    if (typeof record.actionUrl === 'string') return record.actionUrl;
    if (typeof record.detail === 'object' && record.detail !== null) {
      const inner = (record.detail as Record<string, unknown>).actionUrl;
      if (typeof inner === 'string') return inner;
    }
  }
  return '';
}

export function SequelPanel({
  workId,
  refs,
  preselected,
  variant = 'wizard',
  onTitleChanged,
  onChanged,
}: {
  readonly workId: string;
  readonly refs: readonly RefItem[];
  /** 向导第 1 步选定的源书（未挂载也允许落地：服务端按 `refId` 从库里取正文）。 */
  readonly preselected?: {
    refId: string;
    title: string;
    chapterCount: number;
    wordCount: number;
  } | null;
  readonly variant?: 'wizard' | 'full';
  readonly onTitleChanged?: (title: string) => void;
  readonly onChanged?: () => void;
}): ReactElement {
  const { notify } = useToast();
  const [progress, setProgress] = useState<SequelProgressView | null>(null);
  const [work, setWork] = useState<WorkItem | null>(null);
  const [sourceRefId, setSourceRefId] = useState('');
  const [busy, setBusy] = useState(false);
  const [titleBusy, setTitleBusy] = useState(false);
  const [error, setError] = useState('');
  const [actionUrl, setActionUrl] = useState('');
  const [notice, setNotice] = useState('');
  /** 分轮控件：null = 还没动过，按默认 40（上限取 pending）。 */
  const [budget, setBudget] = useState<number | null>(null);

  const ready = refs.filter((ref) => ref.status === 'ready');
  /**
   * 可落地的来源 = 向导第 1 步挑的那本（排第一，允许还没挂载）+ 本作品已解析完成的参考书。
   *
   * 未挂载也能落地：服务端按 `refId` 直接从库里切正文。把源书挂上来只多出两个副作用
   * （占 10 本名额之一、被当检索段与文风样本再注入一遍），没有一条是续写需要的。
   */
  const sources: readonly SequelSourceOption[] = [
    ...(preselected !== null && preselected !== undefined && preselected.refId !== ''
      ? [
          {
            id: preselected.refId,
            title: preselected.title,
            chapterCount: preselected.chapterCount,
            wordCount: preselected.wordCount,
            attached: ready.some((ref) => ref.id === preselected.refId),
          },
        ]
      : []),
    ...ready
      .filter((ref) => ref.id !== (preselected?.refId ?? ''))
      .map((ref) => ({
        id: ref.id,
        title: ref.title,
        chapterCount: ref.chapterCount,
        wordCount: ref.wordCount,
        attached: true,
      })),
  ];

  const refresh = useCallback(async (): Promise<SequelProgressView | null> => {
    if (workId === '') return null;
    try {
      // 书名要 row_version 才能改（乐观锁），跟进度一起取，别等作者点按钮时才发现取不到
      const [nextProgress, nextWork] = await Promise.all([api.getSequelProgress(workId), api.getWork(workId)]);
      setProgress(nextProgress);
      setWork(nextWork);
      return nextProgress;
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '续写进度读取失败');
      return null;
    }
  }, [workId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (sourceRefId === '' && sources.length > 0) setSourceRefId(sources[0]?.id ?? '');
  }, [sources, sourceRefId]);

  const inflight = useInflightTask({
    key: `sequel-${workId}`,
    batch: NO_BATCH,
    onSettled: async (outcome) => {
      const next = await refresh();
      onChanged?.();
      const last = next?.lastRun?.result ?? null;
      const failed = last?.summaryFailed ?? 0;
      const ledgerFailed = (last?.recapFailedBatches ?? 0) + (last?.threadsFailedBatches ?? 0);
      if (outcome !== 'done') {
        notify('续写分析已停止', '已处理的部分都留住了，回来点「继续下一轮」即可');
        return;
      }
      if (failed > 0 || ledgerFailed > 0) {
        const brief = (last?.summaryFailures ?? [])
          .slice(0, 3)
          .map((item) => `第 ${String(item.chapterNo)} 章（${item.code}）`)
          .join('、');
        notify(
          '续写分析部分完成',
          [
            failed > 0 ? `${String(failed)} 章梗概失败${brief === '' ? '' : `：${brief}`}` : '',
            ledgerFailed > 0 ? `${String(ledgerFailed)} 批账本/线索失败` : '',
            '下一轮会重试；没成功的部分不会写成「已更新」',
          ]
            .filter((item) => item !== '')
            .join('；'),
        );
        return;
      }
      notify('续写分析告一段落', '梗概、前情账本与未回收线索已更新；未确认的线索不会进入大纲');
    },
  });

  const materialize = async (): Promise<void> => {
    if (workId === '' || sourceRefId === '') {
      setError('先选一本已解析完成的参考书');
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await api.materializeManuscript(workId, sourceRefId);
      setNotice(
        `《${result.sourceTitle}》已落地：新增 ${String(result.created)} 章` +
          (result.skipped > 0 ? `，跳过已有 ${String(result.skipped)} 章` : '') +
          (result.emptyChapters > 0 ? `，空章跳过 ${String(result.emptyChapters)} 章` : '') +
          `。续写大纲将从第 ${String(result.maxChapterNo + 1)} 章开始。` +
          `体检疑点 ${String(result.consistency.issues)} 处。` +
          // 说清楚为什么它从参考书列表里「不参与」了：作者看得见的原因才不会去把它再勾回来
          (result.sourceStoppedParticipating
            ? `《${result.sourceTitle}》已从本作品的参考书注入里退出：它的正文已在章节里，再当检索段就是同一本书注入两遍。`
            : ''),
      );
      await refresh();
      onChanged?.();
    } catch (catchError) {
      setError(catchError instanceof ApiError ? catchError.message : '正文落地失败');
    } finally {
      setBusy(false);
    }
  };

  const analyze = async (): Promise<void> => {
    if (workId === '') return;
    setError('');
    setActionUrl('');
    try {
      const started = await api.startSequelAnalyze(workId, { summaryBudget: effectiveBudget });
      inflight.attach(started.taskId);
      setNotice(
        `本轮最多处理 ${String(started.summaryBudget)} 章梗概（还有 ${String(started.pendingChapters)} 章待补，共 ${String(started.chapterCount)} 章正文）；` +
          '梗概是逐章调模型生成的，长书要分几轮跑完，可以切页去做别的。',
      );
    } catch (catchError) {
      if (catchError instanceof ApiError) {
        setError(catchError.message);
        setActionUrl(extractActionUrl(catchError.detail));
      } else {
        setError('启动续写分析失败');
      }
    }
  };

  const summarized = progress?.summarizedChapters ?? 0;
  const totalChapters = progress?.chapterCount ?? 0;
  const pending = progress?.pendingSummaryChapters ?? 0;
  const threads = progress?.threads ?? { total: 0, pending: 0 };
  const recap = progress?.recap ?? null;
  /** 落地时记下的源书书名：向导期没选源书（走上传）的续写本，改名靠这里兜住。 */
  const sourceTitle = progress?.source?.sourceTitle ?? '';
  const lastRun = progress?.lastRun ?? null;
  const lastResult = lastRun?.result ?? null;

  /** 本轮实际请求的章数：输入值与剩余待补取小——超出的部分留给下一轮。 */
  const effectiveBudget = Math.min(budget ?? DEFAULT_SUMMARY_BUDGET, Math.max(pending, 1));

  const applyTitle = async (mode: SequelTitleMode): Promise<void> => {
    if (work === null) return;
    const next = resolveSequelTitle({ mode, sourceTitle, custom: work.title });
    if (next === '' || next === work.title) return;
    setTitleBusy(true);
    setError('');
    try {
      const updated = await api.updateWork(work.id, { title: next, rowVersion: work.rowVersion });
      setWork(updated);
      onTitleChanged?.(updated.title);
      notify('书名已改', `《${work.title}》→《${updated.title}》；只改书名，正文与大纲没动`);
    } catch (catchError) {
      // 409 是别的窗口先改过这本作品：书名维持原样，重进本页就会拿到新的 row_version。
      setError(catchError instanceof ApiError ? `改名没生效：${catchError.message}` : '改名失败');
    } finally {
      setTitleBusy(false);
    }
  };

  /** 「生成中 · 2/5 步」里抠出分子分母，给可访问进度条用；抠不出就只显示文字。 */
  const progressMatch = /(\d+)\s*\/\s*(\d+)/u.exec(inflight.progress);
  const progressDone = progressMatch === null ? null : Number(progressMatch[1]);
  const progressTotal = progressMatch === null ? null : Number(progressMatch[2]);
  const progressPercent =
    progressDone === null || progressTotal === null || progressTotal === 0
      ? null
      : Math.min(100, Math.round((progressDone / progressTotal) * 100));

  /** 上一轮的真实结果：任务绿了也可能有部分失败，不能只看任务状态。 */
  const lastSummaryFailed = lastResult?.summaryFailed ?? 0;
  const lastRecapFailed = lastResult?.recapFailedBatches ?? 0;
  const lastThreadsFailed = lastResult?.threadsFailedBatches ?? 0;
  const lastHasFailure =
    lastSummaryFailed > 0 || lastRecapFailed > 0 || lastThreadsFailed > 0 || lastResult?.aborted === true;
  const lastFailures = lastResult?.summaryFailures ?? [];
  /** 超过 5 条折叠成「……等 M 章」，剩下的进 details。 */
  const lastFailuresHead = lastFailures.slice(0, 5);
  const lastFailuresTail = lastFailures.slice(5);

  return (
    <Panel
      title="续写：把这本书接着写下去"
      actions={
        variant === 'wizard' ? (
          <Button onClick={() => void materialize()} disabled={busy || inflight.busy || sourceRefId === ''} loading={busy}>
            {busy ? '落地中…' : '① 落地成正文'}
          </Button>
        ) : undefined
      }
    >
      <div className="stack">
        <p className="muted">
          续写要求前文成为**本作品自己的章节**：生成器读的前情、摘要、召回都只看作品正文，
          参考书挂在库里只影响检索段。所以第一步是落地，不是勾选。
        </p>

        {variant === 'full' ? (
          <p className="muted" data-testid="sequel-source-fixed">
            {progress?.source !== null && progress?.source !== undefined
              ? `续写来源已定：《${progress.source.sourceTitle}》· ${String(progress.source.chapterCount)} 章（正文已落地，本页不再重复落地）`
              : '续写来源未定：本作品正文不是从库内书落地来的（外部导入）。如需换源，回到新建向导重走续写。'}
          </p>
        ) : (
          <div className="field">
            <label htmlFor="sequel-source">续写来源（已解析完成的书）</label>
            {sources.length === 0 ? (
              <p className="muted" data-testid="sequel-no-ready">
                上面第 1 步没选源书，本作品也还没有解析完成的参考书：在这里挂载或上传，解析完成后才能落地。
              </p>
            ) : (
              <select
                id="sequel-source"
                data-testid="sequel-source-select"
                value={sourceRefId}
                onChange={(event) => setSourceRefId(event.target.value)}
              >
                {sources.map((source) => (
                  <option key={source.id} value={source.id}>
                    {`${source.title}（${String(source.chapterCount)} 章 / ${String(source.wordCount)} 字）` +
                      (source.attached ? '' : ' · 仅作正文来源，不挂为参考书')}
                  </option>
                ))}
              </select>
            )}
          </div>
        )}

        {inflight.busy ? (
          <div role="status" data-testid="sequel-progress">
            <p>{inflight.progress}</p>
            {progressDone !== null && progressTotal !== null ? (
              <>
                <Progress
                  variant="line"
                  active
                  value={progressDone}
                  max={progressTotal}
                  label="续写分析进度"
                  valueText={`已完成 ${String(progressDone)}/${String(progressTotal)} 章`}
                />
                <p className="muted">已完成 {String(progressDone)}/{String(progressTotal)} 章 · {String(progressPercent ?? 0)}%</p>
              </>
            ) : null}
          </div>
        ) : null}
        {inflight.failure !== '' ? (
          <div role="alert" data-testid="sequel-failure">
            <p>{inflight.failure}</p>
            <Button size="sm" data-testid="sequel-retry" disabled={inflight.busy} onClick={() => void analyze()}>
              重试本轮
            </Button>
          </div>
        ) : null}
        {notice !== '' ? <p role="status" data-testid="sequel-notice">{notice}</p> : null}
        {error !== '' ? <p role="alert" data-testid="sequel-error" style={{ color: 'var(--accent-ink)' }}>{error}</p> : null}
        {error !== '' && actionUrl !== '' ? (
          <Button
            size="sm"
            data-testid="sequel-action-url"
            onClick={() => {
              window.location.hash = actionUrl.startsWith('#') ? actionUrl : `#${actionUrl}`;
            }}
          >
            去配置模型
          </Button>
        ) : null}

        {progress !== null && totalChapters > 0 ? (
          <div className="sequel-ledger" data-testid="sequel-ledger">
            <div>
              <strong>{String(totalChapters)}</strong>
              <span>已落地正文（章）</span>
            </div>
            <div>
              <strong>{String(summarized)}</strong>
              <span>已梗概（章）</span>
            </div>
            <div>
              <strong>{String(pending)}</strong>
              <span>待补梗概（章）</span>
            </div>
          </div>
        ) : null}

        {progress !== null && totalChapters > 0 && progress.analyzedThroughChapterNo === 0 && pending > 0 ? (
          <p className="muted" data-testid="sequel-first-run">
            正文已落地但还没跑过一轮分析：先跑一轮梗概，账本才有内容。梗概逐章调模型，长书分几轮跑完。
          </p>
        ) : null}

        {progress === null || totalChapters === 0 ? (
          <p className="muted" data-testid="sequel-empty">本作品还没有落地正文。</p>
        ) : (
          <ul className="list-plain" data-testid="sequel-state">
            <li>
              <span>来源</span>
              <span>
                {progress.source === null
                  ? '外部稿件导入（无库内书名）'
                  : `《${progress.source.sourceTitle}》· ${String(progress.source.chapterCount)} 章`}
                {progress.originKind === 'sequel' ? '（已标记为续写作品）' : ''}
              </span>
            </li>
            <li>
              <span>已落地正文</span>
              <span>
                {String(totalChapters)} 章，末章第 {String(progress.maxChapterNo)} 章 →
                大纲从第 <strong data-testid="sequel-next">{String(progress.nextChapterNo)}</strong> 章开始
              </span>
            </li>
            <li>
              <span>逐章梗概</span>
              <span data-testid="sequel-summaries">
                {`${String(summarized)}/${String(totalChapters)} 章`}
                {pending > 0 ? `（还有 ${String(pending)} 章待补，可继续下一轮）` : '（已齐）'}
              </span>
            </li>
            <li>
              <span>前情账本</span>
              <span>
                {recap === null
                  ? '尚未生成'
                  : `到第 ${String(recap.throughChapterNo)} 章 · 既成事实 ${String(recap.facts.length)} 条 · 人物 ${String(recap.characters.length)} 个`}
              </span>
            </li>
            <li>
              <span>未回收线索</span>
              <span data-testid="sequel-threads">
                {`${String(threads.total)} 条，其中待你确认 ${String(threads.pending)} 条`}
                <Badge tone={threads.pending > 0 ? 'amber' : 'green'}>
                  {threads.pending > 0 ? '进大纲前建议先确认' : '已全部确认'}
                </Badge>
              </span>
            </li>
          </ul>
        )}

        {threads.pending > 0 && workId !== '' ? (
          <div className="row">
            <Button
              size="sm"
              data-testid="sequel-threads-goto"
              onClick={() => {
                window.location.hash = `#/bible/${workId}`;
              }}
            >
              {`${String(threads.pending)} 条待确认线索 → 去设定页确认`}
            </Button>
          </div>
        ) : null}

        {totalChapters > 0 ? (
          <div className="sequel-round" data-testid="sequel-round">
            {pending > 0 ? (
              <>
                <label htmlFor="sequel-budget">本轮梗概章数</label>
                <input
                  id="sequel-budget"
                  type="number"
                  min={1}
                  max={Math.max(pending, 1)}
                  value={budget ?? DEFAULT_SUMMARY_BUDGET}
                  onChange={(event) => {
                    const next = Math.floor(Number(event.target.value));
                    setBudget(Number.isFinite(next) && next >= 1 ? next : 1);
                  }}
                />
                <span className="muted">
                  {`本轮将处理 ${String(effectiveBudget)} 章（还剩 ${String(pending)} 章待补）`}
                </span>
              </>
            ) : null}
            <Button
              variant="primary"
              className="sequel-round__go"
              onClick={() => void analyze()}
              disabled={inflight.busy}
            >
              {inflight.busy ? '分析中…' : pending > 0 ? '开始本轮分析' : '分析前情与线索'}
            </Button>
          </div>
        ) : null}

        {lastResult !== null && !inflight.busy ? (
          <div
            className={lastHasFailure ? 'sequel-lastrun sequel-lastrun--failed' : 'sequel-lastrun'}
            data-testid="sequel-lastrun"
          >
            {lastHasFailure ? (
              <>
                <p className="sequel-lastrun__headline">
                  {lastSummaryFailed > 0
                    ? `任务完成，但有 ${String(lastSummaryFailed)} 章梗概失败`
                    : '任务完成，但有失败批次未落库'}
                </p>
                {lastFailuresHead.length > 0 ? (
                  <ul className="list-plain">
                    {lastFailuresHead.map((item) => (
                      <li key={item.chapterNo}>
                        <span>{`第 ${String(item.chapterNo)} 章 · ${item.code}`}</span>
                      </li>
                    ))}
                  </ul>
                ) : null}
                {lastFailuresTail.length > 0 ? (
                  <details>
                    <summary>{`……等 ${String(lastFailuresTail.length)} 章`}</summary>
                    <ul className="list-plain">
                      {lastFailuresTail.map((item) => (
                        <li key={item.chapterNo}>
                          <span>{`第 ${String(item.chapterNo)} 章 · ${item.code}`}</span>
                        </li>
                      ))}
                    </ul>
                  </details>
                ) : null}
                {(lastResult?.recapBatches ?? 0) > 0 || (lastResult?.threadsBatches ?? 0) > 0 || lastRecapFailed > 0 || lastThreadsFailed > 0 ? (
                  <p className="muted">
                    {`批次失败计数：前情 ${String(lastRecapFailed)}/${String(lastResult?.recapBatches ?? 0)}` +
                      ` · 线索 ${String(lastThreadsFailed)}/${String(lastResult?.threadsBatches ?? 0)}`}
                  </p>
                ) : null}
                {lastResult?.aborted === true ? <p className="muted">本轮被中断，已完成部分已留存</p> : null}
              </>
            ) : (
              <p>
                <Badge tone="green" variant="plain">
                  上一轮全部成功
                  {lastResult?.recapThroughChapterNo !== undefined
                    ? `（账本推进到第 ${String(lastResult.recapThroughChapterNo)} 章）`
                    : ''}
                </Badge>
                {lastResult?.threadsCreated !== undefined && lastResult.threadsCreated > 0
                  ? ` · 新增线索 ${String(lastResult.threadsCreated)} 条`
                  : ''}
              </p>
            )}
            {lastResult?.ledgerWindowFull === true ? (
              <p className="sequel-lastrun__window">
                账本窗口已满：一轮只吃一段章数，最早的前情已滚出窗口；继续往下写不受影响，翻旧账请用设定页时间线。
              </p>
            ) : null}
          </div>
        ) : null}

        {totalChapters > 0 && progress?.originKind === 'sequel' ? (
          <div className="row" data-testid="sequel-own-archive">
            <span className="muted">续写的文风基准要取自**本作品**（自有正文），不是源书那侧的参考书档案</span>
            <Button
              size="sm"
              onClick={() => {
                window.location.hash = `#/works/${workId}/archive`;
              }}
            >
              去档案页抽自有档案
            </Button>
          </div>
        ) : null}

        {totalChapters > 0 && sourceTitle !== '' ? (
          <div className="row" data-testid="sequel-title-row">
            <span className="muted">{`书名现在是《${work?.title ?? ''}》`}</span>
            {(['origin', 'originSuffix'] as const).map((item) => {
              const target = resolveSequelTitle({ mode: item, sourceTitle });
              const isCurrent = target !== '' && target === work?.title;
              return (
                <Button
                  key={item}
                  size="sm"
                  data-testid={`sequel-title-${item}`}
                  disabled={titleBusy || isCurrent || target === ''}
                  onClick={() => void applyTitle(item)}
                >
                  {isCurrent ? `${sequelTitleLabel(item)}（当前）` : `${sequelTitleLabel(item)}《${target}》`}
                </Button>
              );
            })}
          </div>
        ) : null}

        {recap !== null ? (
          <details className="sequel-recap" data-testid="sequel-recap">
            <summary>{`前情账本（截至第 ${String(recap.throughChapterNo)} 章）`}</summary>
            <p>{recap.summary}</p>
            {recap.facts.length > 0 ? (
              <ul>
                {recap.facts.slice(0, 8).map((item) => (
                  <li key={item.chapterNo}>
                    {`第 ${String(item.chapterNo)} 章 · ${item.event}`}
                  </li>
                ))}
              </ul>
            ) : null}
            {recap.characters.length > 0 ? (
              <>
                <h4>人物此刻的状态（写偏了就是这里对不上）</h4>
                <ul className="list-plain">
                  {recap.characters.slice(0, 8).map((item) => (
                    <li key={item.name}>
                      <span>{item.name}</span>
                      <span className="muted">{item.state}</span>
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
          </details>
        ) : null}

        <p className="muted">
          只有你**确认过的**线索会进入大纲提示词；模型抽出来的草稿不确认就不生效——
          把猜测当既定事实往下编，是续写最常见的翻车方式。线索在「设定 · 线索板」里逐条确认。
        </p>
      </div>
    </Panel>
  );
}
