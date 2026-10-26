/**
 * S1-AI-02 参考书解析与切块：结构性验收（不依赖 PG）。
 * 真库写入与性能门槛见 `refs.integration.test.ts`。
 */

import { describe, expect, it } from 'vitest';

import {
  detectChapters,
  matchHeading,
  matchNoticeHeading,
  splitOversizedChapters,
  MAX_TITLE_LEN,
  type DetectedChapter,
} from './chapter-split';
import { chunkDocument, DEFAULT_CHUNK_OVERLAP, DEFAULT_CHUNK_SIZE } from './chunk';
import { countWords, normalizeText, xmlToText } from './text';
import { writeZip } from './zip';
import { extractDocxText } from './formats/docx';
import { decodePlainText, gbkAvailable } from './formats/txt';
import { detectFormat, parseBook } from './parse-ref';
import { RefParseError } from './errors';

const encoder = new TextEncoder();

// ── 章节识别 ────────────────────────────────────────────────────────────────

describe('① 章节标题判定', () => {
  it('四类体例都能识别', () => {
    expect(matchHeading('第一章 夜雨')).toBe('第一章 夜雨');
    expect(matchHeading('第 12 章')).toBe('第 12 章');
    expect(matchHeading('第一百零八回 风雪')).toBe('第一百零八回 风雪');
    expect(matchHeading('楔子')).toBe('楔子');
    expect(matchHeading('尾声')).toBe('尾声');
    expect(matchHeading('Chapter 3 The Road')).toBe('Chapter 3 The Road');
    expect(matchHeading('12、归途')).toBe('12、归途');
  });

  it('标题带句末问号/感叹号仍算标题（网文体例，番茄常见）', () => {
    expect(matchHeading('第4章 被调成什么样子了？')).toBe('第4章 被调成什么样子了？');
    expect(matchHeading('第15章 你这是童养夫吧！')).toBe('第15章 你这是童养夫吧！');
    expect(matchHeading('番外 小猫？')).toBe('番外 小猫？');
  });

  it('正文句以问号结尾但章单位后无分隔 → 仍不算标题', () => {
    expect(matchHeading('第二章里说过的事他记得？')).toBeNull();
    expect(matchHeading('他想起第二章说过的事，是真的吗？')).toBeNull();
  });

  it('负例：正文中提及「第二章」不算标题（不能因为含词组就切章）', () => {
    expect(matchHeading('他忽然想起第二章里那句誓言。')).toBeNull(); // 含句号
    expect(matchHeading('第二章里说过的事，此刻都涌上来。')).toBeNull();
    expect(matchHeading('  ')).toBeNull();
    expect(
      matchHeading(
        `第一章的开头总是这样写${'啊'.repeat(MAX_TITLE_LEN)}`,
      ),
    ).toBeNull(); // 超长
  });

  it('卷名前缀 + 第X章 也算标题（论坛长篇常见体例，此前 28 万字只切出 4 章）', () => {
    expect(matchHeading('【坠落女王】（利维坦的魔女篇）第一章：西部地带')).toBe(
      '【坠落女王】（利维坦的魔女篇）第一章：西部地带',
    );
    expect(matchHeading('【第一卷】第二章 归途')).toBe('【第一卷】第二章 归途');
    expect(matchHeading('[Vol.1] 第 3 章')).toBe('[Vol.1] 第 3 章');
    // 负例：前缀过长 / 段数过多 / 正文句子带括号，都不切
    expect(matchHeading(`【${'啊'.repeat(30)}】第一章 x`)).toBeNull();
    expect(matchHeading('【a】【b】【c】第一章 x')).toBeNull();
    expect(matchHeading('（他顿了顿）第三章的事他还记得。')).toBeNull();
    expect(matchHeading('他说「【第一章】其实是假的」')).toBeNull();
  });

  it('无标题体例 → 整本 1 章；有前导 → idx=0 记为「开篇」', () => {
    const noHeadings = detectChapters('正文第一段。\n正文第二段。', countWords);
    expect(noHeadings).toHaveLength(1);
    expect(noHeadings[0]?.title).toBeNull();

    const withPrelude = detectChapters('作者的话：本书纯属虚构。\n\n第一章 夜雨\n正文。', countWords);
    expect(withPrelude).toHaveLength(2);
    expect(withPrelude[0]?.title).toBe('开篇');
    expect(withPrelude[1]?.title).toBe('第一章 夜雨');
  });

  it('运营性标题单独成章，不再并进上一章尾部', () => {
    const text = '第一章 夜雨\n雨下了一夜。\n上架感言\n这本书要上架了，求月票。\n第二章 归途\n他回来了。';
    const chapters = detectChapters(text, countWords);
    expect(chapters.map((c) => c.title)).toEqual(['第一章 夜雨', '上架感言', '第二章 归途']);
    expect(chapters.map((c) => c.role)).toEqual(['content', 'notice', 'content']);
    // 关键：正文章不再吞掉感言（并进去就再也过滤不掉了）
    const first = chapters[0] as { charStart: number; charEnd: number };
    expect(text.slice(first.charStart, first.charEnd)).not.toContain('求月票');
  });

  it('运营性标题的判据：带章号/带句末标点/番外后记 一律不算', () => {
    expect(matchNoticeHeading('上架感言')).toBe('上架感言');
    expect(matchNoticeHeading('请假条')).toBe('请假条');
    expect(matchNoticeHeading('关于更新的说明')).toBe('关于更新的说明');
    expect(matchNoticeHeading('完本感言')).toBe('完本感言');
    // 下列都是正文/不该切
    expect(matchNoticeHeading('第3章 通知')).toBeNull();
    expect(matchNoticeHeading('求月票！')).toBeNull(); // 正文中间常独立成行
    expect(matchNoticeHeading('番外 小猫')).toBeNull();
    expect(matchNoticeHeading('后记')).toBeNull();
    expect(matchNoticeHeading('他收到通知了吗？')).toBeNull();
  });

  it('扉页元数据判 front_matter，真楔子仍是正文', () => {
    const info =
      '书籍信息\n书名：某书\n作者：某人\n字数：16.4 万字\n章节数：78 章\n【简介】\n一个故事。';
    const withInfo = detectChapters(`${info}\n\n第一章 夜雨\n雨。`, countWords);
    expect(withInfo[0]?.role).toBe('front_matter');
    expect(withInfo[1]?.role).toBe('content');

    const withPrologue = detectChapters('那年冬天很冷。\n\n第一章 夜雨\n雨。', countWords);
    expect(withPrologue[0]?.role).toBe('content');
  });

  it('整本无标题不判 front_matter（否则整本书被排除在召回外）', () => {
    const chapters = detectChapters('书名：某书\n作者：某人\n正文也在这里。', countWords);
    expect(chapters).toHaveLength(1);
    expect(chapters[0]?.role).toBe('content');
  });

  it('超长「感言」按正文处理（误判兜底：正文被划成 notice 才是真损失）', () => {
    const text = `第 1 章 起\n正文。\n上架感言\n${'字'.repeat(4000)}\n第 2 章 承\n正文。`;
    const chapters = detectChapters(text, countWords);
    expect(chapters.find((c) => c.title === '上架感言')?.role).toBe('content');
  });

  it('偏移严格递增且不越界，slice 后能拼回原文', () => {
    const text = '楔子\n甲内容。\n第一章 乙\n乙内容。\n第二章 丙\n丙内容。';
    const chapters = detectChapters(text, countWords);
    expect(chapters).toHaveLength(3); // 无前导 → 楔子 / 第一章 / 第二章
    let prev = 0;
    for (const ch of chapters) {
      expect(ch.charStart).toBeGreaterThanOrEqual(prev);
      expect(ch.charEnd).toBeGreaterThan(ch.charStart);
      expect(ch.charEnd).toBeLessThanOrEqual(text.length);
      prev = ch.charEnd;
    }
    expect(chapters.map((c) => c.idx)).toEqual(chapters.map((_, i) => i));
    expect(chapters[chapters.length - 1]?.charEnd).toBe(text.length);
  });
});

// ── 超长章回退切分（标题体例不规范时的兜底） ──────────────────────────────

describe('①b 超长章回退切分', () => {
  const para = (seed: number, n: number): string =>
    Array.from({ length: n }, (_, i) => `第${seed}段第${i}句的内容在风中散开。`).join('\n');

  it('没有行内标题的超长章按目标段长在行边界切开，偏移连续且拼回原文', () => {
    // 一章 300 字，上限 50 / 目标 20 → 应切成多段
    const text = `第一章 长帖\n${para(1, 30)}`;
    const chapters = detectChapters(text, countWords, { maxWords: 50, targetWords: 20 });
    expect(chapters.length).toBeGreaterThan(3);
    expect(chapters[0]?.title).toBe('第一章 长帖 · 第1段');
    expect(chapters[chapters.length - 1]?.title).toContain('· 第');
    expect(chapters.map((c) => c.idx)).toEqual(chapters.map((_, i) => i));
    expect(chapters[0]?.charStart).toBe(0);
    expect(chapters[chapters.length - 1]?.charEnd).toBe(text.length);
    for (let i = 1; i < chapters.length; i += 1) {
      expect(chapters[i]?.charStart).toBe(chapters[i - 1]?.charEnd);
    }
    // 切口落在段落起点（不切断句子）
    const starts = chapters.slice(1).map((c) => text[c.charStart - 1]);
    expect(starts.every((before) => before === '\n')).toBe(true);
  });

  it('正常体例的书不受影响：每章都在上限内时一段都不加', () => {
    const text = `第一章 起\n${para(1, 6)}\n\n第二章 承\n${para(2, 6)}`;
    const plain = detectChapters(text, countWords);
    const withFallback = detectChapters(text, countWords, { maxWords: 200, targetWords: 60 });
    expect(plain).toHaveLength(2);
    expect(withFallback.map((c) => c.title)).toEqual(['第一章 起', '第二章 承']);
  });

  it('整本只有一行（无行边界）→ 按字符窗口硬切，不留空段', () => {
    const text = `第一章 一行长帖\n${'字'.repeat(300)}`;
    const chapters = detectChapters(text, countWords, { maxWords: 50, targetWords: 20 });
    expect(chapters.length).toBeGreaterThan(3);
    expect(chapters.every((c) => c.charEnd > c.charStart)).toBe(true);
    expect(chapters[chapters.length - 1]?.charEnd).toBe(text.length);
  });

  it('尾部不足目标段长 1/4 时不再切（避免最后一章只剩两句）', () => {
    const long = splitAtTail();
    expect(long).toHaveLength(2);
    expect(long[1]?.wordCount).toBeLessThan(20);
  });

  it('splitOversized=false 时不做回退切分（导入自己稿件的降级链路要看到「整本一章」）', () => {
    const text = `第一章 起\n${'字'.repeat(300)}`;
    const windowed = detectChapters(text, countWords, { maxWords: 50, targetWords: 20 });
    const raw = detectChapters(text, countWords, { maxWords: 50, targetWords: 20, splitOversized: false });
    expect(windowed.length).toBeGreaterThan(3);
    expect(raw).toHaveLength(1);
    expect(raw[0]?.title).toBe('第一章 起');

    // 整本无标题也一样：不切才轮得到「按 3000 字硬切 + 记 import_degraded」
    const noHead = '正文'.repeat(200);
    expect(detectChapters(noHead, countWords, { maxWords: 50, targetWords: 20 }).length).toBeGreaterThan(1);
    expect(detectChapters(noHead, countWords, { splitOversized: false })).toHaveLength(1);
  });

  it('非正文章（notice / front_matter）不参与回退切分', () => {
    const chapters = splitOversizedChapters(
      [
        { idx: 0, title: '上架感言', charStart: 0, charEnd: 200, wordCount: 150, role: 'notice' },
        { idx: 1, title: '书籍信息', charStart: 0, charEnd: 200, wordCount: 150, role: 'front_matter' },
      ],
      '字'.repeat(200),
      countWords,
      { maxWords: 50, targetWords: 20 },
    );
    expect(chapters.map((c) => c.role)).toEqual(['notice', 'front_matter']);
    expect(chapters.map((c) => c.title)).toEqual(['上架感言', '书籍信息']);
  });

  function splitAtTail(): readonly DetectedChapter[] {
    // 65 字正文：目标 20 → 切 2 段后尾部只剩 5 字（< 20/4），不该再切
    const text = `第一章 尾\n${'字'.repeat(65)}\n${'尾'.repeat(5)}`;
    return detectChapters(text, countWords, { maxWords: 20, targetWords: 20 });
  }
});

// ── 切块 ────────────────────────────────────────────────────────────────────

describe('② 切块：500 字 / 80 重叠 / 不跨章', () => {
  const para = (seed: number, n: number): string =>
    Array.from({ length: n }, (_, i) => `第${seed}段第${i}句的内容在风中散开。`).join('');

  const buildBook = (perChapter: number, chapters: number): string => {
    const parts: string[] = [];
    for (let c = 0; c < chapters; c += 1) {
      parts.push(`第${c + 1}章 标题\n${para(c, perChapter)}`);
    }
    return parts.join('\n\n');
  };

  it('每块 ≤ size（按字数口径），且相邻块有重叠但不是整段重复', () => {
    const text = buildBook(40, 3); // 每章约 40 句 ≈ 480 字 → 每章 1–2 块
    const chapters = detectChapters(text, countWords);
    const chunks = chunkDocument(text, chapters);

    expect(chunks.length).toBeGreaterThanOrEqual(3);
    for (const ch of chunks) {
      expect(countWords(ch.body)).toBeLessThanOrEqual(DEFAULT_CHUNK_SIZE + 1);
      expect(ch.charLen).toBe(ch.body.length);
      expect(ch.tokenEst).toBeGreaterThan(0);
    }
    expect(chunks.map((c) => c.idx)).toEqual(chunks.map((_, i) => i));
  });

  it('绝不跨章：同一块的 chapterIdx 唯一，且 body 不越出该章区间', () => {
    const text = buildBook(120, 4);
    const chapters = detectChapters(text, countWords);
    const chunks = chunkDocument(text, chapters);
    for (const chunk of chunks) {
      const chapter = chapters[chunk.chapterIdx];
      expect(chapter).toBeDefined();
      const absStart = text.indexOf(chunk.body);
      expect(absStart).toBeGreaterThanOrEqual(chapter?.charStart ?? 0);
      expect(absStart + chunk.body.length).toBeLessThanOrEqual(chapter?.charEnd ?? 0);
    }
  });

  it('size 的单位是「字」不是「字符」：单块实际字数 ≤ size 且尽量接近', () => {
    // 每个点与 dashes/punct 混合，验证不会因为标点被少算成更短的块
    const sentences = '雨还在下，风把门吹得吱呀响。屋里没人应声，只有炭盆里的火星子在跳。';
    const text = `第一章 夜雨\n${sentences.repeat(30)}`;
    const chapters = detectChapters(text, countWords);
    const chunks = chunkDocument(text, chapters);
    const words = chunks.map((c) => countWords(c.body));
    expect(Math.max(...words)).toBeLessThanOrEqual(DEFAULT_CHUNK_SIZE);
    // 标点不计字：若实现误用字符偏移，最大块字数会明显小于 size（≥10% 差距）
    expect(Math.max(...words)).toBeGreaterThan(DEFAULT_CHUNK_SIZE * 0.9);
  });

  it('重叠区间落在 [1, overlap+容差] 字内（不丢上下文，也不重复过多）', () => {
    const text = buildBook(200, 1);
    const chapters = detectChapters(text, countWords);
    const chunks = chunkDocument(text, chapters);
    expect(chunks.length).toBeGreaterThan(2);

    const first = chunks[0]?.body ?? '';
    const second = chunks[1]?.body ?? '';
    let overlapChars = 0;
    for (let k = Math.min(first.length, second.length); k > 0; k -= 1) {
      if (first.endsWith(second.slice(0, k))) {
        overlapChars = k;
        break;
      }
    }
    expect(overlapChars).toBeGreaterThan(0);
    expect(countWords(second.slice(0, overlapChars))).toBeLessThanOrEqual(DEFAULT_CHUNK_OVERLAP + 40);
  });

  it('整本无章节标题时不退化：单章也能按 size 切完（性能 + 正确性）', () => {
    const text = '他没有说话，只是把灯芯又挑亮了一点。'.repeat(600); // ≈ 1 万字
    const chapters = detectChapters(text, countWords);
    expect(chapters).toHaveLength(1);
    const chunks = chunkDocument(text, chapters);
    expect(chunks.length).toBeGreaterThan(15);
    for (const chunk of chunks) expect(countWords(chunk.body)).toBeLessThanOrEqual(DEFAULT_CHUNK_SIZE);
  });

  it('参数非法立刻报错，不留静默默认值', () => {
    expect(() => chunkDocument('abc', [], { size: 0 })).toThrow(RangeError);
    expect(() => chunkDocument('abc', [], { overlap: DEFAULT_CHUNK_SIZE })).toThrow(RangeError);
  });
});

// ── 文本与编码 ──────────────────────────────────────────────────────────────

describe('③ 文本清洗与编码', () => {
  it('实体还原 + 去标签 + 不可见字符', () => {
    expect(xmlToText('<w:t>A &amp; B</w:t>')).toBe('A & B');
    expect(xmlToText('<!-- 注释 --><p>正文&#20320;</p>')).toBe('正文你');
    expect(normalizeText('a\u200b\r\nb\n\n\n\nc')).toBe('a\nb\n\nc');
  });

  it('字数口径：CJK 逐字、拉丁按词、标点不计', () => {
    expect(countWords('一二三四')).toBe(4);
    expect(countWords('hello world')).toBe(2);
    expect(countWords('。，！？')).toBe(0);
    expect(countWords('奈特 Kaito said OK')).toBe(2 + 3); // 奈特 + Kaito/said/OK
  });

  it('UTF-8 / BOM / UTF-16LE 都能读', () => {
    expect(decodePlainText(encoder.encode('你好'))).toBe('你好');
    expect(decodePlainText(new Uint8Array([0xef, 0xbb, 0xbf, ...encoder.encode('你好')]))).toBe('你好');
    const utf16 = Buffer.from('你好', 'utf16le');
    expect(decodePlainText(new Uint8Array([0xff, 0xfe, ...utf16]))).toBe('你好');
  });

  it('非法 UTF-8 落到 GBK/GB18030；全不可解则抛 E_REF_ENCODING', () => {
    const gbk = new Uint8Array([0xd6, 0xd0, 0xce, 0xc4]); // 中文
    if (gbkAvailable()) {
      expect(decodePlainText(gbk)).toBe('中文');
    } else {
      expect(() => decodePlainText(gbk)).toThrow(/无法识别编码/);
    }
    expect(() => decodePlainText(new Uint8Array([0xff, 0xfe, 0x00]))).not.toThrow(); // UTF-16 分支
    expect(() => decodePlainText(new Uint8Array(0))).toThrow(/为空/);
  });
});

// ── 三格式解析 ──────────────────────────────────────────────────────────────

describe('④ txt / docx / epub 解析', () => {
  const docxXml = `<?xml version="1.0"?>
<w:document><w:body>
  <w:p><w:r><w:t>第一章 夜雨</w:t></w:r></w:p>
  <w:p><w:r><w:t>雨下了整夜。</w:t></w:r><w:r><w:t>他一直没有睡。</w:t></w:r></w:p>
  <w:p><w:r><w:t>第二章 拂晓</w:t></w:r></w:p>
  <w:p><w:r><w:t>天亮时才停。</w:t></w:r></w:p>
</w:body></w:document>`;

  it('docx：同一段落被多个 run 切开也能拼回一句', () => {
    const text = extractDocxText(docxXml);
    expect(text).toContain('雨下了整夜。他一直没有睡。');
    expect(text.split('\n')).toHaveLength(4);
  });

  it('docx 端到端（真实 zip）', async () => {
    const bytes = await writeZip([{ name: 'word/document.xml', data: docxXml }]);
    const book = await parseBook({ bytes, fileName: 'x.docx' });
    expect(book.format).toBe('docx');
    expect(book.chapters.length).toBeGreaterThanOrEqual(2);
    expect(book.chunks.length).toBeGreaterThanOrEqual(1);
  });

  it('epub：按 spine 顺序而不是文件名顺序', async () => {
    const epub = await writeZip([
      { name: 'META-INF/container.xml', data: `<?xml version="1.0"?><container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>` },
      {
        name: 'OEBPS/content.opf',
        data: `<package><manifest>
          <item id="a" href="p003.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="p001.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="b"/><itemref idref="a"/></spine></package>`,
      },
      { name: 'OEBPS/p001.xhtml', data: '<html><body><h1>第一章 夜雨</h1><p>雨下了整夜。</p></body></html>' },
      { name: 'OEBPS/p003.xhtml', data: '<html><body><h1>第二章 拂晓</h1><p>天亮时才停。</p></body></html>' },
    ]);
    const book = await parseBook({ bytes: epub, fileName: 'x.epub' });
    expect(book.format).toBe('epub');
    expect(book.text.indexOf('第一章 夜雨')).toBeLessThan(book.text.indexOf('第二章 拂晓'));
    expect(book.text).toContain('雨下了整夜。\n');
  });

  it('txt 端到端', async () => {
    const book = await parseBook({
      bytes: encoder.encode('第一章 夜雨\n雨下了整夜。\n\n第二章 拂晓\n天亮时才停。'),
      fileName: 'x.txt',
    });
    expect(book.format).toBe('txt');
    expect(book.chapters.length).toBe(2);
  });

  it('格式判定：先看魔数，扩展名与内容不符时报得准', () => {
    expect(detectFormat(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), 'a.docx')).toBe('docx');
    expect(() => detectFormat(new Uint8Array([1, 2, 3]), 'a.docx')).toThrow(/假的 \.docx|下载不完整/);
    expect(() => detectFormat(new Uint8Array([1, 2, 3]), 'a.pdf')).toThrow(/不支持的格式/);
    expect(() => detectFormat(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), 'noext')).toThrow(/扩展名/);
  });
});

// ── 损坏件（EX-01：只失败这一本） ───────────────────────────────────────────

describe('⑤ 损坏件必须给出明确 code，且不被误判为「解析成功 0 章」', () => {
  it.each([
    ['空文件', new Uint8Array(0), 'E_REF_EMPTY'],
    ['乱码 docx（非 zip）', new Uint8Array([1, 2, 3, 4]), 'E_REF_ZIP_INVALID'],
    ['docx 包内缺 document.xml', new Uint8Array([0x50, 0x4b, 0x03, 0x04]), 'E_REF_ZIP_INVALID'],
  ])('%s → %s', async (_label, bytes, code) => {
    await expect(parseBook({ bytes, fileName: 'bad.docx' })).rejects.toMatchObject({ code });
  });

  it('截断的 docx（有 central directory 缺失）→ ZIP_INVALID 而不是静默 0 章', async () => {
    const full = await writeZip([{ name: 'word/document.xml', data: '<w:document/>' }]);
    const truncated = new Uint8Array(full.subarray(0, Math.floor(full.length / 2)));
    await expect(parseBook({ bytes: truncated, fileName: 'cut.docx' })).rejects.toBeInstanceOf(
      RefParseError,
    );
  });

  it('epub 缺 spine/manifest → 不是 md 静默跳过，而是明确报正文为空', async () => {
    const epub = await writeZip([
      { name: 'META-INF/container.xml', data: '<container><rootfiles><rootfile full-path="a.opf"/></rootfiles></container>' },
      { name: 'a.opf', data: '<package><manifest></manifest><spine></spine></package>' },
    ]);
    await expect(parseBook({ bytes: epub, fileName: 'empty.epub' })).rejects.toMatchObject({
      code: 'E_REF_EMPTY',
    });
  });
});
