import { useState } from 'react';
import { parseOfficeMarkdown, type OfficeMarkdownBlock } from '../../library-format';

export function OfficeMarkdownBlockView({ block }: { block: OfficeMarkdownBlock }) {
  if (block.kind === 'heading') {
    const className = block.level <= 1
      ? 'mt-3 mb-1.5 text-base font-semibold first:mt-0'
      : block.level === 2
        ? 'mt-3 mb-1 text-sm font-semibold first:mt-0'
        : 'mt-2 mb-1 text-sm font-medium first:mt-0';
    return <p className={className}>{block.text}</p>;
  }
  if (block.kind === 'list') {
    return (
      <ul className="my-2 list-disc space-y-1 ps-5">
        {block.items.map((item, index) => <li key={`${index}-${item}`}>{item}</li>)}
      </ul>
    );
  }
  if (block.kind === 'table') {
    return (
      <div className="table-wrap my-2">
        <table className="table">
          <thead>
            <tr>{block.headers.map((header, index) => <th key={`${index}-${header}`}>{header}</th>)}</tr>
          </thead>
          <tbody>
            {block.rows.map((row, rowIndex) => (
              <tr key={rowIndex}>
                {row.map((cell, cellIndex) => <td key={cellIndex} className="whitespace-pre-wrap">{cell}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  return <p className="my-1.5 whitespace-pre-wrap">{block.text}</p>;
}

export function OfficePreviewView({
  preview,
  pageNo,
  onPageChange,
}: {
  preview: {
    sourceType: 'docx' | 'xlsx' | 'pptx';
    pages: Array<{ pageNo: number; markdown: string; headings: string[] }>;
  };
  pageNo: number;
  onPageChange: (pageNo: number) => void;
}) {
  const active = preview.pages.find((page) => page.pageNo === pageNo) ?? preview.pages[0];
  const blocks = parseOfficeMarkdown(active?.markdown ?? '');
  const [copied, setCopied] = useState(false);
  const copyActive = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(active?.markdown ?? '');
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };
  const unit = preview.sourceType === 'xlsx' ? '工作表' : preview.sourceType === 'pptx' ? '幻灯片' : '页';
  return (
    <div className="flex flex-col gap-2" data-office-preview={preview.sourceType}>
      {preview.pages.length > 1 ? (
        <div className="flex flex-wrap gap-1" role="tablist" aria-label="Office 预览分页">
          {preview.pages.map((page) => (
            <button
              key={page.pageNo}
              type="button"
              role="tab"
              aria-selected={page.pageNo === active?.pageNo}
              className={`btn btn-sm min-h-6 ${page.pageNo === active?.pageNo ? 'btn-primary' : 'btn-ghost'}`}
              onClick={() => onPageChange(page.pageNo)}
            >
              第 {page.pageNo} {unit}
              {page.headings[0] ? ` · ${page.headings[0]}` : ''}
            </button>
          ))}
        </div>
      ) : null}
      <div className="flex justify-end">
        <button type="button" className="btn btn-ghost btn-sm min-h-6 text-xs" onClick={() => void copyActive()}>
          {copied ? '已复制本页文本' : '复制本页文本'}
        </button>
      </div>
      <div
        className="border-border bg-muted/20 max-h-96 overflow-y-auto rounded-lg border p-3 text-sm leading-6"
        role="tabpanel"
        aria-label={active ? `第 ${active.pageNo} ${unit}` : 'Office 预览'}
      >
        {blocks.length === 0 ? (
          <p className="text-muted-foreground text-xs">（本页无可预览文本）</p>
        ) : (
          blocks.map((block, index) => <OfficeMarkdownBlockView key={index} block={block} />)
        )}
      </div>
    </div>
  );
}

