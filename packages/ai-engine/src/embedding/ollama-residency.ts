/**
 * 本机嵌入模型的显存让位（PRD 附录 · 本机免费模型只复用不抢占）。
 *
 * 为什么要让：主笔与嵌入模型挤同一张显存卡。实测同一批档案抽取，
 * Ollama 载着 `qwen3-embedding:4b`（4.37GB）时单章 225 秒，卸掉后 41–48 秒——
 * 差 4–5 倍。而档案抽取整批**一次都不需要嵌入**（服务端档案路径零 `embed` 调用，
 * 实测把嵌入停掉十分钟也没有任何东西把它载回来）。
 *
 * 写正文那条链路不能这么办：上下文组装要查询向量（`own-recall` / `ref-recall`），
 * 嵌入确实要在跑，所以那里不让位。
 *
 * 只碰本机 Ollama，且只卸调用方点名的那个模型；远端嵌入服务没有「卸模型」这件事。
 * 卸载后不主动预热：Ollama 在下次真实嵌入请求到来时自己把模型载回来，这正是
 * 「等它应该运行时再自动启动」。
 */
'use strict';

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** 回环地址：只有本机的服务才谈得上「让位」。 */
function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
}

/**
 * 从配置里的 OpenAI 兼容地址（`http://127.0.0.1:11434/v1`）推出 Ollama 原生地址
 * （`http://127.0.0.1:11434`）。`keep_alive` 只有原生 `/api/embed` 认，兼容层不转发。
 * 不是回环、不是 http、解析不了 → null（调用方据此什么都不做）。
 */
export function ollamaNativeBaseUrl(embeddingBaseUrl: string | null | undefined): string | null {
  if (typeof embeddingBaseUrl !== 'string' || embeddingBaseUrl.trim() === '') return null;
  let url: URL;
  try {
    url = new URL(embeddingBaseUrl.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!isLoopbackHost(url.hostname)) return null;
  return url.origin;
}

/** 对话模型是否也跑在本机：两边都在本机，才有争抢同一张显存的问题。 */
export function isLocalChatBaseUrl(baseUrl: string | null | undefined): boolean {
  if (typeof baseUrl !== 'string' || baseUrl.trim() === '') return false;
  try {
    return isLoopbackHost(new URL(baseUrl.trim()).hostname);
  } catch {
    return false;
  }
}

/** 该不该让位：主笔在本机 + 嵌入是本机 Ollama + 模型名拿得到。 */
export function shouldParkEmbeddingForLocalWriter(input: {
  readonly chatBaseUrl: string | null | undefined;
  readonly embeddingBaseUrl: string | null | undefined;
  readonly embeddingModel: string | null | undefined;
}): boolean {
  return (
    isLocalChatBaseUrl(input.chatBaseUrl) &&
    ollamaNativeBaseUrl(input.embeddingBaseUrl) !== null &&
    typeof input.embeddingModel === 'string' &&
    input.embeddingModel.trim() !== ''
  );
}

/**
 * 把模型从 Ollama 的显存里放掉（服务本身不停）。
 * 失败只回 `parked:false` + 原因：让位是加速，绝不能把作者的抽取批次弄挂。
 */
export async function parkOllamaEmbedding(deps: {
  readonly embeddingBaseUrl: string | null | undefined;
  readonly model: string;
  readonly fetchImpl?: FetchLike;
  readonly timeoutMs?: number;
}): Promise<{ readonly parked: boolean; readonly note: string }> {
  const nativeBaseUrl = ollamaNativeBaseUrl(deps.embeddingBaseUrl);
  if (nativeBaseUrl === null) return { parked: false, note: '嵌入不是本机 Ollama，不让位' };
  const fetchImpl = deps.fetchImpl ?? ((url, init) => fetch(url, init));
  try {
    const response = await fetchImpl(`${nativeBaseUrl}/api/embed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: deps.model, input: ['unload'], keep_alive: 0 }),
      signal: AbortSignal.timeout(deps.timeoutMs ?? 30_000),
    });
    if (!response.ok) {
      return { parked: false, note: `Ollama 卸载 ${deps.model} 返回 HTTP ${String(response.status)}` };
    }
    return { parked: true, note: `已让 Ollama 卸掉 ${deps.model}，下次嵌入请求会自己载回来` };
  } catch (error) {
    return { parked: false, note: `Ollama 卸载 ${deps.model} 失败：${(error as Error).message.slice(0, 160)}` };
  }
}
