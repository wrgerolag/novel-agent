/**
 * ScriptedFetch —— 网络 seam 替身（S1-QA-06；支撑 EX-04/EX-06、
 * 故障切换、限流、中途截断）。
 *
 * 剧本按队列消费；每次 fetch 计一次调用（断言「真实网络调用 0 次」）。
 */
'use strict';

import type { FetchStub } from '../types';

/** 剧本条目。 */
type Script =
  | { readonly kind: 'response'; readonly status: number; readonly body: string; readonly headers?: Record<string, string> }
  | { readonly kind: 'timeout'; readonly delayMs: number }
  | { readonly kind: 'truncated'; readonly body: string; readonly cutAt: number };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class ScriptedFetch implements FetchStub {
  private readonly queue: Script[] = [];
  private callCount = 0;
  private lastUrl: string | null = null;

  /** 正常 JSON 响应（默认 200）。 */
  pushJson(body: unknown, status = 200): this {
    this.queue.push({ kind: 'response', status, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
    return this;
  }

  /** 纯文本响应。 */
  pushText(text: string, status = 200): this {
    this.queue.push({ kind: 'response', status, body: text });
    return this;
  }

  /** 超时（fetch 抛 TypeError，与 undici 行为一致）。 */
  pushTimeout(delayMs = 20): this {
    this.queue.push({ kind: 'timeout', delayMs });
    return this;
  }

  /** 限流 429。 */
  pushRateLimit(): this {
    return this.pushJson({ error: { code: 'E_RATE_LIMIT' } }, 429);
  }

  /** 上游 502。 */
  pushServerError(): this {
    return this.pushJson({ error: { code: 'E_UPSTREAM' } }, 502);
  }

  /** 中途截断（流式读到一半报错）。 */
  pushTruncated(body: string, cutAt: number): this {
    this.queue.push({ kind: 'truncated', body, cutAt });
    return this;
  }

  /** 已消费的调用次数（含失败）。 */
  calls(): number {
    return this.callCount;
  }

  /** 最后一次请求的 URL。 */
  lastRequestUrl(): string | null {
    return this.lastUrl;
  }

  /** 剩余剧本数。 */
  pending(): number {
    return this.queue.length;
  }

  async fetch(input: string | URL | globalThis.Request, init?: RequestInit): Promise<Response> {
    void init;
    this.callCount += 1;
    this.lastUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const script = this.queue.shift();
    if (script === undefined) {
      throw new Error('ScriptedFetch：剧本已耗尽（请在测试中补充 pushXxx）');
    }
    if (script.kind === 'timeout') {
      await sleep(script.delayMs);
      throw new TypeError('fetch failed（ScriptedFetch 模拟超时）');
    }
    if (script.kind === 'truncated') {
      const encoder = new TextEncoder();
      // 关键：**先交付前缀，再在下次 pull 时报错**。
      // 若在 start() 里「enqueue 后立刻 error」，WHATWG 流会丢弃已入队的分片，
      // 读取方永远拿不到 partialText —— 那就测不出「EX-06 保留已上屏内容」。
      let delivered = false;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!delivered) {
            delivered = true;
            controller.enqueue(encoder.encode(script.body.slice(0, script.cutAt)));
            return;
          }
          controller.error(new Error('ScriptedFetch：流中途截断'));
        },
      });
      return new Response(stream, { status: 200 });
    }
    return new Response(script.body, { status: script.status, headers: script.headers ?? {} });
  }
}
