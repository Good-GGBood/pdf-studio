import { useEffect, useRef, useState } from "react";
import type { PDFDocumentLoadingTask, PDFPageProxy, PageViewport } from "pdfjs-dist";
import { PanelHead } from "./PanelChrome.tsx";
import { FilePlus2, RefreshCw, Trash2 } from "lucide-react";
import { prefersReducedMotion, revealIn } from "./reveal.ts";
import { openDocument, startRender } from "./pdf.ts";
import type { PageEntry } from "./pageStructure.ts";
import { SupersededPdfOutput } from "./pdfOutputCache.ts";

// The thumbnail strip beside the viewer: one small rendering per page, the shown page marked,
// a click scrolling to that page. Thumbnails are drawn when they scroll into view and rotate
// with the pages, by the same CSS turn the page frames use.

const THUMB_WIDTH = 128;

function Thumb({
  page,
  viewport,
  rotation,
  index,
  current,
  root,
  onGo,
  onDelete,
  canDelete,
}: {
  page: PDFPageProxy;
  viewport: PageViewport;
  rotation: number;
  index: number;
  current: boolean;
  root: React.RefObject<HTMLDivElement | null>;
  onGo: (index: number) => void;
  onDelete: (index: number) => void;
  canDelete: boolean;
}) {
  const itemRef = useRef<HTMLLIElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(false);
  const [drawn, setDrawn] = useState(false);
  const [failed, setFailed] = useState(false);

  // Only thumbnails near the visible part of the strip are rendered.
  useEffect(() => {
    const item = itemRef.current;
    if (!item) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setVisible(true);
      },
      { root: root.current, rootMargin: "320px 0px" },
    );
    observer.observe(item);
    return () => observer.disconnect();
  }, [root]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!visible || !canvas) return;
    setDrawn(false);
    setFailed(false);
    const task = startRender(page, canvas, THUMB_WIDTH / viewport.width);
    let cancelled = false;
    task.promise.then(
      () => {
        if (!cancelled) setDrawn(true);
      },
      () => {
        if (!cancelled) setFailed(true);
      },
    );
    return () => {
      cancelled = true;
      task.cancel();
    };
  }, [visible, page, viewport]);

  useEffect(() => {
    const item = itemRef.current;
    const scroller = root.current;
    if (!current || !item || !scroller) return;
    revealIn(scroller, item, "nearest", !prefersReducedMotion());
  }, [current, root]);

  const sideways = rotation % 180 !== 0;
  const shownWidth = sideways ? viewport.height : viewport.width;
  const shownHeight = sideways ? viewport.width : viewport.height;
  const boxHeight = (THUMB_WIDTH * shownHeight) / shownWidth;
  const canvasWidth = (THUMB_WIDTH * viewport.width) / shownWidth;
  const canvasHeight = (THUMB_WIDTH * viewport.height) / shownWidth;

  return (
    <li ref={itemRef} className={current ? "thumb current" : "thumb"}>
      <button
        type="button"
        className="thumb-button"
        aria-label={`Page ${index + 1}`}
        aria-current={current ? "page" : undefined}
        onClick={() => onGo(index)}
      >
        <span className={drawn ? "thumb-paper drawn" : "thumb-paper"} style={{ width: THUMB_WIDTH, height: boxHeight }}>
          <canvas
            ref={canvasRef}
            style={{
              width: canvasWidth,
              height: canvasHeight,
              left: (THUMB_WIDTH - canvasWidth) / 2,
              top: (boxHeight - canvasHeight) / 2,
              transform: `rotate(${rotation}deg)`,
            }}
          />
          {failed && <span className="thumb-error">预览不可用</span>}
        </span>
        <span className="thumb-number">{index + 1}</span>
      </button>
      <button type="button" className="thumb-delete" aria-label={`删除第 ${index + 1} 页`} title={canDelete ? `删除第 ${index + 1} 页，可撤销` : "至少保留一页"} disabled={!canDelete} onClick={() => onDelete(index)}><Trash2 size={14} /></button>
    </li>
  );
}

export function PagesPanel({
  pages,
  viewports,
  rotation,
  current,
  onGo,
  onAddPage,
  onDeletePage,
  pageEntries,
  active,
  busy,
  prepareOutput,
}: {
  pages: PDFPageProxy[];
  viewports: PageViewport[];
  rotation: number;
  current: number;
  onGo: (index: number) => void;
  onAddPage: () => void;
  onDeletePage: (index: number) => void;
  pageEntries: PageEntry[];
  active: boolean;
  busy: boolean;
  prepareOutput: () => Promise<Uint8Array>;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const documentRef = useRef<PDFDocumentLoadingTask | null>(null);
  const [preview, setPreview] = useState<{ pages: PDFPageProxy[]; viewports: PageViewport[]; plan: PageEntry[]; rotation: number } | null>(null);
  const [status, setStatus] = useState("");
  const [previewError, setPreviewError] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    let candidate: PDFDocumentLoadingTask | null = null;
    setStatus("正在更新预览…");
    setPreviewError(false);
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const bytes = await prepareOutput();
          if (cancelled) return;
          // PDF.js transfers its input to a worker. Preserve cached bytes for the download.
          candidate = openDocument(bytes.slice(0));
          const doc = await candidate.promise;
          const rendered = await Promise.all(Array.from({ length: doc.numPages }, (_, index) => doc.getPage(index + 1)));
          if (cancelled) { await candidate.destroy(); return; }
          const previous = documentRef.current;
          documentRef.current = candidate;
          setPreview({ pages: rendered, viewports: rendered.map((page) => page.getViewport({ scale: 1 })), plan: pageEntries, rotation });
          setStatus("");
          if (previous) requestAnimationFrame(() => { void previous.destroy().catch(() => undefined); });
        } catch (cause) {
          if (candidate && candidate !== documentRef.current) void candidate.destroy().catch(() => undefined);
          if (cancelled || cause instanceof SupersededPdfOutput) return;
          setPreviewError(true);
          setStatus(cause instanceof Error ? `预览更新失败：${cause.message}` : "预览更新失败，请重试。");
        }
      })();
    }, 550);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      if (candidate && candidate !== documentRef.current) void candidate.destroy().catch(() => undefined);
    };
  }, [active, prepareOutput, pageEntries, rotation, retry]);
  useEffect(() => () => { void documentRef.current?.destroy().catch(() => undefined); }, []);
  const shown = preview?.plan === pageEntries && preview.rotation === rotation ? preview : null;
  const shownPages = shown?.pages ?? pages;
  const shownViewports = shown?.viewports ?? viewports;
  return (
    <aside className="pages-panel" aria-label="页面">
      <PanelHead title="页面" count={pages.length}>
        <button type="button" className="add-page-button" title="在当前页后新增空白页" aria-label="在当前页后新增空白页" disabled={busy} onClick={onAddPage}><FilePlus2 size={18} /></button>
      </PanelHead>
      {status && <div className={`pages-preview-status${previewError ? " failed" : ""}`} role="status"><span>{status}</span>{previewError && <button type="button" aria-label="重试页面预览" onClick={() => setRetry((value) => value + 1)}><RefreshCw size={14} />重试</button>}</div>}
      <div className="pages-panel-scroll" ref={scrollRef}>
        <ol className="thumb-list">
          {shownPages.map((page, index) => (
            <Thumb
              key={pageEntries[index]?.id ?? index}
              page={page}
              viewport={shownViewports[index] ?? page.getViewport({ scale: 1 })}
              rotation={shown ? 0 : rotation}
              index={index}
              current={index === current}
              root={scrollRef}
              onGo={onGo}
              onDelete={onDeletePage}
              canDelete={pages.length > 1 && !busy}
            />
          ))}
        </ol>
      </div>
    </aside>
  );
}
