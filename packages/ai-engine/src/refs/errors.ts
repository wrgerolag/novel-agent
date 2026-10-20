/**
 * 参考书解析的统一错误。
 *
 * code 直接对应错误清单 EX-01（单本失败隔离）：上层按 code 决定能否重试、给什么文案，
 * 而不是靠 message 字符串匹配。
 */

export type RefErrorCode =
  | 'E_REF_EMPTY'
  | 'E_REF_ENCODING'
  | 'E_REF_FORMAT_UNKNOWN'
  | 'E_REF_ZIP_INVALID'
  | 'E_REF_ZIP_ENTRY_MISSING'
  | 'E_REF_MISSING_PART'
  | 'E_REF_TOO_LARGE'
  | 'E_REF_IO';

export class RefParseError extends Error {
  readonly code: RefErrorCode;

  constructor(code: RefErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'RefParseError';
    this.code = code;
  }
}

/** 把任意 catch 到的东西收敛成 RefParseError（保持 code 语义，不吞 Zod/pg 之外的错误）。 */
export function asRefParseError(error: unknown, fallbackCode: RefErrorCode = 'E_REF_IO'): RefParseError {
  if (error instanceof RefParseError) return error;
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code: unknown }).code)
      : '';
  if (code.startsWith('E_REF')) return new RefParseError(code as RefErrorCode, (error as Error).message, { cause: error });
  return new RefParseError(fallbackCode, (error as Error)?.message ?? String(error), { cause: error });
}
