/**
 * Key 形状体检（纯本地判定，不发请求）：挡住「一眼就不可能是密钥」的输入。
 *
 * 起因（2026-11-03 实踩）：用户把账单/控制台里那串**纯数字的 API Key ID**（如 8486233）
 * 当成了 Key 值填进去，上游回 `401 invalid_api_key`。这句话本身没错，但它不区分
 * 「Key 打错」和「填的根本不是 Key」，用户只能一轮轮试。
 *
 * 这里只拦**无歧义**的形态，不做「必须 sk- 开头」这类硬规则：
 * 各家 Key 形态不同（百炼/DeepSeek 是 sk-，智谱是 `id.secret`，本机服务可以没有 Key），
 * 误判比不判更烦人。
 */
'use strict';

export type KeyShapeCode = 'KEY_HAS_SPACE' | 'KEY_IS_ID' | 'KEY_MASKED' | 'KEY_IS_ACCESSKEY';

export interface KeyShapeProblem {
  readonly code: KeyShapeCode;
  readonly message: string;
}

/** 控制台列表里的打码符号。 */
const MASK_PATTERN = /[*•…]/u;

/** 空串返回 `null`：本机服务无鉴权是合法配置，由调用方决定是否必填。 */
export function inspectKeyShape(key: string): KeyShapeProblem | null {
  if (key === '') return null;

  const spaceIndex = [...key].findIndex((char) => /\s/u.test(char));
  if (spaceIndex !== -1) {
    return {
      code: 'KEY_HAS_SPACE',
      message:
        `Key 第 ${String(spaceIndex + 1)} 个字符是空白（空格/换行/制表符）——密钥里不会有空白，` +
        '多半是复制时带进了换行、或把「Key 名 + Key 值」两列一起粘了。请只保留那串密钥本身。',
    };
  }

  if (/^\d+$/u.test(key)) {
    return {
      code: 'KEY_IS_ID',
      message:
        `Key 是 ${String(key.length)} 位纯数字：这是控制台/账单里的 API Key「ID」，不是 Key 值。` +
        '百炼的 Key 值以 sk- 开头，且只在「创建成功」的弹窗里完整显示一次；列表页看到的是脱敏值。' +
        '请到 API-KEY 页面新建一个 Key，当场复制弹窗里的完整字符串（或从当初保存的文本里取）。',
    };
  }

  if (MASK_PATTERN.test(key)) {
    return {
      code: 'KEY_MASKED',
      message:
        'Key 里含打码符号（* / • / …）：你复制到的是列表里的脱敏值，不是真 Key。' +
        '脱敏值无法还原，需要新建一个 Key 并在弹窗里复制完整值。',
    };
  }

  if (/^LTAI/u.test(key)) {
    return {
      code: 'KEY_IS_ACCESSKEY',
      message:
        'Key 以 LTAI 开头：这是阿里云 AccessKey ID（RAM 用），不是模型服务的 API Key。' +
        '模型调用要用以 sk- 开头的百炼 API Key。',
    };
  }

  return null;
}
