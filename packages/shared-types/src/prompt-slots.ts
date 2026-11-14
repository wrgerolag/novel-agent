/**
 * 提示词模板槽位的公共常量（P0-3）。
 *
 * 放在 shared-types 是因为 UI 只能依赖本包（架构 §3.2 规则①），而服务端
 * 也需要同一套默认值；避免两边各写一份「L4 默认选中哪个 key」而再次漂移。
 * 完整的模板注册表在 `@novel/prompt-kit`（P0-1），本文件只放跨包的默认选择口径。
 */

/** 每层默认选中的模板 key。L4 必须是章节主笔模板，不能让排序第一的拍点模板顶上。 */
export const DEFAULT_PROMPT_KEY_BY_LAYER: Readonly<Record<string, string>> = {
  L1: 'L1.system',
  L2: 'L2.style',
  L3: 'L3.samples',
  L4: 'L4.chapter_draft',
  L5: 'L5.negative',
  L6: 'L6.detection',
  L7: 'L7.eval',
};

/** A/B 对比只针对章节主笔模板的版本，不再按 layer 取第一条。 */
export const AB_TEMPLATE_KEY = 'L4.chapter_draft';
