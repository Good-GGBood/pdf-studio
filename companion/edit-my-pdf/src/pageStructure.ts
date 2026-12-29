import type { PDFDocument } from "pdf-lib";
import type { Annotation } from "./types.ts";

export type PageEntry = { id: string; source: number | null; width: number; height: number };
export type EditorSnapshot = { annotations: Annotation[]; pages: PageEntry[] };

export function initialPages(sizes: { width: number; height: number }[]): PageEntry[] {
  return sizes.map((size, source) => ({ id: `source-${source}`, source, width: size.width, height: size.height }));
}

// 页面与批注在同一个历史快照中移动；原 PDF 字节保持不变，导出时再插页。
export function insertBlankPage(state: EditorSnapshot, at: number, id: string): EditorSnapshot {
  if (!Number.isInteger(at) || at < 1 || at > state.pages.length) throw new Error("无效的插页位置");
  const previous = state.pages[at - 1]!;
  const page: PageEntry = { id, source: null, width: previous.width, height: previous.height };
  return {
    pages: [...state.pages.slice(0, at), page, ...state.pages.slice(at)],
    annotations: state.annotations.map((annotation) => {
      if (annotation.page < at) return annotation;
      const moved = { ...annotation, page: annotation.page + 1 };
      if (moved.kind === "patch" && moved.sourceId.startsWith(`${annotation.page}:`)) {
        moved.sourceId = `${moved.page}:${moved.sourceId.slice(String(annotation.page).length + 1)}`;
      }
      return moved;
    }),
  };
}

export function deletePage(state: EditorSnapshot, at: number): EditorSnapshot {
  if (state.pages.length <= 1) throw new Error("至少保留一页，无法删除最后一页。");
  if (!Number.isInteger(at) || at < 0 || at >= state.pages.length) throw new Error("无效的删除页位置");
  return {
    pages: state.pages.filter((_, index) => index !== at),
    annotations: state.annotations.filter((item) => item.page !== at).map((item) => {
      if (item.page < at) return item;
      const moved = { ...item, page: item.page - 1 };
      if (moved.kind === "patch" && moved.sourceId.startsWith(`${item.page}:`)) {
        moved.sourceId = `${moved.page}:${moved.sourceId.slice(String(item.page).length + 1)}`;
      }
      return moved;
    }),
  };
}

export function normalizePageEntries(raw: unknown): PageEntry[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error("本机页面记录无效");
  const ids = new Set<string>();
  let source = -1;
  return raw.map((item: unknown) => {
    if (!item || typeof item !== "object") throw new Error("本机页面记录无效");
    const p = item as PageEntry;
    if (typeof p.id !== "string" || !p.id || ids.has(p.id)) throw new Error("本机页面标识无效");
    ids.add(p.id);
    if (p.source !== null) {
      if (!Number.isInteger(p.source) || p.source < 0 || p.source <= source) throw new Error("本机原始页面顺序无效");
      source = p.source;
    }
    if (![p.width, p.height].every((n) => Number.isFinite(n) && n > 0 && n <= 14400)) throw new Error("页面尺寸无效");
    return { id: p.id, source: p.source, width: p.width, height: p.height };
  });
}

export function validatePageSources(pages: PageEntry[], count: number): void {
  const checked = normalizePageEntries(pages);
  if (checked.some((page) => page.source !== null && page.source >= count)) throw new Error("本机页面记录与原始 PDF 不一致");
}

export function applyPageEntries(document: PDFDocument, pages: PageEntry[]): void {
  validatePageSources(pages, document.getPageCount());
  const retained = new Set(pages.flatMap((page) => page.source === null ? [] : [page.source]));
  for (let source = document.getPageCount() - 1; source >= 0; source--) {
    if (!retained.has(source)) document.removePage(source);
  }
  for (const [index, page] of pages.entries()) {
    if (page.source === null) document.insertPage(index, [page.width, page.height]);
  }
}
