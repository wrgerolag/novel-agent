/**
 * 错误码与事件名的**单一登记表**（审查 S-09）。
 *
 * 背景：错误码此前散落在各 runtime / route 的字面量里（`code: 'E_OUTLINE_TOO_LARGE'`），
 * 前端只能靠字符串匹配，既无法穷举，也无法给每个码配产品文案。这里把「有哪些码、
 * 谁给的 HTTP 状态、给作者看什么话」集中到一处。
 *
 * 纪律（由 `registry.contract.test.ts` 强制）：
 * - 任何 `'E_XXX'` 字面量必须在本表内，否则测试失败；
 * - 任何 `events.record({ name: 'xxx' })` 的事件名必须在 `EVENT_NAMES` 内；
 * - 新增码时同时给 http 与中文文案——没有文案的码等于把内部术语丢给作者。
 *
 * 注：本表只做**登记**，不强制调用点改写常量（113 个抛出点全改属大范围低收益重构，
 * 且会让 diff 遮住真正的语义变化）。契约测试承担「新增未登记即失败」的护栏作用。
 */
'use strict';

export interface ErrorCodeSpec {
  /** 建议 HTTP 状态（SSE warning 帧忽略此字段）。 */
  readonly http: number;
  /** 给作者看的文案（不含实现细节）。 */
  readonly message: string;
}

export const ERROR_CODES = {
  // ── 通用 ──
  E_BAD_REQUEST: { http: 400, message: '请求参数不合法' },
  E_VALIDATION: { http: 400, message: '参数校验未通过' },
  E_NOT_FOUND: { http: 404, message: '资源不存在' },
  E_FORBIDDEN: { http: 403, message: '没有权限执行该操作' },
  E_STATE_CONFLICT: { http: 409, message: '当前状态下不能执行该操作' },
  E_LIMIT_EXCEEDED: { http: 429, message: '超出用量上限' },
  E_INTERNAL: { http: 500, message: '内部错误' },
  E_UPSTREAM: { http: 502, message: '上游服务异常' },
  E_TEST: { http: 500, message: '测试用错误码' },
  E_SOURCE_CHANGED: { http: 409, message: '源文件已变化，请重新选择' },
  E_STALE_SELECTION: { http: 409, message: '所选内容已过期，请刷新后重试' },
  E_UNSUPPORTED_FORMAT: { http: 415, message: '不支持的文件格式' },
  E_OFFLINE: { http: 503, message: '当前处于离线状态' },
  E_RUNTIME_START_FAILED: { http: 500, message: '运行期启动失败' },

  // ── 数据库 / 环境 ──
  E_DB_UNAVAILABLE: { http: 503, message: '数据库未连接' },
  E_PG_CONNECT: { http: 503, message: '无法连接 PostgreSQL' },
  E_PG_AUTH: { http: 503, message: 'PostgreSQL 认证失败' },
  E_PG_NO_DB: { http: 503, message: '目标数据库不存在' },
  E_PG_NO_BINARY: { http: 503, message: '未找到 PostgreSQL 可执行文件' },
  E_PG_EXTENSION: { http: 503, message: '缺少必需的数据库扩展' },
  E_PG_MISMATCH: { http: 503, message: '数据库版本或 schema 不匹配' },
  E_PG_PROBE: { http: 503, message: '数据库探测失败' },
  E_PG_TARGET: { http: 503, message: '数据库连接目标无效' },
  E_PG_UNREACHABLE: { http: 503, message: '数据库不可达' },
  E_DISK_FULL: { http: 507, message: '磁盘空间不足' },
  E_VAULT_UNAVAILABLE: { http: 503, message: '密钥库不可用' },
  E_BACKUP_MISSING: { http: 404, message: '备份文件不存在' },
  E_BACKUP_CHECKSUM: { http: 422, message: '备份校验和不匹配' },
  E_BACKUP_DECRYPT: { http: 422, message: '备份解密失败' },
  E_BACKUP_RESTORE_FAILED: { http: 500, message: '从备份恢复失败' },
  E_EXPORT_FAILED: { http: 500, message: '导出失败' },
  E_EXFIL_UNACKED: { http: 409, message: '导出前需先确认外传提示' },

  // ── 模型 / 网关 ──
  E_KEY_INVALID: { http: 401, message: '模型密钥无效' },
  E_KEY_MISSING: { http: 503, message: '尚未配置模型密钥' },
  E_MODEL_CALL: { http: 502, message: '模型调用失败' },
  E_MODEL_TIMEOUT: { http: 504, message: '模型响应超时' },
  E_MODEL_UNAVAILABLE: { http: 503, message: '模型不可用' },
  E_MODEL_REFUSED: { http: 422, message: '模型拒绝了本次请求' },
  E_MODEL_5XX: { http: 502, message: '模型服务端错误' },
  E_MODEL_CANCELLED: { http: 499, message: '模型调用被取消' },
  E_MODEL_SLOT_INVALID: { http: 400, message: '模型槽位配置无效' },
  E_MODEL_SWITCHED: { http: 200, message: '已切换备用模型' },
  E_MODEL_SWITCH_BUSY: { http: 409, message: '模型正在切换，请稍后重试' },
  E_RATE_LIMIT: { http: 429, message: '触发限流，请稍后重试' },
  E_STREAM_TRUNCATED: { http: 502, message: '流式响应被截断' },
  E_BODY_TRUNCATED: { http: 200, message: '正文在输出上限处被截断' },

  // ── 上下文 / 提示词 ──
  E_CONTEXT_OVERFLOW: { http: 413, message: '上下文超出模型窗口' },
  E_CONTEXT_COMPRESSED: { http: 200, message: '上下文已按优先级裁剪' },
  E_PROMPT_LAYER_INVALID: { http: 400, message: '提示词层不合法' },
  E_PROMPT_ORDER_INVALID: { http: 400, message: '提示词层顺序不合法' },
  E_PROMPT_BUDGET_EXCEEDED: { http: 409, message: '提示词超出可用预算' },
  E_TEMPLATE_VAR_MISSING: { http: 400, message: '模板变量缺失' },
  // P0-4：保存新版本时的变量契约（渲染期缺失是上面的 MISSING，两者不要混）
  E_TEMPLATE_VAR_REQUIRED: { http: 422, message: '模板缺少必需变量，已拒绝保存' },
  E_TEMPLATE_VAR_UNKNOWN: { http: 422, message: '模板使用了未声明的变量，已拒绝保存' },
  // P1-3：模型输出的 JSON 契约（统一抽取器抛的四种形态）
  E_JSON_MISSING: { http: 422, message: '模型输出里没有 JSON' },
  E_JSON_TRUNCATED: { http: 422, message: '模型输出被截断，JSON 不完整' },
  E_JSON_INVALID: { http: 422, message: '模型输出的 JSON 语法不合法' },
  E_JSON_SHAPE: { http: 422, message: '模型输出的 JSON 形状不符合契约' },
  E_CONSTRAINT_INVALID: { http: 422, message: '约束包不合法' },
  E_CONSTRAINT_OVERSIZE: { http: 413, message: '约束包超出预算' },
  E_MEMORY_DEGRADED: { http: 200, message: '记忆官降级，已沿用本地上下文' },
  E_MEMORY_MODEL: { http: 502, message: '记忆模型调用失败' },
  E_MEMORY_FILE_FAILED: { http: 500, message: '记忆文件读写失败' },
  E_PIPELINE_ROLE_MISSING: { http: 409, message: '流水线角色未配置模型' },
  E_PLAN_EMPTY: { http: 200, message: '检索规划为空' },
  E_PLAN_INVALID: { http: 422, message: '检索规划格式不合法' },
  E_PLAN_SKIPPED: { http: 200, message: '本轮跳过检索规划' },

  // ── 文风 ──
  E_STYLE_RISK_SKIPPED: { http: 200, message: '本次未生成文风风险分' },
  E_STYLE_AUTO_REVISE_STOPPED: { http: 200, message: '自动文风修订已停止，保留待合并稿' },
  E_STYLE_DRIFT: { http: 200, message: '本章文风与近几章偏差较大' },
  E_STYLE_SAMPLES_TRIMMED: { http: 200, message: '文风样本已按预算裁剪' },
  E_STYLE_PROVISIONAL_BASELINE: { http: 200, message: '人类语料不足，文风分档为临时结论' },
  E_PLOT_CHANGED: { http: 422, message: '修订改动了剧情，已拒绝' },
  E_REVISE_FAILED: { http: 502, message: '修订模型调用失败' },
  E_SUGGEST_EMPTY: { http: 502, message: '没有可用的改写建议' },

  // ── 章节 / 任务 ──
  E_ACTIVE_TASK_EXISTS: { http: 409, message: '该作品已有同类任务在跑' },
  E_QUEUE_LOST: { http: 200, message: '执行体失联，任务已退回队列' },
  E_TASK_FAILED: { http: 500, message: '任务失败' },
  E_TASK_CANCELED: { http: 200, message: '任务已取消' },
  E_TASK_RETRY_EXHAUSTED: { http: 409, message: '任务重试次数已用尽' },
  E_TASK_UNIT_FAILED: { http: 500, message: '任务单元失败' },
  E_TASK_NOT_RESUMABLE: { http: 409, message: '这类任务不支持继续，请重新发起' },
  E_TASK_REQUEUED: { http: 200, message: '任务已重新排队，稍后由执行器接手' },
  E_USER_PAUSED: { http: 200, message: '作者暂停了任务' },
  E_EMPTY_BODY: { http: 409, message: '正文为空' },
  E_CHAPTER_STALLED: { http: 200, message: '本章可能没有推进主线' },
  E_AUDIT_FAILED: { http: 502, message: '巡检失败' },
  E_AUDIT_INVALID: { http: 422, message: '巡检结果格式不合法' },
  E_AUDIT_SKIPPED: { http: 200, message: '本轮巡检已跳过' },
  E_LLM_CHECK_INVALID: { http: 422, message: '语义校验结果格式不合法' },
  E_LLM_CHECK_SKIPPED: { http: 200, message: '语义校验已跳过' },
  E_CONTINUATION_EMPTY: { http: 422, message: '续写内容为空' },
  E_WORD_TOPUP: { http: 200, message: '本章字数不足，已自动扩写' },
  E_BUDGET_EXCEEDED: { http: 402, message: '超出预算上限' },
  E_USAGE_RECORD_FAILED: { http: 500, message: '用量记账失败' },

  // ── 大纲 ──
  E_OUTLINE_TOO_LARGE: { http: 409, message: '大纲超出单次修订体积上限' },
  E_OUTLINE_INVALID: { http: 422, message: '大纲结构不合法' },

  // ── 参考书 / 检索 / 嵌入 ──
  E_REF: { http: 500, message: '参考书处理失败' },
  E_REF_EMPTY: { http: 422, message: '参考书没有可读正文' },
  E_REF_ENCODING: { http: 422, message: '参考书编码无法识别' },
  E_REF_FORMAT_UNKNOWN: { http: 415, message: '参考书格式无法识别' },
  E_REF_IO: { http: 500, message: '参考书读写失败' },
  E_REF_MISSING_PART: { http: 422, message: '参考书缺少必要部分' },
  E_REF_PARSE_FAILED: { http: 422, message: '参考书解析失败' },
  E_REF_TOO_LARGE: { http: 413, message: '参考书超出体积上限' },
  E_REF_ZIP_ENTRY_MISSING: { http: 422, message: '压缩包内缺少正文条目' },
  E_REF_ZIP_INVALID: { http: 422, message: '压缩包结构不合法' },
  E_REF_EMBED_FAILED: { http: 502, message: '参考书嵌入失败' },
  E_EMBEDDING_DEGRADED: { http: 200, message: '嵌入降级为词法检索' },
  E_EMBEDDING_DIM: { http: 422, message: '嵌入维度不匹配' },
  E_EMBEDDING_MISSING: { http: 409, message: '缺少嵌入向量' },
  E_EMBEDDING_REBUILD_REQUIRED: { http: 409, message: '需要重建嵌入' },
  E_VECTOR_DIM_MISMATCH: { http: 422, message: '向量维度与 schema 不一致' },
  E_RETRIEVAL_GUC: { http: 500, message: '检索参数设置失败' },
  E_RETRIEVAL_SHORTFALL: { http: 200, message: '检索结果不足' },
  E_RERANK_EMPTY: { http: 200, message: '重排没有可用候选' },
  E_RERANK_FAILED: { http: 502, message: '重排失败，已回退 RRF' },
  E_RERANK_TIMEOUT: { http: 504, message: '重排超时，已回退 RRF' },

  // ── 档案 ──
  E_ARCHIVE_CALL: { http: 502, message: '档案抽取模型调用失败' },
  E_ARCHIVE_EMPTY: { http: 422, message: '该章没有可抽取的正文' },
  E_ARCHIVE_PARSE: { http: 422, message: '档案抽取结果解析失败' },
  E_ARCHIVE_UNCHANGED: { http: 200, message: '本章与上一轮抽取一致，复用旧档案' },

  // ── 查资料 ──
  E_RESEARCH_DISABLED: { http: 409, message: '查资料功能未启用' },
  E_RESEARCH_TEST_FAILED: { http: 502, message: '查资料连通性测试失败' },
  E_RESEARCH_UNAVAILABLE: { http: 503, message: '查资料服务不可用' },
  E_RESEARCH_UNCONFIGURED: { http: 503, message: '查资料服务未配置' },
} as const satisfies Record<string, ErrorCodeSpec>;

export type ErrorCode = keyof typeof ERROR_CODES;

/** 错误码 → 作者可读文案（UI 兜底；具体场景可覆盖）。 */
export function userMessageOf(code: string): string | null {
  return (ERROR_CODES as Record<string, ErrorCodeSpec>)[code]?.message ?? null;
}

/** 事件名登记（`events.record({ name })` 的唯一合法集合）。 */
export const EVENT_NAMES = [
  'budget_alert',
  'model_switched',
  'style_risk_computed',
  'style_auto_adopted',
  'style_auto_revise_stopped',
  'style_auto_revise_exhausted',
  'style_revise_overchanged',
  'style_revise_plateau',
  'style_revision_rejected',
  'style_revision_still_flagged',
  'style_window_revised',
  'style_baseline_built',
  'character_voice_built',
  'blind_rating_saved',
  'style_personal_lexicon_proposed',
  'chapter_fulfillment_checked',
  'narrative_diversity_computed',
  'chapter_beats_planned',
  'task_requeued',
  'task_claimed',
  'blind_review_rated',
  'word_topup_adopted',
] as const;

export type EventName = (typeof EVENT_NAMES)[number];

const EVENT_NAME_SET: ReadonlySet<string> = new Set(EVENT_NAMES);

export function isRegisteredEvent(name: string): boolean {
  return EVENT_NAME_SET.has(name);
}
