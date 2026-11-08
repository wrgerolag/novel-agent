/**
 * 5 步新建向导（S1-UI-02 + 作家视角批次 6）：
 * 1 基本信息 → 2 参考书（素材池挂载 / 上传新文件）→ 3 档案（可选增强）→ 4 需求澄清 → 5 生成大纲。
 * 第 3 步是**可选增强**：不抽档案也能直接写正文与出大纲（参考书片段与 L3 文风样本直接从原文取）。
 *
 * 第 2 步必须同时看到「素材池」和「本作品参考书」：库里的书是全库共享的，
 * 只列本作品挂载的那几本，老用户的存量参考书就会显示成「无参考书」。
 * 续写模式在第 1 步就选源书并定书名（沿用原名 / 原名 + 续写 / 自己起），建完作品顺手把
 * 那本挂上——书名要跟着源书走，而源书在第 1 步之前还不属于任何作品，只能在这里问。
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
  type PoolRefItem,
  type RefItem,
  type RefProfileStatusView,
  type RefRecommendationView,
  type RefRecommendTier,
} from '../api/client';
import { Button, Panel, Skeleton , Badge } from '../components';
import { useToast } from '../context';
import {
  ARCHIVE_WATCH_MS,
  archiveProgressText,
  isTaskCancelledStatus,
  watchArchiveTask,
} from '../lib/archive-progress';
import {
  SEQUEL_TITLE_MODES,
  resolveSequelTitle,
  sequelTitleLabel,
  sequelTitleNeedsSource,
  type SequelTitleMode,
} from '../lib/sequel-title';
import {
  clearWizardDraft,
  loadWizardDraft,
  saveWizardDraft,
  takeSequelSeed,
  takeWizardMode,
} from '../lib/wizard-draft';
import { OutlineCandidatesPanel } from '../features/OutlineCandidatesPanel';
import { OutlineRefinePanel } from '../features/OutlineRefinePanel';
import { FusionPlansPanel } from '../features/FusionPlansPanel';
import { SequelPanel } from '../features/SequelPanel';

const STEPS = ['基本信息', '参考书', '档案（可选）', '需求澄清', '生成大纲'] as const;

type WizardMode = 'new' | 'sequel' | 'imitation';

const MODE_LABELS: Readonly<Record<WizardMode, readonly [string, string]>> = {
  new: ['从零创作', '按你的想法建世界、定大纲、开写'],
  sequel: ['续写一本现成的书', '把它的正文落地成本作品章节，接着往下写'],
  imitation: ['仿写（多本融合）', '先定「向哪本仿哪一维」的方案，再从零写新书'],
};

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

/** 推荐档位文案：按排名的相对档，不给「相关度 57.8%」这类伪精确数字。 */
const TIER_LABELS: Readonly<Record<RefRecommendTier, readonly [string, 'green' | 'accent' | 'neutral']>> = {
  primary: ['优先看', 'green'],
  related: ['相关', 'accent'],
  reference: ['可参考', 'neutral'],
};

function recommendReasonHint(reason: string | null): string {
  if (reason === 'work_full') return '本作品的参考书已挂满（10 本）：先摘除一本，再来看推荐。';
  if (reason === 'no_embedding') {
    return '没有可用的嵌入模型，无法推荐：到「设置 → 模型」配置后重试，或直接在下面搜索挂载。';
  }
  if (reason === 'embedding_failed') {
    return '推荐查询没有成功（嵌入服务未响应）：可以重试，或直接在下面搜索挂载。';
  }
  return '';
}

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
  // 题材与篇幅不预填：续写作品的题材得从源书事实来，随手给个「悬疑 / 80 万字」
  // 等于把假事实写进作品库（源书的字数往往就在同一屏上）。
  const [genre, setGenre] = useState('');
  const [targetLength, setTargetLength] = useState('');
  const [templateId, setTemplateId] = useState('');
  const [templateSkipped, setTemplateSkipped] = useState(false);

  const [refs, setRefs] = useState<readonly RefItem[]>([]);
  const [refBusy, setRefBusy] = useState(false);
  const [refError, setRefError] = useState('');
  const [refNotice, setRefNotice] = useState('');
  const [refSkipped, setRefSkipped] = useState(false);
  /**
   * 创作模式：`new` 从零、`sequel` 续写（前文落地成作品正文）、`imitation` 仿写（先定融合方案）。
   * 只影响第 2 步多挂哪块面板与文案，第 5 步的大纲链路三者共用
   * （续写约束块与融合方案块都由服务端在候选生成时注入，界面不需要再造一条链）。
   */
  const [mode, setMode] = useState<WizardMode>('new');
  /**
   * 续写第 1 步就选定的源书（全库素材池里已解析完成的一本）。
   *
   * 为什么把它提到第 1 步：书名要跟源书走（沿用原名 / 原名 + 续写），而源书只有在这一刻
   * 还没被任何作品上下文绑住——建作品之后才挂载就得让作者再跑一趟第 2 步，
   * 而且「挂载」和「选续写来源」本质上是同一个动作被拆成两处点。
   */
  const [sourceRefId, setSourceRefId] = useState('');
  const [sourceTitle, setSourceTitle] = useState('');
  const [sequelTitleMode, setSequelTitleMode] = useState<SequelTitleMode>('origin');
  /** 建完的作品在库里到底叫什么：续写模式下它不等于作者敲进框里的那个串。 */
  const [createdTitle, setCreatedTitle] = useState('');
  /** 第 1 步选定的源书，传给第 2 步的续写面板预选（只给事实，不挂载）。 */
  const [sourcePrefill, setSourcePrefill] = useState<{
    refId: string;
    title: string;
    chapterCount: number;
    wordCount: number;
  } | null>(null);
  const [seqPool, setSeqPool] = useState<readonly PoolRefItem[]>([]);
  const [seqQuery, setSeqQuery] = useState('');
  const [seqBusy, setSeqBusy] = useState(false);
  const [seqError, setSeqError] = useState('');
  const [seqLoaded, setSeqLoaded] = useState(false);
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
  /** 本次建档口径：抽样（默认，分钟级）还是逐章精抽（小时级、证据齐全）。 */
  const [archiveVariant, setArchiveVariant] = useState<'quick' | 'full'>('quick');
  /** 抽样每次最多 3 本，剩下的本数（0 = 全建完了）。 */
  const [archiveSkippedBooks, setArchiveSkippedBooks] = useState(0);
  const [ackChecked, setAckChecked] = useState(false);
  const [archiveSkipped, setArchiveSkipped] = useState(false);

  const [message, setMessage] = useState('');
  const [clarifyBusy, setClarifyBusy] = useState(false);
  const [clarifyError, setClarifyError] = useState('');
  const [questions, setQuestions] = useState<readonly string[]>([]);
  const [proposal, setProposal] = useState<Record<string, unknown> | null>(null);
  const [clarifySkipped, setClarifySkipped] = useState(false);

  // ── 第 1 步想法 → 第 2 步推荐（书籍画像推荐层） ─────────────────────────
  /** 「根据这段想法自动推荐参考书」开关：默认开；关掉就完全走手动挑书路径。 */
  const [recommendEnabled, setRecommendEnabled] = useState(true);
  const [recommend, setRecommend] = useState<RefRecommendationView | null>(null);
  const [recommendBusy, setRecommendBusy] = useState(false);
  const [recommendError, setRecommendError] = useState('');
  /** 「不用推荐，我自己挑」：本次会话隐藏面板，原有路径完全不变。 */
  const [recommendHidden, setRecommendHidden] = useState(false);
  const [recommendPicked, setRecommendPicked] = useState<ReadonlySet<string>>(new Set());
  const [recommendQuery, setRecommendQuery] = useState('');
  /** 画像后台补齐的进度（轮询 profile-status；不触发嵌入）。 */
  const [profileStatus, setProfileStatus] = useState<RefProfileStatusView | null>(null);
  /** 上次推荐用的想法：想法被修改才重新请求；画像补齐后自动刷新也用它。 */
  const lastRecommendQueryRef = useRef('');
  const profileStatusRef = useRef<RefProfileStatusView | null>(null);

  const [outlines, setOutlines] = useState<readonly OutlineView[]>([]);
  const [outlineAdopted, setOutlineAdopted] = useState(false);

  const template = useMemo(
    (): GenreTemplate | null => GENRE_TEMPLATES.find((item) => item.id === templateId) ?? null,
    [templateId],
  );

  /**
   * 打开向导时接回两种「上一次的意图」：
   * - 作品库/素材池点「续写这本」留下的种子（读一次就删）；
   * - 本标签页刷新前的半成品草稿（有作品 id 就直接回到第 2 步）。
   * 不接回来的后果是重走一遍并建出第二本同名书——这正是本轮要修的。
   */
  useEffect(() => {
    const seed = takeSequelSeed();
    const intent = takeWizardMode();
    const draft = loadWizardDraft();
    // 「续写一本」只带意图；「续写这本」带具体某本书，后者覆盖前者。
    if (intent !== null) setMode(intent);
    if (seed !== null) {
      setMode('sequel');
      setSourceRefId(seed.refId);
      setSourceTitle(seed.title);
      setSourcePrefill(seed);
      setTitle((current) => (current === '' ? seed.title : current));
    }
    if (draft !== null) {
      setWorkId(draft.workId);
      setMode(draft.mode);
      setSequelTitleMode(draft.sequelTitleMode);
      setTitle(draft.title);
      setGenre(draft.genre);
      setTargetLength(draft.targetLength);
      if (draft.message !== '') setMessage(draft.message);
      setRecommendEnabled(draft.recommendEnabled);
      if (draft.source !== null) {
        setSourceRefId(draft.source.refId);
        setSourceTitle(draft.source.title);
        setSourcePrefill(draft.source);
      }
      setStep(2);
    }
  }, []);

  // 每改一项就记一次草稿：刷新后能原地接着走，作品 id 与源书都不丢。
  useEffect(() => {
    if (workId === '') return;
    saveWizardDraft({
      workId,
      mode,
      source: sourcePrefill,
      sequelTitleMode,
      title,
      genre,
      targetLength,
      message,
      recommendEnabled,
    });
  }, [workId, mode, sourcePrefill, sequelTitleMode, title, genre, targetLength, message, recommendEnabled]);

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

  /**
   * 第 1 步选源书的检索：只列**已解析完成**的书。
   *
   * 未解析完的本落地不出章（`ref_chapters` 还是空的），向量也没建好；
   * 让它们出现在候选里，作者点了才报错，不如一开始就不给选。
   */
  const searchSequelSource = useCallback(async (): Promise<void> => {
    setSeqBusy(true);
    setSeqError('');
    try {
      const result = await api.listRefPool({ q: seqQuery.trim(), limit: POOL_PAGE_SIZE });
      setSeqPool(result.items.filter((item) => item.status === 'ready'));
      setSeqLoaded(true);
    } catch (catchError) {
      setSeqError(messageOf(catchError, '素材池加载失败'));
      setSeqLoaded(true);
    } finally {
      setSeqBusy(false);
    }
  }, [seqQuery]);

  // 一进续写模式就把池子里现成的书摆出来：否则作者要先自己想出「原来还得点一次搜索」。
  useEffect(() => {
    if (mode !== 'sequel' || step !== 1 || seqLoaded || seqBusy) return;
    void searchSequelSource();
  }, [mode, step, seqLoaded, seqBusy, searchSequelSource]);

  const pickSequelSource = (item: PoolRefItem): void => {
    setSourceRefId(item.id);
    setSourceTitle(item.title);
    setSourcePrefill({
      refId: item.id,
      title: item.title,
      chapterCount: item.chapterCount,
      wordCount: item.wordCount,
    });
    // 已经自己起名的作者不因「换一本源书」被改掉标题；想跟书名走就点上面两种定法。
    if (title.trim() === '') setTitle(item.title);
  };

  const goStep1 = async (): Promise<void> => {
    setError('');
    // 续写的书名跟着源书走；其余模式照旧用作者填的标题。
    const resolvedTitle =
      mode === 'sequel'
        ? resolveSequelTitle({ mode: sequelTitleMode, sourceTitle, custom: title.trim() })
        : title.trim();
    if (resolvedTitle === '') {
      setError(
        mode === 'sequel' && sequelTitleNeedsSource(sequelTitleMode)
          ? '还没选要续写的那本书：到下面挑一本已解析完成的，或改成「自己起」'
          : '请填写作品标题',
      );
      return;
    }
    const parsedLength = targetLength.trim() === '' ? undefined : Number(targetLength);
    if (parsedLength !== undefined && (!Number.isInteger(parsedLength) || parsedLength <= 0)) {
      setError('目标篇幅必须是正整数');
      return;
    }
    // 幂等守卫（B0-3）：作品已建过就不再 createWork，否则「上一步→下一步」会重复建书。
    if (workId !== '') {
      setStep(2);
      return;
    }
    setBusy(true);
    try {
      const created = await api.createWork({
        title: resolvedTitle,
        // 题材留空就不发：空串会被存成「有题材但为空」，比没有更误导
        ...(genre.trim() === '' ? {} : { genre: genre.trim() }),
        ...(parsedLength === undefined ? {} : { targetLength: parsedLength }),
      });
      setWorkId(created.work.id);
      setCreatedTitle(resolvedTitle);
      // 模板决定的 L5 版本要落到作品设置里，生成时才会按强度取对应负面清单档。
      if (template !== null) {
        await api.updateWorkSettings(created.work.id, { imitationStrength: template.imitationStrength });
      }
      // 源书**不挂载**：PRD FR-12 规则 7 要求续写的源书只当正文来源，不当参考书，
      // 否则同一本书既逐章进 `previous_chapter`，又进 `reference`/`sample` 检索段，还占掉 10 本名额之一。
      // 选中的那本已在 `sourcePrefill` 里，第 2 步的面板拿它预选，落地时按 refId 从库里取。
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

  // ── 推荐请求与画像进度 ──────────────────────────────────────────────────
  /** 手动/自动共用的推荐请求：`lastRecommendQueryRef` 记住本次想法，想法不变就不重复请求。 */
  const requestRecommend = useCallback(
    async (queryText: string): Promise<void> => {
      const trimmed = queryText.trim();
      if (workId === '' || trimmed === '') return;
      setRecommendBusy(true);
      setRecommendError('');
      try {
        const result = await api.recommendRefs(workId, {
          query: trimmed,
          ...(genre.trim() === '' ? {} : { genre: genre.trim() }),
        });
        setRecommend(result);
        setRecommendPicked(new Set());
        lastRecommendQueryRef.current = trimmed;
      } catch (catchError) {
        setRecommendError(messageOf(catchError, '推荐请求失败'));
      } finally {
        setRecommendBusy(false);
      }
    },
    [workId, genre],
  );

  // 勾选了想法且未隐藏面板时，进入第 2 步自动请求一次；想法被修改后才重新请求。
  const recommendKey = recommendEnabled && !recommendHidden ? message.trim() : '';
  useEffect(() => {
    if (step !== 2 || workId === '' || recommendKey === '') return;
    if (lastRecommendQueryRef.current === recommendKey) return;
    void requestRecommend(recommendKey);
  }, [step, workId, recommendKey, requestRecommend]);

  // 画像在后台补齐时这一页自己盯进度；补齐完成后自动刷一次推荐（用上次的想法）。
  const recommendInProgress =
    !recommendHidden && recommend !== null && (recommend.profileable > 0 || recommend.profiling > 0);
  useEffect(() => {
    if (step !== 2 || workId === '' || !recommendInProgress) return undefined;
    const timer = setInterval(() => {
      void api
        .getRefProfileStatus()
        .then((status) => {
          const prev = profileStatusRef.current;
          profileStatusRef.current = status;
          setProfileStatus(status);
          if (
            prev !== null &&
            prev.missingRefs + prev.parsingRefs > 0 &&
            status.missingRefs + status.parsingRefs === 0 &&
            lastRecommendQueryRef.current !== ''
          ) {
            void requestRecommend(lastRecommendQueryRef.current);
          }
        })
        .catch(() => undefined);
    }, 2500);
    return () => clearInterval(timer);
  }, [step, workId, recommendInProgress, requestRecommend]);

  /** 推荐里的勾选项批量挂载：逐本走现有 attachRef，挂完刷新两处清单并重算推荐。 */
  const joinPickedRefs = async (): Promise<void> => {
    const ids = [...recommendPicked];
    if (ids.length === 0 || workId === '') return;
    setRecommendBusy(true);
    setRecommendError('');
    let joined = 0;
    let failed = 0;
    try {
      for (const refId of ids) {
        try {
          await api.attachRef(workId, refId);
          joined += 1;
        } catch {
          failed += 1;
        }
      }
      await refreshRefs();
      await refreshPool(poolQuery);
      if (failed === 0) {
        notify('已加入所选', `${String(joined)} 本参考书已挂到本作品`);
      } else {
        setRecommendError(`${String(joined)} 本已挂载，${String(failed)} 本失败（可能名额已满或重复）`);
      }
      setRecommendPicked(new Set());
      // 挂完重算：刚挂的书从推荐里消失，剩余名额也变了
      if (lastRecommendQueryRef.current !== '') void requestRecommend(lastRecommendQueryRef.current);
    } finally {
      setRecommendBusy(false);
    }
  };

  /** 推荐清单的勾选切换（Set 重建触发渲染）。 */
  const toggleRecommendPick = (refId: string): void => {
    setRecommendPicked((current) => {
      const next = new Set(current);
      if (next.has(refId)) next.delete(refId);
      else next.add(refId);
      return next;
    });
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
    // 续写不需要把源书挂成参考书：第 1 步挑中的那本就是正文来源，
    // 落地在下面这个面板里做。这里再拿「必须挂一本参考书」拦人就是自相矛盾。
    if (mode === 'sequel' && sourceRefId !== '') {
      setStep(3);
      return;
    }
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

  const extractArchive = useCallback(async (variant: 'quick' | 'full' = mode === 'sequel' ? 'full' : 'quick'): Promise<void> => {
    if (workId === '') return;
    setArchiveVariant(variant);
    setArchiveBusy(true);
    setArchiveError('');
    setArchiveErrorCode('');
    setArchive(null);
    setArchivePending(false);
    setArchiveCanceled(false);
    setArchiveProgress('排队中…');
    try {
      // 续写作品抽的是「自有正文」：梗概与文风基准要取自本作品落地的那几十章，
      // 抽参考书那侧等于继续用别人整本书的均值当基准（设计 §6.4 判为致命的那个坑）。
      // 参考书默认走**抽样快速建档**：只读画像原料（书名+章名+节选），一本一次调用，
      // 分钟级就能拿到草案；要逐章证据再点「逐章精抽」。
      const started = await api.startArchive(
        workId,
        mode === 'sequel' ? 'own' : 'reference',
        undefined,
        variant,
      );
      archiveTaskId.current = started.taskId;
      setArchiveSkippedBooks(started.skippedBooks ?? 0);
      await watchArchive(started.taskId);
    } catch (catchError) {
      setArchiveError(messageOf(catchError, '档案抽取失败'));
      setArchiveErrorCode(catchError instanceof ApiError ? catchError.code : '');
    } finally {
      setArchiveBusy(false);
    }
  }, [workId, watchArchive, mode]);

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
        if (isTaskCancelledStatus(task.status)) {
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
    // 续写的需求不用从零想：源书就是前情。空着进第 4 步时给一句可改的起点。
    if (mode === 'sequel' && message.trim() === '') {
      setMessage(`接着《${createdTitle === '' ? '原书' : createdTitle}》往下写，保持既有的人物关系与未回收的线索。`);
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
    // 续写的「需求」可以空着走：前情与约束由服务端注入，这里只是补充口径。
    if (message.trim() === '' && mode !== 'sequel') {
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
    // 通知里的书名必须是库里真实那一个：续写模式的《X · 续写》不是作者敲进标题框的串。
    const shownTitle = createdTitle !== '' ? createdTitle : title.trim();
    if (!outlineAdopted && outlines.length === 0) {
      notify(
        '作品已创建',
        `《${shownTitle}》已建好；还没采用大纲，正在带你去「大纲」页生成`,
      );
    } else {
      notify('作品已创建', `《${shownTitle}》初始化完成；确认 L2 后即可进工作台`);
    }
    // 建完作品的下一步几乎总是大纲（确认 L2 → 进台），落回作品库要多走一跳。
    clearWizardDraft();
    window.location.hash = `#/works/${workId}/outline`;
  };

  return (
    <div className="page" data-testid="page-new-work-wizard">
      <header className="page-header">
        <div>
          <div className="kicker">NEW WORK</div>
          <h1>新建作品</h1>
          <p>五步完成：基本信息 → 参考书（素材池可复用）→ 档案（可选）→ 需求澄清 → 生成大纲。</p>
        </div>
        <Button variant="ghost" onClick={() => { clearWizardDraft(); window.location.hash = '#/works'; }}>退出向导</Button>
      </header>

      <Panel title="进度">
        <ol className="list-plain" aria-label="新建作品步骤">
          {STEPS.map((label, index) => (
            <li key={label} aria-current={step === index + 1 ? 'step' : undefined}>
              <span>{index + 1}. {label}</span>
              <Badge tone={step > index + 1 ? 'green' : 'accent'}>
                {step > index + 1 ? '已完成' : step === index + 1 ? '进行中' : '待开始'}
              </Badge>
            </li>
          ))}
        </ol>
      </Panel>

      {error !== '' ? <p role="alert" style={{ color: 'var(--accent-ink)' }}>{error}</p> : null}

      {step === 1 ? (
        <Panel title="1. 基本信息" actions={<Button variant="primary" onClick={() => void goStep1()} disabled={busy} loading={busy}>{busy ? '创建中…' : '下一步'}</Button>}>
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
          <div className="field">
            <label htmlFor="wizard-mode">这本作品从哪儿来</label>
            <div className="row" role="radiogroup" aria-label="创作模式" id="wizard-mode" data-testid="wizard-mode">
              {(['new', 'sequel', 'imitation'] as const).map((item) => (
                <label key={item} className="chip" data-testid={`wizard-mode-${item}`}>
                  <input
                    type="radio"
                    name="wizard-mode"
                    value={item}
                    checked={mode === item}
                    onChange={() => setMode(item)}
                  />
                  <span>{MODE_LABELS[item][0]}</span>
                  <span className="muted">{MODE_LABELS[item][1]}</span>
                </label>
              ))}
            </div>
            {mode === 'sequel' ? (
              <p className="muted" data-testid="mode-hint">
                续写要求前文成为**本作品自己的章节**（生成器读的前情/摘要/召回只看作品正文）。
                上面选的那本在**第 2 步**落地成正文并标出「从第几章接着写」，之后的大纲与写作流程与新建作品完全相同。
                书名默认沿用原名，不用另起；这本源书只当正文来源，**不占参考书名额、也不会被再当范本注入一遍**。
              </p>
            ) : null}
            {mode === 'imitation' ? (
              <p className="muted" data-testid="mode-hint">
                仿写先出三份融合方案（文风锚定 / 结构复刻 / 设定移植），采用一份后再走正常大纲流程。
                方案决定「向哪本仿哪一维」，设置页的仿写强度决定「仿多深」，两者互不覆盖。
              </p>
            ) : null}
          </div>
          <div className="form-grid">
            {mode === 'sequel' ? (
              <div className="field" data-testid="sequel-source-step1">
                <label htmlFor="sequel-source-search">要续写哪本书（素材池里已解析完成的）</label>
                <div className="row">
                  <input
                    id="sequel-source-search"
                    value={seqQuery}
                    placeholder="书名关键词，留空列最近的"
                    onChange={(event) => setSeqQuery(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') void searchSequelSource();
                    }}
                  />
                  <Button size="sm" onClick={() => void searchSequelSource()} loading={seqBusy}>
                    搜索
                  </Button>
                </div>
                {seqBusy ? <Skeleton lines={3} height={22} label="正在加载素材池" /> : null}
                {seqError !== '' ? <p role="alert" data-testid="sequel-source-error">{seqError}</p> : null}
                {!seqBusy && seqLoaded && seqPool.length === 0 && seqError === '' ? (
                  <p className="muted" data-testid="sequel-source-empty">
                    素材池里没有匹配又已解析完成的书：要续写还没入库的那本，这里先放着，到第 2 步上传，书名改「自己起」。
                  </p>
                ) : null}
                {seqPool.length > 0 ? (
                  <ul className="list-plain" data-testid="sequel-source-list">
                    {seqPool.map((item) => (
                      <li key={item.id} data-testid={`sequel-source-${item.id}`}>
                        <label className="chip">
                          <input
                            type="radio"
                            name="sequel-source"
                            checked={sourceRefId === item.id}
                            onChange={() => pickSequelSource(item)}
                          />
                          <span>{`${item.title}（${String(item.chapterCount)} 章 / ${String(item.wordCount)} 字）`}</span>
                        </label>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            ) : null}
            {mode === 'sequel' ? (
              <div className="field">
                <label htmlFor="wizard-title">书名</label>
                <div className="row" role="radiogroup" aria-label="续写书名怎么定" data-testid="sequel-title-mode">
                  {SEQUEL_TITLE_MODES.map((item) => (
                    <label key={item} className="chip" data-testid={`sequel-title-${item}`}>
                      <input
                        type="radio"
                        name="sequel-title-mode"
                        checked={sequelTitleMode === item}
                        onChange={() => setSequelTitleMode(item)}
                      />
                      <span>{sequelTitleLabel(item)}</span>
                    </label>
                  ))}
                </div>
                {sequelTitleMode === 'custom' ? (
                  <input
                    id="wizard-title"
                    data-testid="sequel-title-input"
                    value={title}
                    onChange={(event) => setTitle(event.target.value)}
                    placeholder="例如：记忆档案馆 · 第二部"
                  />
                ) : (
                  <p className="muted" data-testid="sequel-title-preview">
                    {sourceTitle.trim() === ''
                      ? '还没选源书：上面挑一本已解析完成的，或改「自己起」'
                      : `书名将为《${resolveSequelTitle({ mode: sequelTitleMode, sourceTitle })}》`}
                  </p>
                )}
              </div>
            ) : (
              <div className="field">
                <label htmlFor="wizard-title">作品标题</label>
                <input id="wizard-title" value={title} onChange={(event) => setTitle(event.target.value)} placeholder="例如：记忆档案馆" />
              </div>
            )}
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
          <div className="field">
            <label htmlFor="wizard-idea">创作想法（可选：写一句你想写什么）</label>
            <textarea
              id="wizard-idea"
              rows={3}
              value={message}
              onChange={(event) => setMessage(event.target.value)}
              placeholder="例如：末世里普通人靠囤货和交易活下去的爽文，节奏快。"
              data-testid="wizard-idea"
            />
            <label htmlFor="wizard-recommend-enabled" className="muted">
              <input
                id="wizard-recommend-enabled"
                type="checkbox"
                checked={recommendEnabled}
                onChange={(event) => setRecommendEnabled(event.target.checked)}
                data-testid="wizard-recommend-enabled"
              />{' '}
              根据这段想法，在第 2 步自动推荐参考书（也可自己挑）
            </label>
            <p className="muted">这段想法会预填第 4 步的「描述你想写的故事」，到时仍可修改。</p>
          </div>
        </Panel>
      ) : null}

      {step === 2 ? (
        <>
        {recommendEnabled && !recommendHidden ? (
          <Panel title="猜你可能想用这些参考书">
            <div className="stack" data-testid="ref-recommend-panel">
              <p className="muted">
                {message.trim() === ''
                  ? '按你写的想法，从素材池里挑几本题材相近的书。'
                  : '按你在第 1 步写的想法，从素材池里挑几本题材相近的书。'}
                {' '}勾选后「加入所选」，也可以完全不用推荐——下面原有路径都不变。
              </p>
              {recommendError !== '' ? (
                <p role="alert" style={{ color: 'var(--accent-ink)' }} data-testid="ref-recommend-error">{recommendError}</p>
              ) : null}
              {recommendBusy ? <Skeleton lines={3} height={22} label="正在找相关参考书" /> : null}

              {!recommendBusy && recommend === null && message.trim() === '' ? (
                <div className="field">
                  <label htmlFor="wizard-recommend-q">想写什么？写一句，我帮你从素材池里找</label>
                  <div className="row">
                    <input
                      id="wizard-recommend-q"
                      value={recommendQuery}
                      onChange={(event) => setRecommendQuery(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' && recommendQuery.trim() !== '') void requestRecommend(recommendQuery);
                      }}
                      placeholder="例如：末世 囤货 种田"
                    />
                    <Button
                      size="sm"
                      onClick={() => void requestRecommend(recommendQuery)}
                      disabled={recommendQuery.trim() === '' || recommendBusy}
                    >
                      找相关参考书
                    </Button>
                  </div>
                </div>
              ) : null}

              {recommend !== null && !recommendBusy ? (
                <>
                  {(() => {
                    const hint = recommendReasonHint(recommend.reason);
                    return hint === '' ? null : <p role="status" data-testid="ref-recommend-hint">{hint}</p>;
                  })()}
                  {(() => {
                    const counts =
                      profileStatus !== null
                        ? { profiled: profileStatus.profiledRefs, missing: profileStatus.missingRefs, parsing: profileStatus.parsingRefs }
                        : { profiled: recommend.profiled, missing: recommend.profileable, parsing: recommend.profiling };
                    if (counts.missing + counts.parsing === 0) return null;
                    return (
                      <p role="status" data-testid="ref-recommend-progress">
                        {`画像建立中：已建 ${String(counts.profiled)} 本，待补 ${String(counts.missing)} 本，解析中 ${String(counts.parsing)} 本。已建好的书已列在下面，补齐后自动刷新。`}
                      </p>
                    );
                  })()}
                  {recommend.items.length === 0 && recommend.reason === null ? (
                    <p className="muted" data-testid="ref-recommend-empty">
                      {recommend.profiled === 0 && recommend.profileable === 0 && recommend.profiling === 0
                        ? '素材池里还没有解析完成的书：先在下面上传或解析一本，再来推荐。'
                        : '这次没找到合适的书：换几个关键词，或直接在下面搜索挂载。'}
                    </p>
                  ) : null}
                  {recommend.items.length > 0 ? (
                    <>
                      <ul className="list-plain" data-testid="ref-recommend-list">
                        {recommend.items.map((item) => (
                          <li key={item.id} data-testid={`ref-recommend-${item.id}`}>
                            <label className="chip">
                              <input
                                type="checkbox"
                                checked={recommendPicked.has(item.id)}
                                onChange={() => toggleRecommendPick(item.id)}
                              />
                              <span>
                                {item.title}
                                <span className="book-meta">
                                  {` · ${item.format.toUpperCase()} · ${String(item.chapterCount)} 章 · ${String(item.wordCount)} 字 · 已被 ${String(item.workCount)} 部作品挂载`}
                                </span>
                              </span>
                              <Badge tone={TIER_LABELS[item.tier][1]}>{TIER_LABELS[item.tier][0]}</Badge>
                            </label>
                          </li>
                        ))}
                      </ul>
                      <div className="row">
                        <Button
                          variant="primary"
                          onClick={() => void joinPickedRefs()}
                          disabled={recommendPicked.size === 0 || recommendBusy}
                          data-testid="ref-recommend-join"
                        >
                          {`加入所选（${String(recommendPicked.size)}）`}
                        </Button>
                        <span className="muted">
                          {`本作品最多挂 ${String(recommend.limit)} 本，还可挂 ${String(recommend.remainingSlots)} 本；档位只表示「先看哪几本」，不是精确相关度。`}
                        </span>
                      </div>
                    </>
                  ) : null}
                </>
              ) : null}

              <div className="row">
                <Button variant="ghost" onClick={() => setRecommendHidden(true)} data-testid="ref-recommend-dismiss">
                  不用推荐，我自己挑
                </Button>
              </div>
            </div>
          </Panel>
        ) : null}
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
                      <Badge tone={ref.status === 'ready' ? 'green' : ref.status === 'failed' ? 'amber' : 'accent'}>
                        {ref.status === 'ready' ? '解析完成' : ref.status === 'failed' ? '解析失败' : ref.status === 'parsing' ? '解析中' : '排队中'}
                      </Badge>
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
                          <Badge tone="green">已在本作品</Badge>
                        ) : (
                          <Badge tone={usable ? 'accent' : 'amber'}>{usable ? '可直接挂载' : '还没解析完，暂不可挂'}</Badge>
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
        {/*
          模式面板：续写要先「落地正文 + 分析前情」，仿写要先「定融合方案」。
          两者都不改变第 5 步的大纲链路——续写约束块与方案块由服务端在候选生成时注入，
          界面再造一条平行链路只会让两套口径漂移。
        */}
        {mode === 'sequel' ? (
          <SequelPanel
            workId={workId}
            refs={refs}
            preselected={sourcePrefill}
            onTitleChanged={setCreatedTitle}
            onChanged={() => void refreshRefs()}
          />
        ) : null}
        {mode === 'imitation' ? <FusionPlansPanel workId={workId} /> : null}
        </>
      ) : null}

      {step === 3 ? (
        <Panel
          title="3. 档案（可选增强）"
          actions={<Button variant="primary" onClick={goStep3} disabled={archiveInFlight}>下一步</Button>}
        >
          <div className="stack">
            {mode === 'sequel' ? (
              <p className="muted" data-testid="archive-own-hint">
                续写作品要抽的是**本作品自己的档案**（已经落地成章节的那几十章正文），不是源书那侧的参考书档案：
                逐章梗概与文风基准都取自你接着写的正文，源书只在检索里当参考。
              </p>
            ) : null}
            <p className="muted">
              这一步是可选增强，不是必经关卡：跳过也能写正文、也能出大纲。
              默认走**抽样快速建档**：只读参与参考书的书名、章节标题与几段节选，每本一次调用，
              几分钟就能拿到人物/世界观草案（没有逐章证据）；要更完整可以点「逐章精抽」，
              每章一次调用、本机约 1 分钟/章起。两种口径的档案会按版本叠加，待确认提案按名字合并。
              草案随时能在档案页补做或重抽。
            </p>
            {archiveInFlight ? (
              <div className="stack">
                <Skeleton lines={3} height={22} label="正在抽取档案" />
                <p role="status" data-testid="archive-progress">
                  {archiveVariant === 'quick'
                    ? `正在抽样建档 · ${archiveProgress}。每本书一次调用，跑完这一页会自动更新。`
                    : `正在逐章抽取档案 · ${archiveProgress}。跑完这一页会自动更新，不用守着。`}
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
                  <Badge tone="green">档案 v{archive.version}</Badge>
                  <Badge>{archive.sourceKind === 'own_manuscript' ? '自有稿件' : '参考书'}</Badge>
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
            {archiveSkippedBooks > 0 && !archiveInFlight ? (
              <p className="muted" data-testid="archive-more-books">
                {`还有 ${String(archiveSkippedBooks)} 本参与参考书没建（抽样每次最多 3 本）：`}
                再点一次「重新抽取」会接着建剩下的，或改走「逐章精抽」。
              </p>
            ) : null}
            <div className="row">
              <Button variant="ghost" onClick={() => setStep(2)}>上一步</Button>
              {mode !== 'sequel' && (archive !== null || archiveCanceled) ? (
                // 抽样够用的话这里是「再加深一层」；没抽过档案时也允许直接精抽
                <Button
                  variant="ghost"
                  data-testid="archive-full"
                  onClick={() => { archiveStarted.current = true; void extractArchive('full'); }}
                >
                  逐章精抽
                </Button>
              ) : null}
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
              <label htmlFor="wizard-message">{mode === 'sequel' ? '续写方向（前情由系统注入，可留空）' : '描述你想写的故事'}</label>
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
