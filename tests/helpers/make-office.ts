/**
 * 生成最小可解析的 Office（OOXML：docx / xlsx / pptx）ZIP 测试夹具。
 * 不把二进制大文件提交进仓库 —— 与 make-pdf.ts 同思路，用代码构造最小结构。
 */
import { deflateRawSync } from 'node:zlib';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function makeZip(
  entries: Record<string, string | Buffer>,
  options: { stored?: boolean; encrypted?: boolean; compress?: boolean } = {},
): Buffer {
  const method = options.stored ? 0 : 8;
  const flags = options.encrypted ? 0x0801 : 0x0800;
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, raw] of Object.entries(entries)) {
    const data = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8');
    const nameBuf = Buffer.from(name, 'utf8');
    const compressed = method === 8 ? deflateRawSync(data) : data;
    const crc = crc32(data);
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);
    locals.push(local, compressed);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);
    offset += local.length + compressed.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(centrals.length, 8);
  eocd.writeUInt16LE(centrals.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, cd, eocd]);
}

export interface DocxParagraph {
  text: string;
  /** 样式 ID（Heading1 / Heading2 / Title / Normal 等） */
  style?: string;
  list?: boolean;
  /** 段落后插入显式分页符 */
  pageBreak?: boolean;
  /** 段落内文本框内容（w:drawing/wps:txbx/w:txbxContent） */
  textbox?: string[];
}

export function makeDocx(
  paragraphs: DocxParagraph[],
  options: {
    table?: string[][];
    stylesXml?: string;
    headerText?: string;
    footerText?: string;
  } = {},
): Buffer {
  const ns = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  const paraXml = (p: DocxParagraph): string => {
    const pPrParts: string[] = [];
    if (p.style) pPrParts.push(`<w:pStyle w:val="${escapeXml(p.style)}"/>`);
    if (p.list) pPrParts.push('<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>');
    const pPr = pPrParts.length ? `<w:pPr>${pPrParts.join('')}</w:pPr>` : '';
    const body = `<w:r><w:t xml:space="preserve">${escapeXml(p.text)}</w:t></w:r>`;
    const textboxXml = p.textbox && p.textbox.length > 0
      ? `<w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">`
        + '<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData>'
        + '<wps:wsp xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:txbx><w:txbxContent>'
        + p.textbox
          .map((line) => `<w:p><w:r><w:t xml:space="preserve">${escapeXml(line)}</w:t></w:r></w:p>`)
          .join('')
        + '</w:txbxContent></wps:txbx></wps:wsp></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>'
      : '';
    const brk = p.pageBreak ? '<w:r><w:br w:type="page"/></w:r>' : '';
    return `<w:p>${pPr}${body}${textboxXml}${brk}</w:p>`;
  };
  const tableXml = options.table
    ? `<w:tbl>${options.table
      .map((row) => `<w:tr>${row
        .map((cell) => `<w:tc><w:p><w:r><w:t xml:space="preserve">${escapeXml(cell)}</w:t></w:r></w:p></w:tc>`)
        .join('')}</w:tr>`)
      .join('')}</w:tbl>`
    : '';
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document ${ns}><w:body>${paragraphs.map(paraXml).join('')}${tableXml}<w:sectPr/></w:body></w:document>`;
  const stylesXml = options.stylesXml ?? `<?xml version="1.0" encoding="UTF-8"?>
<w:styles ${ns}>
  <w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style>
</w:styles>`;
  const entries: Record<string, string> = {
    'word/document.xml': documentXml,
    'word/styles.xml': stylesXml,
    '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
  };
  if (options.headerText !== undefined) {
    entries['word/header1.xml'] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:hdr ${ns}><w:p><w:r><w:t xml:space="preserve">${escapeXml(options.headerText)}</w:t></w:r></w:p></w:hdr>`;
  }
  if (options.footerText !== undefined) {
    entries['word/footer1.xml'] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr ${ns}><w:p><w:r><w:t xml:space="preserve">${escapeXml(options.footerText)}</w:t></w:r></w:p></w:ftr>`;
  }
  return makeZip(entries);
}

export type XlsxCell =
  | string
  | number
  | boolean
  | { value: string; inline?: boolean; formula?: string; error?: boolean };

export interface XlsxSheet {
  name: string;
  rows: XlsxCell[][];
}

export function makeXlsx(sheets: XlsxSheet[]): Buffer {
  const shared: string[] = [];
  const sharedIndex = new Map<string, number>();
  const getShared = (value: string): number => {
    const existing = sharedIndex.get(value);
    if (existing !== undefined) return existing;
    const index = shared.length;
    shared.push(value);
    sharedIndex.set(value, index);
    return index;
  };
  const colName = (index: number): string => {
    let n = index + 1;
    let out = '';
    while (n > 0) {
      const rem = (n - 1) % 26;
      out = String.fromCharCode(65 + rem) + out;
      n = Math.floor((n - 1) / 26);
    }
    return out;
  };

  const sheetXmls: string[] = [];
  sheets.forEach((sheet, sIndex) => {
    const rowsXml = sheet.rows
      .map((row, rIndex) => {
        const cellsXml = row
          .map((cell, cIndex) => {
            const ref = `${colName(cIndex)}${rIndex + 1}`;
            if (typeof cell === 'number') return `<c r="${ref}"><v>${cell}</v></c>`;
            if (typeof cell === 'boolean') return `<c r="${ref}" t="b"><v>${cell ? 1 : 0}</v></c>`;
            if (typeof cell === 'string') {
              return `<c r="${ref}" t="s"><v>${getShared(cell)}</v></c>`;
            }
            if (cell.inline) {
              return `<c r="${ref}" t="inlineStr"><is><t>${escapeXml(cell.value)}</t></is></c>`;
            }
            const formula = cell.formula ? `<f>${escapeXml(cell.formula)}</f>` : '';
            const errorType = cell.error ? ' t="e"' : '';
            return `<c r="${ref}"${errorType}>${formula}<v>${escapeXml(cell.value)}</v></c>`;
          })
          .join('');
        return `<row r="${rIndex + 1}">${cellsXml}</row>`;
      })
      .join('');
    sheetXmls.push(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowsXml}</sheetData></worksheet>`,
    );
  });

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets
    .map((sheet, index) => `<sheet name="${escapeXml(sheet.name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`)
    .join('')}</sheets></workbook>`;
  const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets
    .map((_, index) => `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`)
    .join('')}</Relationships>`;
  const sharedStringsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${shared.length}" uniqueCount="${shared.length}">${shared
    .map((value) => `<si><t xml:space="preserve">${escapeXml(value)}</t></si>`)
    .join('')}</sst>`;

  const entries: Record<string, string> = {
    'xl/workbook.xml': workbookXml,
    'xl/_rels/workbook.xml.rels': relsXml,
    'xl/sharedStrings.xml': sharedStringsXml,
  };
  sheetXmls.forEach((xml, index) => {
    entries[`xl/worksheets/sheet${index + 1}.xml`] = xml;
  });
  return makeZip(entries);
}

export interface PptxSlide {
  title?: string;
  bullets?: string[];
  paragraphs?: string[];
  /** 组合形状里的正文段落（p:grpSp/p:sp） */
  group?: string[];
  /** 表格（p:graphicFrame/a:tbl） */
  table?: string[][];
  /** 演讲者备注（独立 notesSlide 文件，解析器不应把备注当正文） */
  notes?: string;
}

export function makePptx(slides: PptxSlide[]): Buffer {
  const pNs = 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
  const aNs = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"';
  const rNs = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';

  const presentationXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation ${pNs} ${aNs} ${rNs}><p:sldIdLst>${slides
    .map((_, index) => `<p:sldId id="${256 + index}" r:id="rId${index + 1}"/>`)
    .join('')}</p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`;
  const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${slides
    .map((_, index) => `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${index + 1}.xml"/>`)
    .join('')}</Relationships>`;

  const entries: Record<string, string> = {
    'ppt/presentation.xml': presentationXml,
    'ppt/_rels/presentation.xml.rels': relsXml,
  };
  slides.forEach((slide, index) => {
    const shapes: string[] = [];
    if (slide.title) {
      shapes.push(
        `<p:sp><p:nvSpPr><p:cNvPr id="${index * 10 + 2}" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>`
        + `<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${escapeXml(slide.title)}</a:t></a:r></a:p></p:txBody></p:sp>`,
      );
    }
    const bodyParagraphs: string[] = [];
    for (const bullet of slide.bullets ?? []) {
      bodyParagraphs.push(
        `<a:p><a:pPr><a:buChar char="•"/></a:pPr><a:r><a:t>${escapeXml(bullet)}</a:t></a:r></a:p>`,
      );
    }
    for (const paragraph of slide.paragraphs ?? []) {
      bodyParagraphs.push(`<a:p><a:r><a:t>${escapeXml(paragraph)}</a:t></a:r></a:p>`);
    }
    if (bodyParagraphs.length > 0) {
      shapes.push(
        `<p:sp><p:nvSpPr><p:cNvPr id="${index * 10 + 3}" name="Content"/><p:cNvSpPr/><p:nvPr><p:ph idx="1"/></p:nvPr></p:nvSpPr>`
        + `<p:txBody><a:bodyPr/><a:lstStyle/>${bodyParagraphs.join('')}</p:txBody></p:sp>`,
      );
    }
    if (slide.group && slide.group.length > 0) {
      const groupBody = slide.group
        .map((line) => `<a:p><a:r><a:t>${escapeXml(line)}</a:t></a:r></a:p>`)
        .join('');
      shapes.push(
        `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="${index * 10 + 4}" name="Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>`
        + `<p:sp><p:nvSpPr><p:cNvPr id="${index * 10 + 5}" name="GroupText"/><p:cNvSpPr/><p:nvPr/></p:nvPr></p:nvSpPr>`
        + `<p:txBody><a:bodyPr/><a:lstStyle/>${groupBody}</p:txBody></p:sp></p:grpSp>`,
      );
    }
    if (slide.table && slide.table.length > 0) {
      const rows = slide.table
        .map((row) => `<a:tr h="370840">${row
          .map((cell) => `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${escapeXml(cell)}</a:t></a:r></a:p></a:txBody></a:tc>`)
          .join('')}</a:tr>`)
        .join('');
      shapes.push(
        `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${index * 10 + 6}" name="Table"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>`
        + '<p:xfrm/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">'
        + `<a:tbl><a:tblPr/><a:tblGrid/>${rows}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`,
      );
    }
    const slideXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld ${pNs} ${aNs} ${rNs}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${shapes.join('')}</p:spTree></p:cSld></p:sld>`;
    entries[`ppt/slides/slide${index + 1}.xml`] = slideXml;
    if (slide.notes) {
      entries[`ppt/notesSlides/notesSlide${index + 1}.xml`] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:notes ${pNs} ${aNs} ${rNs}><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr/><p:nvPr/></p:nvPr></p:nvSpPr>`
        + `<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${escapeXml(slide.notes)}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`;
    }
  });
  return makeZip(entries);
}

/** 旧版二进制（OLE 容器）文件头占位（.doc/.xls/.ppt 或加密的 OOXML）。 */
export function makeOleBuffer(): Buffer {
  return Buffer.concat([
    Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
    Buffer.alloc(512, 0),
  ]);
}
