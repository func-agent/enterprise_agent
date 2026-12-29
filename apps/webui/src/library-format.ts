/**
 * 资料空间 Office 只读预览的轻量 Markdown 解析（不引入新依赖）。
 *
 * 只覆盖 Office 解析器产出的有限语法：标题、列表、Markdown 表格与普通段落；
 * 输出结构化块交给 React 渲染，避免用 dangerouslySetInnerHTML。
 */
export type OfficeMarkdownBlock =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'list'; items: string[] }
  | { kind: 'table'; headers: string[]; rows: string[][] };

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < trimmed.length; i += 1) {
    const char = trimmed[i]!;
    if (char === '\\' && trimmed[i + 1] === '|') {
      current += '|';
      i += 1;
      continue;
    }
    if (char === '|') {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += char;
  }
  cells.push(current.trim());
  return cells;
}

function isTableSeparator(line: string): boolean {
  if (!line.includes('|')) return false;
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

export function parseOfficeMarkdown(markdown: string): OfficeMarkdownBlock[] {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const blocks: OfficeMarkdownBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const raw = lines[i]!;
    const line = raw.trim();
    if (!line) {
      i += 1;
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      blocks.push({ kind: 'heading', level: heading[1]!.length, text: heading[2]!.trim() });
      i += 1;
      continue;
    }
    if (line.startsWith('|') && line.includes('|')) {
      const tableLines: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith('|')) {
        tableLines.push(lines[i]!.trim());
        i += 1;
      }
      const headers = splitTableRow(tableLines[0]!);
      const dataLines = tableLines
        .slice(1)
        .filter((row) => !isTableSeparator(row))
        .map(splitTableRow);
      blocks.push({ kind: 'table', headers, rows: dataLines });
      continue;
    }
    const listMatch = /^(?:[-*•]|\d+[.)])\s+(.*)$/.exec(line);
    if (listMatch) {
      const items: string[] = [];
      while (i < lines.length) {
        const match = /^(?:[-*•]|\d+[.)])\s+(.*)$/.exec(lines[i]!.trim());
        if (!match) break;
        items.push(match[1]!.trim());
        i += 1;
      }
      blocks.push({ kind: 'list', items });
      continue;
    }
    const paragraphLines = [line];
    i += 1;
    while (i < lines.length) {
      const next = lines[i]!.trim();
      if (!next) break;
      if (/^(#{1,6})\s+/.test(next)
        || next.startsWith('|')
        || /^(?:[-*•]|\d+[.)])\s+/.test(next)) break;
      paragraphLines.push(next);
      i += 1;
    }
    blocks.push({ kind: 'paragraph', text: paragraphLines.join('\n') });
  }
  return blocks;
}
