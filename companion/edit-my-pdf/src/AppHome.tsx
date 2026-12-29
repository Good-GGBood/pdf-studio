import { useEffect, useId, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { DragEvent as ReactDragEvent } from "react";
import {
  ArrowRight,
  Check,
  FilePlus2,
  FileText,
  FolderOpen,
  Lock,
  MousePointerClick,
  Sparkles,
  Trash2,
  TriangleAlert,
  Upload,
} from "lucide-react";
import { Popover as PopoverPrimitive } from "radix-ui";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useVisitCounter } from "./counter.ts";
import { PRODUCT, publicUrl, routeHref, ROUTES } from "./data/product.ts";
import { createBlankPdf, loadPdf, openDocument } from "./pdf.ts";
import { navigate, plainClick } from "./router.ts";
import {
  createSession,
  listSessions,
  readSession,
  readySessions,
  removeSession,
  type SessionInfo,
} from "./session.ts";
import { AppBar } from "./AppBar.tsx";
import { ThemeSelect } from "./ThemeSelect.tsx";
import { readTransfer, acknowledgeTransfer } from "./pdfTransfer.js";
import "./chrome.css";
import "./AppHome.css";

const SAMPLE_URL = publicUrl("sample.pdf");
const SAMPLE_NAME = "示例文档.pdf";
const incomingTransfers = new Map<string, Promise<string>>();
function importTransfer(token: string): Promise<string> {
  let pending = incomingTransfers.get(token);
  if (!pending) {
    pending = (async () => {
      const incoming = await readTransfer(token, "edit");
      if (!incoming) throw new Error("中转文档已过期或已接收，请从 PDF Studio 重新发送。");
      const bytes = new Uint8Array(incoming.bytes);
      const task = openDocument(bytes.slice());
      try { await task.promise; } finally { await task.destroy(); }
      const id = await createSession(incoming.name, bytes, []);
      await acknowledgeTransfer(token, "edit");
      return id;
    })();
    incomingTransfers.set(token, pending);
    void pending.catch(() => incomingTransfers.delete(token));
  }
  return pending;
}

type Preview = { src: string; pages: number; bytes: number };

// First-page previews, kept for the visit so going back to this screen does not render them again.
const previews = new Map<string, Preview>();

// The "confirming" key for the list's 清空本地文档, distinct from any session id.
const ALL_DOCUMENTS = "all-documents";

function formatWhen(timestamp: number): string {
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(
    timestamp,
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

// Renders the first page of a stored document at thumbnail size.
async function renderPreview(id: string): Promise<Preview | null> {
  const saved = await readSession(id);
  if (!saved) return null;
  const task = openDocument(saved.bytes.slice(0));
  const doc = await task.promise;
  try {
    const page = await doc.getPage(1);
    const base = page.getViewport({ scale: 1 });
    const scale = (320 * (window.devicePixelRatio || 1)) / base.width;
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    await page.render({ canvas, viewport }).promise;
    return { src: canvas.toDataURL("image/jpeg", 0.82), pages: saved.pages?.length ?? doc.numPages, bytes: saved.bytes.byteLength };
  } finally {
    await task.destroy();
  }
}

function usePreviews(sessions: SessionInfo[]): Map<string, Preview> {
  const [, bump] = useState(0);
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      for (const session of sessions) {
        if (cancelled) return;
        if (previews.has(session.id)) continue;
        try {
          const preview = await renderPreview(session.id);
          if (preview && !cancelled) {
            previews.set(session.id, preview);
            bump((value) => value + 1);
          }
        } catch {
          // A document that cannot be previewed still opens from its card.
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sessions]);
  return previews;
}

// A destructive button that asks first, in a small panel anchored to itself. The card clips its own
// box, so the panel is portalled and positioned by the popover, above the button when there is room
// and below it otherwise. Escape, an outside click or "取消" close it and give focus back to the button.
function ConfirmRemove({
  open,
  onOpenChange,
  onConfirm,
  title,
  description,
  yes,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
  title: string;
  description: string;
  yes: string;
  children: ReactNode;
}) {
  const titleId = useId();
  const descriptionId = useId();
  const keepRef = useRef<HTMLButtonElement>(null);
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent
        className="doc-confirm"
        role="alertdialog"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        side="top"
        align="end"
        sideOffset={8}
        collisionPadding={16}
        onOpenAutoFocus={(event) => {
          // Land on the safe choice.
          event.preventDefault();
          keepRef.current?.focus({ preventScroll: true });
        }}
      >
        <div className="doc-confirm-body">
          <span className="doc-confirm-icon" aria-hidden="true">
            <TriangleAlert />
          </span>
          <div className="doc-confirm-text">
            <strong id={titleId}>{title}</strong>
            <p id={descriptionId}>{description}</p>
          </div>
        </div>
        <div className="doc-confirm-actions">
          <Button ref={keepRef} type="button" size="sm" variant="ghost" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button type="button" size="sm" variant="destructive" className="doc-confirm-yes" onClick={onConfirm}>
            <Trash2 />
            {yes}
          </Button>
        </div>
        <PopoverPrimitive.Arrow className="doc-confirm-arrow" width={12} height={12} aria-hidden="true" />
      </PopoverContent>
    </Popover>
  );
}

// A stored document.
function DocumentCard({
  session,
  preview,
  confirming,
  onConfirmingChange,
  onRemove,
}: {
  session: SessionInfo;
  preview: Preview | undefined;
  confirming: boolean;
  onConfirmingChange: (open: boolean) => void;
  onRemove: () => void;
}) {
  const path = ROUTES.edit(session.id);
  const href = routeHref(path);
  const open = (event: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; button: number; preventDefault: () => void }) => {
    if (!plainClick(event)) return;
    event.preventDefault();
    navigate(path);
  };
  return (
    <li className="doc-card">
      <a className="doc-thumb" href={href} onClick={open} aria-label={`Open ${session.name}`}>
        {preview ? (
          <img src={preview.src} alt="" />
        ) : (
          <span className="doc-thumb-empty" aria-hidden="true">
            <FileText />
          </span>
        )}
        <span className="doc-thumb-open">
          打开 <ArrowRight aria-hidden="true" />
        </span>
      </a>
      <div className="doc-body">
        <a className="doc-name" href={href} onClick={open} title={session.name}>
          {session.name}
        </a>
        <span className="doc-meta">
          {preview ? `${preview.pages} ${preview.pages === 1 ? "page" : "pages"} · ${formatBytes(preview.bytes)} · ` : ""}
          更新于 {formatWhen(session.updatedAt)}
        </span>
        <div className="doc-actions">
          <Button type="button" size="sm" variant="outline" onClick={() => navigate(path)}>
            打开
          </Button>
          <ConfirmRemove
            open={confirming}
            onOpenChange={onConfirmingChange}
            onConfirm={onRemove}
            title="删除这份本地文档？"
            description="同时删除当前浏览器中这份文档的编辑记录。"
            yes="确认删除"
          >
            <Button type="button" size="sm" variant="destructive" className="doc-remove" aria-label={`Remove ${session.name}`}>
              <Trash2 />
              移除
            </Button>
          </ConfirmRemove>
        </div>
      </div>
    </li>
  );
}

// The documents screen: open a PDF, start a blank page, try the sample, or continue a saved one.
export function AppHome() {
  useVisitCounter();
  const fileRef = useRef<HTMLInputElement>(null);
  const dragDepth = useRef(0);
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [ready, setReady] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState<"open" | "blank" | "sample" | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The card whose Remove is asking for confirmation (or ALL_DOCUMENTS for the list's 清空本地文档); one at a time.
  const [confirming, setConfirming] = useState<string | null>(null);
  const previewMap = usePreviews(sessions);

  useEffect(() => {
    const token = new URLSearchParams(location.search).get("transfer");
    if (!token) return;
    let cancelled = false;
    setBusy("open");
    void importTransfer(token).then((id) => {
      if (!cancelled) navigate(`/edit/${id}`);
    }, (cause) => {
      if (!cancelled) { setBusy(null); setError(cause instanceof Error ? cause.message : "无法接收中转文档。"); }
    });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    document.title = `PDF 在线编辑 · ${PRODUCT.name} · PDF Studio`;
    document
      .querySelector('meta[name="description"]')
      ?.setAttribute("content", `使用 ${PRODUCT.name} 在浏览器本地编辑 PDF，支持原文修改、签名、文字和图形。`);
    document.querySelector('meta[name="robots"]')?.setAttribute("content", "noindex, nofollow");
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      await readySessions();
      if (cancelled) return;
      setSessions(listSessions());
      setReady(true);
    })();
    const refresh = () => setSessions(listSessions());
    window.addEventListener("storage", refresh);
    return () => {
      cancelled = true;
      window.removeEventListener("storage", refresh);
    };
  }, []);

  const openBytes = async (name: string, bytes: Uint8Array): Promise<string> => {
    const parsed = await loadPdf(bytes, name);
    await parsed.doc.cleanup();
    return createSession(name, bytes, []);
  };

  const openFiles = async (files: File[]) => {
    const pdfs = files.filter((file) => file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf"));
    if (pdfs.length === 0) {
      setError("请选择扩展名为 .pdf 的文件。");
      return;
    }
    setBusy("open");
    setError(null);
    let firstId = "";
    try {
      for (const file of pdfs) {
        const id = await openBytes(file.name, new Uint8Array(await file.arrayBuffer()));
        if (!firstId) firstId = id;
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "";
      setError(
        message.toLowerCase().includes("password")
          ? "此 PDF 受密码保护，请先解密后再打开。"
          : "无法打开此 PDF，请检查文件是否有效。",
      );
    } finally {
      setBusy(null);
    }
    if (firstId) navigate(ROUTES.edit(firstId));
  };

  const startBlank = async () => {
    setBusy("blank");
    setError(null);
    try {
      const id = await createSession("Untitled.pdf", await createBlankPdf(), []);
      navigate(ROUTES.edit(id));
    } catch {
      setError("无法创建空白页，请重试。");
    } finally {
      setBusy(null);
    }
  };

  const openSample = async () => {
    setBusy("sample");
    setError(null);
    try {
      const response = await fetch(SAMPLE_URL);
      if (!response.ok) throw new Error("missing");
      const id = await openBytes(SAMPLE_NAME, new Uint8Array(await response.arrayBuffer()));
      navigate(ROUTES.edit(id));
    } catch {
      setError("示例加载失败，请重试。");
    } finally {
      setBusy(null);
    }
  };

  const onDragEnter = (event: ReactDragEvent<HTMLElement>) => {
    event.preventDefault();
    dragDepth.current += 1;
    setDragging(true);
  };
  const onDragLeave = () => {
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragging(false);
  };
  const onDrop = (event: ReactDragEvent<HTMLElement>) => {
    event.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    void openFiles([...event.dataTransfer.files]);
  };

  return (
    <div
      className="home"
      onDragEnter={onDragEnter}
      onDragOver={(event) => event.preventDefault()}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {dragging && (
        <div className="home-overlay" aria-hidden="true">
          <div className="home-overlay-card">
            <Upload />
            <strong>松开以打开</strong>
            <span>文件在当前设备处理。</span>
          </div>
        </div>
      )}
      <AppBar
        brandTo={ROUTES.home}
        brandLabel={`${PRODUCT.name} home`}
        center={
          <div className="doc-title">
            <span className="doc-title-static">
              <span className="doc-title-name">我的文档</span>
            </span>
          </div>
        }
      >
        <ThemeSelect />
        <Button type="button" disabled={busy !== null} onClick={() => fileRef.current?.click()}>
          <Upload />
          {busy === "open" ? "正在打开…" : "打开 PDF"}
        </Button>
      </AppBar>

      <main className="home-main">
        <section className="home-hero">
          <div className="home-hero-copy">
            <p className="home-eyebrow">
              <Sparkles aria-hidden="true" /> PDF 在线编辑
            </p>
            <h1>打开 PDF，开始编辑。</h1>
            <p className="home-lede">
              将 PDF 拖到此页面，或从电脑中选择文件。点击原有文字即可修改，也可添加文字、图形和签名。文件在当前浏览器处理。
            </p>
            <div className="home-actions">
              <Button type="button" size="lg" disabled={busy !== null} onClick={() => fileRef.current?.click()}>
                <FolderOpen />
                {busy === "open" ? "正在打开…" : "选择 PDF"}
              </Button>
              <Button type="button" size="lg" variant="outline" disabled={busy !== null} onClick={() => void startBlank()}>
                <FilePlus2 />
                {busy === "blank" ? "正在创建…" : "新建空白页"}
              </Button>
              <Button type="button" size="lg" variant="outline" disabled={busy !== null} onClick={() => void openSample()}>
                <FileText />
                {busy === "sample" ? "正在打开…" : "试用示例"}
              </Button>
            </div>
            {error && (
              <p className="home-error" role="alert">
                {error}
              </p>
            )}
            <ul className="home-facts">
              <li>
                <Check aria-hidden="true" /> 修改原有文字，尽量保留字体
              </li>
              <li>
                <Check aria-hidden="true" /> 导出为可选择的 PDF 文字
              </li>
              <li>
                <Lock aria-hidden="true" /> 文件在本机处理
              </li>
            </ul>
          </div>
          <button
            type="button"
            className="home-drop"
            disabled={busy !== null}
            onClick={() => fileRef.current?.click()}
            aria-label="选择并打开 PDF"
          >
            <span className="home-drop-art" aria-hidden="true">
              <span className="sheet sheet-back" />
              <span className="sheet sheet-mid" />
              <span className="sheet sheet-front">
                <span className="sheet-line w1" />
                <span className="sheet-line w3" />
                <span className="sheet-line w3 hot" />
                <span className="sheet-line w2" />
                <span className="sheet-line w3" />
                <span className="sheet-line w2" />
              </span>
              <span className="sheet-cursor">
                <MousePointerClick />
              </span>
            </span>
            <strong>将 PDF 拖到这里</strong>
            <span>或点击选择文件；可处理的大小取决于设备内存。</span>
          </button>
        </section>

        <section className="home-docs" aria-labelledby="docs-heading">
          <div className="home-docs-head">
            <h2 id="docs-heading">保存在当前浏览器</h2>
            <div className="home-docs-tools">
              <span>
                {sessions.length === 0
                  ? "暂无本地记录"
                  : `${sessions.length} 份文档 · 保存在当前设备`}
              </span>
              {sessions.length > 1 && (
                <ConfirmRemove
                  open={confirming === ALL_DOCUMENTS}
                  onOpenChange={(open) => setConfirming(open ? ALL_DOCUMENTS : null)}
                  onConfirm={() => {
                    setConfirming(null);
                    for (const session of sessions) {
                      removeSession(session.id);
                      previews.delete(session.id);
                    }
                    setSessions(listSessions());
                  }}
                  title={`删除全部 ${sessions.length} 份本地文档？`}
                  description="删除当前浏览器中所有文档及其编辑记录。"
                  yes="确认全部删除"
                >
                  <Button type="button" size="sm" variant="ghost" className="doc-remove-all">
                    <Trash2 />
                    清空本地文档
                  </Button>
                </ConfirmRemove>
              )}
            </div>
          </div>
          {ready && sessions.length === 0 ? (
            <div className="home-empty">
              <span className="home-empty-icon" aria-hidden="true">
                <FileText />
              </span>
              <strong>尚未打开文档</strong>
              <span>打开的 PDF 会显示在这里，刷新后可继续编辑。请及时下载结果。</span>
              <Button type="button" variant="outline" disabled={busy !== null} onClick={() => void openSample()}>
                打开示例文档 <ArrowRight />
              </Button>
            </div>
          ) : (
            <ul className="doc-grid">
              {sessions.map((session) => (
                <DocumentCard
                  key={session.id}
                  session={session}
                  preview={previewMap.get(session.id)}
                  confirming={confirming === session.id}
                  onConfirmingChange={(open) => setConfirming(open ? session.id : null)}
                  onRemove={() => {
                    setConfirming(null);
                    removeSession(session.id);
                    previews.delete(session.id);
                    setSessions(listSessions());
                  }}
                />
              ))}
            </ul>
          )}
        </section>

        <p className="home-fine">
          文件与编辑记录保存在当前浏览器，清理浏览器数据会丢失本地记录，请及时下载。扫描件需先 OCR；原文修改受嵌入字体和字符覆盖范围限制。 ·{" "}
          <a href="/tools/pdf-studio/">PDF Studio 综合工作台</a> · {" "}
          <a href={PRODUCT.repository} rel="noopener noreferrer" target="_blank">
            原项目源码
          </a> · <a href={publicUrl("THIRD-PARTY.txt")}>开源许可</a>
        </p>
      </main>

      <input
        ref={fileRef}
        type="file"
        accept="application/pdf,.pdf"
        multiple
        hidden
        onChange={(event) => {
          const files = [...(event.target.files ?? [])];
          event.target.value = "";
          if (files.length > 0) void openFiles(files);
        }}
      />
    </div>
  );
}
