/**
 * OpenAI 兼容 Files API 适配器（S2-API-03）。
 *
 * 记忆官需要「把全书上传成 file-id，再从 file-id 读」；不同厂商字段有差异，
 * 这里只实现 OpenAI 兼容的最小子集：
 * - 上传：`POST {baseUrl}/files`，multipart：`file` + `purpose=file-extract`
 * - 删除：`DELETE {baseUrl}/files/{id}`（404 视为已删除）
 *
 * 结构上与 `MemoryFileAdapter` 一致（鸭子类型），便于 `packages/server` 注入。
 * 失败一律抛 `Error`，由上层转成降级（记忆官）或 502（手动刷新）。
 */
'use strict';

export interface FileAdapter {
  uploadFile(input: {
    readonly name: string;
    readonly content: string;
    readonly contentHash: string;
  }): Promise<{ readonly fileId: string }>;
  deleteFile(fileId: string): Promise<void>;
}

export interface OpenAiCompatibleFileAdapterOptions {
  readonly baseUrl: string;
  readonly apiKey: string;
  /** 上传用途；默认 `file-extract`（Qwen/DeepSeek 兼容）；OpenAI 需要 `assistants`。 */
  readonly purpose?: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

function trimSlash(value: string): string {
  return value.endsWith('/') ? value.replace(/\/+$/u, '') : value;
}

async function readError(response: Response): Promise<string> {
  const text = await response.text().catch(() => '');
  return `${String(response.status)} ${text.slice(0, 200)}`.trim();
}

export function createOpenAiCompatibleFileAdapter(
  options: OpenAiCompatibleFileAdapterOptions,
): FileAdapter {
  const fetchImpl = options.fetchImpl ?? fetch;
  const base = trimSlash(options.baseUrl);
  const timeoutMs = options.timeoutMs ?? 60_000;
  const purpose = options.purpose ?? 'file-extract';

  async function call(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetchImpl(url, {
        ...init,
        headers: { authorization: `Bearer ${options.apiKey}`, ...(init.headers ?? {}) },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async uploadFile(input) {
      const form = new FormData();
      form.append('file', new Blob([input.content], { type: 'text/plain' }), input.name);
      form.append('purpose', purpose);
      const response = await call(`${base}/files`, { method: 'POST', body: form });
      if (!response.ok) throw new Error(`文件上传失败：${await readError(response)}`);
      const body = (await response.json().catch(() => null)) as { id?: unknown } | null;
      const fileId = typeof body?.id === 'string' ? body.id.trim() : '';
      if (fileId === '') throw new Error('文件上传响应缺少 id');
      return { fileId };
    },

    async deleteFile(fileId) {
      const response = await call(`${base}/files/${encodeURIComponent(fileId)}`, { method: 'DELETE' });
      // 404 = 已不存在，按成功处理（幂等删除）。
      if (!response.ok && response.status !== 404) {
        throw new Error(`文件删除失败：${await readError(response)}`);
      }
    },
  };
}
