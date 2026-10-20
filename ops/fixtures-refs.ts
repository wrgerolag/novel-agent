/**
 * 参考书语料工厂（S1-QA-04 的 ②③ 项，为 S1-AI-02 提供验收载体）。
 *
 * 三条设计要求：
 * 1. **固定 seed，字节可复现**：同一命令两次跑出的文件 sha256 必须一致，否则
 *    「章节数与金标准误差 ≤5%」这类断言在别人机器上无法复现；
 * 2. **金标准（gold.json）必须来自生成器自身的记账**，而不是「跑一遍解析器把结果写进去」——
 *    后者等于用被测实现给自己打分；
 * 3. **损坏件要覆盖四种真实成因**：下载截断、伪扩展名、空文件、编码不可识别。
 *
 * 用法：`pnpm fixtures:refs [--out=fixtures/refs] [--scale=1]`
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';

import { writeZip } from '../packages/ai-engine/src/refs/zip';

// ── 确定性随机 ──────────────────────────────────────────────────────────────

/** xorshift32：够快、够散，且同一 seed 在任何 Node 上产生同一序列。 */
class Rng {
  private state: number;

  constructor(seed: number) {
    this.state = seed === 0 ? 0x9e3779b9 : seed >>> 0;
  }

  next(): number {
    let x = this.state;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.state = x >>> 0;
    return this.state / 0x1_0000_0000;
  }

  pick<T>(list: readonly T[]): T {
    return list[Math.floor(this.next() * list.length)] as T;
  }

  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }
}

const SUBJECTS = [
  '他', '她', '沈砚', '阿绫', '老周', '那少年', '青衣女子', '长随', '小厮', '掌柜的',
  '守夜人', '瞎子算命的', '骑马的客商', '隔壁的寡妇', '新来的县丞', '打更的老人',
];
const VERBS = [
  '把马缰收紧', '低头看着碗里的水', '把信收进袖中', '顺着墙根往前走', '停了很久才开口',
  '转身往回走', '把手按在刀柄上', '隔着雨幕望向对街', '把灯芯挑亮了些', '慢慢蹲下身',
  '数着瓦上的水痕', '把门闩拨开', '往炭盆里添了一块炭', '抬头看了看天色', '沉默了半炷香',
];
const OBJECTS = [
  '像是怕惊动了谁', '声音压得很低', '指节微微发白', '没有回头', '脸色比雨还沉',
  '脚步声在巷子里散开', '一句话也没说', '眼里却有亮的东西', '像在等一个不会来的人',
  '把话咽了回去', '指腹擦过信上的火漆', '袖口的雪化了一片',
];
const ADVERBS = [
  '屋外的雨还没有停', '天快亮了', '风从门缝里挤进来', '远处传来三更的梆子',
  '灯油快烧尽了', '街上一个人也没有', '雪下得比昨夜紧', '有人在隔壁咳嗽',
];
const CONJ = ['可是', '于是', '过了很久', '等到灯灭时', '话说到一半', '不知什么时候'];
const TAIL_WORDS = ['。', '。', '。', '？', '！', '……'];

function makeSentence(rng: Rng): string {
  const parts = [rng.pick(SUBJECTS), rng.pick(VERBS)];
  if (rng.next() < 0.4) parts.push(rng.pick(OBJECTS));
  if (rng.next() < 0.25) parts.splice(1, 0, `${rng.pick(ADVERBS)}，`);
  if (rng.next() < 0.2) parts.unshift(`${rng.pick(CONJ)}，`);
  return `${parts.join('，')}${rng.pick(TAIL_WORDS)}`;
}

/** 字数口径必须与 `refs/text.ts:countWords` 一致：CJK 逐字，拉丁按词，标点不计。 */
const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;

function wordsOf(text: string): number {
  return text.match(CJK)?.length ?? 0;
}

interface GeneratedBook {
  readonly title: string;
  readonly author: string;
  /** 每章标题行 + 正文段落（不含章间空行）。 */
  readonly chapters: readonly { title: string; paragraphs: readonly string[] }[];
  readonly words: number;
}

function makeBook(seed: number, title: string, author: string, chapterCount: number, wordsPerChapter: number): GeneratedBook {
  const rng = new Rng(seed);
  const chapters: { title: string; paragraphs: readonly string[] }[] = [];
  let total = 0;

  for (let c = 0; c < chapterCount; c += 1) {
    const paragraphs: string[] = [];
    let used = 0;
    while (used < wordsPerChapter) {
      const sentenceCount = rng.int(2, 4);
      const buf: string[] = [];
      for (let s = 0; s < sentenceCount; s += 1) buf.push(makeSentence(rng));
      const para = buf.join('');
      used += wordsOf(para);
      paragraphs.push(para);
    }
    total += used;
    chapters.push({ title: chapterTitle(c), paragraphs });
  }

  return { title, author, chapters, words: total };
}

function chapterTitle(index: number): string {
  const real = index + 1;
  if (real <= 10) return `第${CN_NUMBERS[index] ?? String(real)}章 风起`;
  return `第${real}章 ${TITLE_POOL[index % TITLE_POOL.length] ?? '无题'}`;
}

const CN_NUMBERS = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
const TITLE_POOL = [
  '夜雨', '拂晓', '旧信', '断刃', '归途', '灯下', '雪落', '渡口', '故人', '空城',
  '残局', '风声', '旧约', '山寺', '远客', '寒衣', '折柳', '长夜',
];

function bookToPlainText(book: GeneratedBook): string {
  const lines: string[] = [`《${book.title}》`, `作者：${book.author}`, ''];
  for (const chapter of book.chapters) {
    lines.push(chapter.title, ...chapter.paragraphs, '');
  }
  return lines.join('\n');
}

// ── 容器格式 ────────────────────────────────────────────────────────────────

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 极简但合法的 docx 包（我们的解析器只读 word/document.xml，其余保持一致以免误导）。 */
async function writeDocx(book: GeneratedBook): Promise<Buffer> {
  const body = book.chapters
    .flatMap((chapter) => [
      `<w:p><w:r><w:t xml:space="preserve">${escapeXml(chapter.title)}</w:t></w:r></w:p>`,
      ...chapter.paragraphs.map(
        (para) => `<w:p><w:r><w:t xml:space="preserve">${escapeXml(para)}</w:t></w:r></w:p>`,
      ),
    ])
    .join('');

  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`;

  return writeZip([
    {
      name: '[Content_Types].xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`,
    },
    {
      name: '_rels/.rels',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`,
    },
    { name: 'word/document.xml', data: document },
  ]);
}

/** 每章一个 XHTML；「spine 顺序 ≠ 文件名顺序」的情形由 `refs.test.ts` 的专用样例覆盖。 */
async function writeEpub(book: GeneratedBook): Promise<Buffer> {
  const entries: { name: string; data: string }[] = [];
  const items: string[] = [];
  const spine: string[] = [];
  const head = `《${escapeXml(book.title)}》\n<p>作者：${escapeXml(book.author)}</p>`;

  entries.push({ name: 'preamble.xhtml', data: xhtml(book.title, [head.split('\n')[0] ?? '', `作者：${escapeXml(book.author)}`]) });
  items.push('<item id="preamble" href="preamble.xhtml" media-type="application/xhtml+xml"/>');
  spine.push('preamble');

  book.chapters.forEach((chapter, index) => {
    // 文件名用 3 位序号；spine 顺序 = 写作顺序（这里两者一致，
    // 「spine ≠ 文件名」的断言由单测里的专用构造样例覆盖）
    const id = `ch${String(index).padStart(3, '0')}`;
    const name = `OEBPS/${id}.xhtml`;
    entries.push({ name, data: xhtml(chapter.title, chapter.paragraphs) });
    items.push(`<item id="${id}" href="${id}.xhtml" media-type="application/xhtml+xml"/>`);
    spine.push(id);
  });

  entries.push({
    name: 'OEBPS/content.opf',
    data: `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0">
<metadata><title>${escapeXml(book.title)}</title></metadata>
<manifest>${items.join('')}</manifest>
<spine>${spine.map((id) => `<itemref idref="${id}"/>`).join('')}</spine>
</package>`,
  });

  return writeZip([
    { name: 'mimetype', data: 'application/epub+zip' },
    { name: 'META-INF/container.xml', data: `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>` },
    ...entries,
  ]);
}

function xhtml(title: string, paragraphs: readonly string[]): string {
  const lines = [
    `<h1>${escapeXml(title)}</h1>`,
    ...paragraphs.map((p) => `<p>${escapeXml(p)}</p>`),
  ];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml"><head><title>${escapeXml(title)}</title></head><body>${lines.join('')}</body></html>`;
}

// ── 损坏件 ──────────────────────────────────────────────────────────────────

function corruptedVariants(goodDocx: Buffer): { name: string; bytes: Uint8Array }[] {
  return [
    { name: 'corrupt-01-truncated.docx', bytes: new Uint8Array(goodDocx.subarray(0, Math.floor(goodDocx.length / 2))) },
    { name: 'corrupt-02-not-a-zip.docx', bytes: new Uint8Array([0x64, 0x6f, 0x63, 0x78, 0x21, 0x21, 0x21, 0x00, 0x11, 0x22]) },
    { name: 'corrupt-03-empty.txt', bytes: new Uint8Array(0) },
    // 既不是合法 UTF-8，也不是合法 GBK/GB18030 → 必须报 E_REF_ENCODING
    { name: 'corrupt-04-bad-encoding.txt', bytes: new Uint8Array([0x80, 0x81, 0x82, 0x83, 0xfe, 0xff, 0x00, 0x95]) },
  ];
}

// ── 主流程 ──────────────────────────────────────────────────────────────────

interface GoldBook {
  readonly file: string;
  readonly format: 'txt' | 'docx' | 'epub';
  /** 期望章节数：**含前导「开篇」**（《书名》+ 作者行），故 = 生成章节数 + 1。 */
  readonly chapters: number;
  readonly words: number;
  readonly sha256: string;
  readonly bytes: number;
}

const BOOK_PLAN = [
  { file: 'ref-a-50w.txt', title: '雪夜刀', author: '佚名', chapters: 200, words: 500_000, seed: 20261020 },
  { file: 'ref-b-50w.docx', title: '青瓦巷', author: '沈墨', chapters: 180, words: 500_000, seed: 20261021 },
  { file: 'ref-c-20w.epub', title: '渡口旧事', author: '阿绫', chapters: 60, words: 200_000, seed: 20261022 },
] as const;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const outArg = args.find((a) => a.startsWith('--out='))?.slice(6);
  const scaleArg = args.find((a) => a.startsWith('--scale='))?.slice(8);
  const scale = scaleArg === undefined ? 1 : Math.max(0.001, Number.parseFloat(scaleArg));

  const outDir = resolve(outArg ?? 'fixtures/refs');
  await mkdir(outDir, { recursive: true });

  const gold: GoldBook[] = [];
  let totalWords = 0;

  for (const plan of BOOK_PLAN) {
    const words = Math.max(200, Math.floor(plan.words * scale));
    const chapters = Math.max(1, Math.round(plan.chapters * (scale < 1 ? Math.min(1, scale * 4) : 1)));
    const wordsPerChapter = Math.max(120, Math.floor(words / chapters));

    const book = makeBook(plan.seed, plan.title, plan.author, chapters, wordsPerChapter);
    const bytes =
      plan.file.endsWith('.txt')
        ? new TextEncoder().encode(bookToPlainText(book))
        : new Uint8Array(
            plan.file.endsWith('.docx') ? await writeDocx(book) : await writeEpub(book),
          );

    const target = join(outDir, plan.file);
    await writeFile(target, bytes);

    const sha256 = createHash('sha256').update(bytes).digest('hex');
    // +1：前导（《书名》/作者）会被解析成一章「开篇」
    gold.push({
      file: plan.file,
      format: plan.file.endsWith('.txt') ? 'txt' : plan.file.endsWith('.docx') ? 'docx' : 'epub',
      chapters: chapters + 1,
      words: book.words,
      sha256,
      bytes: bytes.length,
    });
    totalWords += book.words;
    console.log(
      `✓ ${plan.file}：${chapters + 1} 章 / ${book.words} 字 / ${(bytes.length / 1024 / 1024).toFixed(2)}MB`,
    );
  }

  const goodDocx = new Uint8Array(await import('node:fs/promises').then((fs) => fs.readFile(join(outDir, 'ref-b-50w.docx'))));
  for (const bad of corruptedVariants(Buffer.from(goodDocx))) {
    await writeFile(join(outDir, bad.name), bad.bytes);
    console.log(`✓ ${bad.name}（${bad.bytes.length} 字节）`);
  }

  await writeFile(
    join(outDir, 'gold.json'),
    `${JSON.stringify({ generatedAt: '2026-10-20', seedFixed: true, totalWords, books: gold }, null, 2)}\n`,
  );
  console.log(`\n合计 ${totalWords} 字；金标准写入 ${join(outDir, 'gold.json')}`);
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
