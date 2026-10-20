/**
 * SSE 解析（ADR-08 / OpenAI 兼容流式协议）。
 *
 * 只做一件事：把 `ReadableStream<Uint8Array>` 切成 `data:` 帧。
 * 三个必须处理的现实：
 * - 帧可能被**任意切分**（一个 TCP 包不含完整帧）→ 用缓冲区拼接，不能按 chunk 逐条解析；
 * - 行尾可能是 `\r\n`（部分代理会改写）；
 * - `[DONE]` 是终止标记，不是 JSON。
 */
'use strict';

export interface SseEvent {
  readonly event: string | null;
  readonly data: string;
}

/** 逐帧产出（生成器：内存占用与帧长同阶，不缓存整段流）。 */
export async function* parseSse(
  stream: ReadableStream<Uint8Array>,
): AsyncGenerator<SseEvent, void, undefined> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      // 帧分隔：空行（\n\n 或 \r\n\r\n）
      for (;;) {
        const match = /\r?\n\r?\n/.exec(buffer);
        if (match === null) break;
        const rawFrame = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        const parsed = parseFrame(rawFrame);
        if (parsed !== null) yield parsed;
      }
    }
    // 收尾：末尾没有空行的残帧也要吐出来（否则最后一帧的正文会丢）
    buffer += decoder.decode();
    const tail = parseFrame(buffer);
    if (tail !== null) yield tail;
  } finally {
    reader.releaseLock();
  }
}

/** 解析单个帧块（多行 data 用 \n 拼接，符合 SSE 规范）。 */
export function parseFrame(raw: string): SseEvent | null {
  let event: string | null = null;
  const dataLines: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line === '' || line.startsWith(':')) continue; // 注释行（保活心跳）
    if (line.startsWith('event:')) {
      event = line.slice('event:'.length).trim();
      continue;
    }
    if (line.startsWith('data:')) {
      dataLines.push(line.slice('data:'.length).replace(/^ /, ''));
      continue;
    }
    // 其余字段（id:/retry:）本项目不用，忽略
  }
  if (dataLines.length === 0) return null;
  return { event, data: dataLines.join('\n') };
}
