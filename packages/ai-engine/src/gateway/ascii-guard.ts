/**
 * 配置值里的「坏字符」闸门：Key / baseUrl 只允许半角 ASCII。
 *
 * 起因（2026-11-02 实踩）：配 qwen-long 时 Key 里混进一个全角冒号「：」。
 * Node 的 fetch 在设 header 时要把值转 ByteString，非 Latin-1 字符会直接抛
 * `TypeError: Cannot convert argument to a ByteString … index 11 … 65306`，
 * 而这个 TypeError 又被 `classifyFetchFailure` 兜成 `E_UPSTREAM`「模型服务不可达」——
 * 界面上看着像断网，实际一个字都没发出去（index 11 = `Bearer ` 7 个字符 + Key 第 5 个）。
 *
 * 所以：**发请求前先扫一遍**，把「第几个字符、是什么字符、该改成什么」直说。
 * 输入法打出的标点（：，；／＝“”）是最常见的来源，报错里点名比让人猜有用得多。
 */
'use strict';

import { ModelGatewayError } from './errors';

/** 一个非法字符（0 基下标与 Node 报错里的 index 同口径）。 */
export interface BadChar {
  /** 0 基下标。 */
  readonly index: number;
  /** 1 基序号（给人看的「第几个字符」）。 */
  readonly position: number;
  readonly char: string;
  /** 形如 `U+FF1A`。 */
  readonly codePoint: string;
  /** 认得出的全角/中文标点给一句改法，认不出就是空串。 */
  readonly hint: string;
}

/** 常见误输入的字符 → 改法。键是码点。 */
const HINTS: Readonly<Record<number, string>> = {
  0xff1a: '全角冒号，Key 里应是半角「:」',
  0xff1b: '全角分号，应是半角「;」',
  0xff0c: '全角逗号，应是半角「,」',
  0xff0e: '全角句点，应是半角「.」',
  0xff0f: '全角斜杠，应是半角「/」',
  0x2044: '分数斜杠，应是半角「/」',
  0xff1d: '全角等号，应是半角「=」',
  0xff02: '全角引号，应是半角「"」',
  0xff08: '全角左括号，应是半角「(」',
  0xff09: '全角右括号，应是半角「)」',
  0xff3f: '全角问号，应是半角「?」',
  0x3000: '全角空格，应删掉',
  0x3002: '中文句号「。」，Key 里不该有',
  0x2018: '中文左单引号，应是半角「\'」',
  0x2019: '中文右单引号，应是半角「\'」',
  0x201c: '中文左双引号，应是半角「"」',
  0x201d: '中文右双引号，应是半角「"」',
};

function formatCodePoint(codePoint: number): string {
  return `U+${codePoint.toString(16).toUpperCase().padStart(4, '0')}`;
}

/**
 * 找出第一个「放不进 HTTP 头」的字符（码点 > 0x7E，或除制表符外的控制字符）。
 * 纯 ASCII 返回 `null`；空串也返回 `null`（空 Key = 本机无鉴权，是合法配置）。
 */
export function findBadChar(value: string): BadChar | null {
  for (let index = 0; index < value.length; index += 1) {
    const codePoint = value.codePointAt(index) ?? 0;
    const size = codePoint > 0xffff ? 2 : 1;
    const acceptable = codePoint >= 0x20 ? codePoint <= 0x7e : codePoint === 0x09;
    if (!acceptable) {
      return {
        index,
        position: index + 1,
        char: value.slice(index, index + size),
        codePoint: formatCodePoint(codePoint),
        hint: HINTS[codePoint] ?? '',
      };
    }
    index += size - 1;
  }
  return null;
}

/**
 * 全角标点 → 半角（Key / baseUrl 的合法字符集只有 ASCII）。
 *
 * 只收「打错也一定是想打这个半角字符」的映射：冒号、斜杠、点、等号这类。
 * **不转发空格与引号/括号**——那些更可能是粘错整段文本，交给 `assertAsciiConfig` 报出来，
 * 比悄悄猜一个值安全。
 */
const FULLWIDTH_TO_ASCII: ReadonlyMap<number, string> = new Map<number, string>([
  [0xff1a, ':'], // ：
  [0xff1b, ';'], // ；
  [0xff0c, ','], // ，
  [0x3002, '.'], // 。
  [0xff0e, '.'], // ．
  [0xff0f, '/'], // ／
  [0xff3c, '\\'], // ＼
  [0xff1d, '='], // ＝
  [0xff0d, '-'], // －
  [0xff3f, '_'], // ＿
  [0xff1f, '?'], // ？
  [0xff06, '&'], // ＆
  [0xff05, '%'], // ％
  [0xff0b, '+'], // ＋
  [0xff20, '@'], // ＠
  [0xff5c, '|'], // ｜
]);

/**
 * 把全角标点拉回半角（不改空白，见上）。
 * 只对「确实含坏字符」的输入走慢路径：绝大多数 Key 原样返回，零开销。
 */
export function normalizeAsciiPunctuation(value: string): string {
  if (findBadChar(value) === null) return value;
  let out = '';
  for (const char of value) {
    out += FULLWIDTH_TO_ASCII.get(char.codePointAt(0) ?? 0) ?? char;
  }
  return out;
}

/** 拼一句能直接照着改的报错文案。 */
export function badCharMessage(label: string, bad: BadChar): string {
  const detail = bad.hint === '' ? bad.codePoint : `${bad.codePoint}，${bad.hint}`;
  return (
    `${label} 第 ${String(bad.position)} 个字符是「${bad.char}」（${detail}），不是半角 ASCII。` +
    '这种字符放不进 HTTP 头，Node 在发请求前就会抛 TypeError，' +
    '所以报出来是「模型服务不可达」，其实请求根本没发出去。' +
    '请重新粘贴这一项（多半是中文输入法的标点混进去了）。'
  );
}

/**
 * 断言配置值是「HTTP 头安全」的。
 * Key 混了坏字符 → `E_KEY_INVALID`（配置问题，重试无意义）；baseUrl → `E_UPSTREAM`。
 */
export function assertAsciiConfig(
  label: string,
  value: string,
  code: 'E_KEY_INVALID' | 'E_UPSTREAM' = 'E_KEY_INVALID',
): void {
  const bad = findBadChar(value);
  if (bad !== null) throw new ModelGatewayError(code, badCharMessage(label, bad));
}
