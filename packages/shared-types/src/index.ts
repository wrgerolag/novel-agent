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
 * 取 baseUrl 的「端点原点」：只保留协议 + 主机 + 端口（不比路径、不比大小写）。
 * 解析不出来（手填裸主机）就按字面小写返回，保证比较永远有一个稳定值。
 */
export function baseUrlOrigin(baseUrl: string | null | undefined): string | null {
  const value = (baseUrl ?? '').trim();
  if (value === '') return null;
  try {
    const url = new URL(value);
    // `new URL('localhost:8080')` 会把 `localhost` 当成协议、主机为空，
    // 那样两台不同的本机服务会被判成同一个原点 → 主机为空时按字面比。
    if (url.hostname === '') return value.toLowerCase();
    return `${url.protocol}//${url.host}`.toLowerCase();
  } catch {
    return value.toLowerCase();
  }
}

/**
 * 两个 baseUrl 是否同一端点。
 *
 * 用途是跨厂商 file-id 守卫：记忆文件是「某个厂商账号下的文件」，检察官配到另一家时，
 * 把 fileId 带过去必然无效（每次巡检白跑一次）。
 * 任一侧为空 → 判为同源：老数据没登记过端点、测试注入的网关没有 baseUrl，
 * 都不能因为「不知道」就把功能关掉。同主机不同路径（如 `/compatible-mode/v1` 与别的前缀）
 * 仍算同源——账号维度上它们就是同一家。
 */
export function sameBaseUrlOrigin(
  left: string | null | undefined,
  right: string | null | undefined,
): boolean {
  const a = baseUrlOrigin(left);
  const b = baseUrlOrigin(right);
  if (a === null || b === null) return true;
  return a === b;
}

/**
 * 参考书库的文件名规则（内容寻址 + 人眼可读）。
 *
 * 为什么要有这一层：书一律复制进 `<数据目录>/refs/library` 是既有行为，
 * 但文件名当初直接取 `randomUUID()`，于是 74 本 58 MB 的书在磁盘上是一堆
 * `803760d5-….txt`——书在项目里，作者却没法从文件名认出哪本是哪本。
 * 改成 `书名-<内容哈希前8位>.<扩展名>`：同书名不同内容不撞车，
 * 同一本书重复导入必然得到同一个文件名（哈希相同），去重语义不变。
 */
export type RefFileFormat = 'txt' | 'docx' | 'epub';

/** Windows 不允许出现在文件名里的字符（`\ / : * ? " < > |`）、POSIX 的 `/`，外加控制符。 */
const REF_NAME_ILLEGAL = /[<>:"/\\|?*\u0000-\u001F]/gu;

/** 书名 → 文件名主干：清洗非法字符、压扁空白、去尾部的点与空格、限 60 字。 */
export function refTitleSlug(title: string): string {
  const cleaned = title
    .replace(REF_NAME_ILLEGAL, '')
    .replace(/\s+/gu, ' ')
    .trim()
    .replace(/[. ]+$/u, '');
  const cut = Array.from(cleaned).slice(0, 60).join('').replace(/[. ]+$/u, '');
  return cut === '' ? '参考书' : cut;
}

export function refFileNameFor(input: {
  readonly title: string;
  readonly fileHash: string;
  readonly format: RefFileFormat;
}): string {
  const hash = /^[0-9a-f]{8,}$/u.test(input.fileHash) ? input.fileHash.slice(0, 8) : 'unknown';
  return `${refTitleSlug(input.title)}-${hash}.${input.format}`;
}

/** 改名计划的最小输入（不碰磁盘，好测）。 */
export interface RefTidyRow {
  readonly id: string;
  readonly title: string;
  readonly filePath: string;
  readonly fileHash: string;
  readonly format: string;
}

export interface RefTidyPlan {
  readonly renames: readonly { readonly id: string; readonly from: string; readonly to: string }[];
  readonly alreadyTidy: readonly string[];
  /** 目标名被两本书同时想要：整本跳过不动，交给人看。 */
  readonly conflicts: readonly { readonly id: string; readonly to: string; readonly reason: string }[];
}

/**
 * 生成「UUID 文件名 → 可读文件名」的改名计划（纯函数）。
 *
 * 目录前缀按各行自己的路径取（Windows 反斜杠、POSIX 正斜杠都支持），
 * 未知格式或路径里没有文件名的行进 conflicts——宁可不改，也不要改坏。
 */
export function planRefTidy(rows: readonly RefTidyRow[]): RefTidyPlan {
  interface Candidate {
    readonly id: string;
    readonly from: string;
    readonly to: string;
  }
  const candidates: Candidate[] = [];
  const conflicts: { id: string; to: string; reason: string }[] = [];
  const alreadyTidy: string[] = [];
  for (const row of rows) {
    const format = row.format === 'txt' || row.format === 'docx' || row.format === 'epub' ? row.format : null;
    if (format === null) {
      conflicts.push({ id: row.id, to: row.filePath, reason: `未知格式 ${row.format}` });
      continue;
    }
    const separator = Math.max(row.filePath.lastIndexOf('/'), row.filePath.lastIndexOf('\\'));
    if (separator < 0) {
      conflicts.push({ id: row.id, to: row.filePath, reason: '路径里没有文件名' });
      continue;
    }
    const to = `${row.filePath.slice(0, separator + 1)}${refFileNameFor({ title: row.title, fileHash: row.fileHash, format })}`;
    if (to === row.filePath) {
      alreadyTidy.push(row.id);
      continue;
    }
    candidates.push({ id: row.id, from: row.filePath, to });
  }
  // 同一目标名被多本书想要（书名清洗后同名 + 内容不同才走到这一步）：整组都不动，交给人看
  const byTarget = new Map<string, Candidate[]>();
  for (const item of candidates) {
    const key = item.to.toLowerCase();
    byTarget.set(key, [...(byTarget.get(key) ?? []), item]);
  }
  const renames: Candidate[] = [];
  for (const group of byTarget.values()) {
    if (group.length === 1) {
      renames.push(group[0]!);
      continue;
    }
    for (const item of group) {
      conflicts.push({ id: item.id, to: item.to, reason: `目标名被 ${String(group.length)} 本书同时想要` });
    }
  }
  renames.sort((left, right) => left.to.localeCompare(right.to, 'zh-CN'));
  return { renames, alreadyTidy, conflicts };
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
  const fields =
    typeof capabilities === 'object' && capabilities !== null
      ? (capabilities as Record<string, unknown>)
      : {};
  // 设置页历史版本把窗口写成 context_len；老库里的这一批配置不能直接作废，
  // 否则保存一次模型就把真实窗口悄悄改回 128K。新键优先。
  const raw = fields['context_window'] ?? fields['context_len'];
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_CONTEXT_WINDOW;
  const value = Math.floor(raw);
  if (value < CONTEXT_WINDOW_MIN || value > CONTEXT_WINDOW_MAX) return DEFAULT_CONTEXT_WINDOW;
  return value;
}

/** 中文 token 估算系数（PRD 口径：1 token ≈ 1.7 字），与 ai-engine 的 DEFAULT_TOKEN_RATIO 一致。 */
export const CHARS_PER_TOKEN = 1.7;

/**
 * 单章目标字数的唯一口径（作者定的项目规则：一章 4000 字）。
 *
 * 为什么要在代码里兜底而不只写进提示词：模型会自己发挥——实测章纲里出现过
 * `wordTarget: 250`，提示词只能提高服从率，不能保证。落库前归一，
 * 界面显示、正文生成字数与输出 token 预留才不会各拿各的数。
 * 区间外的值（比如 250 或 5 万）一律按统一口径回落。
 */
export const CHAPTER_WORD_TARGET_DEFAULT = 4000;
export const CHAPTER_WORD_TARGET_MIN = 1000;
export const CHAPTER_WORD_TARGET_MAX = 20000;

/**
 * 初稿字数下探系数（C4 实测 2026-11-11）：初稿对「4000 字」这类长目标的服从度
 * 只有 55–80%（32 章批量里 25 章触发补足兜底，尾部拼接感强）。给模型的初稿
 * 指令下探到设定目标的 85%，让「一次写成」可达；补足触发线（0.85×设定目标）
 * 与字数验收（chapterWordTarget）不变——下探只影响指令，不影响验收口径。
 */
export const CHAPTER_DRAFT_TARGET_RATIO = 0.85;

/** 章纲/模型输出的目标字数 → 项目口径的整数；缺失或越界回落 4000。 */
export function normalizeChapterWordTarget(raw: unknown): number {
  const value = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(value) || value < CHAPTER_WORD_TARGET_MIN || value > CHAPTER_WORD_TARGET_MAX) {
    return CHAPTER_WORD_TARGET_DEFAULT;
  }
  return Math.round(value);
}

// ── 跨层唯一口径的数量闸门 ────────────────────────────────────────────────
//
// 这些数字此前是「服务端定义、界面各抄一份字面量」：批量上限、参考书上限、
// 候选数默认值一共四处分裂，改服务端必漏界面（UI 显示「一次最多 10 章」而服务端已改数即为此）。
// 与 RERANK_CANDIDATE_LIMIT_DEFAULT 同一个先例：ui 只允许依赖 shared-types，所以放这里。

/** 一部作品最多挂载的参考书本数（超出的仍可挂载但不参与生成）。 */
export const MAX_REFS_PER_WORK = 10;

/** 一次批量创作的章节数上下限：上限对齐 L2 章纲的 600 章规模，全书可一次串行生成。
 *  一条 `chapter_write_batch` 任务挂全部章，逐章门禁/停手判据都在章边界生效，不因 N 变大而失效。 */
export const BATCH_CHAPTER_MIN = 1;
export const BATCH_CHAPTER_MAX = 600;

/** 一次批量裁决（批准/驳回实体提案）的条数上限。 */
export const BATCH_ADOPT_MAX = 200;

/** 大纲候选份数的下限/上限/默认值。 */
export const OUTLINE_CANDIDATE_COUNT_MIN = 2;
export const OUTLINE_CANDIDATE_COUNT_MAX = 5;
export const OUTLINE_CANDIDATE_COUNT_DEFAULT = 3;

/**
 * 「还活着的」任务状态：界面轮询、角标计数、完成通知、服务端 prepareTask 互斥
 * 与存储层活跃任务守卫共用同一个集合。加一个状态只需要改这里。
 */
export const LIVE_TASK_STATUSES = ['queued', 'running', 'paused'] as const;
export type LiveTaskStatus = (typeof LIVE_TASK_STATUSES)[number];

/** 是否「还会自己往前走」的状态；界面角标、轮询、通知、客户端等待循环统一用这个判定。 */
export function isLiveTaskStatus(status: string): boolean {
  return (LIVE_TASK_STATUSES as readonly string[]).includes(status);
}

/** 供 SQL 拼接用的字面量段（PG 不接受绑定数组的 `IN` 写法，这里集中一处生成，别在业务里散拼）。 */
export const LIVE_TASK_STATUSES_SQL = LIVE_TASK_STATUSES.map((status) => `'${status}'`).join(', ');

// ── 任务类型能力表 ────────────────────────────────────────────────────────
//
// 任务中心此前按「状态」猜按钮：只要 running 就给「暂停」，但 ref_parse / 大纲 / 巡检
// 的执行体根本不看 pause_requested——点了没反应，作者会以为产品坏了。
// 能力必须由「执行体真的实现了什么」决定，而不是由状态推断。
// 新增任务类型时在这里登记；漏登记按「只能取消、不能暂停」的最保守默认处理。

export interface TaskCapability {
  /** 执行体会在章/单元边界检查 pause_requested。 */
  readonly pause: boolean;
  /** 执行体支持取消（在途单元可能跑完，但不会再起下一个）。 */
  readonly cancel: boolean;
  /** 支持从检查点续跑（不是重新开始）。 */
  readonly resume: boolean;
  /** 进度单位的中文说法（「N/M 章」「N/M 个单元」）。 */
  readonly unitLabel: string;
}

export const TASK_CAPABILITIES: Readonly<Record<string, TaskCapability>> = {
  // 单章生成的执行体也只在发起它的进程里。resume 只会把状态改回 running、没人接手，
  // 60 秒后对账按 E_QUEUE_LOST 暂停（作者看到「继续后又自动暂停」）——所以不提供「继续」，
  // 由界面引导「接着写/重新生成」发起新任务（2026-11-08）。
  chapter_write: { pause: false, cancel: true, resume: false, unitLabel: '章' },
  // 批量：续跑 = 重新发起剩余章（服务端 controlTask resume 会转成新批，见 batch resumeBatchTask）
  chapter_write_batch: { pause: true, cancel: true, resume: true, unitLabel: '章' },
  ref_parse: { pause: false, cancel: false, resume: false, unitLabel: '本' },
  archive_extract: { pause: false, cancel: true, resume: true, unitLabel: '章' },
  // 抽样快速建档：每本书一次调用，取消在「书与书之间」生效；没有检查点，不能续跑
  archive_quick_extract: { pause: false, cancel: true, resume: false, unitLabel: '本' },
  outline_candidates_generate: { pause: false, cancel: false, resume: false, unitLabel: '份' },
  outline_refine_generate: { pause: false, cancel: false, resume: false, unitLabel: '份' },
  outline_expand_generate: { pause: false, cancel: false, resume: false, unitLabel: '份' },
  // 章纲补缺：按缺口区间串行补，取消在区间之间生效；完成后自动物化成章节
  outline_fill_gaps: { pause: false, cancel: true, resume: false, unitLabel: '段' },
  sequel_analyze: { pause: false, cancel: true, resume: true, unitLabel: '章' },
  fusion_plan_generate: { pause: false, cancel: true, resume: false, unitLabel: '份' },
  // 大纲查资料（FR-24）：逐条查询串行跑，取消在查询之间生效；无检查点，不能续跑
  outline_research: { pause: false, cancel: true, resume: false, unitLabel: '条查询' },
  // 大纲核实（FR-24.1 二期）：抽断言 → 搜索取证 → 判一致/不一致/存疑；单位按断言条数
  outline_verify: { pause: false, cancel: true, resume: false, unitLabel: '条断言' },
  memory_refresh: { pause: false, cancel: false, resume: false, unitLabel: '次' },
  fullbook_audit: { pause: false, cancel: false, resume: false, unitLabel: '章' },
  consistency_check: { pause: false, cancel: false, resume: false, unitLabel: '章' },
};

/** 未登记的类型按最保守口径：能取消、不能暂停、不能续跑。 */
export function taskCapability(type: string): TaskCapability {
  return TASK_CAPABILITIES[type] ?? { pause: false, cancel: true, resume: false, unitLabel: '个单元' };
}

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
 * 生成类任务的采样口径：在路由参数之上把 `think`（思考开关）缺省为 `off`。
 * 网关只读 `delta.content`（正文增量），带 think 模板的模型一开思考，整份结果就可能只出现在
 * `reasoning_content`（思考通道）里——实测云端 `glm-5.3` 一次候选生成三份全部
 * 「正文为空 + 6919/6276 字思考」，大纲候选与档案抽取都因此整单失败。
 * 作者在路由里显式写 `think: 'on'` 时不改其行为。
 */
export function resolveChatSampling(
  raw: Readonly<Record<string, unknown> | null | undefined>,
): ChatSampling {
  const { sampling } = normalizeSampling(raw);
  return sampling.think === undefined ? { ...sampling, think: 'off' } : sampling;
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
  'research',
  'output_reserve',
] as const;

export type ContextSegmentKind = (typeof CONTEXT_SEGMENT_KINDS)[number];

/**
 * 题材模板（S3-UI-03 / FR-03·FR-05 增强）。
 *
 * 只做**预填**，不做强制：向导里可跳过模板。放在 shared-types 是因为 UI 只能依赖本包
 * （架构 §3.2 规则①），而 L5 负面清单的**条数**仍只在 prompt-kit 一处定义——
 * 这里只存仿写强度，版本由 `imitationStrength` 推出，避免两处口径。
 *
 * 2026-11-13 增补「性转」「变身」两条（第 17、18 条），二者按**转换对象**划边界、互不重叠：
 * 性转 = 性别转换（人仍是人，张力在身心错位与社会关系重组）；变身 = 形态转换（人变成
 * 异类/非人，张力在形态规则、非人感官与身份隐藏）。题材创作调研与语料抽样依据见
 * `docs/research/genre-templates-genderswap-transformation-v1.md`；`taboos` 只写写作雷区，
 * 不含任何内容审核口径。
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
  {
    id: 'xuanhuan',
    label: '玄幻 · 升级流',
    genre: '玄幻',
    pov: '第三人称限知',
    lengthTarget: 1_200_000,
    audience: '追境界跃迁与热血冲突的长篇读者',
    taboos: '不写无代价变强；不让对手降智送经验',
    imitationStrength: 'heavy',
  },
  {
    id: 'xianxia',
    label: '仙侠 · 修真',
    genre: '仙侠',
    pov: '第三人称限知',
    lengthTarget: 1_000_000,
    audience: '吃境界体系与道韵笔法的读者',
    taboos: '境界名不堆成无人能懂的黑话；法术不留无代价白嫖',
    imitationStrength: 'heavy',
  },
  {
    id: 'beast',
    label: '御兽 · 契约',
    genre: '御兽',
    pov: '第三人称限知',
    lengthTarget: 900_000,
    audience: '喜欢伙伴养成、图鉴收集与对战推演的读者',
    taboos: '兽伴不当只会卖萌的背景板；契约规则不中途改口',
    imitationStrength: 'medium',
  },
  {
    id: 'infinite',
    label: '无限流 · 副本',
    genre: '无限流',
    pov: '第三人称限知',
    lengthTarget: 800_000,
    audience: '爱规则解谜与团队博弈的读者',
    taboos: '副本规则不自相矛盾；通关不靠主角光环硬撑',
    imitationStrength: 'medium',
  },
  {
    id: 'apocalypse',
    label: '末世 · 求生',
    genre: '末世',
    pov: '第一人称',
    lengthTarget: 700_000,
    audience: '看资源管理与人性压力的读者',
    taboos: '物资不凭空出现；幸存者不做无动机背景板',
    imitationStrength: 'medium',
  },
  {
    id: 'romance',
    label: '言情 · 现代',
    genre: '言情',
    pov: '第三人称限知',
    lengthTarget: 400_000,
    audience: '要情感浓度与人物成长的读者',
    taboos: '不靠误会硬推剧情；不把恋爱写成价值观说教',
    imitationStrength: 'light',
  },
  {
    id: 'game',
    label: '游戏 · 竞技',
    genre: '游戏',
    pov: '第三人称全知',
    lengthTarget: 600_000,
    audience: '电竞粉与操作流读者',
    taboos: '不用解说式术语堆砌；数值设定不前后不一',
    imitationStrength: 'medium',
  },
  {
    id: 'court',
    label: '权谋 · 朝堂',
    genre: '权谋',
    pov: '第三人称全知',
    lengthTarget: 1_000_000,
    audience: '看布局、反杀与人心推演的读者',
    taboos: '计谋不靠对手降智成立；人物动机不随剧情漂移',
    imitationStrength: 'heavy',
  },
  {
    id: 'era',
    label: '年代 · 种田',
    genre: '年代',
    pov: '第三人称限知',
    lengthTarget: 500_000,
    audience: '要生活质感与慢热经营的读者',
    taboos: '不脱离时代生产力开挂；家长里短不写成流水账',
    imitationStrength: 'light',
  },
  {
    id: 'matriarchy',
    label: '女尊 · 男频',
    genre: '女尊',
    pov: '第三人称限知',
    lengthTarget: 1_000_000,
    audience: '男频读者：看性别秩序倒置下的权力与情感张力',
    taboos: '性别秩序不一章一变；男性角色要有自己的动作线，不做纯工具人',
    imitationStrength: 'medium',
  },
  {
    id: 'wuxia',
    label: '古代武侠 · 江湖',
    genre: '武侠',
    pov: '第三人称限知',
    lengthTarget: 800_000,
    audience: '看江湖规矩、招式路数与恩怨情仇的读者',
    taboos: '武功不凭空跃升；江湖规矩与门派设定不随剧情改口',
    imitationStrength: 'medium',
  },
  {
    id: 'gaowu',
    label: '高武 · 力量体系',
    genre: '高武',
    pov: '第三人称限知',
    lengthTarget: 1_200_000,
    audience: '看战力分层、越级战斗与体系推演的读者',
    taboos: '战力数值前后矛盾；越级不靠对手集体失智',
    imitationStrength: 'heavy',
  },
  {
    id: 'genderswap',
    label: '性转 · 身心错位',
    genre: '性转',
    pov: '第一人称',
    lengthTarget: 600_000,
    audience: '看身心错位、关系重组与身份认同张力的读者',
    taboos: '内在性别认同不随剧情漂移；转换不写成一章就完全适应；不用性别刻板印象替代人物塑造',
    imitationStrength: 'medium',
  },
  {
    id: 'transformation',
    label: '变身 · 异类形态',
    genre: '变身',
    pov: '第三人称限知',
    lengthTarget: 800_000,
    audience: '看形态规则、非人感官与身份隐藏的读者',
    taboos: '形态条件与代价不中途改口；不把非人写成换皮人类；新能力不随手加设定',
    imitationStrength: 'medium',
  },
] as const;

/** 模板里出现过的题材，供「类型」输入框做候选（模板增删时这里自动跟着变）。 */
export const TEMPLATE_GENRES: readonly string[] = Array.from(
  new Set(GENRE_TEMPLATES.map((item) => item.genre)),
);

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
 * 模型任务类型（S2-API-02；PRD FR-14 / FR-22）。
 * 每类可在 `model_routes` 配置主模型 + 备用模型，未配置时按 `model_configs.priority` 兜底。
 *
 * `rerank` 不是生成任务：它只承载“当前选中的重排模型”这一槽位，不写 usage_ledger。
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
  'research',
  'rerank',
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
  research: '查资料',
  rerank: '重排',
};

/** 任务类型 → 计量角色（usage_ledger.role；rerank 不记账）。查资料独立记 research，成本看板可单列。 */
export const MODEL_TASK_ROLE: Readonly<Record<ModelTaskType, 'memory' | 'writer' | 'auditor' | 'research'>> = {
  outline: 'writer',
  chapter_write: 'writer',
  consistency_check: 'auditor',
  embedding: 'writer',
  summary: 'writer',
  revise: 'writer',
  memory_extract: 'memory',
  writer: 'writer',
  fullbook_audit: 'auditor',
  research: 'research',
  rerank: 'writer',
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
  // 查资料不单设模型：没配 research 路由就用大纲（outline）那条，口径与大纲族一致
  research: ['outline'],
  rerank: [],
};

/* ------------------------------------------------------------------ *
 * 大纲查资料（FR-24 / ADR-25）：可选联网事实补充
 * ------------------------------------------------------------------ */

/**
 * 搜索提供方。前两个无 Key、抓公开搜索结果页（只取摘要，不抓正文页）；
 * `tavily` 需 Key，是可选增强。**除百度广告位过滤外不做任何内容审查**（用户裁决）。
 */
export const RESEARCH_PROVIDERS = ['bing-html', 'baidu-html', 'tavily'] as const;

export type ResearchProvider = (typeof RESEARCH_PROVIDERS)[number];

/** 默认提供方：无 Key、本机实测可达（设计 §1）。 */
export const RESEARCH_DEFAULT_PROVIDER: ResearchProvider = 'bing-html';

export const RESEARCH_PROVIDER_LABELS: Readonly<Record<ResearchProvider, string>> = {
  'bing-html': 'Bing（免费，无需 Key）',
  'baidu-html': '百度（免费，无需 Key）',
  tavily: 'Tavily（需 Key）',
};

/** 哪些提供方必须配 Key；无 Key 的两个在设置里可直接连通测试。 */
export const RESEARCH_PROVIDER_REQUIRES_KEY: Readonly<Record<ResearchProvider, boolean>> = {
  'bing-html': false,
  'baidu-html': false,
  tavily: true,
};

/** 合并后的查询条数上限（模型推导 + 手写去重后截断到这里）。 */
export const RESEARCH_QUERY_MAX = 5;
/** 模型一次推导最多产几条关键词查询（再与手写合并）。 */
export const RESEARCH_DERIVED_QUERIES_MAX = 4;
/** 单条查询的最大字符数（超出截断，避免把整段需求塞进搜索框）。 */
export const RESEARCH_QUERY_MAX_CHARS = 60;
/** 每条查询最多取几条结果（摘要）。 */
export const RESEARCH_RESULTS_PER_QUERY = 5;
/** 注入大纲 system 的简报 token 上限（独立段，不进章级冻结预算表）。 */
export const RESEARCH_BRIEF_TOKEN_CAP = 1800;
/** 单条查询的网络超时（毫秒）；到点降级为该条失败，不拖垮整批。 */
export const RESEARCH_QUERY_TIMEOUT_MS = 10_000;

/** 简报里的一条事实：必须引用至少一条真实检索结果（sourceIdx 指向 items 下标）。 */
export interface ResearchFact {
  readonly fact: string;
  /** 支撑这条事实的检索结果下标（0 基，指向 research_items 的顺序）。 */
  readonly sourceIdx: readonly number[];
  /** 多来源说法冲突时标记；采用简报时显式提示作者。 */
  readonly contested?: boolean;
}

export interface ResearchTopic {
  readonly topic: string;
  readonly facts: readonly ResearchFact[];
}

/** 蒸馏后的查资料简报（存 research_batches.brief_json）。 */
export interface ResearchBrief {
  readonly topics: readonly ResearchTopic[];
}

// ── 大纲核实模式（FR-24.1 二期） ──────────────────────────────────────────

/** 一次核实的断言上限：章纲里可核实的现实细节有限，多了蒸馏质量也会掉。 */
export const VERIFICATION_ASSERTIONS_MAX = 12;

/** 断言文本上限（字符），与单条查询同口径——断言文本直接用作搜索查询。 */
export const VERIFICATION_ASSERTION_MAX_CHARS = 60;

/** 模型对断言的核实判定。 */
export const VERIFY_VERDICTS = ['consistent', 'inconsistent', 'unclear'] as const;
export type VerifyVerdict = (typeof VERIFY_VERDICTS)[number];

/** 作者对发现的三种裁决：apply=记为待改参考；ignore=不采信；waive=声明此处有意虚构。 */
export const VERIFY_DECISIONS = ['apply', 'ignore', 'waive'] as const;
export type VerifyDecision = (typeof VERIFY_DECISIONS)[number];

/** 从章纲抽出的一条现实断言（id 由服务端按顺序编 a0..aN，模型不给 id）。 */
export interface VerificationAssertion {
  readonly id: string;
  readonly text: string;
  /** 断言出自哪一章（可空：章纲没有对应章号时）。 */
  readonly chapterNo?: number;
}

/** 模型给出的一条核实发现；decision 由作者裁决后写回。 */
export interface VerificationFinding {
  readonly assertionId: string;
  readonly verdict: VerifyVerdict;
  /** 判定依据（蒸馏措辞，不得照抄摘要原文）。 */
  readonly evidence: string;
  /** 取证来源下标（0 基，指向 verification_items 顺序）。 */
  readonly sourceIdx: readonly number[];
  /** 作者裁决：null=未处理。 */
  readonly decision?: VerifyDecision | null;
}

/** 一条核实取证来源（存 verification_items）。 */
export interface VerificationItem {
  readonly idx: number;
  readonly query: string;
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
}

/**
 * 用户可见的“模型编制”槽位。
 * 槽位是选择的唯一真源；每个槽位映射到一条 `model_routes`。
 * 记忆官暂不开放本机模型：它需要 file_reference，而 llama.cpp 没有这条能力。
 */
export const MODEL_SLOT_TYPES = ['writer', 'auditor', 'memory', 'embedding', 'rerank'] as const;

export type ModelSlotType = (typeof MODEL_SLOT_TYPES)[number];

export const MODEL_SLOT_LABELS: Readonly<Record<ModelSlotType, string>> = {
  writer: '主笔',
  auditor: '检察官（巡检）',
  memory: '记忆官',
  embedding: '向量（嵌入）',
  rerank: '重排',
};

export const MODEL_SLOT_TASKS: Readonly<Record<ModelSlotType, ModelTaskType>> = {
  writer: 'writer',
  auditor: 'fullbook_audit',
  memory: 'memory_extract',
  embedding: 'embedding',
  rerank: 'rerank',
};

/** 槽位要求的模型类型。 */
export const MODEL_SLOT_KIND: Readonly<Record<ModelSlotType, 'chat' | 'embedding' | 'rerank'>> = {
  writer: 'chat',
  auditor: 'chat',
  memory: 'chat',
  embedding: 'embedding',
  rerank: 'rerank',
};

/** 槽位要求的能力位；缺失时保存直接报 409，不在生成时才失败。 */
export const MODEL_SLOT_REQUIRED_CAPABILITIES: Readonly<Record<ModelSlotType, readonly string[]>> = {
  writer: ['stream'],
  auditor: ['json_schema'],
  memory: ['file_reference', 'json_schema'],
  embedding: [],
  rerank: [],
};

/** 槽位选择提交体；`null` 表示解绑（主笔解绑后无法生成）。 */
export interface ModelSlotSelection {
  readonly writer?: string | null;
  readonly auditor?: string | null;
  readonly memory?: string | null;
  readonly embedding?: string | null;
  readonly rerank?: string | null;
}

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
  /**
   * 本机主笔跑在显卡还是内存。缺省 = 显卡。
   * 选内存的缘由是真机数据：Vulkan 长提交会触发 AMD 驱动看门狗复位，之后 llama-server
   * 报设备丢失并自行退出，作者看到的是「驱动超时」弹窗；代价是解码 7.0 token/秒
   * （显卡健康时 32–34），档案抽取单章 45 秒 → 约 180–220 秒。
   */
  readonly writerDevice?: 'gpu' | 'memory';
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
  /** 本机发现的 GGUF 对话模型（未安装的不会出现在这里）。 */
  readonly localModels?: readonly DesktopLocalModel[] | null;
  /** 本机运行时状态（对话/嵌入/重排各一条，未启动也在列）。 */
  readonly modelRuntimes?: readonly DesktopModelRuntimeStatus[] | null;
  /** 正在应用模型编制时为 true；界面据此禁用重复提交。 */
  readonly modelRuntimeBusy?: boolean;
}

export type DesktopModelCensorship = 'censored' | 'uncensored' | 'unknown';

/** 本机 GGUF 对话模型目录项；路径只在桌面壳内使用，不写入服务端数据库。 */
export interface DesktopLocalModel {
  readonly artifactId: string;
  readonly displayName: string;
  readonly path: string;
  readonly sizeBytes: number;
  readonly contextWindow: number;
  readonly estimatedRamMb: number;
  /** 是否实测支持 JSON Schema（检察官槽位需要）。未知为 false，宁可不放行。 */
  readonly jsonSchema: boolean;
  /** 选型排序用的质量分（0–100）与等级。 */
  readonly qualityScore: number;
  readonly qualityLabel: string;
  readonly qualityNote: string;
  readonly censorship: DesktopModelCensorship;
  /** 当前 llama.cpp/Vulkan 组合是否可用；false 时 UI 禁用该选项。 */
  readonly compatible: boolean;
  readonly compatibilityNote: string;
  readonly note: string;
}

export type DesktopModelRuntimeKind = 'local-chat' | 'local-embedding' | 'local-rerank';

export type DesktopModelRuntimeState =
  | 'stopped'
  | 'starting'
  | 'ready'
  | 'stopping'
  | 'failed'
  /** 端口上已有别人起的服务：复用，但本应用不负责停止。 */
  | 'external';

export interface DesktopModelRuntimeStatus {
  readonly key: string;
  readonly kind: DesktopModelRuntimeKind;
  readonly model: string;
  readonly baseUrl: string;
  readonly state: DesktopModelRuntimeState;
  /** 只有本应用拉起的进程才允许停止。 */
  readonly owned: boolean;
  readonly pid: number | null;
  readonly note: string;
  readonly startedAt: string | null;
}

export interface DesktopModelApplyResult {
  readonly ok: boolean;
  readonly message: string;
  readonly runtimes: readonly DesktopModelRuntimeStatus[];
  /** 应用前预检发现的冲突；为空才允许真正启停。 */
  readonly conflicts: readonly string[];
}

/** 与 `desktop-runtime` 的 `LocalVectorStatus.state` 同集合；`probing` 是「正在确认」的中间态。 */
export type DesktopVectorState =
  | 'probing'
  | 'starting'
  | 'ready'
  | 'model_missing'
  | 'not_installed'
  | 'failed'
  | 'stopped'
  | 'cloud';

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
  readonly state:
    | 'starting'
    | 'ready'
    | 'not_installed'
    | 'deps_missing'
    | 'weights_missing'
    | 'failed'
    | 'stopped'
    | 'cloud';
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
  readonly state:
    | 'ready'
    | 'starting'
    | 'not_configured'
    | 'exe_missing'
    | 'model_missing'
    | 'failed'
    | 'stopped'
    | 'cloud';
  readonly model: string;
  readonly baseUrl: string;
  readonly note: string;
  /** 本次由本应用拉起——只有自己起的才允许本应用停。 */
  readonly startedByUs: boolean;
  readonly pid: number | null;
}

/** 可改的桌面偏好项（设置页只暴露这两条，其余走首启）。 */
export interface DesktopPreferencesPatch {
  readonly closeAction?: DesktopCloseAction;
}

// ── 契约登记（审查 S-09：错误码与事件名的单一事实源）──
export {
  ERROR_CODES,
  EVENT_NAMES,
  isRegisteredEvent,
  userMessageOf,
  type ErrorCode,
  type ErrorCodeSpec,
  type EventName,
} from './contracts/registry';

// ── 提示词模板槽位默认选择（P0-3；UI 与服务端共用，避免按 layer 取第一条）──
export { AB_TEMPLATE_KEY, DEFAULT_PROMPT_KEY_BY_LAYER } from './prompt-slots';
export {
  STYLE_PRESET_OVERRIDES,
  STYLE_SLOT_LABELS,
  stylePresetOverrideHint,
  stylePresetOverrideSummary,
} from './style-preset-overrides';
export type { StylePresetOverrideSummary, StyleSlot } from './style-preset-overrides';

// ── 仿写强度样本段数（P2-7；prompt-kit 映射表与 UI 文案共用）──
export { IMITATION_SAMPLE_LIMITS } from './imitation-strength';
export type { WorkImitationStrength } from './imitation-strength';
