/**
 * 生成最小可解析的文本 PDF（Helvetica，ASCII 文本）。
 *
 * 用于知识库 PDF 解析 / 分块 / 上传接口测试，避免把二进制 fixture 提交进仓库。
 * 每页传入若干行字符串；空数组 = 无文本层的空白页。
 */
export function makePdf(pages: string[][]): Buffer {
  const objs: string[] = [];
  const n = pages.length;
  const pageIds: number[] = [];
  for (let i = 0; i < n; i++) pageIds.push(4 + i * 2);
  objs.push('<< /Type /Catalog /Pages 2 0 R >>');
  objs.push(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${n} >>`);
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  pages.forEach((lines, i) => {
    const pageId = 4 + i * 2;
    const contentId = pageId + 1;
    const esc = (line: string) => line.replace(/[()\\]/g, (ch) => `\\${ch}`);
    const stream = lines.length
      ? `BT /F1 12 Tf 72 720 Td ${lines
          .map((line, idx) => `${idx ? '0 -20 Td ' : ''}(${esc(line)}) Tj`)
          .join(' ')} ET`
      : '';
    objs.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
    objs.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
  });
  let out = '%PDF-1.4\n';
  const offsets = [0];
  objs.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefPos = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

/**
 * 生成「按坐标摆放文本」的最小 PDF（用于验证坐标重排 / 表格列识别）。
 * 每个 cell 用绝对坐标 `x y` 定位（1 0 0 1 x y Tm），与 `makePdf` 的相对 Td 不同。
 */
export function makePositionedPdf(pages: Array<Array<{ x: number; y: number; text: string }>>): Buffer {
  const objs: string[] = [];
  const n = pages.length;
  const pageIds: number[] = [];
  for (let i = 0; i < n; i++) pageIds.push(4 + i * 2);
  objs.push('<< /Type /Catalog /Pages 2 0 R >>');
  objs.push(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${n} >>`);
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  pages.forEach((cells, i) => {
    const pageId = 4 + i * 2;
    const contentId = pageId + 1;
    const esc = (text: string) => text.replace(/[()\\]/g, (ch) => `\\${ch}`);
    const stream = `BT /F1 12 Tf ${cells
      .map((cell) => `1 0 0 1 ${cell.x} ${cell.y} Tm (${esc(cell.text)}) Tj`)
      .join(' ')} ET`;
    objs.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
    objs.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
  });
  let out = '%PDF-1.4\n';
  const offsets = [0];
  objs.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefPos = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

/**
 * 生成带书签大纲（`/Outlines`）的最小 PDF：用于验证解析器的 outline 提取。
 * 所有书签都是顶层条目（level 1）；`page` 从 1 开始。
 */
export function makeOutlinedPdf(
  pages: string[][],
  outline: Array<{ title: string; page: number }>,
): Buffer {
  const n = pages.length;
  const pageIds: number[] = [];
  let nextId = 4;
  for (let i = 0; i < n; i += 1) {
    pageIds.push(nextId);
    nextId += 2;
  }
  const outlineIds = outline.map(() => nextId++);
  const rootOutlineId = outline.length ? nextId++ : 0;
  const objs: string[] = [];
  objs.push(`<< /Type /Catalog /Pages 2 0 R${outline.length ? ` /Outlines ${rootOutlineId} 0 R` : ''} >>`);
  objs.push(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${n} >>`);
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  pages.forEach((lines, i) => {
    const pageId = pageIds[i]!;
    const contentId = pageId + 1;
    const esc = (line: string) => line.replace(/[()\\]/g, (ch) => `\\${ch}`);
    const stream = lines.length
      ? `BT /F1 12 Tf 72 720 Td ${lines
        .map((line, idx) => `${idx ? '0 -20 Td ' : ''}(${esc(line)}) Tj`)
        .join(' ')} ET`
      : '';
    objs.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
    objs.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
  });
  outline.forEach((item, i) => {
    const esc = (value: string) => value.replace(/[()\\]/g, (ch) => `\\${ch}`);
    const pageId = pageIds[Math.min(n - 1, Math.max(0, item.page - 1))]!;
    const prev = i > 0 ? ` /Prev ${outlineIds[i - 1]} 0 R` : '';
    const next = i < outline.length - 1 ? ` /Next ${outlineIds[i + 1]} 0 R` : '';
    objs.push(
      `<< /Title (${esc(item.title)}) /Parent ${rootOutlineId} 0 R /Dest [${pageId} 0 R /Fit]${prev}${next} >>`,
    );
  });
  if (outline.length) {
    objs.push(
      `<< /Type /Outlines /First ${outlineIds[0]} 0 R /Last ${outlineIds[outlineIds.length - 1]} 0 R /Count ${outline.length} >>`,
    );
  }
  let out = '%PDF-1.4\n';
  const offsets = [0];
  objs.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefPos = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i += 1) out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}
