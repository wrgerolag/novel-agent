/**
 * 查资料适配器单测（FR-24；设计 §4/§10）。
 * 硬纪律：全走 fetch 替身，0 真实网络；每查询只发 1 次请求（只取摘要，不二次抓结果页）。
 * 重点验证：bing 解析 li.b_algo、baidu **只过滤广告位标记**（不误伤含「广告」一词的有机结果）、
 * tavily 需 Key、超时/HTTP 错误码映射、limit 截断。
 */
import { describe, expect, it } from 'vitest';
import { ScriptedFetch } from '@novel/storage/probes/fakes';
import type { FetchStub } from '@novel/storage';
import {
  createBaiduHtmlSearcher,
  createBingHtmlSearcher,
  createResearchSearcher,
  createTavilySearcher,
  isBaiduAdBlock,
  parseBaiduResults,
  parseBingResults,
  parseTavilyResults,
} from './index';
import { decodeEntities, firstAnchor, stripTags } from './html';

const BING_HTML = `
<ol id="b_results">
<li class="b_algo"><h2><a href="https://example.com/a">宋代饮食</a></h2>
  <div class="b_caption"><p>宋代城市饮食业繁荣，夜市兴盛。</p></div></li>
<li class="b_algo"><h2><a href="https://example.com/b">东京梦华录 &amp; 汴京</a></h2>
  <div class="b_caption"><p>《东京梦华录》记载北宋汴京风俗。</p></div></li>
<li class="b_algo"><h2>无链接块</h2><p>没有锚</p></li>
</ol>`;

const BAIDU_HTML = `
<div id="content_left">
<div class="result c-container" id="1"><h3 class="c-title"><a href="https://www.baidu.com/link?url=aaa">宋代夜市</a></h3>
  <div class="c-abstract">宋代夜市开到三更。</div></div>
<div class="result c-container ec_tuiguang" id="2" data-tuiguang="x"><h3><a href="https://ad.example.com">推广标题</a></h3>
  <div class="c-abstract">推广摘要</div></div>
<div class="result c-container" id="3"><h3><a href="https://example.com/c">广告业历史</a></h3>
  <div class="c-abstract">中国广告业历史悠久，宋代已有招牌广告。</div></div>
<div class="c-container" id="4"><h3><a href="https://ad2.example.com">某推广</a><span class="c-icon-ad">广告</span></h3>
  <div class="c-abstract">另一个广告位</div></div>
</div>`;

describe('① 纯解析助手', () => {
  it('decodeEntities：命名与数字实体', () => {
    expect(decodeEntities('a &amp; b &#39;c&#39; &lt;d&gt; &#x4E2D;')).toBe("a & b 'c' <d> 中");
  });

  it('stripTags：去脚本/标签、折叠空白', () => {
    expect(stripTags('<p>甲</p><script>bad()</script>  乙\n丙')).toBe('甲 乙 丙');
  });

  it('firstAnchor：取首个有效锚，跳过 javascript: 与空 href', () => {
    expect(firstAnchor('<a href="javascript:x">坏</a><a href="">空</a><a href="https://ok">好</a>')).toEqual({
      href: 'https://ok',
      text: '好',
    });
    expect(firstAnchor('<p>无锚</p>')).toBeNull();
  });
});

describe('② bing-html', () => {
  it('解析 li.b_algo：标题/链接/摘要，无锚块跳过，实体解码', () => {
    const hits = parseBingResults(BING_HTML, 5);
    expect(hits).toHaveLength(2);
    expect(hits[0]).toEqual({
      title: '宋代饮食',
      url: 'https://example.com/a',
      snippet: '宋代城市饮食业繁荣，夜市兴盛。',
    });
    expect(hits[1]?.title).toBe('东京梦华录 & 汴京');
  });

  it('limit 截断；空页返回空数组', () => {
    expect(parseBingResults(BING_HTML, 1)).toHaveLength(1);
    expect(parseBingResults('<html></html>', 5)).toEqual([]);
  });

  it('只发 1 次请求（不二次抓结果页），URL 带编码查询', async () => {
    const scripted = new ScriptedFetch().pushText(BING_HTML);
    const searcher = createBingHtmlSearcher({ fetchStub: scripted, baseUrl: 'https://www.bing.com' });
    const hits = await searcher.search('宋代 夜市', 5);
    expect(scripted.calls()).toBe(1);
    expect(scripted.lastRequestUrl()).toContain('q=%E5%AE%8B%E4%BB%A3%20%E5%A4%9C%E5%B8%82');
    expect(hits).toHaveLength(2);
    expect(searcher.provider).toBe('bing-html');
  });

  it('HTTP 502 → E_UPSTREAM；超时 → E_MODEL_TIMEOUT（复用网关映射）', async () => {
    const searcher = (stub: FetchStub) => createBingHtmlSearcher({ fetchStub: stub });
    await expect(searcher(new ScriptedFetch().pushServerError()).search('x', 5)).rejects.toMatchObject({
      code: 'E_UPSTREAM',
    });
    await expect(searcher(new ScriptedFetch().pushTimeout()).search('x', 5)).rejects.toMatchObject({
      code: 'E_MODEL_TIMEOUT',
    });
  });
});

describe('③ baidu-html：只过滤广告位标记', () => {
  it('过滤 data-tuiguang / 推广 class / 广告标签，保留有机结果', () => {
    const hits = parseBaiduResults(BAIDU_HTML, 5);
    expect(hits.map((h) => h.title)).toEqual(['宋代夜市', '广告业历史']);
    expect(hits[0]?.snippet).toBe('宋代夜市开到三更。');
  });

  it('含「广告」一词的有机结果不被误伤（去广告 ≠ 内容审查）', () => {
    const organic = '<div class="result c-container"><h3><a href="https://x">广告业历史</a></h3><div class="c-abstract">宋代已有招牌广告。</div></div>';
    expect(isBaiduAdBlock(organic)).toBe(false);
    expect(parseBaiduResults(organic, 5)).toHaveLength(1);
  });

  it('isBaiduAdBlock：三类广告标记命中', () => {
    expect(isBaiduAdBlock('<div data-tuiguang="1">x</div>')).toBe(true);
    expect(isBaiduAdBlock('<div class="ec_tuiguang">x</div>')).toBe(true);
    expect(isBaiduAdBlock('<span class="c-icon-ad">广告</span>')).toBe(true);
    expect(isBaiduAdBlock('<div class="result">正常</div>')).toBe(false);
  });

  it('只发 1 次请求，URL 带编码查询', async () => {
    const scripted = new ScriptedFetch().pushText(BAIDU_HTML);
    const searcher = createBaiduHtmlSearcher({ fetchStub: scripted });
    const hits = await searcher.search('宋代 夜市', 5);
    expect(scripted.calls()).toBe(1);
    expect(scripted.lastRequestUrl()).toContain('wd=%E5%AE%8B%E4%BB%A3');
    expect(hits).toHaveLength(2);
    expect(searcher.provider).toBe('baidu-html');
  });
});

describe('④ tavily：需 Key、JSON 协议', () => {
  it('无 Key → E_KEY_INVALID，且 0 次请求', async () => {
    const scripted = new ScriptedFetch();
    await expect(createTavilySearcher({ fetchStub: scripted }).search('x', 5)).rejects.toMatchObject({
      code: 'E_KEY_INVALID',
    });
    expect(scripted.calls()).toBe(0);
  });

  it('有 Key：解析 results、带 Bearer 头、只发 1 次请求', async () => {
    const headers: Array<Record<string, string>> = [];
    let calls = 0;
    const capture: FetchStub = {
      async fetch(_input, init) {
        calls += 1;
        headers.push(Object.fromEntries(new Headers(init?.headers).entries()));
        return new Response(
          JSON.stringify({
            results: [
              { title: 'T1', url: 'https://t1', content: 'C1' },
              { title: 'T2', url: 'https://t2', content: 'C2' },
              { title: '', url: 'https://t3', content: '缺标题跳过' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    };
    const searcher = createTavilySearcher({ fetchStub: capture, apiKey: 'tvly-test' });
    const hits = await searcher.search('宋代 夜市', 5);
    expect(calls).toBe(1);
    expect(headers[0]?.['authorization']).toBe('Bearer tvly-test');
    expect(hits).toEqual([
      { title: 'T1', url: 'https://t1', snippet: 'C1' },
      { title: 'T2', url: 'https://t2', snippet: 'C2' },
    ]);
    expect(searcher.provider).toBe('tavily');
  });

  it('parseTavilyResults：limit 截断、缺字段跳过', () => {
    expect(
      parseTavilyResults({ results: [{ title: 'A', url: 'https://a', content: 'x' }] }, 0),
    ).toEqual([]);
    expect(parseTavilyResults({}, 5)).toEqual([]);
  });

  it('401 → E_KEY_INVALID（复用网关映射）', async () => {
    const scripted = new ScriptedFetch().pushJson({ error: 'bad key' }, 401);
    await expect(
      createTavilySearcher({ fetchStub: scripted, apiKey: 'tvly-x' }).search('x', 5),
    ).rejects.toMatchObject({ code: 'E_KEY_INVALID' });
  });
});

describe('⑤ 装配工厂', () => {
  it('按 provider 分派到对应适配器', () => {
    expect(createResearchSearcher('bing-html').provider).toBe('bing-html');
    expect(createResearchSearcher('baidu-html').provider).toBe('baidu-html');
    expect(createResearchSearcher('tavily').provider).toBe('tavily');
  });
});