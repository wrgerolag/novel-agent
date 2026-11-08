/**
 * 任务类型的中文名。
 *
 * 任务中心原来直接渲染 `task.type`：`sequel_analyze` / `fusion_plan_generate` 这类
 * 动辄几十分钟的任务，作者看到的是英文标识符，既不知道在等什么，也不知道能不能中止。
 * 认不出的类型原样返回——宁可露出原词，也不要编一个像中文的假名字。
 */
const TASK_TYPE_LABELS: Readonly<Record<string, string>> = {
  archive_extract: '档案抽取',
  archive_quick_extract: '抽样建档',
  audit: '全书巡检',
  chapter_write: '章节生成',
  chapter_write_batch: '批量写章',
  chapter_write_retry_case: '批量写章（重试单章）',
  consistency_check: '一致性体检',
  fusion_plan_generate: '融合方案生成',
  memory_refresh: '记忆文件刷新',
  outline_generate: '大纲生成',
  outline_candidates: '大纲候选',
  outline_candidates_generate: '大纲候选',
  outline_expand_generate: '大纲展开',
  outline_fill_gaps: '章纲补缺',
  outline_refine_generate: '大纲修订',
  outline_research: '大纲查资料',
  outline_verify: '大纲核实',
  prompt_ab: '提示词 A/B',
  ref_parse: '参考书解析',
  sequel_analyze: '续写分析',
};

export function taskTypeLabel(type: string): string {
  return TASK_TYPE_LABELS[type] ?? type;
}
