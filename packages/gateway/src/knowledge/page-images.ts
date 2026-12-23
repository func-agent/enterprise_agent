/**
 * 原页图片渲染（P2/P3 的地基）：PDF → 每页 PNG（unpdf + @napi-rs/canvas）。
 *
 * 用途：
 *   1. 详情页「原页图片」预览（不经视觉模型即可看原件）；
 *   2. 视觉检索的页图向量（配合外部多模态 embedding 服务，默认关闭）。
 *
 * 只渲染前 maxPages 页（默认 30），渲染失败由调用方降级（不影响 PDF 入库）。
 */
import { getDocumentProxy, renderPageAsImage } from 'unpdf';

export interface RenderedPage {
  pageNo: number;
  png: Uint8Array;
}

export async function renderPdfPageImages(
  buf: Buffer,
  options: { maxPages: number; scale: number },
): Promise<RenderedPage[]> {
  const pdf = await getDocumentProxy(new Uint8Array(buf));
  const total = Math.min(pdf.numPages, Math.max(1, options.maxPages));
  const pages: RenderedPage[] = [];
  for (let pageNo = 1; pageNo <= total; pageNo++) {
    const png = await renderPageAsImage(pdf, pageNo, {
      scale: options.scale,
      format: 'png',
      // 动态引入，避免没装 canvas 的环境在 import 阶段直接崩
      canvasImport: () => import('@napi-rs/canvas'),
    });
    pages.push({ pageNo, png: png as Uint8Array });
  }
  return pages;
}

/** 调外部多模态 embedding 服务：POST <url>/embed { images?: b64[], texts?: string[] } → { embeddings } */
export async function embedWithVisualService(
  baseUrl: string,
  payload: { images?: string[]; texts?: string[] },
  timeoutMs: number,
): Promise<number[][]> {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/embed`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`视觉向量服务 HTTP ${res.status}`);
  const data = (await res.json()) as { embeddings?: number[][] };
  if (!Array.isArray(data.embeddings)) throw new Error('视觉向量服务返回格式非法（缺 embeddings）');
  return data.embeddings;
}
