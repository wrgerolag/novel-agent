/**
 * 全局类型契约（架构 §3.2：纯类型 + 常量，无运行时逻辑；不依赖任何包）。
 *
 * 骨架期只放最小公共契约；DTO / 错误码 / 事件名 / 状态枚举在后续 WBS 展开
 * （src/dto/*、src/errors.ts、src/events.ts、src/enums.ts、src/sse.ts）。
 */

/** 全系统统一主键别名（UUIDv7 的文本值，架构 §5.1）。 */
export type NovelId = string;

/** 统一错误形状（与 src/errors.ts 的 ErrorCode 枚举配套）。 */
export interface AppError {
  readonly code: string;
  readonly message: string;
}

/** 统一结果类型：失败走错误码，不抛异常。 */
export type Result<T, E = AppError> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

/** schema 版本哨兵（真实值由 storage 的迁移账本维护，架构 §5.1）。 */
export const SCHEMA_VERSION = 1;

/**
 * 重排候选数（送进 cross-encoder 的块数）。
 * 下限 = 组装器 top-12，再少就没有「把第 20 位捞上来」的空间；上限只防误填。
 * 服务端装配与设置页校验共用这一份，禁止各写一套。
 */
export const RERANK_CANDIDATE_LIMIT_DEFAULT = 50;
export const RERANK_CANDIDATE_LIMIT_MIN = 12;
/** 上限与 `hybridSearch` 的 perRouteLimit 上限（100）对齐，超过没有实际收益。 */
export const RERANK_CANDIDATE_LIMIT_MAX = 100;

/** 重排超时：CPU 实测约 1s/条（qwen3 嵌入 + 50 块约 49s），按 1.5s/条留余量；至少 20s、最多 120s。 */
export const RERANK_TIMEOUT_MIN_MS = 20_000;
export const RERANK_TIMEOUT_PER_CANDIDATE_MS = 1_500;
export const RERANK_TIMEOUT_MAX_MS = 120_000;

/**
 * 单次嵌入请求的超时（`model_configs.capabilities_json.timeout_ms`）。
 *
 * 本地 CPU 模型（Ollama qwen3-embedding:4b）一批 32 块、每块 500 字实测要 60–120s，
 * 沿用 60s 会让整本书卡在「解析完成但向量生成失败」；远端厂商通常 <5s。
 * 所以缺省按地址判本地/远端，装配侧与设置页共用这一份口径。
 */
export const EMBEDDING_TIMEOUT_REMOTE_MS = 60_000;
export const EMBEDDING_TIMEOUT_LOCAL_MS = 300_000;
/** 允许设置的范围（秒换算）：下限防手滑填 1s 把嵌入打成必然超时。 */
export const EMBEDDING_TIMEOUT_MIN_MS = 5_000;
export const EMBEDDING_TIMEOUT_MAX_MS = 1_800_000;

/** baseUrl 是否指向本机（本地 Ollama / 本地 TEI 都算）。 */
export function isLocalBaseUrl(baseUrl: string): boolean {
  const value = baseUrl.trim().toLowerCase();
  if (value === '') return false;
  try {
    const host = new URL(value).hostname;
    return host === 'localhost' || host === '127.0.0.1' || host === '0.0.0.0' || host === '[::1]' || host === '::1';
  } catch {
    return false;
  }
}

/** 嵌入超时缺省值：本地地址 5 分钟，远端 1 分钟。 */
export function defaultEmbeddingTimeoutMs(baseUrl: string): number {
  return isLocalBaseUrl(baseUrl) ? EMBEDDING_TIMEOUT_LOCAL_MS : EMBEDDING_TIMEOUT_REMOTE_MS;
}

/**
 * 上下文窗口缺省值（token）。与 `ai-engine/context/budget.ts` 的 `REFERENCE_BASE_WINDOW` 同值：
 * 那个是「预算比例的缩放基准」，这个是「模型没声明时的兜底窗口」，两者别混用。
 */
export const DEFAULT_CONTEXT_WINDOW = 128_000;
export const CONTEXT_WINDOW_MIN = 4_096;
export const CONTEXT_WINDOW_MAX = 2_000_000;

/**
 * 从 `model_configs.capabilities_json` 读模型真实窗口。
 * 本机模型的窗口由 llama.cpp 的 `-c` 决定（8GB 显存实测只能到 24–32K），
 * 而历史实现把 128K 写死在代码里——预算按 102K 组装，模型只有 24K，
 * 上游会直接报错或截断。非法/缺失一律回落到 128K，保持远端模型行为不变。
 */
export function resolveContextWindow(capabilities: unknown): number {
  const raw =
    typeof capabilities === 'object' && capabilities !== null
      ? (capabilities as Record<string, unknown>)['context_window']
      : undefined;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_CONTEXT_WINDOW;
  const value = Math.floor(raw);
  if (value < CONTEXT_WINDOW_MIN || value > CONTEXT_WINDOW_MAX) return DEFAULT_CONTEXT_WINDOW;
  return value;
}

/** 中文 token 估算系数（PRD 口径：1 token ≈ 1.7 字），与 ai-engine 的 DEFAULT_TOKEN_RATIO 一致。 */
export const CHARS_PER_TOKEN = 1.7;

/**
 * 一章正文需要多少输出 token（给 `output_reserve` 与请求 `max_tokens` 同一口径用）。
 * 只按字数比例缩放是不够的：预留随窗口等比缩小，而一章的固定字数目标不随窗口变——
 * 24K 窗口下 9% 预留只有 ~1.8K token，写 3000 字要 ~2118，正文必被截断。
 * 1.2 的余量留给模型「多写一点」与标点/分段的 token 波动。
 */
export function estimateOutputTokensForChars(chars: number): number {
  if (!Number.isFinite(chars) || chars <= 0) return 0;
  return Math.ceil((chars / CHARS_PER_TOKEN) * 1.2);
}

export const TOKEN_RATIO_MIN = 0.5;
export const TOKEN_RATIO_MAX = 5;

export const CHAT_TIMEOUT_DEFAULT_MS = 60_000;
export const CHAT_TIMEOUT_MIN_MS = 10_000;
/** 上限 1 小时：本机 27B 实测一章 27 分钟（预填充 4–8 分钟 + 解码 20 分钟），60 秒必被掐断。 */
export const CHAT_TIMEOUT_MAX_MS = 3_600_000;

/**
 * 从 capabilities 读对话调用超时（键 `timeout_ms`，与嵌入/重排同一个键）。
 * 嵌入与重排早就按这个键配（300s / 75s），只有 chat 一直吃网关默认 60s——
 * 本机主笔一章要二十多分钟，默认值下第一个字还没吐完就被判超时。
 */
export function resolveChatTimeoutMs(capabilities: unknown): number {
  const raw =
    typeof capabilities === 'object' && capabilities !== null
      ? (capabilities as Record<string, unknown>)['timeout_ms']
      : undefined;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return CHAT_TIMEOUT_DEFAULT_MS;
  if (raw < CHAT_TIMEOUT_MIN_MS || raw > CHAT_TIMEOUT_MAX_MS) return CHAT_TIMEOUT_DEFAULT_MS;
  return Math.floor(raw);
}

/**
 * 从 capabilities 读 token 估算系数 k（默认 1.7）。
 * 与 `context_window` 同一类问题：注释里写着"可来自 capabilities.token_ratio"，
 * 但历史上没有任何地方读它——于是所有模型的 token 估算都按 1.7 算，
 * 中英混排或不同分词器的模型会被系统性低估/高估。
 */
export function resolveTokenRatio(capabilities: unknown): number {
  const raw =
    typeof capabilities === 'object' && capabilities !== null
      ? (capabilities as Record<string, unknown>)['token_ratio']
      : undefined;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return CHARS_PER_TOKEN;
  return raw >= TOKEN_RATIO_MIN && raw <= TOKEN_RATIO_MAX ? raw : CHARS_PER_TOKEN;
}

/**
 * 采样参数（本机主笔必需，远端也一样能用）。
 * 本机模型没有厂商那层「服务端默认」，复读与思考全靠这几个旋钮：
 * - `topP`：核采样。实测 9B 长章容易在低 top_p 下塌成套话，需要能调。
 * - `repeatPenalty`：重复惩罚。单章 3000 token 以上时它决定章尾有没有复读段。
 * - `seed`：固定种子，A/B 复现的前提（否则两遍之间的差异无法归因）。
 * - `think`：思考开关。四个候选模型的 chat template 都含 think 标签，
 *   而网关只读 `delta.content`，思考一开正文就可能为空，所以必须能从请求侧关掉。
 */
export interface ChatSampling {
  readonly topP?: number;
  readonly repeatPenalty?: number;
  readonly seed?: number;
  readonly think?: 'on' | 'off';
}

export const TOP_P_MIN_EXCLUSIVE = 0;
export const TOP_P_MAX = 1;
/** 下限 0.8：低于它就等于鼓励重复，配了不如不配。 */
export const REPEAT_PENALTY_MIN = 0.8;
export const REPEAT_PENALTY_MAX = 2;
export const SEED_MAX = 2_147_483_647;

/**
 * 把路由里存的用户参数（`model_routes.params_json`）解析成采样参数。
 * 越界或类型不对的值**丢掉并回报键名**，不抛错：一个坏值不该让整章生成失败，
 * 但也不能悄悄发一个没意义的数上去。
 */
export function normalizeSampling(
  raw: Readonly<Record<string, unknown> | null | undefined>,
): { readonly sampling: ChatSampling; readonly dropped: readonly string[] } {
  const dropped: string[] = [];
  const pick = (srcKey: string, ok: (v: number) => boolean): number | undefined => {
    const value = raw?.[srcKey];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'number' || !Number.isFinite(value) || !ok(value)) {
      dropped.push(srcKey);
      return undefined;
    }
    return value;
  };
  const topP = pick('top_p', (v) => v > TOP_P_MIN_EXCLUSIVE && v <= TOP_P_MAX);
  const repeatPenalty = pick('repeat_penalty', (v) => v >= REPEAT_PENALTY_MIN && v <= REPEAT_PENALTY_MAX);
  const seed = pick('seed', (v) => Number.isInteger(v) && v >= 0 && v <= SEED_MAX);
  const rawThink = raw?.['think'];
  let think: 'on' | 'off' | undefined;
  if (rawThink === 'on' || rawThink === 'off') {
    think = rawThink;
  } else if (rawThink !== undefined && rawThink !== null) {
    dropped.push('think');
  }
  // 只收设过且合法的键：空对象即「不发任何采样字段」，网关保持原样
  const sampling: ChatSampling = {
    ...(topP === undefined ? {} : { topP }),
    ...(repeatPenalty === undefined ? {} : { repeatPenalty }),
    ...(seed === undefined ? {} : { seed }),
    ...(think === undefined ? {} : { think }),
  };
  return { sampling, dropped };
}

/**
 * 上下文 manifest 的段类型白名单（架构 §9.6 / UI-05「会发送哪些内容」同源）。
 * AI-05 组装器与设置页都从这里取，禁止各写一份。
 */
export const CONTEXT_SEGMENT_KINDS = [
  'bible',
  'outline',
  'constraint',
  'previous_chapter',
  'future_plan',
  'threads',
  'summary',
  'recall',
  'reference',
  'prompt',
  'sample',
  'material',
  'output_reserve',
] as const;

export type ContextSegmentKind = (typeof CONTEXT_SEGMENT_KINDS)[number];

/**
 * 题材模板（S3-UI-03 / FR-03·FR-05 增强）。
 *
 * 只做**预填**，不做强制：向导里可跳过模板。放在 shared-types 是因为 UI 只能依赖本包
 * （架构 §3.2 规则①），而 L5 负面清单的**条数**仍只在 prompt-kit 一处定义——
 * 这里只存仿写强度，版本由 `imitationStrength` 推出，避免两处口径。
 */
export type ImitationStrengthKind = 'light' | 'medium' | 'heavy';

export interface GenreTemplate {
  readonly id: string;
  readonly label: string;
  readonly genre: string;
  /** FR-03 澄清五问里可预填的四项：视角 / 篇幅 / 目标读者 / 雷区。 */
  readonly pov: string;
  readonly lengthTarget: number;
  readonly audience: string;
  readonly taboos: string;
  readonly imitationStrength: ImitationStrengthKind;
}

export const GENRE_TEMPLATES: readonly GenreTemplate[] = [
  {
    id: 'mystery',
    label: '悬疑 · 档案馆',
    genre: '悬疑',
    pov: '第三人称限知',
    lengthTarget: 800_000,
    audience: '偏好强情节与线索推演的成年读者',
    taboos: '不写超自然解释收尾；不让侦探凭空知道信息',
    imitationStrength: 'medium',
  },
  {
    id: 'urban',
    label: '都市 · 现实向',
    genre: '都市',
    pov: '第一人称',
    lengthTarget: 400_000,
    audience: '职场与情感双线读者',
    taboos: '不写成功学式说教；不用行业术语堆专业感',
    imitationStrength: 'light',
  },
  {
    id: 'scifi',
    label: '科幻 · 近未来',
    genre: '科幻',
    pov: '第三人称全知',
    lengthTarget: 600_000,
    audience: '设定党与硬科幻读者',
    taboos: '技术设定不越界成魔法；不用大段解说交代世界观',
    imitationStrength: 'heavy',
  },
  {
    id: 'history',
    label: '历史 · 考据向',
    genre: '历史',
    pov: '第三人称限知',
    lengthTarget: 1_000_000,
    audience: '重视时代质感与礼制细节的读者',
    taboos: '不混用后世词汇；不拿现代价值观直接评判古人',
    imitationStrength: 'medium',
  },
] as const;

/** 由模板生成澄清环节的预填文本（FR-03 的五问里可确定的四项）。 */
export function genreTemplatePrompt(template: GenreTemplate): string {
  return `题材：${template.genre}；视角：${template.pov}；目标篇幅：${String(template.lengthTarget)} 字；`
    + `目标读者：${template.audience}。雷区：${template.taboos}。`;
}

/**
 * 字数口径版本（PRD FR-09 v1.3）。
 * 中文按字（CJK 计 1）、英文按词、数字逐码点；口径一旦变更必须升版本号，
 * 历史章节按写入时的版本解释，不允许静默改口径。
 */
export const WORD_COUNT_UNIT_VERSION = 'cjk-v1' as const;
export type WordCountUnitVersion = typeof WORD_COUNT_UNIT_VERSION;

/**
 * 模型任务类型（S2-API-02，9 类；PRD FR-14 / FR-22）。
 * 每类可在 `model_routes` 配置主模型 + 备用模型，未配置时按 `model_configs.priority` 兜底。
 */
export const MODEL_TASK_TYPES = [
  'outline',
  'chapter_write',
  'consistency_check',
  'embedding',
  'summary',
  'revise',
  'memory_extract',
  'writer',
  'fullbook_audit',
] as const;

export type ModelTaskType = (typeof MODEL_TASK_TYPES)[number];

export const MODEL_TASK_LABELS: Readonly<Record<ModelTaskType, string>> = {
  outline: '大纲',
  chapter_write: '写作',
  consistency_check: '校验',
  embedding: '嵌入',
  summary: '摘要',
  revise: '修订',
  memory_extract: '记忆',
  writer: '主笔',
  fullbook_audit: '巡检',
};

/** 任务类型 → 计量角色（usage_ledger.role 只有三值，PRD §9.4）。 */
export const MODEL_TASK_ROLE: Readonly<Record<ModelTaskType, 'memory' | 'writer' | 'auditor'>> = {
  outline: 'writer',
  chapter_write: 'writer',
  consistency_check: 'auditor',
  embedding: 'writer',
  summary: 'writer',
  revise: 'writer',
  memory_extract: 'memory',
  writer: 'writer',
  fullbook_audit: 'auditor',
};

/** 未配置路由时的同类别名（避免「写作」配了、「主笔」没配就掉到全局优先级）。 */
export const MODEL_TASK_ALIASES: Readonly<Record<ModelTaskType, readonly ModelTaskType[]>> = {
  outline: [],
  chapter_write: ['writer'],
  consistency_check: ['fullbook_audit'],
  embedding: [],
  summary: [],
  revise: [],
  memory_extract: [],
  writer: ['chapter_write'],
  fullbook_audit: ['consistency_check'],
};

/* ------------------------------------------------------------------ *
 * 桌面壳契约（preload 注入的 `window.novelDesktop` 所见）
 * ------------------------------------------------------------------ */

/**
 * 为什么放这一层：preload 与页面两端都要用到同一形状，而 §3.2 规则①只允许 UI
 * import `shared-types`——类型不进这里，两端就只能各写一份形状并指望它们保持一致。
 * 这里只有类型与常量，无运行时逻辑（与本文件开头的约定相同）。
 */

/** 页内「关闭」与窗口 X 的行为：收回托盘并停后端，或直接退出应用。 */
export type DesktopCloseAction = 'tray' | 'quit';

/** 库来源（ADR-21 改向：优先附着本机已有实例，随包集群为回落）。 */
export type DesktopDatabaseSource = 'bundled' | 'external' | 'undecided';

/** 首启表单与设置页共用的库来源提交体。 */
export interface DesktopDatabaseDraft {
  readonly source: 'bundled' | 'external';
  readonly host?: string;
  /** 表单交来的是字符串，主进程按形状归一后再判语义。 */
  readonly port?: string | number;
  readonly user?: string;
  readonly database?: string;
  /**
   * 只在用户真填了密码时传。
   * 不传 = 保持已存凭证不变（改主机名不该把密码清掉）；传空串 = 声明该实例不要密码。
   */
  readonly password?: string;
}

/** 桌面壳状态（设置页「桌面」分栏只读展示）。 */
export interface DesktopInfo {
  readonly appVersion: string;
  readonly databaseSource: DesktopDatabaseSource;
  readonly host: string | null;
  readonly port: number | null;
  readonly user: string | null;
  readonly database: string | null;
  /** 附着时由 `current_setting('server_version')` 自证回来的版本，不是本地二进制版本。 */
  readonly serverVersion: string | null;
  /** 附着时是远端 `data_directory`；随包时是本地 `pgdata` 路径。 */
  readonly dataDirectory: string | null;
  /** 数据根（备份/日志/Redis AOF 都在它下面），与库数据目录是两件事。 */
  readonly dataRoot: string;
  readonly backendRunning: boolean;
  readonly closeAction: DesktopCloseAction;
  readonly shortcut: string;
  /** 只报「有没有存过」，绝不回传内容。 */
  readonly passwordSaved: boolean;
  /**
   * 本机向量服务（嵌入）的状态；缺省或 `null` = 这一步还没跑、或桥版本还不带它。
   * 界面要显示的是「跑完的结论 + 可恢复路径」，不是配置里的意图。
   */
  readonly vector?: DesktopVectorStatus | null;
  /**
   * 本机重排服务状态；缺省或 `null` = 没跑过这一步。
   * 与嵌入分两条报：重排缺席只是精排不生效（回落 RRF），嵌入缺席是整条语义检索没有。
   */
  readonly rerank?: DesktopRerankStatus | null;
  /** 本机主笔状态；缺省或 `null` = 还没跑过这一步。 */
  readonly writer?: DesktopWriterStatus | null;
}

/** 与 `desktop-runtime` 的 `LocalVectorStatus.state` 同集合；`probing` 是「正在确认」的中间态。 */
export type DesktopVectorState = 'probing' | 'ready' | 'model_missing' | 'not_installed' | 'failed';

export interface DesktopVectorStatus {
  readonly state: DesktopVectorState;
  readonly model: string;
  readonly baseUrl: string;
  /** 一句人话（含 `ollama pull` 这类可恢复动作），直接进设置页。 */
  readonly note: string;
  /** 本次启动是否自动补写了嵌入配置（已有配置时为 false，绝不覆盖作者手配的模型）。 */
  readonly seeded: boolean;
}

/** 本机重排服务（`ops/rerank-server.py`）的状态；缺席时检索回落 RRF，不报错。 */
export interface DesktopRerankStatus {
  readonly state: 'ready' | 'not_installed' | 'deps_missing' | 'weights_missing' | 'failed';
  readonly model: string;
  readonly baseUrl: string;
  readonly note: string;
  /** 本次由本应用拉起——只有自己起的才允许本应用停。 */
  readonly startedByUs: boolean;
}

/**
 * 本机主笔（llama.cpp）的状态；缺席只意味着「本机写不了」，远端模型照常。
 * `not_configured` 是常态：需要 `NOVEL_LLAMA_SERVER` 与 `NOVEL_LLAMA_MODEL` 两个环境变量指路。
 */
export interface DesktopWriterStatus {
  readonly state: 'ready' | 'not_configured' | 'exe_missing' | 'model_missing' | 'failed';
  readonly model: string;
  readonly baseUrl: string;
  readonly note: string;
  /** 本次由本应用拉起——只有自己起的才允许本应用停。 */
  readonly startedByUs: boolean;
}

/** 可改的桌面偏好项（设置页只暴露这两条，其余走首启）。 */
export interface DesktopPreferencesPatch {
  readonly closeAction?: DesktopCloseAction;
}
