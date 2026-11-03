/**
 * 5 步新建向导（S1-UI-02 + 作家视角批次 6）：
 * 1 基本信息 → 2 参考书（素材池挂载 / 上传新文件）→ 3 档案确认 → 4 需求澄清 → 5 生成大纲。
 *
 * 第 2 步必须同时看到「素材池」和「本作品参考书」：库里的书是全库共享的，
 * 只列本作品挂载的那几本，老用户的存量参考书就会显示成「无参考书」。
 * 第 5 步复用大纲页的候选/修订面板：生成→采用→对话式改→（去大纲页）手动改。
 */
'use strict';

import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import {
  GENRE_TEMPLATES,
  TEMPLATE_GENRES,
  genreTemplatePrompt,
  type GenreTemplate,
} from '@novel/shared-types';
import {
  api,
  ApiError,
  type ArchiveView,
  type LibraryRefItem,
  type OutlineView,
  type RefItem,
} from '../api/client';
import { Button, Chip, Panel, Skeleton } from '../components';
import { useToast } from '../context';
import { ARCHIVE_WATCH_MS, archiveProgressText, watchArchiveTask } from '../lib/archive-progress';
import { OutlineCandidatesPanel } from '../features/OutlineCandidatesPanel';
import { OutlineRefinePanel } from '../features/OutlineRefinePanel';

const STEPS = ['基本信息', '参考书', '档案确认', '需求澄清', '生成大纲'] as const;

/** 素材池一次拉多少本：库里可能有几百本，靠搜索而不是全量渲染。 */
const POOL_PAGE_SIZE = 30;

/**
 * L5 清单版本的中文名。只给版本名、不给条数：条数由 prompt-kit 的
 * `L5_VARIANT_COUNTS` 单点定义，抄一份到 UI 迟早对不上。
 */
const L5_LABEL: Record<GenreTemplate['imitationStrength'], string> = {
  light: '基础版',
  medium: '标准版',
  heavy: '强化版',
};

function messageOf(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback;
}

export function NewWorkWizardPage(): ReactElement {
  const { notify } = useToast();
  const [step, setStep] = useState(1);
  const [workId, setWorkId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const [title, setTitle] = useState('');
  const [genre, setGenre] = useState('悬疑');
  const [targetLength, setTargetLength] = useState('800000');
  const [templateId, setTemplateId] = useState('');
  const [templateSkipped, setTemplateSkipped] = useState(false);

  const [refs, setRefs] = useState<readonly RefItem[]>([]);
  const [refBusy, setRefBusy] = useState(false);
  const [refError, setRefError] = useState('');
  const [refNotice, setRefNotice] = useState('');
  const [refSkipped, setRefSkipped] = useState(false);
  const [pool, setPool] = useState<readonly LibraryRefItem[]>([]);
  const [poolTotal, setPoolTotal] = useState(0);
  const [poolLimit, setPoolLimit] = useState(10);
  const [poolQuery, setPoolQuery] = useState('');
  const [poolBusy, setPoolBusy] = useState(false);
  const [poolRowBusy, setPoolRowBusy] = useState('');
  const [poolError, setPoolError] = useState('');
  const [poolLoaded, setPoolLoaded] = useState(false);
  const archiveStarted = useRef(false);
  const archiveTaskId = useRef('');
  const [archive, setArchive] = useState<ArchiveView | null>(null);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [archiveError, setArchiveError] = useState('');
  const [archiveErrorCode, setArchiveErrorCode] = useState('');
  const [archiveProgress, setArchiveProgress] = useState('');
  const [archivePending, setArchivePending] = useState(false);
  const [archiveCanceled, setArchiveCanceled] = useState(false);
  const [ackChecked, setAckChecked] = useState(false);
  const [archiveSkipped, setArchiveSkipped] = useState(false);

  const [message, setMessage] = useState('');
  const [clarifyBusy, setClarifyBusy] = useState(false);
  const [clarifyError, setClarifyError] = useState('');
  const [questions, setQuestions] = useState<readonly string[]>([]);
  const [proposal, setProposal] = useState<Record<string, unknown> | null>(null);
  const [clarifySkipped, setClarifySkipped] = useState(false);

  const [outlines, setOutlines] = useState<readonly OutlineView[]>([]);
  const [outlineAdopted, setOutlineAdopted] = useState(false);

  const template = useMemo(
    (): GenreTemplate | null => GENRE_TEMPLATES.find((item) => item.id === templateId) ?? null,
    [templateId],
  );

  /** 选模板只做预填，用户之后改任何字段都不受影响；不选就是跳过（不强制）。 */
  const applyTemplate = (id: string): void => {
    setTemplateId(id);
    const picked = GENRE_TEMPLATES.find((item) => item.id === id);
    if (picked === undefined) return;
    setGenre(picked.genre);
    setTargetLength(String(picked.lengthTarget));
    setMessage((current) => (current.trim() === '' ? genreTemplatePrompt(picked) : current));
    setTemplateSkipped(false);
  };

  const skipTemplate = (): void => {
    setTemplateId('');
    setTemplateSkipped(true);
  };

  const goStep1 = async (): Promise<void> => {
    setError('');
    if (title.trim() === '') {
      setError('请填写作品标题');
      return;
    }
    const parsedLength = targetLength.trim() === '' ? undefined : Number(targetLength);
    if (parsedLength !== undefined && (!Number.isInteger(parsedLength) || parsedLength <= 0)) {
      setError('目标篇幅必须是正整数');
      return;
    }
    setBusy(true);
    try {
      const created = await api.createWork({
        title: title.trim(),
        genre,
        ...(parsedLength === undefined ? {} : { targetLength: parsedLength }),
      });
      setWorkId(created.work.id);
      // 模板决定的 L5 版本要落到作品设置里，生成时才会按强度取对应负面清单档。
      if (template !== null) {
        await api.updateWorkSettings(created.work.id, { imitationStrength: template.imitationStrength });
      }
      setStep(2);
    } catch (catchError) {
      setError(messageOf(catchError, '创建作品失败'));
    } finally {
      setBusy(false);
    }
  };

  const refreshRefs = useCallback(async (): Promise<void> => {
    if (workId === '') return;
    try {
      const result = await api.listRefs(workId);
      setRefs(result.items);
      if (!result.items.some((ref) => ref.status === 'pending' || ref.status === 'parsing')) setRefNotice('');
    } catch {
      // 列表失败不阻断上传流程，逐本状态会在下一轮刷新
    }
  }, [workId]);

  useEffect(() => {
    if (step === 2) void refreshRefs();
  }, [step, refreshRefs]);

  // 有书还在解析时这一页自己继续刷新；不刷新就要求作者手动来回切步骤才看得到进度
  const anyRefPending = refs.some((ref) => ref.status === 'pending' || ref.status === 'parsing');
  useEffect(() => {
    if (step !== 2 || workId === '' || !anyRefPending) return undefined;
    const timer = setInterval(() => { void refreshRefs(); }, 2000);
    return () => clearInterval(timer);
  }, [step, workId, anyRefPending, refreshRefs]);

  /** 素材池（全库共享的书）：搜索后按标题分页取，挂载即进入本作品参考书。 */
  const refreshPool = useCallback(
    async (keyword: string): Promise<void> => {
      if (workId === '') return;
      setPoolBusy(true);
      setPoolError('');
      try {
        const result = await api.listRefLibrary(workId, { q: keyword, limit: POOL_PAGE_SIZE });
        setPool(result.items);
        setPoolTotal(result.total);
        setPoolLimit(result.limit);
        setPoolLoaded(true);
      } catch (catchError) {
        setPoolError(messageOf(catchError, '素材池加载失败'));
      } finally {
        setPoolBusy(false);
      }
    },
    [workId],
  );

  useEffect(() => {
    if (step === 2 && workId !== '' && !poolLoaded) void refreshPool('');
  }, [step, workId, poolLoaded, refreshPool]);

  const mountRef = async (item: LibraryRefItem): Promise<void> => {
    setPoolRowBusy(item.id);
    setPoolError('');
    try {
      const result = await api.attachRef(workId, item.id);
      await refreshRefs();
      await refreshPool(poolQuery);
      notify(
        result.alreadyAttached ? '这本书已经在参考书里' : '已从素材池挂载',
        result.participate
          ? `《${item.title}》已加入本作品参考书`
          : `《${item.title}》已挂载但未参与融合${result.reason === undefined ? '' : `：${result.reason}`}`,
      );
    } catch (catchError) {
      setPoolError(messageOf(catchError, '挂载失败'));
    } finally {
      setPoolRowBusy('');
    }
  };

  const upload = async (files: FileList | null): Promise<void> => {
    if (files === null || files.length === 0) return;
    setRefBusy(true);
    setRefError('');
    try {
      for (const file of Array.from(files)) {
        const uploaded = await api.uploadRef(workId, file);
        await api.parseRef(workId, uploaded.refId);
      }
      await refreshRefs();
      // 一本百万字的书解析 + 嵌向量是分钟级到小时级（本机嵌入实测约 1 块/秒），
      // 等不到也不说「失败」：任务在后台跑，列表会自己更新。
      const finalRefs = await api.waitForRefs(workId, { intervalMs: 800, timeoutMs: 120_000 });
      setRefs(finalRefs);
      const pending = finalRefs.filter((ref) => ref.status === 'pending' || ref.status === 'parsing');
      setRefNotice(
        pending.length === 0
          ? ''
          : `还在解析 ${String(pending.length)} 本（后台继续，这一页会自己刷新）：${pending.map((ref) => ref.title).join('、')}`,
      );
    } catch (catchError) {
      await refreshRefs();
      setRefError(messageOf(catchError, '参考书上传/解析失败'));
    } finally {
      setRefBusy(false);
    }
  };

  const retryFailed = async (): Promise<void> => {
    const failed = refs.filter((ref) => ref.status === 'failed');
    if (failed.length === 0) return;
    setRefBusy(true);
    setRefError('');
    try {
      for (const ref of failed) await api.parseRef(workId, ref.id);
      const finalRefs = await api.waitForRefs(workId, { intervalMs: 400, timeoutMs: 30_000 });
      setRefs(finalRefs);
    } catch (catchError) {
      setRefError(messageOf(catchError, '重试失败'));
    } finally {
      setRefBusy(false);
    }
  };

  const goStep2 = (): void => {
    setRefError('');
    const ready = refs.filter((ref) => ref.status === 'ready').length;
    if (ready === 0 && !refSkipped) {
      setRefError(
        poolTotal > 0
          ? `素材池里有 ${String(poolTotal)} 本已解析的书，勾一本挂上来即可；也可以上传新文件或跳过参考书。`
          : '至少需要一本解析成功的参考书，或选择跳过',
      );
      return;
    }
    setStep(3);
  };

  /** 只盯已经启动的那条任务：重进这一步不能再开一次抽取（那才是真的一遍显存与钱）。 */
  const watchArchive = useCallback(
    async (taskId: string): Promise<void> => {
      const result = await watchArchiveTask({
        deadlineAt: Date.now() + ARCHIVE_WATCH_MS,
        now: () => Date.now(),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        poll: async () => (await api.getTask(taskId)).task,
        onProgress: setArchiveProgress,
      });
      setArchiveProgress(result.progress);
      if (result.kind === 'completed') {
        setArchive(await api.getLatestArchive(workId));
        setArchivePending(false);
        return;
      }
      if (result.kind === 'running') {
        setArchivePending(true);
        return;
      }
      if (result.kind === 'canceled') {
        setArchivePending(false);
        setArchiveCanceled(true);
        return;
      }
      setArchiveError(result.reason);
    },
    [workId],
  );

  /** 取消后台抽取：不再继续花模型调用费；想补档案随时能在档案页重做。 */
  const cancelArchive = async (): Promise<void> => {
    const taskId = archiveTaskId.current;
    if (taskId === '') return;
    try {
      await api.cancelTask(taskId);
      archiveTaskId.current = '';
      setArchivePending(false);
      setArchiveBusy(false);
      setArchiveProgress('');
      setArchiveCanceled(true);
    } catch (catchError) {
      setArchiveError(messageOf(catchError, '取消抽取失败'));
    }
  };

  const extractArchive = useCallback(async (): Promise<void> => {
    if (workId === '') return;
    setArchiveBusy(true);
    setArchiveError('');
    setArchiveErrorCode('');
    setArchive(null);
    setArchivePending(false);
    setArchiveCanceled(false);
    setArchiveProgress('排队中…');
    try {
      const { taskId } = await api.startArchive(workId);
      archiveTaskId.current = taskId;
      await watchArchive(taskId);
    } catch (catchError) {
      setArchiveError(messageOf(catchError, '档案抽取失败'));
      setArchiveErrorCode(catchError instanceof ApiError ? catchError.code : '');
    } finally {
      setArchiveBusy(false);
    }
  }, [workId, watchArchive]);

  const confirmExfiltration = async (): Promise<void> => {
    if (!ackChecked) {
      setArchiveError('请先勾选确认，再继续抽取档案');
      return;
    }
    setArchiveBusy(true);
    setArchiveError('');
    try {
      await api.updateSettings({ exfiltrationAck: true });
      archiveStarted.current = true;
      await extractArchive();
    } catch (catchError) {
      setArchiveError(messageOf(catchError, '出域确认失败'));
    } finally {
      setArchiveBusy(false);
    }
  };

  useEffect(() => {
    if (step !== 3 || workId === '' || archiveStarted.current) return;
    archiveStarted.current = true;
    void extractArchive();
  }, [step, workId, extractArchive]);

  /**
   * 抽在后台跑的时候，这一页自己继续盯：跑完就把档案摆出来，不用作者守着点「继续等待」。
   * 90 秒的观察窗口只是把控制权交还给作者，不是停止关注。
   */
  const archiveInFlight = archiveBusy || archivePending;
  useEffect(() => {
    if (step !== 3 || !archiveInFlight || archiveTaskId.current === '') return undefined;
    const timer = setInterval(() => {
      const taskId = archiveTaskId.current;
      if (taskId === '') return;
      void api.getTask(taskId).then(async (detail) => {
        const task = detail.task;
        setArchiveProgress(archiveProgressText(task));
        if (task.status === 'completed') {
          setArchive(await api.getLatestArchive(workId));
          setArchivePending(false);
          setArchiveBusy(false);
          return;
        }
        if (task.status === 'canceled') {
          setArchivePending(false);
          setArchiveBusy(false);
          setArchiveCanceled(true);
          return;
        }
        if (task.status === 'failed') {
          setArchivePending(false);
          setArchiveBusy(false);
          setArchiveError(task.errorCode ?? '档案抽取失败');
        }
      }).catch(() => undefined);
    }, 3000);
    return () => clearInterval(timer);
  }, [step, archiveInFlight, workId]);

  const goStep3 = (): void => {
    setArchiveError('');
    if (archive === null && !archiveSkipped) {
      setArchiveError('档案尚未生成，可重试或选择跳过');
      return;
    }
    setStep(4);
  };

  const refreshOutlines = useCallback(async (): Promise<void> => {
    if (workId === '') return;
    try {
      const result = await api.listOutlines(workId);
      setOutlines(result.items);
    } catch {
      // 旧库/后端未就绪时不红屏：候选面板自带错误位
      setOutlines([]);
    }
  }, [workId]);

  useEffect(() => {
    if (step === 5) void refreshOutlines();
  }, [step, refreshOutlines]);

  const sendClarify = async (): Promise<void> => {
    setClarifyError('');
    if (message.trim() === '') {
      setClarifyError('请先描述你的创作需求');
      return;
    }
    setClarifyBusy(true);
    try {
      const result = await api.clarify(workId, [{ role: 'user', content: message.trim() }]);
      setQuestions(result.questions ?? []);
      setProposal(result.proposal ?? null);
    } catch (catchError) {
      setClarifyError(messageOf(catchError, '澄清请求失败'));
    } finally {
      setClarifyBusy(false);
    }
  };

  const goStep4 = (): void => {
    setClarifyError('');
    if (message.trim() === '') {
      setClarifyError('先写一句创作需求，再澄清或生成大纲');
      return;
    }
    if (questions.length === 0 && proposal === null && !clarifySkipped) {
      setClarifyError('可以先「发送澄清」拿到追问，也可以跳过澄清直接生成大纲');
      return;
    }
    setStep(5);
  };

  const finish = (): void => {
    setClarifyError('');
    if (!outlineAdopted && outlines.length === 0) {
      notify(
        '作品已创建',
        `《${title.trim()}》已建好；还没采用大纲，随时可在「大纲」页用参考书生成`,
      );
    } else {
      notify('作品已创建', `《${title.trim()}》初始化完成，可进入工作台`);
    }
    window.location.hash = '#/works';
  };

  return (
    <div className="page" data-testid="page-new-work-wizard">
      <header className="page-header">
        <div>
          <div className="kicker">NEW WORK</div>
          <h1>新建作品</h1>
          <p>五步完成：基本信息 → 参考书（素材池可复用）→ 档案确认 → 需求澄清 → 生成大纲。</p>
        </div>
        <Button variant="ghost" onClick={() => { window.location.hash = '#/works'; }}>退出向导</Button>
      </header>

      <Panel title="进度">
        <ol className="list-plain" aria-label="新建作品步骤">
          {STEPS.map((label, index) => (
            <li key={label} aria-current={step === index + 1 ? 'step' : undefined}>
              <span>{index + 1}. {label}</span>
              <Chip selected={step === index + 1} tone={step > index + 1 ? 'green' : 'accent'}>
                {step > index + 1 ? '已完成' : step === index + 1 ? '进行中' : '待开始'}
              </Chip>
            </li>
          ))}
        </ol>
      </Panel>

      {error !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{error}</p> : null}

      {step === 1 ? (
        <Panel title="1. 基本信息" actions={<Button variant="primary" onClick={() => void goStep1()} disabled={busy}>{busy ? '创建中…' : '下一步'}</Button>}>
          <div className="field">
            <label htmlFor="wizard-template">题材模板（可跳过，只作预填）</label>
            <div className="row">
              <select
                id="wizard-template"
                value={templateId}
                onChange={(event) => applyTemplate(event.target.value)}
              >
                <option value="">不使用模板</option>
                {GENRE_TEMPLATES.map((item) => (
                  <option key={item.id} value={item.id}>{item.label}</option>
                ))}
              </select>
              <Button variant="ghost" onClick={skipTemplate}>跳过模板</Button>
            </div>
            {template === null ? (
              <p className="muted" data-testid="template-state">
                {templateSkipped ? '已跳过模板：题材、视角、篇幅与 L5 负面清单版本都按你填的来。' : `未选模板：共 ${String(GENRE_TEMPLATES.length)} 个题材模板可选，也可直接填下面三项。`}
              </p>
            ) : (
              <p className="muted" data-testid="template-state">
                预填：{template.genre} · {template.pov} · {String(template.lengthTarget)} 字 ·
                L5 负面清单 {L5_LABEL[template.imitationStrength]}；雷区：{template.taboos}
              </p>
            )}
          </div>
          <div className="form-grid">
            <div className="field">
              <label htmlFor="wizard-title">作品标题</label>
              <input id="wizard-title" value={title} onChange={(event) => setTitle(event.target.value)} placeholder="例如：记忆档案馆" />
            </div>
            <div className="field">
              <label htmlFor="wizard-genre">类型</label>
              <input
                id="wizard-genre"
                list="wizard-genre-list"
                value={genre}
                onChange={(event) => setGenre(event.target.value)}
                placeholder="从模板题材里选，或自己填"
              />
              <datalist id="wizard-genre-list">
                {TEMPLATE_GENRES.map((item) => (
                  <option key={item} value={item} />
                ))}
              </datalist>
            </div>
            <div className="field">
              <label htmlFor="wizard-length">目标篇幅（字）</label>
              <input id="wizard-length" inputMode="numeric" value={targetLength} onChange={(event) => setTargetLength(event.target.value)} />
            </div>
          </div>
        </Panel>
      ) : null}

      {step === 2 ? (
        <Panel
          title="2. 参考书：从素材池挂载，或上传新书"
          actions={<Button variant="primary" onClick={goStep2} disabled={refBusy || refs.some((ref) => ref.status === 'parsing')}>下一步</Button>}
        >
          <div className="stack">
            <p className="muted">
              {`本作品已挂 ${String(refs.length)}/${String(poolLimit)} 本` +
                `；库里已有的书不用重传重解析，直接挂上来就行。`}
            </p>
            <div className="field">
              <label htmlFor="wizard-ref-files">参考书文件（txt / docx / epub，可多选）</label>
              <input
                id="wizard-ref-files"
                data-testid="ref-file-input"
                type="file"
                multiple
                accept=".txt,.docx,.epub"
                onChange={(event) => void upload(event.target.files)}
                disabled={refBusy}
              />
            </div>
            {refBusy ? <p role="status">正在解析参考书，逐本更新进度…</p> : null}
            {refNotice !== '' ? <p role="status" data-testid="ref-notice">{refNotice}</p> : null}
            {refError !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{refError}</p> : null}
            {refs.length === 0 ? (
              <div className="empty-state">
                <p>本作品还没有参考书：从下方素材池挂载已有的书，或上传新文件；解析失败可重试，也可以跳过。</p>
                <Button onClick={() => { setRefSkipped(true); setStep(3); }}>跳过参考书</Button>
              </div>
            ) : (
              <ul className="list-plain">
                {refs.map((ref) => (
                  <li key={ref.id}>
                    <span>
                      {ref.title}
                      <span className="book-meta"> · {ref.format.toUpperCase()} · {ref.chapterCount} 章 · {ref.wordCount} 字</span>
                      {ref.errorCode === null ? null : <span className="muted"> · {ref.errorCode}</span>}
                    </span>
                    <span className="row">
                      <Chip selected tone={ref.status === 'ready' ? 'green' : ref.status === 'failed' ? 'amber' : 'accent'}>
                        {ref.status === 'ready' ? '解析完成' : ref.status === 'failed' ? '解析失败' : ref.status === 'parsing' ? '解析中' : '排队中'}
                      </Chip>
                      {ref.status === 'failed' ? (
                        <Button size="sm" onClick={() => void retryFailed()} disabled={refBusy}>重试</Button>
                      ) : null}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <div className="row">
              <Button variant="ghost" onClick={() => setStep(1)}>上一步</Button>
              <Button variant="ghost" onClick={() => { setRefSkipped(true); setStep(3); }}>跳过参考书</Button>
            </div>

            <h3 className="section-title" data-testid="pool-title">
              {`素材池：全库已有 ${String(poolTotal)} 本参考书（导入一次，所有作品共用）`}
            </h3>
            <div className="field">
              <label htmlFor="wizard-pool-q">按书名搜索</label>
              <div className="row">
                <input
                  id="wizard-pool-q"
                  data-testid="pool-search"
                  value={poolQuery}
                  onChange={(event) => setPoolQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') void refreshPool(poolQuery.trim());
                  }}
                  placeholder="例如：御兽"
                />
                <Button size="sm" onClick={() => void refreshPool(poolQuery.trim())} disabled={poolBusy}>搜索</Button>
                <Button size="sm" variant="ghost" onClick={() => { window.location.hash = '#/refs'; }}>
                  参考书总览
                </Button>
              </div>
            </div>
            {poolBusy ? <Skeleton lines={3} height={20} label="正在读取素材池" /> : null}
            {poolError !== '' ? <p role="alert" data-testid="pool-error" style={{ color: 'var(--accent-ink)' }}>{poolError}</p> : null}
            {!poolBusy && pool.length === 0 ? (
              <p className="muted" data-testid="pool-empty">
                素材池按当前条件没有可挂载的书：可以直接上传新文件，或先清空搜索框。
              </p>
            ) : (
              <ul className="list-plain" data-testid="wizard-pool">
                {pool.map((item) => {
                  const usable = item.status === 'ready';
                  const full = refs.length >= poolLimit;
                  return (
                    <li key={item.id} data-testid={`pool-item-${item.id}`}>
                      <span>
                        {item.title}
                        <span className="book-meta">
                          {' · '}
                          {item.format.toUpperCase()}
                          {' · '}
                          {String(item.chapterCount)}
                          {' 章 · '}
                          {String(item.wordCount)}
                          {' 字 · 已被 '}
                          {String(item.workCount)}
                          {' 部作品挂载'}
                        </span>
                      </span>
                      <span className="row">
                        {item.attached ? (
                          <Chip selected tone="green">已在本作品</Chip>
                        ) : (
                          <Chip tone={usable ? 'accent' : 'amber'}>{usable ? '可直接挂载' : '还没解析完，暂不可挂'}</Chip>
                        )}
                        <Button
                          size="sm"
                          onClick={() => void mountRef(item)}
                          disabled={item.attached || !usable || full || poolRowBusy === item.id}
                          data-testid={`pool-attach-${item.id}`}
                          title={
                            item.attached
                              ? '这本书已经在本作品的参考书里'
                              : full
                                ? `每部作品最多 ${String(poolLimit)} 本参考书：先摘除一本`
                                : !usable
                                  ? '等这本书解析并生成向量后再挂载'
                                  : `把《${item.title}》挂到本作品`
                          }
                        >
                          {poolRowBusy === item.id ? '挂载中…' : '挂载'}
                        </Button>
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
            {pool.length >= POOL_PAGE_SIZE ? (
              <p className="muted">
                {`这里最多列 ${String(POOL_PAGE_SIZE)} 本，用书名搜索缩小范围；全部清单在「参考书」页。`}
              </p>
            ) : null}
          </div>
        </Panel>
      ) : null}

      {step === 3 ? (
        <Panel
          title="3. 档案确认"
          actions={<Button variant="primary" onClick={goStep3} disabled={archiveInFlight}>下一步</Button>}
        >
          <div className="stack">
            <p className="muted">
              两条路，由你选：等抽取完再点「下一步」；或者「跳过抽取档案，去下一步」。
              抽取会把参与的参考书原文发给当前配置的模型服务商（按字数计费），跳过后仍能写正文与出大纲，档案随时能在档案页补做。
            </p>
            {archiveInFlight ? (
              <div className="stack">
                <Skeleton lines={3} height={22} label="正在抽取档案" />
                <p role="status" data-testid="archive-progress">
                  {`正在抽取档案 · ${archiveProgress}。跑完这一页会自动更新，不用守着。`}
                </p>
              </div>
            ) : archiveCanceled ? (
              <p role="status" data-testid="archive-canceled">
                已取消抽取：不会再产生模型调用费。可以「跳过抽取档案，去下一步」，也可以「重新抽取」。
              </p>
            ) : archivePending ? (
              <p role="status" data-testid="archive-pending">
                {`档案还在后台抽取（${archiveProgress}）。跑完这一页会自动更新；不想等就跳过。`}
              </p>
            ) : null}
            {archiveErrorCode === 'E_EXFIL_UNACKED' ? (
              <div className="stack">
                <p role="alert" style={{ color: 'var(--accent-ink)' }}>{archiveError}</p>
                <div className="field">
                  <label htmlFor="wizard-exfil-ack">
                    <input
                      id="wizard-exfil-ack"
                      type="checkbox"
                      checked={ackChecked}
                      onChange={(event) => setAckChecked(event.target.checked)}
                    />{' '}
                    我确认：参考书原文将发送至当前配置的模型服务商，用于抽取档案。
                  </label>
                </div>
                <div className="row">
                  <Button variant="primary" onClick={() => void confirmExfiltration()} disabled={!ackChecked || archiveBusy}>
                    确认并继续抽取
                  </Button>
                  <Button variant="ghost" onClick={() => { setArchiveSkipped(true); setStep(4); }}>跳过抽取档案，去下一步</Button>
                </div>
              </div>
            ) : archiveError !== '' ? (
              <div className="stack">
                <p role="alert" style={{ color: 'var(--accent-ink)' }}>{archiveError}</p>
                <div className="row">
                  <Button onClick={() => { archiveStarted.current = true; void extractArchive(); }}>重新抽取</Button>
                  <Button variant="ghost" onClick={() => { setArchiveSkipped(true); setStep(4); }}>跳过抽取档案，去下一步</Button>
                </div>
              </div>
            ) : null}
            {archive === null && !archiveInFlight && !archiveCanceled && archiveError === '' ? <p>等待档案抽取…</p> : null}
            {archive !== null ? (
              <div className="stack">
                <div className="row">
                  <Chip selected tone="green">档案 v{archive.version}</Chip>
                  <Chip selected>{archive.sourceKind === 'own_manuscript' ? '自有稿件' : '参考书'}</Chip>
                  <span className="muted">{archive.characters.length} 人物 · {archive.world.length} 条世界观</span>
                </div>
                <p>{archive.plotSummary ?? '暂无剧情摘要'}</p>
                <ul className="list-plain">
                  {archive.characters.slice(0, 6).map((character) => (
                    <li key={character.id}><span>{character.name}</span><span className="muted">{character.role ?? character.identity ?? ''}</span></li>
                  ))}
                </ul>
              </div>
            ) : null}
            <div className="row">
              <Button variant="ghost" onClick={() => setStep(2)}>上一步</Button>
              {archive !== null || archiveCanceled ? (
                <Button variant="ghost" onClick={() => { archiveStarted.current = true; void extractArchive(); }}>重新抽取</Button>
              ) : null}
              {archiveInFlight ? (
                <Button variant="ghost" onClick={() => void cancelArchive()} data-testid="archive-cancel">取消抽取</Button>
              ) : null}
              {/* 抽取是分钟级到小时级的后台活，正在跑也必须能直接去下一步，不能把人锁在这一步 */}
              {archive === null ? (
                <Button onClick={() => { setArchiveSkipped(true); setStep(4); }} data-testid="archive-skip">
                  跳过抽取档案，去下一步
                </Button>
              ) : null}
            </div>
          </div>
        </Panel>
      ) : null}

      {step === 4 ? (
        <Panel title="4. 需求澄清" actions={<Button variant="primary" onClick={goStep4}>下一步</Button>}>
          <div className="stack">
            <div className="field">
              <label htmlFor="wizard-message">描述你想写的故事</label>
              <textarea
                id="wizard-message"
                rows={4}
                value={message}
                onChange={(event) => setMessage(event.target.value)}
                placeholder="例如：一个档案员发现自己的记忆被人存档并篡改…"
              />
            </div>
            <div className="row">
              <Button onClick={() => void sendClarify()} disabled={clarifyBusy}>{clarifyBusy ? '发送中…' : '发送澄清'}</Button>
              <Button variant="ghost" onClick={() => setStep(3)}>上一步</Button>
              <Button variant="ghost" onClick={() => { setClarifySkipped(true); setStep(5); }} data-testid="skip-clarify">
                跳过澄清，直接生成大纲
              </Button>
            </div>
            {clarifyError !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{clarifyError}</p> : null}
            {questions.length > 0 ? (
              <div>
                <h3>智能体还缺少这些信息</h3>
                <ol>{questions.map((question) => <li key={question}>{question}</li>)}</ol>
              </div>
            ) : null}
            {proposal !== null ? (
              <div>
                <h3>创作方案</h3>
                <ul className="list-plain">
                  {Object.entries(proposal).map(([key, value]) => (
                    <li key={key}><span>{key}</span><span>{String(value)}</span></li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        </Panel>
      ) : null}

      {step === 5 ? (
        <Panel
          title="5. 生成大纲"
          actions={(
            <div className="row">
              <Button variant="ghost" onClick={() => { window.location.hash = `#/works/${workId}/outline`; }}>
                去大纲页手动改
              </Button>
              <Button variant="primary" onClick={finish}>完成</Button>
            </div>
          )}
        >
          <div className="stack" data-testid="wizard-outline-step">
            <p className="muted">
              {`用第 2 步挂好的参考书 + 第 4 步的需求生成 ${String(outlines.length === 0 ? 'L0 总纲' : '下一级大纲')}` +
                '；候选采用后才写进大纲草稿，采用完可以直接在这里说哪里要改。'}
            </p>
            {workId === '' ? (
              <p className="muted">先完成第 1 步创建作品，才能生成大纲。</p>
            ) : (
              <OutlineCandidatesPanel
                workId={workId}
                outlines={outlines}
                initialPrompt={message.trim()}
                onAdopted={() => {
                  setOutlineAdopted(true);
                  void refreshOutlines();
                }}
              />
            )}
            {outlines.length > 0 ? (
              <OutlineRefinePanel
                workId={workId}
                outlines={outlines}
                onAdopted={() => void refreshOutlines()}
              />
            ) : null}
            <div className="row">
              <Button variant="ghost" onClick={() => setStep(4)}>上一步</Button>
            </div>
          </div>
        </Panel>
      ) : null}
    </div>
  );
}
