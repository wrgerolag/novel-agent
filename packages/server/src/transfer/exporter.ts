/**
 * 导出渲染（S1-API-03 / FR-10）：txt / docx / epub。
 *
 * 纪律：
 * - 导出文件不携带任何内部 ID（作品/章节/版本 uuid 一律不写入正文或元数据）；
 * - epub 使用 EPUB 3.0（nav + OPF），mimetype 必须是 ZIP 的第一个且 STORE 压缩；
 * - docx 章标题使用 Heading1 样式，正文 Normal，保证 Word 导航窗格层级正确；
 * - AI 辅助创作说明默认写入（FR-10.4）。
 */
'use strict';

import { createHash } from 'node:crypto';
import JSZip from 'jszip';

export type ExportFormat = 'txt' | 'docx' | 'epub' | 'print';

export interface ExportChapter {
  readonly chapterNo: number;
  readonly volumeNo: number;
  readonly title: string;
  readonly body: string;
}

export interface BuildExportInput {
  readonly title: string;
  readonly format: ExportFormat;
  readonly chapters: readonly ExportChapter[];
  readonly includeAiNotice?: boolean;
}

export interface BuiltExport {
  readonly buffer: Buffer;
  readonly fileName: string;
  readonly mimeType: string;
  readonly wordCount: number;
}

export const AI_NOTICE = '本作品由 AI 辅助创作，内容经作者审阅。';

export function countChapterWords(body: string): number {
  return body.replace(/\s+/gu, '').length;
}

function escapeXml(text: string): string {
  return text
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&apos;');
}

function safeFileName(title: string, format: ExportFormat): string {
  const base = title.replace(/[\\/:*?"<>|]/gu, '_').trim() || 'novel';
  // print 的容器是 docx：不给出 .print 这种没人认识的扩展名
  if (format === 'print') return `${base}-打印稿.docx`;
  return `${base}.${format}`;
}

function paragraphsOf(body: string): string[] {
  const paragraphs = body
    .split(/\r?\n+/u)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  if (paragraphs.length > 0) return paragraphs;
  const chunks: string[] = [];
  for (let start = 0; start < body.length; start += 800) {
    chunks.push(body.slice(start, start + 800));
  }
  return chunks.length > 0 ? chunks : [body];
}

function buildTxt(input: BuildExportInput): Buffer {
  const lines = [input.title, ''];
  if (input.includeAiNotice !== false) {
    lines.push(AI_NOTICE, '');
  }
  for (const chapter of input.chapters) {
    lines.push(`第${String(chapter.chapterNo)}章 ${chapter.title}`, '', chapter.body, '');
  }
  return Buffer.from(lines.join('\n'), 'utf8');
}

function buildDocx(input: BuildExportInput): Promise<Buffer> {
  const zip = new JSZip();
  const chapterParagraphs = input.chapters
    .map((chapter) => {
      const heading = `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t xml:space="preserve">第${String(chapter.chapterNo)}章 ${escapeXml(chapter.title)}</w:t></w:r></w:p>`;
      const body = paragraphsOf(chapter.body)
        .map(
          (paragraph) =>
            `<w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t xml:space="preserve">${escapeXml(paragraph)}</w:t></w:r></w:p>`,
        )
        .join('');
      return `${heading}${body}`;
    })
    .join('');

  const notice =
    input.includeAiNotice === false
      ? ''
      : `<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>AI 辅助创作说明</w:t></w:r></w:p>` +
        `<w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>${escapeXml(AI_NOTICE)}</w:t></w:r></w:p>`;

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>${escapeXml(input.title)}</w:t></w:r></w:p>
    ${chapterParagraphs}
    ${notice}
    <w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>
  </w:body>
</w:document>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
  <w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:rPr><w:sz w:val="48"/><w:b/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:rPr><w:sz w:val="32"/><w:b/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:rPr><w:sz w:val="26"/><w:b/></w:rPr></w:style>
</w:styles>`;

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
  <Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
</Types>`;

  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`;

  const documentRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>`;

  const coreXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <dc:title>${escapeXml(input.title)}</dc:title>
  <dc:language>zh-CN</dc:language>
  <dcterms:created xsi:type="dcterms:W3CDTF">${new Date().toISOString()}</dcterms:created>
</cp:coreProperties>`;

  const appXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Novel Agent</Application></Properties>`;

  zip.file('[Content_Types].xml', contentTypes);
  zip.file('_rels/.rels', rootRels);
  zip.file('word/document.xml', documentXml);
  zip.file('word/styles.xml', stylesXml);
  zip.file('word/_rels/document.xml.rels', documentRels);
  zip.file('docProps/core.xml', coreXml);
  zip.file('docProps/app.xml', appXml);
  return zip.generateAsync({ type: 'nodebuffer' });
}

/**
 * A4 打印稿（批次 7.1）：仍是 docx 容器，但在样式层做打印排版——
 * 宋体正文、1.5 倍行距、章标题起新页、页脚页码。
 * 不引 PDF 依赖：作家拿到 docx 可直接打印/另存 PDF，且 Word 的分页最可靠。
 */
function buildPrint(input: BuildExportInput): Promise<Buffer> {
  const zip = new JSZip();
  const chapterParagraphs = input.chapters
    .map((chapter) => {
      const heading = `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t xml:space="preserve">第${String(chapter.chapterNo)}章 ${escapeXml(chapter.title)}</w:t></w:r></w:p>`;
      const body = paragraphsOf(chapter.body)
        .map(
          (paragraph) =>
            `<w:p><w:pPr><w:pStyle w:val="PrintBody"/></w:pPr><w:r><w:t xml:space="preserve">${escapeXml(paragraph)}</w:t></w:r></w:p>`,
        )
        .join('');
      return `${heading}${body}`;
    })
    .join('');

  const notice =
    input.includeAiNotice === false
      ? ''
      : `<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>AI 辅助创作说明</w:t></w:r></w:p>` +
        `<w:p><w:pPr><w:pStyle w:val="PrintBody"/></w:pPr><w:r><w:t>${escapeXml(AI_NOTICE)}</w:t></w:r></w:p>`;

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>${escapeXml(input.title)}</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="TitlePage"/></w:pPr><w:r><w:t>打印稿 · A4</w:t></w:r></w:p>
    ${chapterParagraphs}
    ${notice}
    <w:sectPr>
      <w:footerReference w:type="default" r:id="rIdFooter"/>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="1440" w:right="1304" w:bottom="1440" w:left="1304" w:header="851" w:footer="992"/>
    </w:sectPr>
  </w:body>
</w:document>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults>
    <w:rPrDefault><w:rPr>
      <w:rFonts w:ascii="SimSun" w:hAnsi="SimSun" w:eastAsia="宋体" w:cs="SimSun"/>
      <w:sz w:val="24"/><w:szCs w:val="24"/>
    </w:rPr></w:rPrDefault>
    <w:pPrDefault><w:pPr>
      <w:spacing w:line="360" w:lineRule="auto"/>
      <w:jc w:val="both"/>
    </w:pPr></w:pPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
  <w:style w:type="paragraph" w:styleId="Title">
    <w:name w:val="Title"/><w:basedOn w:val="Normal"/>
    <w:pPr><w:jc w:val="center"/><w:spacing w:before="2400" w:after="240"/></w:pPr>
    <w:rPr><w:sz w:val="52"/><w:b/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="TitlePage">
    <w:name w:val="Title Page"/><w:basedOn w:val="Normal"/>
    <w:pPr><w:jc w:val="center"/><w:spacing w:after="480"/></w:pPr>
    <w:rPr><w:sz w:val="28"/><w:color w:val="666666"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="PrintBody"/>
    <w:pPr>
      <w:pageBreakBefore/>
      <w:jc w:val="center"/>
      <w:spacing w:before="720" w:after="480"/>
      <w:outlineLvl w:val="0"/>
    </w:pPr>
    <w:rPr><w:sz w:val="32"/><w:b/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading2">
    <w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="PrintBody"/>
    <w:pPr><w:pageBreakBefore/><w:jc w:val="center"/><w:spacing w:before="480" w:after="240"/></w:pPr>
    <w:rPr><w:sz w:val="28"/><w:b/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="PrintBody">
    <w:name w:val="Print Body"/><w:basedOn w:val="Normal"/>
    <w:pPr><w:spacing w:line="360" w:lineRule="auto"/><w:ind w:firstLine="480"/></w:pPr>
    <w:rPr><w:sz w:val="24"/></w:rPr>
  </w:style>
</w:styles>`;

  const footerXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:p>
    <w:pPr><w:jc w:val="center"/><w:spacing w:line="240" w:lineRule="auto"/></w:pPr>
    <w:r><w:rPr><w:sz w:val="20"/></w:rPr><w:t xml:space="preserve">第 </w:t></w:r>
    <w:r><w:rPr><w:sz w:val="20"/></w:rPr><w:fldChar w:fldCharType="begin"/></w:r>
    <w:r><w:rPr><w:sz w:val="20"/></w:rPr><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>
    <w:r><w:rPr><w:sz w:val="20"/></w:rPr><w:fldChar w:fldCharType="end"/></w:r>
    <w:r><w:rPr><w:sz w:val="20"/></w:rPr><w:t xml:space="preserve"> 页</w:t></w:r>
  </w:p>
</w:ftr>`;

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
  <Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
</Types>`;

  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`;

  const documentRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdFooter" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>
</Relationships>`;

  const coreXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <dc:title>${escapeXml(input.title)}</dc:title>
  <dc:language>zh-CN</dc:language>
  <dcterms:created xsi:type="dcterms:W3CDTF">${new Date().toISOString()}</dcterms:created>
</cp:coreProperties>`;

  const appXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Novel Agent</Application></Properties>`;

  zip.file('[Content_Types].xml', contentTypes);
  zip.file('_rels/.rels', rootRels);
  zip.file('word/document.xml', documentXml);
  zip.file('word/styles.xml', stylesXml);
  zip.file('word/footer1.xml', footerXml);
  zip.file('word/_rels/document.xml.rels', documentRels);
  zip.file('docProps/core.xml', coreXml);
  zip.file('docProps/app.xml', appXml);
  return zip.generateAsync({ type: 'nodebuffer' });
}

function xhtmlDocument(title: string, bodyHtml: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh-CN" lang="zh-CN">
<head><meta charset="utf-8"/><title>${escapeXml(title)}</title></head>
<body>${bodyHtml}</body>
</html>`;
}

function buildEpub(input: BuildExportInput): Promise<Buffer> {
  const zip = new JSZip();
  const identifier = createHash('sha256')
    .update(`${input.title}|${String(input.chapters.length)}|${String(input.chapters.reduce((sum, chapter) => sum + countChapterWords(chapter.body), 0))}`)
    .digest('hex')
    .slice(0, 16);
  const modified = new Date().toISOString().replace(/\.\d{3}Z$/u, 'Z');
  const chapterFiles = input.chapters.map((chapter) => {
    const bodyHtml = `<h1>第${String(chapter.chapterNo)}章 ${escapeXml(chapter.title)}</h1>${paragraphsOf(chapter.body)
      .map((paragraph) => `<p>${escapeXml(paragraph)}</p>`)
      .join('')}`;
    return {
      id: `ch${String(chapter.chapterNo)}`,
      href: `chapter-${String(chapter.chapterNo).padStart(3, '0')}.xhtml`,
      title: `第${String(chapter.chapterNo)}章 ${chapter.title}`,
      content: xhtmlDocument(`第${String(chapter.chapterNo)}章 ${chapter.title}`, bodyHtml),
    };
  });
  const noticeFile = {
    id: 'notice',
    href: 'ai-notice.xhtml',
    title: 'AI 辅助创作说明',
    content: xhtmlDocument(
      'AI 辅助创作说明',
      `<h1>AI 辅助创作说明</h1><p>${escapeXml(AI_NOTICE)}</p>`,
    ),
  };
  const files = input.includeAiNotice === false ? chapterFiles : [...chapterFiles, noticeFile];

  const nav = xhtmlDocument(
    '目录',
    `<nav epub:type="toc" id="toc"><h1>目录</h1><ol>${files
      .map((file) => `<li><a href="${file.href}">${escapeXml(file.title)}</a></li>`)
      .join('')}</ol></nav>`,
  );

  const manifest = files
    .map((file) => `<item id="${file.id}" href="${file.href}" media-type="application/xhtml+xml"/>`)
    .join('\n    ');
  const spine = files.map((file) => `<itemref idref="${file.id}"/>`).join('\n    ');

  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="pub-id" xml:lang="zh-CN">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="pub-id">urn:novel-agent:${identifier}</dc:identifier>
    <dc:title>${escapeXml(input.title)}</dc:title>
    <dc:language>zh-CN</dc:language>
    <dc:creator>Novel Agent</dc:creator>
    <meta property="dcterms:modified">${modified}</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    ${manifest}
  </manifest>
  <spine>
    ${spine}
  </spine>
</package>`;

  zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
  zip.file(
    'META-INF/container.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`,
  );
  zip.file('OEBPS/content.opf', opf);
  zip.file('OEBPS/nav.xhtml', nav);
  for (const file of files) zip.file(`OEBPS/${file.href}`, file.content);
  return zip.generateAsync({ type: 'nodebuffer', mimeType: 'application/epub+zip' });
}

export async function buildExport(input: BuildExportInput): Promise<BuiltExport> {
  if (input.chapters.length === 0) throw new Error('没有可导出的章节');
  const wordCount = input.chapters.reduce((sum, chapter) => sum + countChapterWords(chapter.body), 0);
  const fileName = safeFileName(input.title, input.format);
  if (input.format === 'txt') {
    return {
      buffer: buildTxt(input),
      fileName,
      mimeType: 'text/plain; charset=utf-8',
      wordCount,
    };
  }
  if (input.format === 'docx' || input.format === 'print') {
    return {
      buffer: await (input.format === 'print' ? buildPrint(input) : buildDocx(input)),
      fileName,
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      wordCount,
    };
  }
  return {
    buffer: await buildEpub(input),
    fileName,
    mimeType: 'application/epub+zip',
    wordCount,
  };
}
