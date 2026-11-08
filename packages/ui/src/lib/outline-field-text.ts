/**
 * 大纲字段的展示格式化（候选面板 / 修订 diff / L0 表单共用）。
 *
 * 为什么需要：L0 的十字段只有 key 的约定，没有形状约定。模型实际会给出
 * `mainCharacters: [{name, role, description}]`、`{女主: "...", 男主: "..."}`
 * 或纯字符串三种形态；直接 `String(value)` 会把数组对象变成 `[object Object]`，
 * 直接 `JSON.stringify` 又会把整段 JSON 摊在页面上（2026-11-03 实测三份候选三种形态）。
 *
 * 口径：
 * - 人物项优先取 name + role，没有 name 才退化成「键：值」；
 * - 不做静默截断以外的加工，不改数据，只影响显示；
 * - 表单场景要的是可回填的纯文本，空值返回空串而不是「—」。
 */
'use strict';

const DEFAULT_MAX = 240;
const INLINE_MAX = 80;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function scalar(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

/** 单个人物：`林渊（男主）`；没有 name 时取前两组键值。 */
function personText(value: unknown, max: number): string {
  if (!isRecord(value)) return toText(value, max);
  const name = scalar(value['name'] ?? value['姓名'] ?? value['title']);
  const role = scalar(value['role'] ?? value['角色'] ?? value['身份']);
  if (name !== '') return clip(role === '' ? name : `${name}（${role}）`, max);
  const parts = Object.entries(value)
    .map(([key, item]) => {
      const text = toText(item, INLINE_MAX);
      return text === '' ? '' : `${key}：${text}`;
    })
    .filter((item) => item !== '');
  return clip(parts.slice(0, 2).join('；'), max);
}

/** 无固定形状的对象：`女主：…；男主：…`，不用 JSON.stringify。 */
function recordText(value: Record<string, unknown>, max: number): string {
  return clip(
    Object.entries(value)
      .map(([key, item]) => {
        const text = toText(item, INLINE_MAX);
        return text === '' ? '' : `${key}：${text}`;
      })
      .filter((item) => item !== '')
      .join('；'),
    max,
  );
}

function toText(value: unknown, max: number): string {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) {
    const parts = value
      .map((item) => (isRecord(item) ? personText(item, max) : toText(item, INLINE_MAX)))
      .filter((item) => item !== '');
    return clip(parts.join('、'), max);
  }
  if (isRecord(value)) return recordText(value, max);
  return clip(scalar(value), max);
}

/** 展示用：空值给「—」，避免界面上出现空白格。 */
export function formatOutlineField(value: unknown, max = DEFAULT_MAX): string {
  const text = toText(value, max);
  return text === '' ? '—' : text;
}

/** 表单回填用：空值给空串；数组/对象也能落成可读文本，不再出现 `[object Object]`。 */
export function formatOutlinePlainText(value: unknown, max = DEFAULT_MAX): string {
  if (Array.isArray(value)) {
    return clip(
      value
        .map((item) => (isRecord(item) ? personText(item, max) : toText(item, INLINE_MAX)))
        .filter((item) => item !== '')
        .join('、'),
      max,
    );
  }
  if (isRecord(value)) return recordText(value, max);
  return scalar(value);
}

/**
 * 人物列表（表单专用）：只取名字，和保存时的 `split(/[、,，]/)` 对称。
 * 对象形态没有名字可取，退回键名（`女主、男主`）。
 */
export function formatOutlinePeople(value: unknown): string {
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (!isRecord(item)) return scalar(item);
        return scalar(item['name'] ?? item['姓名'] ?? item['title']);
      })
      .filter((item) => item !== '')
      .join('、');
  }
  if (isRecord(value)) return Object.keys(value).filter((key) => key.trim() !== '').join('、');
  return scalar(value);
}
