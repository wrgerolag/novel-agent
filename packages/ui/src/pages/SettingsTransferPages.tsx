'use strict';

import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { Button, Dialog, Panel, Progress, StatStrip, Badge } from '../components';
import { usePageCommands, useToast } from '../context';
import { useResolvedWorkId } from '../hooks/useResolvedWorkId';
import { formatWords } from '../lib/word-count';
import { ApiError, api, type ExportScopeView, type ExportView, type WorkItem } from '../api/client';

type ExportFormat = 'epub' | 'docx' | 'txt' | 'print';

const FORMAT_LABELS: Record<ExportFormat, string> = {
  epub: 'EPUB',
  docx: 'DOCX',
  txt: 'TXT',
  print: '打印稿 DOCX',
};

/** 导出状态给中文，界面不把机器码摊给作者。 */
const STATUS_LABELS: Record<ExportView['status'], string> = {
  queued: '排队中',
  running: '生成中',
  completed: '已完成',
  failed: '失败',
};

/**
 * 范围选择 → 服务端 scope 契约。区间非法时返回 null，让界面先拦住：
 * 作者该看到的是「章区间不合法」，不是一条发出去换来的服务端 400。
 */
export function buildExportScope(
  scope: ExportScopeView['scope'],
  volumeNo: string,
  fromChapter: string,
  toChapter: string,
): ExportScopeView | null {
  if (scope === 'all') return { scope: 'all' };
  if (scope === 'volume') {
    const parsed = Number(volumeNo);
    if (!Number.isInteger(parsed) || parsed < 1) return null;
    return { scope: 'volume', volumeNo: parsed };
  }
  const from = Number(fromChapter);
  const to = Number(toChapter);
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from) return null;
  return { scope: 'range', fromChapter: from, toChapter: to };
}

const EXPORT_POLL_MS = 1200;

function errorText(catchError: unknown, fallback: string): string {
  return catchError instanceof ApiError ? catchError.message : fallback;
}

export function TransferPage(): ReactElement {
  const { notify } = useToast();
  const resolved = useResolvedWorkId();
  const [work, setWork] = useState<WorkItem | null>(null);
  const [loadError, setLoadError] = useState('');

  const [exportOpen, setExportOpen] = useState(false);
  const [format, setFormat] = useState<ExportFormat>('epub');
  const [scope, setScope] = useState<ExportScopeView['scope']>('all');
  const [volumeNo, setVolumeNo] = useState('1');
  const [fromChapter, setFromChapter] = useState('1');
  const [toChapter, setToChapter] = useState('10');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const [exportRecord, setExportRecord] = useState<ExportView | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    if (resolved.id === '') {
      setWork(null);
      return;
    }
    let alive = true;
    api
      .getWork(resolved.id)
      .then((item) => {
        if (!alive) return;
        setWork(item);
        setLoadError('');
      })
      .catch((catchError: unknown) => {
        if (!alive) return;
        setLoadError(errorText(catchError, '作品信息读取失败'));
      });
    return () => {
      alive = false;
    };
  }, [resolved.id]);

  const stopPolling = useCallback((): void => {
    if (timerRef.current !== null) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => stopPolling, [stopPolling]);

  /** 轮询导出任务：状态、进度、失败原因都来自服务端，落定即停表。 */
  const watchExport = useCallback(
    (exportId: string): void => {
      stopPolling();
      timerRef.current = setInterval(() => {
        void api
          .getExport(exportId)
          .then((record) => {
            setExportRecord(record);
            if (record.status === 'completed' || record.status === 'failed') {
              stopPolling();
              if (record.status === 'completed') {
                notify('导出完成', `${record.fileName ?? '文件'} 已可下载`);
              } else {
                notify('导出失败', record.errorCode ?? '导出任务失败', 'error');
              }
            }
          })
          .catch(() => {
            stopPolling();
            setError('导出进度读取失败，任务可能仍在后台进行');
          });
      }, EXPORT_POLL_MS);
    },
    [notify, stopPolling],
  );

  const startExport = async (): Promise<void> => {
    if (work === null) {
      setError('还没有可导出的作品，请先新建或打开一本');
      return;
    }
    const builtScope = buildExportScope(scope, volumeNo, fromChapter, toChapter);
    if (builtScope === null) {
      setError(
        scope === 'volume'
          ? '卷号必须是 1 以上的整数'
          : '章区间不合法：起始章要 ≥1，且结束章不能小于起始章',
      );
      return;
    }
    setBusy(true);
    setError('');
    try {
      const created = await api.createExport(work.id, { format, scope: builtScope });
      const first = await api.getExport(created.exportId);
      setExportRecord(first);
      setExportOpen(false);
      notify('导出任务已创建', `${FORMAT_LABELS[format]} · 正在生成`);
      if (first.status === 'completed') {
        notify('导出完成', `${first.fileName ?? '文件'} 已可下载`);
      } else if (first.status === 'failed') {
        notify('导出失败', first.errorCode ?? '导出任务失败', 'error');
      } else {
        watchExport(created.exportId);
      }
    } catch (catchError) {
      setError(errorText(catchError, '导出任务创建失败'));
    } finally {
      setBusy(false);
    }
  };

  const commands = useMemo(
    () => [
      { id: 'transfer.export', label: '导出作品', hint: 'epub/docx/txt/打印稿', run: () => setExportOpen(true) },
      {
        id: 'transfer.import',
        label: '去导入旧稿',
        hint: '打开导入页（识别章节 + 体检）',
        run: () => {
          window.location.hash = '#/import';
        },
      },
    ],
    [],
  );
  usePageCommands(commands);

  const percent = exportRecord === null ? 0 : Math.round(exportRecord.progress * 100);

  return (
    <div className="page" data-testid="page-transfer">
      <header className="page-header">
        <div>
          <div className="kicker">TRANSFER</div>
          <h1>导入导出</h1>
          <p>导出按全部 / 卷 / 章区间，四种格式；旧稿导入在「导入」页识别章节并自动体检。</p>
        </div>
      </header>

      {loadError !== '' ? (
        <p className="muted" data-testid="transfer-load-error">
          {loadError}
        </p>
      ) : null}

      <StatStrip
        items={[
          {
            label: '当前作品',
            value: work === null ? '未选择' : work.title,
            hint: work === null ? '从作品库打开一本' : `状态 ${work.status}`,
          },
          { label: '章数', value: work === null ? 0 : work.chapterCount, hint: '按未删除章节现算' },
          { label: '字数', value: work === null ? '0' : formatWords(work.wordCount), hint: '各章正文之和' },
        ]}
      />

      <div className="grid grid--2">
        <Panel
          title="导出作品"
          actions={
            <Button size="sm" variant="primary" data-testid="transfer-export-open" onClick={() => setExportOpen(true)}>
              导出
            </Button>
          }
        >
          <p>导出在后台任务里生成，进度与失败原因显示在下方；文件不含数据库内部 ID，并附带「AI 辅助创作」说明。</p>
          <div className="row" style={{ marginTop: 12 }}>
            {(Object.keys(FORMAT_LABELS) as ExportFormat[]).map((key) => (
              <Badge key={key}>{FORMAT_LABELS[key]}</Badge>
            ))}
          </div>
        </Panel>
        <Panel
          title="导入半成品"
          actions={
            <Button
              size="sm"
              data-testid="transfer-import-goto"
              onClick={() => {
                window.location.hash = '#/import';
              }}
            >
              去导入页
            </Button>
          }
        >
          <p>旧稿在「导入」页上传：自动识别章节，识别失败按 3000 字降级切分，可手工调章；提交后立刻做一致性体检。</p>
          <p className="muted" style={{ marginTop: 8 }}>
            那里是真正的上传与体检流程，本页不再放第二套空表单。
          </p>
        </Panel>
      </div>

      <Panel title="本次导出">
        {exportRecord === null ? (
          <p className="muted" data-testid="transfer-export-empty">
            还没有导出任务。选格式与范围后点上方「导出」。
          </p>
        ) : (
          <div className="stack" data-testid="transfer-export-task">
            <div className="row">
              <strong>{exportRecord.fileName ?? '导出任务'}</strong>
              {/* Badge 不透传 data-testid，锚点放在外层 span */}
              <span data-testid="transfer-export-status">
                <Badge tone={exportRecord.status === 'completed' ? 'green' : 'amber'}>
                  {STATUS_LABELS[exportRecord.status]}
                  {exportRecord.status === 'running' ? ` ${String(percent)}%` : ''}
                </Badge>
              </span>
            </div>
            <div style={{ marginTop: 8 }}>
              <Progress
                variant="line"
                tone={exportRecord.status === 'completed' ? 'green' : 'accent'}
                active={exportRecord.status === 'running'}
                value={exportRecord.status === 'completed' ? 100 : percent}
                max={100}
                label="导出进度"
                valueText={`${String(percent)}%`}
              />
            </div>
            {exportRecord.status === 'completed' ? (
              <p>
                <a href={api.exportDownloadUrl(exportRecord.id)} data-testid="transfer-export-download">
                  下载文件
                </a>
                <span className="muted">
                  {' '}
                  · {String(exportRecord.wordCount)} 字
                  {exportRecord.sizeBytes === null ? '' : ` · ${String(Math.round(exportRecord.sizeBytes / 1024))} KB`}
                </span>
              </p>
            ) : null}
            {exportRecord.status === 'failed' ? (
              <p className="muted" data-testid="transfer-export-failed">
                失败原因：{exportRecord.errorCode ?? '未知'}
              </p>
            ) : null}
          </div>
        )}
      </Panel>

      <Dialog
        open={exportOpen}
        title="导出作品"
        onClose={() => setExportOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setExportOpen(false)}>
              取消
            </Button>
            <Button variant="primary" data-testid="transfer-export-start" disabled={busy} onClick={() => void startExport()}>
              开始导出
            </Button>
          </>
        }
      >
        <div className="stack">
          <div className="field">
            <label htmlFor="export-range">范围</label>
            <select
              id="export-range"
              value={scope}
              onChange={(event) => setScope(event.target.value as ExportScopeView['scope'])}
            >
              <option value="all">全部章节</option>
              <option value="volume">按卷</option>
              <option value="range">章区间</option>
            </select>
          </div>
          {scope === 'volume' ? (
            <div className="field">
              <label htmlFor="export-volume">卷号</label>
              <input id="export-volume" inputMode="numeric" value={volumeNo} onChange={(event) => setVolumeNo(event.target.value)} />
            </div>
          ) : null}
          {scope === 'range' ? (
            <div className="row">
              <div className="field">
                <label htmlFor="export-from">起始章</label>
                <input id="export-from" inputMode="numeric" value={fromChapter} onChange={(event) => setFromChapter(event.target.value)} />
              </div>
              <div className="field">
                <label htmlFor="export-to">结束章</label>
                <input id="export-to" inputMode="numeric" value={toChapter} onChange={(event) => setToChapter(event.target.value)} />
              </div>
            </div>
          ) : null}
          <div className="field">
            <label htmlFor="export-format">格式</label>
            <select id="export-format" value={format} onChange={(event) => setFormat(event.target.value as ExportFormat)}>
              {(Object.keys(FORMAT_LABELS) as ExportFormat[]).map((key) => (
                <option key={key} value={key}>
                  {FORMAT_LABELS[key]}
                </option>
              ))}
            </select>
          </div>
          <p className="muted">导出文件将附带「AI 辅助创作」说明，不包含数据库内部 ID。</p>
          {error !== '' ? (
            <p className="muted" data-testid="transfer-export-error">
              {error}
            </p>
          ) : null}
        </div>
      </Dialog>
    </div>
  );
}
