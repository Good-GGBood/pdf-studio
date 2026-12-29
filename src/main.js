import { droppedFiles, isInsertImage, readInsertImage, imagePlacement } from './image-import.js';
import './style.css';
import './navigation.css';
import './reader.css';
import './studio.css';
import './page-manager.css';
import { openPageManager } from './page-manager.js';
import { movePages, dropPosition, reversePages, turnPages, duplicatePages, materializeOrder,
  pageMapping, remapBookmarks, remapLinks, bookmarkSections, isOriginalLayout } from './page-order.js';
import { initLibrary, formatTime as fmtRecentTime, formatSize } from './library.js';
import { initDesk } from './desk.js';
import { fieldValue, fieldFilled, clearedForm, importFormCsv } from './form-data.js';
import { readerScale, PDF_CSS_SCALE } from './reader-geometry.js';
import { initReaderControls, initSidebarViews } from './reader-controls.js';
import * as V from './viewer.js';
import { ScrollList } from './scroll.js';
import { Annotator, fabric } from './annotate.js';
import { buildPdf, makeMap, rotateModel, readForm, applyForm, setFontBuffer, fmtPageNo } from './exporter.js';
let ocrMod = null;
const loadOcr = () => (ocrMod ||= import('./ocr.js'));
import * as T from './tools.js';
import * as D from './store.js';
import { buildDraftMeta, planDraftRestore } from './draft-state.js';
import { headingsFromPages } from './outline-gen.js';
import { groupLines, buildDocx, pageBlocks, stripMargins } from './docx.js';
import { detectTables, tablesToCsv, tableToText } from './tables.js';
const loadZip = () => import('jszip').then((m) => m.default);
import { $, $$, toast, download, baseName, parseRange, parseRangeEx, rangeBrief, indentText, dialog, confirmDialog, clamp } from './util.js';
import { PDFDocument } from '@cantoo/pdf-lib';
import * as PF from './pagefmt.js';
import * as H from './health.js';
import { initSiteIntegration } from './site-integration.js';
import { stagePdfFiles, createPdfPicker } from './open-files.js';
import { persistDraftVersion, shareDraftSave } from './draft-save.js';
import { outlinePages } from './pdf-outline.js';
import { createTextEditor } from './text-edit.js';

/* ================= 状态 ================= */
const S = {
  docs: new Map(),     // docId -> { bytes, name }
  imgWm: null,         // 图片水印 { bytes, mime, name }
  pdfs: new Map(),     // docId -> pdfjs 文档
  pages: [],           // { id, docId, index, extraRot, model[] }
  cur: 0,
  zoom: 1,
  viewMode: 'page',
  anno: null,
  base: null,          // 当前页 scale=1 视口（pt）
  viewport: null,      // 当前页显示视口
  text: [],
  formDocId: null,
  forms: new Map(),   // source id -> fields and edits; names need only be unique within their PDF
  get formValues() { return this.forms.get(this.formDocId)?.values || Object.create(null); },
  bookmarks: [],       // 自定义书签 { title, page }
  searchIndex: null,
  searchHits: [],
  searchAt: -1,
  searchOcc: [],
  syncPage: false,
  scroll: false,
  thumbSel: new Set(),  // 缩略图多选（页索引）
  thumbAnchor: null
};
if (import.meta.env.DEV) window.__PDFS = S;
let docSeq = 0;
let scrollCtl = null;
let reader = null;
let pageSeq = 0;
let busy = false;
let documentRevision = 0;
let arranging = false;
const annotationHistory = new Map();
function bindAnnotationHistory(spec) {
  let history = annotationHistory.get(spec.id);
  if (!history) {
    history = {undo:[],redo:[]};
  }
  // Only keep undo stacks for a bounded set of recently visited pages.
  annotationHistory.delete(spec.id);
  annotationHistory.set(spec.id,history);
  if (annotationHistory.size > 32) annotationHistory.delete(annotationHistory.keys().next().value);
  anno._undo = history.undo;
  anno._redo = history.redo;
  anno.pageId = spec.id;
}
let pendingPage = null;   // 渲染中又点了别的页，渲染完接着去那一页

/* ================= 启动 ================= */
// fabric 需要自己的 canvas；插在 pdf 画布之后、文本层之前
const fabEl = document.createElement('canvas');
fabEl.id = 'fabric-canvas';
$('#page-wrap').insertBefore(fabEl, $('#text-layer'));

const anno = new Annotator({
  inkCanvas: $('#anno-canvas'),
  fabricCanvas: fabEl,
  pageWrap: $('#page-wrap'),
  onChange: () => {
    $('#btn-undo').disabled = !anno._undo.length;
    $('#btn-redo').disabled = !anno._redo.length;
    updateAnnoCount();
    markDirty();
    scheduleCurrentThumb();
  }
});
anno.onToolChange = (tool) => setTool(tool);
anno.onTextEditEnd = () => reader?.resumeResize();
S.anno = anno;

/* ================= 草稿自动保存（IndexedDB） ================= */
let dirty = true;
let lastSig = '';
let saveBusy = false;
let opening = false;
let lastChangeAt = 0;
let saveTimer = 0;
let changeRevision = 0;

/** 标记有改动：停手 2.5 秒后再落盘，连续绘制期间不反复写 IndexedDB */
function markDirty() {
  changeRevision++;
  dirty = true;
  lastChangeAt = Date.now();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    if (anno.busy) markDirty();
    else doSaveDraft();
  }, 2500);
}

/** 轻量状态指纹：页/当前页/缩放/文档数/每页模型条数/书签/表单值 */
function quickSig() {
  return [
    S.pages.length,
    S.cur,
    Math.round(S.zoom * 1000),
    S.docs.size,
    S.pages.map((p) => `${p.docId}#${p.index}#${p.extraRot}#${(p.model || []).length}`).join(','),
    S.bookmarks.map((b) => `${b.title}@${b.page}@${b.depth || 0}`).join('|'),
    [...diffMarks.entries()].map(([i, k]) => `${i}:${k}`).join(','),
    S.formDocId, JSON.stringify([...S.forms].map(([id, form]) => [id, form.values]))
  ].join(';');
}

const doSaveDraft = shareDraftSave(writeDraft);
async function flushDraft() {
  const revision = documentRevision;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (opening) {
      await new Promise(resolve => $('#stage').addEventListener('studio-open-idle', resolve, {once:true}));
    }
    // A page turn or automatic fit may still be rendering when Back is clicked.
    // Wait for the canvas to belong to S.cur before serializing its annotations.
    await waitForPageRender(revision);
    if (anno.busy || !S.docs.size) return false;
    if (await doSaveDraft()) return revision === documentRevision;
  }
  return false;
}
async function writeDraft() {
  if (opening || arranging || saveBusy || busy || anno.busy || !S.docs.size) return false;
  saveBusy = true;
  try {
    saveCurrent();
    const ids = [...S.docs.keys()];
    const marks = [...diffMarks.entries()].map(([i, k]) => [i, k, diffWhy.get(i) || '']);
    const meta = buildDraftMeta(S, currentName(), marks);
    meta.pageLabels = pageLabels;
    meta.noPageNumber = [...pnNoPageSet];
    const docs = ids.map((id) => {
      const d = S.docs.get(id);
      return { id, name: d.name, bytes: d.bytes, password: d.password };
    });
    const revision = changeRevision;
    const signature = quickSig();
    dirty = !await persistDraftVersion(meta, docs, revision, () => changeRevision, D.saveDraft);
    lastSig = signature;
    const st = $('#draft-state');
    if (st) st.textContent = dirty ? '有新改动，等待保存' : '草稿已保存 ' + new Date().toLocaleTimeString('zh-CN', { hour12: false });
    return !dirty;
  } catch (e) {
    console.warn('草稿保存失败', e);
    const status = $('#draft-state');
    if (status) status.textContent = '本机保存失败，请下载备份';
    return false;
  } finally {
    saveBusy = false;
    if (dirty) { clearTimeout(saveTimer); saveTimer = setTimeout(() => { if (anno.busy) markDirty(); else void doSaveDraft(); }, 2500); }
  }
}

function draftWatch() {
  if (!S.docs.size || anno.busy || busy) return;
  if (Date.now() - lastChangeAt < 2000) return; // 还在连续操作，等停手
  if (dirty || quickSig() !== lastSig) doSaveDraft();
}

async function restoreDraft({ meta, docs }) {
  const plan = planDraftRestore(meta, docs, {
    newDocId: () => `d${++docSeq}`,
    newPageId: () => `p${++pageSeq}`
  });
  if (!plan.pages.length) return false;

  // Prepare all inputs before releasing the open document.
  const revision = documentRevision;
  const forms = new Map();
  const restored = new Map();
  for (const d of plan.docs) {
    const bytes = d.password ? await T.decryptPdf(d.bytes, d.password) : d.bytes;
    restored.set(d.id, {bytes, name:d.name});
    if (!meta.forms || plan.forms.has(d.id)) await registerForm(d.id, bytes, plan.forms.get(d.id), forms);
  }
  if (opening || revision !== documentRevision) return false;
  releasePdfCache();
  S.docs.clear();
  for (const [id, value] of restored) S.docs.set(id, value);
  S.title = plan.name;
  resetDocMeta(plan.name);
  S.pages = plan.pages;
  S.bookmarks = plan.bookmarks;
  pageLabels = meta.pageLabels || [];
  pnNoPageSet = new Set(meta.noPageNumber || []);
  S.forms = forms;
  S.formDocId = plan.formDocId;
  S.zoom = plan.zoom;
  S.viewMode = plan.viewMode;
  S.cur = plan.cur;
  S.restoreScroll = !!plan.scroll;
  S.searchIndex = null;
  S.searchHits = [];
  S.searchAt = -1;
  $('#doc-name').textContent = plan.name;
  document.title = `${plan.name} · PDF Studio`;
  $('#empty-hint').hidden = true;
  await renderThumbs();
  await showPage(plan.cur, { noSave: true });
  diffMarks.clear();
  diffWhy.clear();
  for (const [i, kind, why] of plan.diffMarks || []) {
    if (!Number.isInteger(i) || i < 0 || i >= S.pages.length) continue;
    diffMarks.set(i, kind);
    if (why) diffWhy.set(i, why);
  }
  if (diffMarks.size) {
    saveDiffMarks();
    refreshBadges();
    updatePageDiff();
  }
  if (S.restoreScroll) {
    S.restoreScroll = false;
    await enterScroll();
  }
  return true;
}

const savedBanner = $('#desk-saved');
async function tryRestoreDraft(ask = true) {
  const revision = documentRevision;
  try {
    const dr = await D.loadDraft();
    if (opening || revision !== documentRevision || S.docs.size) return;
    if (!dr?.meta?.pages?.length) {
      savedBanner.hidden = true;
      if (!ask) toast('没有可恢复的草稿。', 'warn');
      return;
    }
    const {name, pages, savedAt} = dr.meta;
    const description = (name || '未命名') + ' · ' + pages.length + ' 页 · ' + fmtRecentTime(savedAt);
    savedBanner.querySelector('span').textContent = description;
    savedBanner.hidden = false;
    if (ask && !await confirmDialog('恢复上次的草稿？',
      description + '。取消后仍可在工作台恢复，新的自动保存将替换此草稿。')) return;
    if (revision !== documentRevision) return;
    if (!await restoreDraft(dr)) throw new Error('草稿缺少可用页面。');
    toast('已恢复上次编辑的草稿', 'ok');
    markDirty();
  } catch (e) {
    console.warn('恢复草稿失败', e);
    toast('无法恢复本机草稿，请检查存储设置或打开原文件。', 'err');
  }
}
$('#saved-restore').addEventListener('click', async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try { await tryRestoreDraft(false); } finally { button.disabled = false; }
});

async function removeDraft() {
  const ok = await confirmDialog('删除当前自动保存的草稿？',
    '不会删除硬盘文件、最近文件或上一个草稿备份。继续编辑时会重新保存。');
  if (!ok) return;
  const revision = changeRevision;
  try {
    clearTimeout(saveTimer);
    if (saveBusy) await doSaveDraft();
    if (revision !== changeRevision) return toast('有新改动，未删除草稿。', 'warn');
    clearTimeout(saveTimer);
    await D.clearDraft();
    savedBanner.hidden = true;
    if (revision === changeRevision) {
      dirty = false;
      lastSig = quickSig();
      $('#draft-state').textContent = '草稿已清除';
    }
    toast('草稿已清除', 'ok');
  } catch { toast('删除草稿失败，请检查本机存储。','err'); }
}
$('#btn-draft-clear').addEventListener('click', removeDraft);
$('#saved-remove').addEventListener('click', removeDraft);

/* ================= 文档 ================= */
let searchRevision = 0;
function resetDocumentSearch() {
  searchRevision++;
  clearTimeout(searchTimer);
  S.searchIndex = null;
  S.searchAt = -1;
  S.searchHits = [];
  S.searchOcc = [];
  S._searchKey = S._searchQ = '';
  searchHitsByPage.clear();
  srOpenPages.clear();
  if (thumbFilter === 'hit') thumbFilter = 'all';
  $('#search-input').value = '';
  $('#search-info').textContent = '';
  $('#search-results').hidden = true;
  $('#search-results').replaceChildren();
}

function releasePdfCache() {
  $('#desk-saved').hidden = true;
  // This path is only for whole-document replacement, not appending pages.
  documentRevision++;
  changeRevision++;
  clearTimeout(saveTimer);
  resetDocumentSearch();
  exitScroll(false);
  pageHist.length = 0;
  histAt = -1;
  syncHistBtns();
  pageLabels = [];
  pageLabelTxt = [];
  $('#outline-list').replaceChildren();
  $('#annots-list').replaceChildren();
  $('#btn-thumbs').click();
  annotationHistory.clear();
  anno._undo = [];
  anno._redo = [];
  anno.pageId = null;
  S.thumbAnchor = null;
  S.forms.clear();
  S.formDocId = null;
  $('#form-source-label').hidden = true;
  $('#form-source').replaceChildren();
  renderFormFields([]);
  $('#form-filter').value = '';
  $('#audit-out').replaceChildren();
  $('#ocr-out').textContent = '识别结果会显示在这里';
  S.text = [];
  $('#text-layer').replaceChildren();
  $('#draft-state').textContent = '';
  lowPageSet.clear();
  dpiPageCache.clear();
  diffMarks.clear();
  diffWhy.clear();
  pnNoPageSet.clear();
  srcMeta = { created:'', modified:'' };
  pendingPage = null;
  for (const pdf of S.pdfs.values()) void V.disposeDocument(pdf);
  S.pdfs.clear();
}

async function getPdf(docId) {
  if (S.pdfs.has(docId)) return S.pdfs.get(docId);
  const d = S.docs.get(docId);
  const revision = documentRevision;
  const pdf = await V.openDocument(d.bytes, d.password);
  if (revision !== documentRevision || S.docs.get(docId) !== d) {
    await V.disposeDocument(pdf);
    throw new Error('原文档已关闭。');
  }
  if (S.pdfs.has(docId)) {
    await V.disposeDocument(pdf);
    return S.pdfs.get(docId);
  }
  S.pdfs.set(docId, pdf);
  return pdf;
}

async function openFiles(files, append = false, remember = true) {
  if (opening || arranging || $('#page-manager').open || !$('#dialog').hidden) {
    toast('请先完成当前打开操作。','warn');
    return false;
  }
  opening = true;
  try { return await importFiles(files, append, remember); }
  finally {
    opening = false;
    $('#stage').dispatchEvent(new Event('studio-open-idle'));
  }
}

async function importFiles(files, append, remember) {
  const revision = documentRevision;
  const list = [...files].filter((f) => /pdf$/i.test(f.type) || /\.pdf$/i.test(f.name));
  if (!list.length) return toast('请选择 PDF 文件');
  const staged = await stagePdfFiles(list, {
    open: V.openDocument, decrypt: T.decryptPdf, dispose: V.disposeDocument,
    password: (name) => dialog({ title: '需要密码', sub: `${name} 已加密，请输入打开密码`, password:true, multiline:false }),
    fail: (name, error) => toast(`无法打开 ${name}：${error.message || '文件无效'}`, 'err')
  });
  if (staged.length !== list.length || revision !== documentRevision) {
    await Promise.all(staged.map(item => V.disposeDocument(item.pdf)));
    if (list.length > 1) toast('有文件未能打开，已取消整批合并。当前文档未改变。', 'err');
    return false;
  }
  if (!append) {
    S.pages = [];
    releasePdfCache();
    S.docs.clear();
    S.searchIndex = null;
    S.cur = 0;
    S.zoom = 1;
    S.viewMode = 'page';
    S.bookmarks = [];
  } else {
    saveCurrent();
    resetDocumentSearch();
  }
  for (const record of staged) {
    const id = `d${++docSeq}`;
    S.docs.set(id, { bytes: record.bytes, name: record.name });
    S.pdfs.set(id, record.pdf);
    S.bookmarks.push(...await outlinePages(record.pdf, S.pages.length));
    for (let i = 0; i < record.pdf.numPages; i++) {
      S.pages.push({ id: `p${++pageSeq}`, docId: id, index: i, extraRot: 0, model: [] });
    }
    await registerForm(id, record.bytes);
    if (remember) D.addRecent(record.name, record.original).catch(() => toast('无法写入最近文件，请检查本机存储空间。','warn'));
  }
  const names = [...S.docs.values()].map((d) => d.name);
  if (!append || !S.title) S.title = names[0] || 'document.pdf';
  $('#doc-name').textContent = names.length > 1
    ? `${names[0]} 等 ${names.length} 个文件`
    : names[0] || '未打开文件';
  document.title = `${names[0] || 'PDF Studio'} · PDF Studio`;
  $('#empty-hint').hidden = true;
  if (!append) {
    lowPageSet.clear(); restoreDiffMarks(); resetDocMeta(names[0] || '');
    srcMeta = { created: '', modified: '' };
    // 记下原文件的时间戳：属性面板拿它当「保留原样」的参照
    const firstId = [...S.docs.keys()][0];
    const rec = firstId && S.docs.get(firstId);
    if (rec) {
      try {
        if (S.docs.size === 1) {
          const labels = await (await getPdf(firstId)).getPageLabels().catch(() => null);
          if (labels?.length) await loadPageLabels(rec.bytes);
        }
        const raw = await T.getMeta(rec.bytes);
        srcMeta = { created: raw.created || '', modified: raw.modified || '' };
      } catch { /* 加密或坏文件就留空 */ }
    }
  }
  await renderThumbs();
  await showPage(append ? S.pages.length - 1 : 0, { noSave: true });
  scanLowPages().catch(() => {});
  wireRangeChecks();
  loadTxtOpts();
  markDirty();
  return true;
}

async function newDocument() {
  const nd = await PDFDocument.create();
  nd.addPage([595.28, 841.89]); // A4
  const bytes = await nd.save();
  const id = `d${++docSeq}`;
  releasePdfCache();
  S.docs.clear();
  S.docs.set(id, { bytes, name: '未命名.pdf' });
  S.pages = [{ id: `p${++pageSeq}`, docId: id, index: 0, extraRot: 0, model: [] }];
  S.cur = 0;
  S.zoom = 1;
  S.viewMode = 'page';
  if (S.thumbSel) { S.thumbSel.clear(); paintThumbSel(); }
  S.searchIndex = null;
  S.searchHits = [];
  S.searchAt = -1;
  S.title = '未命名.pdf';
  S.bookmarks = [];
  pageHist.length = 0; histAt = -1;
  resetDocMeta('未命名.pdf');
  srcMeta = { created: '', modified: '' };
  $('#doc-name').textContent = '未命名.pdf';
  document.title = '未命名.pdf · PDF Studio';
  $('#empty-hint').hidden = true;
  $('#form-count').textContent = '0';
  setTool('select');
  await renderThumbs();
  await showPage(0, { noSave: true });
  markDirty();
  toast('已新建空白 A4 文档，用「插入 → 空白页」加页', 'ok');
}

/* ================= 文档属性（导出时保留作者/主题/关键词） ================= */
let docMeta = { title: '', author: '', subject: '', keywords: '', created: '', modified: '' };
/** 原始文件的时间戳：打开文档时记一份，属性面板拿它当「保留原样」的参照 */
let srcMeta = { created: '', modified: '' };
function resetDocMeta(name) {
  docMeta = { title: name ? baseName(name, '') : '', author: '', subject: '', keywords: '', created: '', modified: '' };
}
/* ISO → datetime-local 需要的 "YYYY-MM-DDTHH:mm:ss"（按本地时区显示） */
function isoToLocalInput(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p2 = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
}
function localInputToIso(v) {
  if (!v) return '';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString();
}
function fmtMetaTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const p2 = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${p2(d.getMonth() + 1)}/${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}
/** 导出用的元数据：标题永远跟当前文件名走，其余用面板里存下的 */
function docMetaOut() {
  return {
    title: docMeta.title || baseName(currentName(), ''),
    author: docMeta.author || '',
    subject: docMeta.subject || '',
    keywords: docMeta.keywords || '',
    created: docMeta.created || '',
    modified: docMeta.modified || ''
  };
}

/* ================= 页面渲染 ================= */
function computeScale(baseWidth, baseHeight = S.base?.height || baseWidth) {
  const surface = scrollCtl ? $('#scroll-list') : $('#viewport');
  const style = getComputedStyle(surface);
  const availableWidth = surface.clientWidth - parseFloat(style.paddingLeft || 0) - parseFloat(style.paddingRight || 0);
  const availableHeight = surface.clientHeight - parseFloat(style.paddingTop || 0) - parseFloat(style.paddingBottom || 0);
  return readerScale({ width: baseWidth, height: baseHeight, availableWidth, availableHeight, mode: S.viewMode, zoom: S.zoom });
}

function saveCurrent() {
  if (!S.pages.length || !S.anno || !S.anno.canvas) return;
  const spec = S.pages[S.cur];
  if (!spec || spec.id !== S.anno.pageId) return;
  spec.model = S.anno.serialize();
}

/* ---------- 阅读历史（前进 / 后退） ---------- */
const pageHist = [];
let histAt = -1;
function syncHistBtns() {
  const b = $('#btn-back'), f = $('#btn-fwd');
  if (b) b.disabled = histAt <= 0;
  if (f) f.disabled = histAt >= pageHist.length - 1;
}
function pushHist(i) {
  if (histAt >= 0 && pageHist[histAt] === i) return;
  pageHist.splice(histAt + 1);
  pageHist.push(i);
  if (pageHist.length > 80) pageHist.shift();
  histAt = pageHist.length - 1;
  syncHistBtns();
}
function histGo(d) {
  const at = histAt + d;
  if (at < 0 || at >= pageHist.length) return;
  histAt = at;
  syncHistBtns();
  showPage(pageHist[histAt], { noHist: true });
}
$('#btn-back')?.addEventListener('click', () => histGo(-1));
$('#btn-fwd')?.addEventListener('click', () => histGo(1));

async function showPage(i, opts = {}) {
  if (!S.pages.length) return;
  if (busy) { pendingPage = { i, opts }; return; }
  if (!opts.noSave) saveCurrent();
  const previousPage = S.cur;
  const anchor = opts.readerAnchor || reader?.capture();
  busy = true;
  $('#stage').setAttribute('aria-busy', 'true');
  const revision = documentRevision;
  try {
    S.cur = clamp(i, 0, S.pages.length - 1);
    if (!opts.noHist && !scrollCtl) pushHist(S.cur);
    if (scrollCtl) scrollCtl.setActive(S.cur, $('#page-wrap'));
    const spec = S.pages[S.cur];
    const doc = await getPdf(spec.docId);
    const page = await doc.getPage(spec.index + 1);
    if (revision !== documentRevision) return;
    const rot = normRot(page.rotate + spec.extraRot);
    const base = page.getViewport({ scale: 1, rotation: rot });
    S.base = base;

    const scale = computeScale(base.width, base.height);
    const out = await V.renderPage(page, $('#pdf-canvas'), scale, rot);
    if (revision !== documentRevision) return;
    S.viewport = out.viewport;

    const wrap = $('#page-wrap');
    wrap.style.width = `${out.cssWidth}px`;
    wrap.style.height = `${out.cssHeight}px`;
    wrap.hidden = false;

    anno.setViewport(base.width, base.height, scale);
    bindAnnotationHistory(spec);
    anno.load(spec.model || []);
    await buildTextLayer(page, base, scale);
    if (revision !== documentRevision) return;
    updatePageSize(base.width, base.height, rot);
    if (opts.readerReset || previousPage !== S.cur && !opts.readerKeepScroll) {
      if (scrollCtl) scrollCtl.scrollTo(S.cur);
      else { $('#viewport').scrollLeft = 0; $('#viewport').scrollTop = 0; }
    } else reader?.restore(anchor);
    anno.canvas.calcOffset();
    updateChrome();
    markActiveThumb();
    updatePageDpi();
  } catch (e) { if (revision === documentRevision) fail(e, '页面渲染失败'); } finally {
    busy = false;
    if (pendingPage) {
      const p = pendingPage;
      pendingPage = null;
      showPage(p.i, p.opts);
    }
    if (!busy) {
      $('#stage').removeAttribute('aria-busy');
      $('#stage').dispatchEvent(new Event('studio-render-idle'));
    }
  }
}

// A fit-to-page redraw may start between preflight and download. Wait for
// the render queue to drain, but never continue with a replacement document.
async function waitForPageRender(revision) {
  while (busy && revision === documentRevision) {
    await new Promise(resolve => $('#stage').addEventListener('studio-render-idle', resolve, { once:true }));
  }
  if (revision !== documentRevision) throw new Error('文档已切换，本次导出已取消。');
}

function normRot(r) {
  return (((Math.round(r) % 360) + 360) % 360);
}

async function buildTextLayer(page, base, scale) {
  const revision = documentRevision;
  const items = await V.textItems(page, base);
  if (revision !== documentRevision) return;
  S.text = items;
  const layer = $('#text-layer');
  layer.innerHTML = '';
  const frag = document.createDocumentFragment();
  for (const it of items) {
    const sp = document.createElement('span');
    sp.textContent = it.str;
    sp.style.left = `${it.left * scale}px`;
    sp.style.top = `${it.top * scale}px`;
    sp.style.height = `${it.height * scale}px`;
    sp.style.width = `${it.width * scale}px`;
    sp.style.fontSize = `${it.height * scale}px`;
    sp.dataset.l = it.left;
    sp.dataset.t = it.top;
    sp.dataset.w = it.width;
    sp.dataset.h = it.height;
    frag.appendChild(sp);
  }
  layer.appendChild(frag);
  const help = $('#text-edit-help');
  help.hidden = false;
  $('#text-edit-message').textContent = items.length
    ? '双击页面中的文字即可修改。'
    : '本页没有文字层，可添加文字或使用 OCR。';
  $('#btn-text-edit-ocr').hidden = !!items.length;
  $('#btn-text-edit-add').hidden = !!items.length;
  $('#btn-text-edit-mode').hidden = !items.length;
}

const PAPER_SIZES = [
  [595.28, 841.89, 'A4'], [841.89, 1190.55, 'A3'], [419.53, 595.28, 'A5'], [297.64, 419.53, 'A6'],
  [612, 792, 'Letter'], [612, 1008, 'Legal'], [1224, 1584, 'Tabloid'], [841.89, 841.89, '方形']
];
function updatePageSize(w, h, rot = 0) {
  const el = $('#page-size');
  const rotEl = $('#page-rot');
  if (rotEl) {
    const deg = ((Math.round(rot) % 360) + 360) % 360;
    rotEl.textContent = deg ? `↻ ${deg}°` : '';
    rotEl.title = deg ? `这一页被旋转了 ${deg} 度（点一下复位）` : '';
    rotEl.style.cursor = deg ? 'pointer' : '';
  }
  if (!el) return;
  if (!w || !h) { el.textContent = ''; el.title = ''; return; }
  const mmW = Math.round((w * 25.4) / 72);
  const mmH = Math.round((h * 25.4) / 72);
  const sw = Math.min(w, h);
  const sh = Math.max(w, h);
  const hit = PAPER_SIZES.find(([pw, ph]) => Math.abs(pw - sw) < 3 && Math.abs(ph - sh) < 3);
  const landscape = w > h;
  el.textContent = `${hit ? hit[2] : '自定义'} · ${mmW}×${mmH}mm`;
  el.title = `当前页 ${Math.round(w)}×${Math.round(h)} pt（${mmW}×${mmH} mm）${landscape ? ' · 横向' : ''}`;
}

$('#page-rot')?.addEventListener('click', async () => {
  const spec = S.pages[S.cur];
  if (!spec) return;
  if (!spec.extraRot) { toast('这一页没有被旋转过'); return; }
  spec.extraRot = 0;
  saveCurrent();
  markDirty();
  await showPage(S.cur, { noSave: true });
  toast('已把这一页的旋转复位', 'ok');
});

function updateChrome() {
  $('#page-count').textContent = S.pages.length;
  $('#page-total').textContent = S.pages.length;
  $('#page-input').max = S.pages.length;
  $('#page-input').value = S.cur + 1;
  reader?.sync();
  $('#btn-undo').disabled = !anno._undo.length;
  $('#btn-redo').disabled = !anno._redo.length;
  updateAnnoCount();
  refreshPageLabelTxt();
  markActiveOutline();
  // 目录开了「只看本页」时，翻页要重算列表，否则显示的上一页的书签
  const oc = $('#outline-list .ol-curonly input');
  if (oc && oc.checked && !$('#outline-list').hidden) renderOutline();
}

/* 状态栏标注计数：当前页 / 全文 */
/* 状态栏「不印页码」胶囊：当前页因为哪种原因不印，就在状态栏点出来 */
/* 状态栏贝茨胶囊：这一页会印的编号，范围外直接给个「无贝茨」，不用导出后才发现 */
function batesLabelAt(i) {
  if (!$('#opt-bates')?.checked) return null;
  const rng = batesRangeIdxs();
  if (rng && !rng.includes(i)) return { miss: true, text: '无贝茨' };
  const prefix = ($('#bates-prefix')?.value || '').trim();
  const start = +($('#bates-start')?.value || 1) || 1;
  const pad = Math.max(2, Math.min(9, +($('#bates-pad')?.value || 6) || 6));
  const n = rng && $('#bates-range-reset')?.checked ? Math.max(0, rng.indexOf(i)) : i;
  return { miss: false, text: `${prefix}${String(start + n).padStart(pad, '0')}` };
}
function updateBatesPill() {
  const el = $('#page-bates');
  if (!el) return;
  const lb = S.pages.length ? batesLabelAt(S.cur) : null;
  if (!lb) { el.hidden = true; el.textContent = ''; el.title = ''; el.classList.remove('miss'); return; }
  el.hidden = false;
  el.textContent = lb.text;
  el.classList.toggle('miss', !!lb.miss);
  el.title = lb.miss
    ? '这一页不在贝茨编号范围内（点一下去贝茨设置）'
    : '这一页会印的贝茨号（点一下去贝茨设置）';
}
function updateNoPnPill() {
  const pn = $('#page-nopn');
  if (!pn) return;
  const why = pnNoPageSet.has(S.cur) ? '按页设置：这一页不印页码'
    : ($('#pn-no-first')?.checked && S.cur === 0) ? '首页不印页码'
    : ($('#pn-no-last')?.checked && S.cur === S.pages.length - 1) ? '末页不印页码'
    : ($('#opt-pn')?.checked && S.cur < pnFromIdx()) ? '起页之前的页不印页码'
    : '';
  pn.hidden = !why;
  pn.textContent = why ? '不印页码' : '';
  pn.title = why ? `${why}（编号照常连续）· 点一下去页码设置，右键让这一页恢复印页码` : '';
}

function updateAnnoCount() {
  updateBatesPill();
  const box = $('#anno-count');
  if (!box) return;
  const cur = (anno.model || []).length;
  let all = cur;
  S.pages.forEach((p, i) => { if (i !== S.cur) all += (p.model || []).length; });
  let open = 0;
  (anno.model || []).forEach((m) => {
    if (m.type === 'field' || m.type === 'link' || m.type === 'measure') return;
    if (!m.resolved) open++;
  });
  S.pages.forEach((p, i) => {
    if (i === S.cur) return;
    (p.model || []).forEach((m) => {
      if (m.type === 'field' || m.type === 'link' || m.type === 'measure') return;
      if (!m.resolved) open++;
    });
  });
  box.textContent = all ? `标注 ${cur}/${all}${open ? ` · 未解决 ${open}` : ''}` : '';
  const pa = $('#page-annots');
  if (pa) {
    const nCur = (anno.model || []).filter((m) => m.type !== 'field' && m.type !== 'link' && m.type !== 'measure').length;
    pa.textContent = nCur ? `本页 ${nCur} 条` : '';
    pa.title = nCur ? `这一页有 ${nCur} 条批注，点一下在右侧只看本页` : '';
    pa.style.cursor = nCur ? 'pointer' : 'default';
  }
  const pb = $('#page-bm');
  if (pb) {
    const bmPages = [...new Set(S.bookmarks.map((b) => b.page))].sort((a, b) => a - b);
    const ord = bmPages.indexOf(S.cur) + 1;
    pb.textContent = bmPages.length ? `书签 ${ord || '-'} / ${bmPages.length}` : '';
    pb.title = bmPages.length
      ? `点一下跳到下一个书签（共 ${bmPages.length} 个书签页）\n` + S.bookmarks.map((b) => `第 ${b.page + 1} 页　${b.title}`).join('\n')
      : '';
    pb.style.cursor = bmPages.length ? 'pointer' : 'default';
  }
  updateNoPnPill();
  box.title = all ? `本页 ${cur} 条 · 全文 ${all} 条${open ? ` · 未解决 ${open} 条，点一下跳到下一条` : ''}` : '';
  box.style.cursor = open ? 'pointer' : 'default';
  refreshBadges();
}

/* 缩略图角标：蓝点=这页有书签，红点=这页有标注（悬停看数量） */
/* 点缩略图上的批注角标：直接跳到那一页的批注清单（捕获阶段，抢在缩略图切页之前） */
$('#thumb-list')?.addEventListener('click', (e) => {
  const bm = e.target.closest && e.target.closest('.tb.bm');
  if (bm) {
    const th0 = bm.closest('.thumb');
    if (!th0) return;
    e.stopPropagation();
    e.preventDefault();
    const pi = +th0.dataset.i;
    showPage(pi);
    const ol = $('#outline-list');
    if (ol && ol.hidden) $('#btn-outline').click();
    setTimeout(() => {
      const cur = document.querySelector('#outline-list .ol-item.cur');
      if (cur) {
        cur.classList.add('rb-flash');
        cur.scrollIntoView({ block: 'nearest' });
        setTimeout(() => cur.classList.remove('rb-flash'), 1200);
      }
    }, 300);
    toast(`第 ${pi + 1} 页有书签，已打开目录`);
    return;
  }
  const hitB = e.target.closest && e.target.closest('.tb.hit');
  if (hitB) {
    const el = hitB.closest('.thumb');
    const i = el ? +el.dataset.i : -1;
    const first = S.searchOcc.find((o) => o.page === i);
    if (first) {
      S.searchAt = S.searchOcc.indexOf(first);
      showPage(i);
      $('#search-info').textContent = `${S.searchAt + 1}/${S.searchOcc.length} 处 · 第 ${i + 1} 页`;
      highlightSpans(($('#search-input').value || '').trim());
      toast(`第 ${i + 1} 页：共 ${searchHitsByPage.get(i)} 处匹配，跳到这里是第 ${S.searchAt + 1} 处`);
    }
    e.stopPropagation();
    return;
  }
  const lo = e.target.closest && e.target.closest('.tb.low');
  if (lo) {
    const th2 = lo.closest('.thumb');
    if (th2) {
      e.stopPropagation();
      e.preventDefault();
      const pi2 = +th2.dataset.i;
      showPage(pi2);
      const sh = $('#opt-shrink');
      const dpiSel = $('#shrink-dpi');
      if (sh && !sh.checked) { sh.checked = true; sh.dispatchEvent(new Event('change', { bubbles: true })); }
      if (dpiSel && dpiSel.value !== '150') { dpiSel.value = '150'; dpiSel.dispatchEvent(new Event('change', { bubbles: true })); }
      toast(`第 ${pi2 + 1} 页是低清扫描页，已勾上「图片瘦身」（150 dpi）`, 'ok');
      return;
    }
  }
  const b = e.target.closest && e.target.closest('.tb.an');
  if (!b) return;
  const th = b.closest('.thumb');
  if (!th) return;
  e.stopPropagation();
  e.preventDefault();
  showAnnotsForPage(+th.dataset.i);
}, true);

const lowPageSet = new Set();
const dpiPageCache = new Map();
/* 第一百六十二批：体检比对后把差异标在缩略图上（worse = 变差，better = 改善） */
const diffMarks = new Map();
const diffWhy = new Map();
const DIFF_KEY = 'pdfs_diag_marks';
/* 第一百六十四批：保留上一版标记，可撤销一次 */
let diffPrev = null;

function saveDiffMarks() {
  try {
    if (!diffMarks.size) localStorage.removeItem(DIFF_KEY);
    else localStorage.setItem(DIFF_KEY, JSON.stringify({ name: currentName(), marks: [...diffMarks.entries()].map(([i, k]) => [i, k, diffWhy.get(i) || '']) }));
  } catch { /* 忽略配额错误 */ }
}

function restoreDiffMarks() {
  diffMarks.clear();
  diffWhy.clear();
  try {
    const raw = JSON.parse(localStorage.getItem(DIFF_KEY) || 'null');
    if (raw && raw.name === currentName() && Array.isArray(raw.marks)) {
      for (const [i, kind, why] of raw.marks) if (i >= 0 && i < S.pages.length) { diffMarks.set(i, kind); if (why) diffWhy.set(i, why); }
    }
  } catch { /* 忽略坏数据 */ }
  updatePageDiff();
}

function clearDiffMarks(silent) {
  const had = diffMarks.size;
  diffMarks.clear();
  diffWhy.clear();
  saveDiffMarks();
  refreshBadges();
  updatePageDiff();
  if (!silent) toast(had ? '已清除比对标记' : '当前没有比对标记');
}

/* 第一百六十四批：撤销一次比对标记（回到导入新比对之前那版） */
function restorePrevDiffMarks() {
  if (!diffPrev) { toast('没有可恢复的上一版标记'); return; }
  if (diffPrev.name !== currentName()) { toast('上一版标记属于别的文件，不能恢复', 'err'); return; }
  diffMarks.clear();
  diffWhy.clear();
  for (const [i, k, why] of diffPrev.marks) {
    if (i >= 0 && i < S.pages.length) { diffMarks.set(i, k); if (why) diffWhy.set(i, why); }
  }
  const n = diffMarks.size;
  diffPrev = null;
  saveDiffMarks();
  refreshBadges();
  updatePageDiff();
  toast(`已恢复上一版标记（${n} 页）`, 'ok');
}
var searchHitsByPage = new Map();
/* 页码白底衬的不透明度（0.1–1），导出与预览共用一份口径 */
function pnHaloOp() {
  const v = $('#pn-halo-op')?.value;
  if (v == null || v === '') return 0.85;
  return Math.max(0, Math.min(100, +v || 0)) / 100;
}
/* 页码从第几页起（0 基）；起页那页在缩略图上打个「起」标 */
function pnFromIdx() {
  return Math.max(0, (+($('#pn-from')?.value ?? 1) || 1) - 1);
}
var pnNoPageSet = new Set(); // 按页不印页码（0 基页序，勾「选中页」时写入）
function pnNoPagesArr() { return [...pnNoPageSet].sort((a, b) => a - b); }
/* 贝茨编号范围：空或全选时返回 null（等于不限），否则返回 0 基页号数组 */
/* 一对排版：把页码和贝茨摆成几组常用组合，省得两边来回对 */
const PN_PAIRS = {
  'foot-split': { pn: 'bottom-left', bt: 'bottom-right', note: '页码在页脚左侧、贝茨在页脚右侧' },
  'head-foot': { pn: 'top-right', bt: 'bottom-right', note: '页码在页眉右侧、贝茨在页脚右侧' },
  'outer': { pn: 'mirror', bt: 'bottom-right', note: '页码双面靠外侧、贝茨页脚右侧并避开装订边' },
};
/* 页码/贝茨位置的中文名（提示与 toast 用） */
const PN_POS_NAMES = {
  'bottom-center': '页脚居中', 'bottom-right': '页脚靠右', 'bottom-left': '页脚靠左',
  'top-center': '页眉居中', 'top-right': '页眉靠右', 'top-left': '页眉靠左',
  'mirror': '双面靠外侧', 'book': '上下交错',
};
const BATES_POS_NAMES = {
  'bottom-right': '右下', 'bottom-left': '左下', 'bottom-center': '居中',
  'top-right': '右上', 'top-left': '左上', 'book': '上下交错',
};
const PN_PAIR_CUSTOM_KEY = 'pdfs_pn_pair_custom';
/* 自己存的一对组合：{ pn, bt, avoid } */
function pnPairCustom() {
  try {
    const o = JSON.parse(localStorage.getItem(PN_PAIR_CUSTOM_KEY) || 'null');
    if (o && o.pn && o.bt) return o;
  } catch { /* 忽略 */ }
  return null;
}
/* 下拉里维护「自定义（已存）」与「保存当前组合…」两项 */
function syncPnPairOptions() {
  const sel = $('#pn-pair');
  if (!sel) return;
  sel.querySelectorAll('option[value="custom"], option[value="__save"]').forEach((o) => o.remove());
  const saveOpt = document.createElement('option');
  saveOpt.value = '__save';
  saveOpt.textContent = '保存当前组合…';
  const cur = pnPairCustom();
  if (cur) {
    const cOpt = document.createElement('option');
    cOpt.value = 'custom';
    cOpt.textContent = '自定义（已存）';
    sel.appendChild(cOpt);
  }
  sel.appendChild(saveOpt);
}
function savePnPairCustom() {
  const o = {
    pn: $('#pn-pos')?.value || 'bottom-center',
    bt: $('#bates-pos')?.value || 'bottom-right',
    avoid: !!$('#pn-avoid-gutter')?.checked,
  };
  try { localStorage.setItem(PN_PAIR_CUSTOM_KEY, JSON.stringify(o)); } catch { /* 忽略 */ }
  syncPnPairOptions();
  const sel = $('#pn-pair');
  if (sel) sel.value = 'custom';
  toast(`已存成「自定义（已存）」：页码 ${PN_POS_NAMES[o.pn] || o.pn} · 贝茨 ${BATES_POS_NAMES[o.bt] || o.bt}`, 'ok');
}
function applyPnPair(key) {
  const cfg = key === 'custom' ? pnPairCustom() : PN_PAIRS[key];
  if (!cfg) return;
  const setSel = (sel, v) => {
    const el = $(sel);
    if (!el || !v) return;
    el.value = v;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  setSel('#pn-pos', cfg.pn);
  setSel('#bates-pos', cfg.bt);
  const wantAvoid = key === 'outer' ? true : cfg.avoid === true;
  const g = $('#pn-avoid-gutter');
  if (g && g.checked !== wantAvoid) { g.checked = wantAvoid; g.dispatchEvent(new Event('change', { bubbles: true })); }
  const sel = $('#pn-pair');
  if (sel && sel.value !== key) sel.value = key;
  updateExportSum();
  refreshBadges();
  toast(`一对排版：${cfg.note || `页码 ${PN_POS_NAMES[cfg.pn] || cfg.pn}、贝茨 ${BATES_POS_NAMES[cfg.bt] || cfg.bt}`}`, 'ok');
}
syncPnPairOptions();
$('#pn-pair')?.addEventListener('change', (e) => {
  const v = e.target.value;
  if (v === '__save') { savePnPairCustom(); return; }
  if (v) applyPnPair(v);
});
function batesRangeIdxs() {
  const total = S.pages.length;
  if (!total) return null;
  const picked = parseRange(($('#bates-range')?.value || '').trim(), total);
  return picked.length && picked.length < total ? picked : null;
}
/* 这一页在不在贝茨编号范围内（不勾贝茨时恒为 true，不打扰） */
function rangeToText(idxs) {
  const arr = [...new Set(idxs)].sort((a, b) => a - b);
  const out = [];
  let s0 = null;
  let p0 = null;
  for (const i of arr) {
    if (s0 == null) { s0 = i; p0 = i; continue; }
    if (i === p0 + 1) { p0 = i; continue; }
    out.push(s0 === p0 ? String(s0 + 1) : `${s0 + 1}-${p0 + 1}`);
    s0 = i; p0 = i;
  }
  if (s0 != null) out.push(s0 === p0 ? String(s0 + 1) : `${s0 + 1}-${p0 + 1}`);
  return out.join(',');
}

function batesMisses(i) {
  const rng = batesRangeIdxs();
  return !!rng && !rng.includes(i);
}
function pnHaloR() {
  const v = $('#pn-halo-r')?.value;
  if (v == null || v === '') return 0;
  return Math.max(0, Math.min(14, +v || 0));
}

function refreshBadges() {
  updateNoPnPill();
  updateBatesPill();
  const bmPages = new Set(S.bookmarks.map((b) => b.page));
  $$('#thumb-list .thumb').forEach((el) => {
    const i = +el.dataset.i;
    const box = el.querySelector('.tbadges');
    if (!box) return;
    const list = (i === S.cur && anno.model ? anno.model : ((S.pages[i] && S.pages[i].model) || []))
      .filter((m) => m.type !== 'field' && m.type !== 'link' && m.type !== 'measure');
    const n = list.length;
    const open = list.filter((m) => !m.resolved).length;
    box.innerHTML = (bmPages.has(i) ? '<i class="tb bm" title="这一页有书签（点一下看目录）"></i>' : '') +
      (lowPageSet.has(i) ? `<i class="tb low" title="这一页的图像只有 ${pageDpi(i)} dpi（低于 150），放大打印会糊">低清${pageDpi(i) ? ` ${pageDpi(i)}` : ''}</i>` : '') +
      (sizeMarkCache && sizeMarkCache.has(i) ? `<i class="tb size" title="这一页纸张和首页不同">${sizeKeyLabel(sizeMarkCache.get(i))}</i>` : '') +
      (searchHitsByPage.get(i) ? `<i class="tb hit" title="这一页有 ${searchHitsByPage.get(i)} 处匹配（正在搜索）">${searchHitsByPage.get(i) > 99 ? '99+' : searchHitsByPage.get(i)}</i>` : '') +
      (diffMarks.has(i) ? (() => {
        const k = diffMarks.get(i);
        const txt = k === 'worse' ? '差' : k === 'better' ? '✓ 好' : '纸';
        const aria = k === 'better' ? '这一页比上次体检更好' : '和上次体检比对有差异';
        return `<i class="tb diff ${k}" aria-label="${aria}" title="${aria}">${txt}</i>`;
      })() : '') +
      (pnFromIdx() > 0 && i === pnFromIdx() ? `<i class="tb pn" title="页码从这里开始：第 ${i + 1} 页计为起始页码">起</i>` : '') +
      (pnNoPageSet.has(i) ? '<i class="tb pnq" title="这一页不印页码（编号照常连续）">不印</i>' : '') +
      ($('#opt-bates')?.checked && batesMisses(i) ? '<i class="tb nb" title="这一页不在贝茨编号范围内（点一下去贝茨设置）">无贝茨</i>' : '') +
      (n ? `<i class="tb an${open ? '' : ' done'}" title="这一页有 ${n} 条批注${open ? `（${open} 条未解决）` : '，都已解决'}">${n > 99 ? '99+' : n}</i>` : '');
  });
  applyThumbFilter();
  refreshLowFilterLabel();
}

/* 打开文档后后台扫一遍低清扫描页，给缩略图打「低清」标（最多 80 页，逐页算面积占比 + 等效 dpi） */
$('#page-diff')?.addEventListener('click', () => {
  if (!diffMarks.size) return;
  const idxs = [...diffMarks.keys()].sort((a, b) => a - b);
  const next = idxs.find((i) => i > S.cur);
  const target = next == null ? idxs[0] : next;
  const k = diffMarks.get(target);
  const word = k === 'worse' ? '变差' : k === 'better' ? '改善' : '纸张变化';
  showPage(target);
  toast(`第 ${target + 1} 页：${word}${diffWhy.get(target) ? '（' + diffWhy.get(target) + '）' : ''}`, k === 'worse' ? 'err' : 'ok');
});

/* 差异角标浮卡：移上去显示前后值，移开隐藏 */
$('#thumb-list')?.addEventListener('mouseover', (e) => {
  const th = e.target && e.target.closest ? e.target.closest('.thumb') : null;
  if (th) {
    clearTimeout(thumbPrevTimer);
    thumbPrevTimer = setTimeout(() => showThumbPreview(th), 650);
  }
  const b = e.target && e.target.closest ? e.target.closest('.tb.diff') : null;
  if (!b) return;
  const el = b.closest('.thumb');
  if (el) {
    el.dataset.diff = b.classList.contains('worse') ? 'worse' : b.classList.contains('better') ? 'better' : 'info';
    el.classList.add('diff-hover');
    showDiffTip(b, +el.dataset.i);
  }
});
$('#thumb-preview')?.addEventListener('click', (e) => {
  const cap = e.target && e.target.closest ? e.target.closest('.tp-cap') : null;
  if (!cap) return;
  const i = thumbPrevIdx;
  if (i >= 0 && diffMarks.has(i)) copyDiffWhy(i);
  else {
    const txt = cap.textContent || '';
    navigator.clipboard?.writeText(txt).then(() => toast('已复制预览信息'), () => toast(txt));
  }
});
$('#thumb-preview')?.addEventListener('dblclick', () => {
  const i = thumbPrevIdx;
  if (i < 0) return;
  hideThumbPreview();
  showPage(i);
  toast(`已跳到第 ${i + 1} 页`);
});
$('#thumb-list')?.addEventListener('dblclick', (e) => {
  const th = e.target && e.target.closest ? e.target.closest('.thumb') : null;
  if (!th) return;
  e.preventDefault();
  toggleThumbPreviewSize(th);
});
$('#thumb-list')?.addEventListener('mouseout', (e) => {
  if (!e.relatedTarget || !e.relatedTarget.closest || !e.relatedTarget.closest('.thumb')) {
    clearTimeout(thumbPrevTimer);
    hideThumbPreview();
  }
  if (e.target && e.target.closest && e.target.closest('.tb.diff')) {
    $$('#thumb-list .thumb.diff-hover').forEach((t) => { t.classList.remove('diff-hover'); delete t.dataset.diff; });
    hideDiffTip();
  }
});
$('#thumb-list')?.addEventListener('scroll', () => { clearTimeout(thumbPrevTimer);hideThumbPreview();hideDiffTip(); });
$('#thumb-list')?.addEventListener('wheel', (e) => {
  if(!(e.ctrlKey||e.metaKey)){clearTimeout(thumbPrevTimer);hideThumbPreview();return;}
  const pv = $('#thumb-preview');
  if (!pv || pv.hidden) return;
  const th = (e.target && e.target.closest ? e.target.closest('.thumb') : null) || document.querySelector('#thumb-list .thumb:hover');
  if (!th) return;
  e.preventDefault();
  thumbPrevW = Math.max(160, Math.min(520, thumbPrevW + (e.deltaY > 0 ? -20 : 20)));
  saveThumbPrevW();
  showThumbPreview(th, thumbPrevW);
}, { passive: false });

/* 第一百六十五批：差异角标右键 —— 跳页 / 只看差异 / 复制原因 / 只清这一页 */
/* 第一百六十六批：多选批量清除比对标记 */
function clearDiffMarksFor(list) {
  const hit = list.filter((i) => diffMarks.has(i));
  if (!hit.length) { toast('选中的页没有比对标记', 'err'); return; }
  for (const i of hit) { diffMarks.delete(i); diffWhy.delete(i); }
  saveDiffMarks();
  refreshBadges();
  updatePageDiff();
  toast(`已清除 ${hit.length} 页的比对标记`, 'ok');
}

/* 第一百六十六批：把比对标记导成 CSV（页 / 类型 / 原因） */
function saveDiffCsv() {
  if (!diffMarks.size) { toast('还没有比对标记', 'err'); return; }
  const word = { worse: '变差', better: '改善', info: '纸张变化' };
  const esc = (v) => '"' + String(v).replace(/"/g, '""') + '"';
  const lines = ['页,类型,原因'];
  for (const i of [...diffMarks.keys()].sort((x, y) => x - y)) {
    lines.push([i + 1, word[diffMarks.get(i)] || '变化', diffWhy.get(i) || ''].map(esc).join(','));
  }
  const txt = String.fromCharCode(239, 187, 191) + lines.join(String.fromCharCode(13, 10));
  download(new Blob([txt], { type: 'text/csv;charset=utf-8' }), baseName(currentName(), '-比对标记.csv'));
  toast(`已导出 ${diffMarks.size} 条比对标记`, 'ok');
}

function clearDiffMark(i) {
  if (!diffMarks.has(i)) return;
  diffMarks.delete(i);
  diffWhy.delete(i);
  saveDiffMarks();
  refreshBadges();
  updatePageDiff();
  toast(`已清除第 ${i + 1} 页的比对标记`);
}

function copyDiffWhy(i) {
  if (!diffMarks.has(i)) return;
  const k = diffMarks.get(i);
  const word = k === 'worse' ? '变差' : k === 'better' ? '改善' : '纸张变化';
  const txt = `第 ${i + 1} 页：${word}${diffWhy.get(i) ? `（${diffWhy.get(i)}）` : ''}`;
  const done = () => toast('已复制这一页的差异原因');
  const fallback = () => {
    const ta = document.createElement('textarea');
    ta.value = txt;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); done(); } catch { toast(txt); }
    ta.remove();
  };
  try {
    navigator.clipboard.writeText(txt).then(done, fallback);
  } catch { fallback(); }
}

function goFirstDiff() {
  if (!diffMarks.size) return;
  const i = [...diffMarks.keys()].sort((a, b) => a - b)[0];
  showPage(i);
  const k = diffMarks.get(i);
  const word = k === 'worse' ? '变差' : k === 'better' ? '改善' : '纸张变化';
  toast(`第 ${i + 1} 页：${word}${diffWhy.get(i) ? '（' + diffWhy.get(i) + '）' : ''}`, k === 'worse' ? 'err' : 'ok');
}

async function saveDiffPdf(opts = {}) {
  const { thumbs = false } = opts;
  if (!diffMarks.size) return toast('还没有比对标记，先在诊断菜单里导入体检 JSON');
  const order = [...diffMarks.keys()].sort((a, b) => a - b);
  const betterN = ((lastDiagCompare && lastDiagCompare.rows) || []).filter((r) => r.change === '改善').length;
  const lowN = order.filter((i) => lowPageSet.has(i)).length;
  const rows = order.map((i) => ({
    page: i + 1,
    type: diffMarks.get(i) === 'worse' ? '变差' : diffMarks.get(i) === 'better' ? '改善' : '纸张变化',
    text: diffWhy.get(i) || '-',
    xy: `→ 原文 P.${i + 1}`
  }));
  const notes = [];
  const allIdx = S.pages.map((_, i) => i);
  const low = lowWarnPages(allIdx, S.pages);
  for (const i of low) {
    const sp = S.pages[i];
    let txt = '需按 150 dpi 重扫';
    try {
      const pdf = await getPdf(sp.docId);
      const page = await pdf.getPage(sp.index + 1);
      const vp = page.getViewport({ scale: 1, rotation: normRot(page.rotate + (sp.extraRot || 0)) });
      txt = `${pageDpi(i) || '?'} dpi · 需 ${PF.needPx(vp.width, 150)}×${PF.needPx(vp.height, 150)} px`;
    } catch {}
    rows.push({ page: i + 1, type: '低清页', text: txt, xy: '' });
  }
  rows.sort((a, b) => a.page - b.page);
  if (low.length) {
    const head = low.slice(0, 6).map((i) => i + 1).join('、');
    notes.push({ text: `低清页 ${low.length} 页（${head}${low.length > 6 ? '…' : ''}）：压缩救不了，需按 150 dpi 重扫（点这行跳到第 ${low[0] + 1} 页）`, page: low[0] });
  }
  const mix = await rangeSizeMix(allIdx, S.pages);
  if (mix.diff) {
    const odds = (mix.pages || []).filter((p) => p.k !== mix.first);
    const at = odds.length ? Math.max(0, odds[0].n - 1) : 0;
    const head = odds.slice(0, 6).map((p) => `${p.n}（${sizeKeyLabel(p.k) || p.k}）`).join('、');
    notes.push({ text: `纸张混排 ${mix.diff} 页：${head}${odds.length > 6 ? '…' : ''}，主流 ${sizeKeyLabel(mix.first) || mix.first}；导出前建议统一纸型（点这行跳到第 ${at + 1} 页）`, page: at });
  }
  const worseN = order.filter((i) => diffMarks.get(i) === 'worse').length;
  if (worseN) {
    const firstWorse = order.find((i) => diffMarks.get(i) === 'worse');
    notes.push({ text: `变差 ${worseN} 页：优先复核这几页，确认是否换了低分辨率源（点这行跳到第 ${firstWorse + 1} 页）`, page: firstWorse });
  }
  notes.unshift(`文档：${currentName()} · 比对来源：${(lastDiagCompare && lastDiagCompare.file) || '导入的体检 JSON'}`);
  {
    const kk = { worse: 0, better: 0, info: 0 };
    for (const i of order) kk[diffMarks.get(i) || 'info'] += 1;
    const fixedN = betterPageSet().size;
    notes.unshift({ text: `汇总：变差 ${kk.worse} 页 · 改善 ${kk.better} 页 · 纸张变化 ${kk.info} 页 · 低清 ${low.length} 页 · 混排 ${mix.diff} 页${thumbs && fixedN ? `（改善 ${fixedN} 页见附图末页）` : ''}（点这行跳到第 ${order[0] + 1} 页）`, page: order[0], color: kk.worse ? '#b81e26' : kk.better ? '#0d733d' : '#3d3d99' });
  }
  {
    const fixed = order.filter((i) => betterPageSet().has(i));
    if (fixed.length) {
      const head = fixed.slice(0, 6).map((i) => i + 1).join('、');
      notes.push({ text: `已修好 ${fixed.length} 页（${head}${fixed.length > 6 ? '…' : ''}）：清晰度已达标，可跳过（点这行跳到第 ${fixed[0] + 1} 页）`, page: fixed[0], color: '#0d733d' });
    }
  }
  notes.push('数值取当前文档与导入的体检 JSON；改完重新导入体检即可再比一次。');
  const imgs = [];
  const imgsFixed = [];
  if (thumbs) {
    for (const i of order) {
      const sp = S.pages[i];
      try {
        const pdf = await getPdf(sp.docId);
        const page = await pdf.getPage(sp.index + 1);
        const rot = normRot(page.rotate + (sp.extraRot || 0));
        const base = page.getViewport({ scale: 1, rotation: rot });
        const cv = document.createElement('canvas');
        await V.renderPage(page, cv, Math.min(2, 150 / base.width), rot, 1);
        const bucket = betterPageSet().has(i) ? imgsFixed : imgs;
        bucket.push({ jpeg: dataUrlBytes(cv.toDataURL('image/jpeg', 0.72)), page: i + 1 });
      } catch {}
    }
  }
  const thumbPages = (imgs.length ? Math.ceil(imgs.length / 15) : 0) + (imgsFixed.length ? Math.ceil(imgsFixed.length / 15) : 0);
  let out = await T.annotsSummaryPage(await bakePdf(), rows, {
    title: '比对报告',
    notes,
    links: true,
    footer: `${currentName()} · 比对于 ${new Date().toLocaleString('zh-CN')}${lastDiagCompare && lastDiagCompare.file ? ` · 来源 ${lastDiagCompare.file}` : ''} · 差异 ${order.length} 页${betterN ? `（含改善 ${betterN} 项）` : ''}${betterPageSet().size ? ` · 可跳过 ${betterPageSet().size} 页` : ''}${lowN ? ` · 低清 ${lowN} 页` : ''}`,
    footerTotal: S.pages.length + 1 + thumbPages,
    badge: { text: `差异 ${order.length} · 改善 ${betterPageSet().size}`, color: betterPageSet().size ? '#0d733d' : '#b81e26' },
    rowColors: { 变差: '#b81e26', 改善: '#0d733d', 低清页: '#8c5c05', 纸张变化: '#3d3d99' }
  });
  if (thumbPages) {
    const labelOf = { worse: '变差', better: '改善', info: '纸张变化' };
    const colorOf = { worse: '#b81e26', better: '#0d733d', info: '#3d3d99' };
    const marks = order.map((i) => {
      const k = diffMarks.get(i) || 'info';
      const one = [{ color: colorOf[k] || colorOf.info, text: labelOf[k] || '变化' }];
      if (lowPageSet.has(i)) one.push({ color: '#8c5c05', text: '低清', edge: true });
      return one;
    });
    const tally = { worse: 0, better: 0, info: 0 };
    order.forEach((i) => { tally[diffMarks.get(i) || 'info'] += 1; });
    const subParts = [`共 ${order.length} 页`];
    if (tally.worse) subParts.push(`变差 ${tally.worse}`);
    if (tally.better) subParts.push(`改善 ${tally.better}`);
    if (tally.info) subParts.push(`纸张变化 ${tally.info}`);
    const withThumbs = await T.appendThumbIndex(out, imgs, {
      cols: 3, labels: true, title: '差异页缩略图', sub: subParts.join(' · '), marks,
      linkTo: S.pages.length, linkText: '回报告首页',
      footer: `${baseName(currentName(), '')} · 回报告见汇总行`
    });
    out = withThumbs.bytes;
  }
  const diffThumbPages = imgs.length ? Math.ceil(imgs.length / 15) : 0;
  if (imgsFixed.length) {
    const withFixed = await T.appendThumbIndex(out, imgsFixed, {
      cols: 3, labels: true, title: '已修好页（可跳过）',
      sub: `共 ${imgsFixed.length} 页 · 清晰度已达标`,
      marks: imgsFixed.map(() => [{ color: '#0d733d', text: '可跳过' }]),
      linkTo: S.pages.length, linkText: '回报告首页',
      footer: `${baseName(currentName(), '')} · 回报告见汇总行`
    });
    out = withFixed.bytes;
  }
  const summaryIdx = S.pages.length;
  if (diffThumbPages) {
    out = await T.addPageLink(out, { from: summaryIdx, to: summaryIdx + 1, text: '跳到差异页附图 →', x: 44 });
  }
  if (imgsFixed.length) {
    out = await T.addPageLink(out, { from: summaryIdx, to: summaryIdx + 1 + diffThumbPages, text: '跳到已修好页 →', x: diffThumbPages ? 148 : 44 });
  }
  await setDocument(out, baseName(currentName(), thumbs ? '-比对报告-附图.pdf' : '-比对报告.pdf'));
  const last = S.pages.length - 1;
  if (last > 0) await showPage(last, { noSave: true, noHist: true });
  toast(`已生成比对报告（${rows.length} 页差异，已翻到末页）`, 'ok');
}

function diffMarkdown() {
  const order = [...diffMarks.keys()].sort((x, y) => x - y);
  const label = { worse: '变差', better: '改善', info: '纸张变化' };
  const lines = [`# ${currentName() || '未命名'} · 比对差异`, '', `共 ${order.length} 页差异 · 生成于 ${new Date().toLocaleString('zh-CN')}`, '', '> 报告首页的「跳到差异页附图」「跳到已修好页」是可点链接，需在 PDF 里点；Markdown 版没有链接。', ''];
  lines.push('| 页 | 类型 | 原因 |', '| --- | --- | --- |');
  for (const i of order) {
    const dd = (diffWhy.get(i) || '').includes('dpi') ? '' : dpiDeltaOf(i);
    lines.push(`| ${i + 1} | ${label[diffMarks.get(i)] || diffMarks.get(i)} | ${(diffWhy.get(i) || '—').replace(/\|/g, '\\|')}${dd ? `（${dd}）` : ''} |`);
  }
  const low = order.filter((i) => lowPageSet.has(i));
  if (low.length) lines.push('', '## 需要重扫的页', '', ...low.map((i) => `- 第 ${i + 1} 页：${pageDpi(i) || '?'} dpi`));
  return lines.join(chr10());
}
function zipTips() {
  const order = [...diffMarks.keys()].sort((a, b) => a - b);
  const low = order.filter((i) => lowPageSet.has(i));
  const worse = order.filter((i) => diffMarks.get(i) === 'worse');
  const betterN = ((lastDiagCompare && lastDiagCompare.rows) || []).filter((r) => r.change === '改善').length;
  const tips = [];
  if (low.length) tips.push(`  低清 ${low.length} 页（${low.slice(0, 6).map((i) => i + 1).join('、')}${low.length > 6 ? '…' : ''}）：压缩救不了，需按 150 dpi 重扫`);
  if (worse.length) tips.push(`  变差 ${worse.length} 页：优先复核这几页，确认是否换了低分辨率源`);
  if (betterN) tips.push(`  改善 ${betterN} 项：新页可直接替换进主文档`);
  const fixedPages = order.filter((i) => betterPageSet().has(i));
  if (fixedPages.length) {
    tips.push(`  可跳过 ${fixedPages.length} 页（${fixedPages.slice(0, 6).map((i) => i + 1).join('、')}${fixedPages.length > 6 ? '…' : ''}）：清晰度已达标，不必再看；报告首页可点「跳到已修好页」直接看`);
  }
  if (!tips.length) tips.push('  没有需要处理的项，可直接归档这份差异包');
  return tips;
}
async function saveDiffZip(opts = {}) {
  if (!diffMarks.size) return toast('还没有比对标记，先在诊断菜单里导入体检 JSON');
  const onlyWorse = opts.only === 'worse';
  const order = [...diffMarks.keys()].filter((i) => !onlyWorse || diffMarks.get(i) === 'worse').sort((x, y) => x - y);
  if (!order.length) return toast(onlyWorse ? '没有「变差」的页，不用导差异包' : '还没有比对标记');
  showBar(0, order.length + 1);
  try {
    const JSZip = await loadZip();
    const zip = new JSZip();
    const shots = [];
    for (let k = 0; k < order.length; k++) {
      const i = order[k];
      const sp = S.pages[i];
      showBar(k + 1, order.length + 1);
      try {
        const pdf = await getPdf(sp.docId);
        const page = await pdf.getPage(sp.index + 1);
        const rot = normRot(page.rotate + (sp.extraRot || 0));
        const base = page.getViewport({ scale: 1, rotation: rot });
        const cv = document.createElement('canvas');
        await V.renderPage(page, cv, Math.min(2, 150 / base.width), rot, 1);
        const cx = cv.getContext('2d');
        const kind = diffMarks.get(i);
        const barC = kind === 'worse' ? '#b81e26' : kind === 'better' ? '#0d733d' : '#3d3d99';
        const bw = Math.max(6, Math.round(cv.width * 0.018));
        cx.fillStyle = barC;
        cx.fillRect(0, 0, bw, cv.height);
        const fsz = Math.max(14, Math.round(cv.width * 0.05));
        const txt = `P${i + 1}`;
        cx.font = `bold ${fsz}px sans-serif`;
        const tw = cx.measureText(txt).width;
        const pad = Math.round(fsz * 0.34);
        cx.fillStyle = 'rgba(0,0,0,0.62)';
        cx.fillRect(cv.width - tw - pad * 2, cv.height - fsz - pad * 2, tw + pad * 2, fsz + pad * 2);
        cx.fillStyle = '#ffffff';
        cx.textBaseline = 'middle';
        cx.fillText(txt, cv.width - tw - pad, cv.height - fsz / 2 - pad);
        if (betterPageSet().has(i)) {
          const rs = Math.round(fsz * 1.1);
          cx.beginPath();
          cx.arc(rs + 6, rs + 6, rs, 0, Math.PI * 2);
          cx.fillStyle = '#0d733d';
          cx.fill();
          cx.strokeStyle = '#ffffff';
          cx.lineWidth = Math.max(2, Math.round(rs * 0.18));
          cx.beginPath();
          cx.moveTo(rs * 0.55 + 6, rs + 6);
          cx.lineTo(rs * 0.88 + 6, rs * 1.32 + 6);
          cx.lineTo(rs * 1.45 + 6, rs * 0.7 + 6);
          cx.stroke();
          cx.textBaseline = 'middle';
        }
        const bin = dataUrlBytes(cv.toDataURL('image/jpeg', 0.8));
        const fname = `P${i + 1}.jpg`;
        zip.file(fname, bin);
        shots.push({ i, fname });
      } catch { shots.push({ i, fname: '' }); }
    }
    const label = { worse: '变差', better: '改善', info: '纸张变化' };
    const tally = { worse: 0, better: 0, info: 0 };
    for (const i of order) tally[diffMarks.get(i) || 'info'] += 1;
    const tallyTxt = [tally.worse ? `变差 ${tally.worse}` : '', tally.better ? `改善 ${tally.better}` : '', tally.info ? `纸张变化 ${tally.info}` : ''].filter(Boolean).join(' · ');
    const lines = [
      `# ${currentName() || '未命名'} · 比对差异${onlyWorse ? '（仅变差页）' : ''}`,
      '',
      `共 ${order.length} 页差异（${tallyTxt}）· 生成于 ${new Date().toLocaleString('zh-CN')}`,
      '',
      `> 汇总：变差 ${order.filter((i) => diffMarks.get(i) === 'worse').length} 页 · 改善 ${order.filter((i) => diffMarks.get(i) === 'better').length} 页 · 低清 ${order.filter((i) => lowPageSet.has(i)).length} 页`,
      '',
      '> 每张缩略图左侧色条表示差异类型（变差=深红、改善=深绿、纸张变化=靛蓝），右下角黑底白字为原页码。',
      ''
    ];
    {
      const fixed = order.filter((i) => betterPageSet().has(i));
      if (fixed.length) {
        lines.push('## 已修好（可跳过）', '');
        for (const i of fixed) {
          const sh = shots.find((x) => x.i === i);
          lines.push(`- 第 ${i + 1} 页：${dpiDeltaOf(i) || '清晰度已达标'}${sh && sh.fname ? `　![第 ${i + 1} 页](${sh.fname})` : ''}`);
        }
        lines.push('');
      }
    }
    lines.push('## 目录', '');
    const tocOf = (i) => {
      const t = `第 ${i + 1} 页 · ${label[diffMarks.get(i)] || diffMarks.get(i)}`;
      const mark = betterPageSet().has(i) ? '✓ ' : '';
      return `- ${mark}[${t}](#${t.replace(/\s+/g, '-').toLowerCase()})`;
    };
    for (const i of order) lines.push(tocOf(i));
    lines.push('');
    for (const sh of shots) {
      const i = sh.i;
      lines.push(`## 第 ${i + 1} 页 · ${label[diffMarks.get(i)] || diffMarks.get(i)}`, '');
      lines.push(`原因：${diffWhy.get(i) || '—'}`);
      const dd = dpiDeltaOf(i);
      if (dd) lines.push(`清晰度：${dd}`);
      if (lowPageSet.has(i)) lines.push('', `当前 ${pageDpi(i) || '?'} dpi，需按 150 dpi 重扫`);
      if (sh.fname) lines.push('', `![第 ${i + 1} 页](${sh.fname})`);
      lines.push('');
    }
    zip.file(baseName(currentName(), onlyWorse ? '-比对差异-变差.md' : '-比对差异.md'), lines.join(chr10()));
    zip.file('说明.txt', [
      `差异包说明（${currentName() || '未命名'}）`,
      '',
      '1. *.md：差异清单，含每页类型、原因与缩略图引用；开头有目录，锚点可直接跳到某一页。',
      `2. Pn.jpg：共 ${shots.filter((x) => x.fname).length} 张缩略图，文件名里的 n 是原页码。`,
      '   左侧色条=差异类型（变差深红 / 改善深绿 / 纸张变化靛蓝），右下角黑底白字为原页码，左上角绿底白勾=这一页已修好、可跳过。',
      '3. 低清页会在 md 里注明当前 dpi 与 150 dpi 打印所需像素。',
      '',
      '建议动作：',
      ...zipTips(),
      '',
      '每页明细：',
      ...shots.map((sh) => `  第 ${sh.i + 1} 页 | ${label[diffMarks.get(sh.i)] || diffMarks.get(sh.i)} | ${pageDpi(sh.i) ? `${pageDpi(sh.i)} dpi` : '无位图'} | ${diffWhy.get(sh.i) || '—'}`),
      '',
      `生成时间：${new Date().toLocaleString('zh-CN')}`
    ].join(chr10()));
    showBar(order.length + 1, order.length + 1);
    const blob = await zip.generateAsync({ type: 'blob' });
    download(blob, baseName(currentName(), onlyWorse ? '-比对差异-变差.zip' : '-比对差异.zip'));
    toast(`已导出差异包（${order.length} 页${onlyWorse ? '变差' : ''}，含缩略图）`, 'ok');
  } catch (e) {
    fail(e, '导出差异包失败');
  } finally { hideBar(); }
}
function saveDiffMd() {
  if (!diffMarks.size) return toast('还没有比对标记，先在诊断菜单里导入体检 JSON');
  download(new Blob([diffMarkdown()], { type: 'text/markdown;charset=utf-8' }), baseName(currentName(), '-比对差异.md'));
  toast(`已导出差异清单（${diffMarks.size} 页）`);
}
function openDiffSumMenu(anchor) {
  document.querySelectorAll('.ctx-menu').forEach((m) => { if (m.id !== 'thumb-menu') m.remove(); });
  const menu = document.createElement('div');
  menu.className = 'ctx-menu';
  document.body.appendChild(menu);
  const r = anchor.getBoundingClientRect();
  const items = [
    { text: '生成比对报告（PDF）…', run: () => saveDiffPdf() },
    { text: '导出差异清单（Markdown）…', run: () => saveDiffMd() },
    { text: '导出差异包（Markdown + 缩略图 zip）…', run: () => saveDiffZip() },
    { text: '差异包（仅「变差」页）…', run: () => saveDiffZip({ only: 'worse' }) },
    { text: `把低清差异页压到 150 dpi…`, run: () => compressPagesToDpi([...diffMarks.keys()].sort((a, b) => a - b).filter((i) => lowPageSet.has(i))) },
    { text: '比对报告 + 差异页缩略图…', run: () => saveDiffPdf({ thumbs: true }) },
    { text: '导出比对标记 CSV…', run: () => saveDiffCsv() },
    { text: `只看差异页（${diffMarks.size} 页）`, run: () => goFirstDiff() },
    { text: '清除全部比对标记', run: () => clearDiffMarks(), danger: true }
  ];
  setTimeout(() => renderCtxMenu(menu, items, r.left, r.bottom + 4), 0);
}

function openDiffMenu(x, y, i) {
  document.querySelectorAll('.ctx-menu').forEach((m) => { if (m.id !== 'thumb-menu') m.remove(); });
  const menu = document.createElement('div');
  menu.className = 'ctx-menu';
  document.body.appendChild(menu);
  const items = [
    { text: '跳到这一页', run: () => showPage(i) },
    {
      text: '只看差异页',
      run: () => {
        const sel = $('#thumb-filter');
        if (sel) { sel.value = 'diff'; sel.dispatchEvent(new Event('change', { bubbles: true })); }
      }
    },
    {
      text: '只看已修好的页',
      run: () => {
        const sel = $('#thumb-filter');
        if (sel) { sel.value = 'better'; sel.dispatchEvent(new Event('change', { bubbles: true })); }
      }
    },
    { text: '复制这一页的原因', run: () => copyDiffWhy(i) },
    { text: '清除这一页的标记', run: () => clearDiffMark(i), danger: true }
  ];
  setTimeout(() => renderCtxMenu(menu, items, x, y), 0);
}

$('#thumb-list')?.addEventListener('contextmenu', (e) => {
  const b = e.target && e.target.closest ? e.target.closest('.tb.diff') : null;
  if (!b) return;
  const el = b.closest('.thumb');
  const i = el ? +el.dataset.i : -1;
  if (!(i >= 0)) return;
  e.preventDefault();
  e.stopPropagation();
  hideDiffTip();
  openDiffMenu(e.clientX, e.clientY, i);
});

/* 角标点击：低清 -> 只看低清页；纸型 -> 选中同纸型的页 */
$('#thumb-list')?.addEventListener('click', (e) => {
  const badge = e.target && e.target.closest ? e.target.closest('.tb.size, .tb.low, .tb.diff, .tb.pn, .tb.pnq, .tb.nb') : null;
  if (!badge) return;
  e.preventDefault();
  e.stopPropagation();
  const el = badge.closest('.thumb');
  const i = el ? +el.dataset.i : -1;
  if (!(i >= 0)) return;
  if (badge.classList.contains('pnq')) {
    const on = pnNoPageSet.has(i);
    if (on) pnNoPageSet.delete(i); else pnNoPageSet.add(i);
    refreshBadges();
    toast(on ? `第 ${i + 1} 页恢复印页码` : `第 ${i + 1} 页不印页码（编号照常连续）`, 'ok');
    return;
  }
  if (badge.classList.contains('pn')) {
    openBadgeMenu(badge, 'pn', i);
    return;
  }
  if (badge.classList.contains('nb')) {
    flashControl('#bates-range');
    toast('贝茨编号范围：改成空或「1-全部页」就是整份编号', 'ok');
    return;
  }
  if (badge.classList.contains('diff')) {
    hideDiffTip();
    showPage(i);
    setTimeout(() => {
      const k = diffMarks.get(i);
      const kind = k === 'worse' ? '变差' : k === 'better' ? '改善' : '纸张变化';
      const why = diffWhy.get(i);
      toast(`第 ${i + 1} 页和上次体检比对：${kind}${why ? '（' + why + '）' : ''}`, 'ok');
    }, 120);
    return;
  }
  if (badge.classList.contains('low')) {
    thumbFilter = 'low';
    localStorage.setItem('pdfs_thumb_filter', 'low');
    const sel = $('#thumb-filter');
    if (sel) sel.value = 'low';
    applyThumbFilter();
    toast(`左侧已只显示低清页（${lowPageSet.size} 页）`, 'ok');
    return;
  }
  selectSameSize(i);
}, true);

let lowScanTimer = 0;
function scheduleLowScan() {
  clearTimeout(lowScanTimer);
  lowScanTimer = setTimeout(() => { scanLowPages().catch(() => {}); }, 600);
}

async function scanLowPages(limit = 80) {
  if (!S.pages.length) return;
  const revision = documentRevision;
  const n = Math.min(S.pages.length, limit);
  let changed = false;
  for (let i = 0; i < n; i++) {
    const spec = S.pages[i];
    if (!spec) continue;
    const key = `${spec.docId}:${spec.index}:${spec.extraRot || 0}`;
    let d = dpiPageCache.get(key);
    if (d == null) {
      try {
        const doc = await getPdf(spec.docId);
        const page = await doc.getPage(spec.index + 1);
        const rotN = normRot(page.rotate + (spec.extraRot || 0));
        const r = await V.imageAreaRatio(page, rotN);
        if (r < 0.35) { dpiPageCache.set(key, 0); continue; }
        let info = await V.imageDpi(page, rotN);
        if (!info || !info.dpi) {
          const cv = document.createElement('canvas');
          await V.renderPage(page, cv, 0.18, rotN, 1);
          info = await V.imageDpi(page, rotN);
        }
        d = info && info.dpi ? info.dpi : 0;
        if (d) dpiPageCache.set(key, d);
      } catch { continue; }
    }
    if (revision !== documentRevision) return;
    if (d && d < 150) { lowPageSet.add(i); changed = true; }
  }
  if (changed) { refreshBadges(); refreshLowFilterLabel(); }
  updatePageDpi();
  if ($('.rb-tab.active')?.dataset.tab === 'export') updateExportSum();
}

/* 缩略图过滤：只看有批注 / 只看还有未解决的页，长文档找漏掉的批注快很多 */
let thumbFilter = localStorage.getItem('pdfs_thumb_filter') || 'all';
let thumbDragFrom = -1;
function pageAnnotStats(i) {
  const model = i === S.cur && anno ? anno.serialize() : ((S.pages[i] && S.pages[i].model) || []);
  const rows = model.filter((x) => x.type !== 'field' && x.type !== 'link' && x.type !== 'measure');
  return { all: rows.length, open: rows.filter((x) => !x.resolved).length };
}
function applyThumbFilter() {
  const sel = $('#thumb-filter');
  if (sel && sel.value !== thumbFilter) sel.value = thumbFilter;
  let shown = 0;
  $$('#thumb-list .thumb').forEach((el) => {
    const i = +el.dataset.i;
    const st = pageAnnotStats(i);
    const keep = thumbFilter === 'all' || (thumbFilter === 'annot' ? st.all > 0
    : thumbFilter === 'bm' ? S.bookmarks.some((b) => b.page === i)
    : thumbFilter === 'low' ? lowPageSet.has(i)
    : thumbFilter === 'diff' ? diffMarks.has(i)
    : thumbFilter === 'better' ? betterPageSet().has(i)
    : thumbFilter === 'hit' ? searchHitsByPage.has(i)
    : thumbFilter === 'nopn' ? pnNoPageSet.has(i)
    : thumbFilter === 'nobates' ? ($('#opt-bates')?.checked && batesMisses(i)) : st.open > 0);
    el.classList.toggle('hidden', !keep);
    if (keep) shown++;
  });
  const hint = $('#thumb-empty-hint');
  const box = $('#thumb-list');
  if (box) {
    if (!shown && S.pages.length) {
      if (!hint) {
        const p = document.createElement('p');
        p.id = 'thumb-empty-hint';
        p.className = 'tip pad';
        p.textContent = thumbFilter === 'annot' ? '没有带批注的页'
          : thumbFilter === 'bm' ? '没有书签页'
          : thumbFilter === 'low' ? '没有低清页（都够 150 dpi）'
          : thumbFilter === 'diff' ? '没有比对差异（先导入体检 JSON 比对）'
          : thumbFilter === 'better' ? '没有变好的页（dpi 提升或低清修好的页）'
          : thumbFilter === 'hit' ? '没有匹配当前搜索的页（先在右上角搜索框里输入）'
          : thumbFilter === 'nopn' ? '没有设定「不印页码」的页（缩略图上右键可以设）'
          : thumbFilter === 'nobates' ? '没有落在贝茨编号范围外的页（或贝茨没勾上）' : '没有还有未解决批注的页';
        box.appendChild(p);
      }
    } else if (hint) hint.remove();
    let fh = $('#thumb-filter-hint');
    if (thumbFilter !== 'all' && S.pages.length) {
      if (!fh) {
        fh = document.createElement('p');
        fh.id = 'thumb-filter-hint';
        fh.className = 'tip pad thumb-fhint';
        box.insertBefore(fh, box.firstChild);
      }
      const label2 = thumbFilter === 'annot' ? '只看有批注'
        : thumbFilter === 'bm' ? '只看有书签'
        : thumbFilter === 'low' ? '只看低清页'
        : thumbFilter === 'diff' ? '只看比对差异'
        : thumbFilter === 'better' ? '只看改善页'
        : thumbFilter === 'hit' ? '只看有匹配的页'
        : thumbFilter === 'nopn' ? '只看不印页码的页'
        : thumbFilter === 'nobates' ? '只看贝茨范围外的页' : '只看未解决';
      fh.textContent = `${label2}：${shown} / ${S.pages.length} 页 · 点这里清除`;
      fh.onclick = () => {
        thumbFilter = 'all';
        try { localStorage.setItem('pdfs_thumb_filter', 'all'); } catch { /* 忽略 */ }
        const s2 = $('#thumb-filter');
        if (s2) s2.value = 'all';
        applyThumbFilter();
      };
    } else if (fh) {
      fh.remove();
    }
  }
  return shown;
}

/* 书签面板里高亮「当前页」所在的书签 */
function markActiveOutline() {
  $$('#outline-list .ol-item').forEach((el) => {
    el.classList.toggle('cur', el.dataset.page != null && +el.dataset.page === S.cur);
  });
}

/* ================= 缩略图 ================= */
/* 缩略图宽度可调（拖左栏边缘 / 小中大档）：宽度越大，页面内容越看得清，左栏同步变宽 */
let thumbW = +(localStorage.getItem('pdfs_thumbw') || 192);
function applyThumbSize() {
  thumbW = clamp(Math.round(thumbW), 110, 420);
  document.documentElement.style.setProperty('--panel-w', `${Math.max(150, thumbW + 20)}px`);
  const sel = $('#thumb-size');
  if (sel) {
    // 拖动得到的是任意宽度，下拉框要能落在「自定义」上，否则会跳回某个档位
    const hit = [...sel.options].find((o) => +o.value === thumbW);
    if (hit) sel.value = String(thumbW);
    else {
      let custom = sel.querySelector('option[value="custom"]');
      if (!custom) {
        custom = document.createElement('option');
        custom.value = 'custom';
        sel.appendChild(custom);
      }
      custom.textContent = `自定义 ${thumbW}`;
      custom.value = 'custom';
      custom.dataset.w = String(thumbW);
      sel.value = 'custom';
    }
  }
  localStorage.setItem('pdfs_thumbw', String(thumbW));
}
/* 拖动左栏右缘改宽度：拖动时只改 CSS 变量（不重渲染缩略图），松手才重排 */
function wireSideResizer() {
  const rz = $('#side-resizer');
  if (!rz) return;
  let dragging = false;
  const widthOf = (clientX) => {
    const main = document.querySelector('main');
    if (!main) return thumbW;
    return clamp(Math.round(clientX - main.getBoundingClientRect().left - 10), 110, 420);
  };
  rz.addEventListener('pointerdown', (e) => {
    if (document.body.classList.contains('side-collapsed')) return;
    dragging = true;
    rz.classList.add('on');
    document.body.classList.add('resizing');
    rz.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  rz.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    thumbW = widthOf(e.clientX);
    document.documentElement.style.setProperty('--panel-w', `${Math.max(150, thumbW + 20)}px`);
  });
  const stop = async () => {
    if (!dragging) return;
    dragging = false;
    rz.classList.remove('on');
    document.body.classList.remove('resizing');
    applyThumbSize();
    await renderThumbs();
    await showPage(S.cur, { noSave: true });
    toast(`左栏宽度 ${thumbW}px（双击边缘恢复中号）`, 'ok');
  };
  rz.addEventListener('pointerup', stop);
  rz.addEventListener('pointercancel', stop);
  rz.addEventListener('dblclick', async () => {
    thumbW = 192;
    applyThumbSize();
    await renderThumbs();
    await showPage(S.cur, { noSave: true });
  });
}
wireSideResizer();
/* 缩略图懒渲染：只画视口附近的页，滚远后释放位图；上百页文档不会一次性渲染 100 多张 */
const thumbQueue=[];
let thumbBusy=0,thumbGeneration=0,thumbRefreshTimer=0;
const thumbBox=$('#thumb-list');
function thumbCurrent(el,spec,generation){return el.isConnected&&generation===thumbGeneration&&S.pages[+el.dataset.i]?.id===spec.id;}
function pumpThumbs(){
  while(thumbBusy<2&&thumbQueue.length){const job=thumbQueue.shift();thumbBusy++;job().finally(()=>{thumbBusy--;pumpThumbs();});}
}
function requestThumb(el,force=false){
  const i=+el.dataset.i,spec=S.pages[i],generation=thumbGeneration;if(!spec)return;
  if(force){el.__thumbVersion=(el.__thumbVersion||0)+1;el.__dirty=true;}
  if(el.__rendering||!el.__visible||el.querySelector('canvas')&&!el.__dirty)return;
  el.__rendering=true;
  thumbQueue.push(async()=>{
    const paper=el.querySelector('.thumb-paper'),version=el.__thumbVersion||0;
    try{
      if(!thumbCurrent(el,spec,generation)||!el.__visible)return;
      paper.dataset.state='loading';paper.querySelector('.thumb-status').textContent='预览加载中…';
      const doc=await getPdf(spec.docId),page=await doc.getPage(spec.index+1),rot=normRot(page.rotate+spec.extraRot);
      const base=page.getViewport({scale:1,rotation:rot});paper.style.aspectRatio=base.width+'/'+base.height;
      updateThumbTitle(el,i,base);
      let canvas;
      for(let attempt=0;attempt<2;attempt++){
        try{canvas=await V.renderThumb(page,thumbW,rot);break;}catch(error){if(attempt)throw error;await new Promise(r=>setTimeout(r,150));}
      }
      const model=anno.pageId===spec.id?anno.serialize():spec.model||[];
      await anno.paintPreview(canvas,model,base.width,base.height);
      if(!thumbCurrent(el,spec,generation)||!el.__visible||version!==(el.__thumbVersion||0))return;
      paper.querySelector('canvas')?.remove();paper.append(canvas);paper.dataset.state='ready';el.__dirty=false;delete el.dataset.failed;
    }catch(error){
      if(thumbCurrent(el,spec,generation)){el.dataset.failed='1';paper.dataset.state='error';paper.querySelector('.thumb-status').textContent='预览失败，点击重试';console.warn('缩略图渲染失败',i+1,error);}
    }finally{
      el.__rendering=false;
      if(thumbCurrent(el,spec,generation)&&el.__visible&&version!==(el.__thumbVersion||0))requestThumb(el);
    }
  });pumpThumbs();
}
function drawVisibleThumbs(){
  if(thumbBox.hidden||!thumbBox.clientHeight||getComputedStyle(thumbBox).visibility==='hidden')return;
  const root=thumbBox.getBoundingClientRect();
  for(const el of thumbBox.querySelectorAll('.thumb')){
    const r=el.getBoundingClientRect();el.__visible=r.bottom>root.top-400&&r.top<root.bottom+400;
    if(el.__visible)requestThumb(el);
    else{el.querySelector('canvas')?.remove();el.querySelector('.thumb-paper').dataset.state='waiting';}
  }
}
function scheduleCurrentThumb(){
  clearTimeout(thumbRefreshTimer);const spec=S.pages[S.cur];if(!spec)return;
  thumbRefreshTimer=setTimeout(()=>{
    if(busy||anno.busy){scheduleCurrentThumb();return;}
    const i=S.pages.indexOf(spec),el=thumbBox.querySelector('.thumb[data-i="'+i+'"]');
    if(el)requestThumb(el,true);
  },240);
}
const thumbObs=new IntersectionObserver(entries=>{
  for(const entry of entries){const el=entry.target;el.__visible=entry.isIntersecting;if(entry.isIntersecting)requestThumb(el);else{el.querySelector('canvas')?.remove();el.querySelector('.thumb-paper').dataset.state='waiting';}}
},{root:thumbBox,rootMargin:'400px 0px'});
thumbBox.addEventListener('scroll',drawVisibleThumbs,{passive:true});new ResizeObserver(drawVisibleThumbs).observe(thumbBox);
new MutationObserver(drawVisibleThumbs).observe(document.body,{attributes:true,attributeFilter:['class']});
async function renderThumbs() {
  syncFormSources();
  const box = $('#thumb-list');
  thumbObs.disconnect();
  thumbGeneration++;thumbQueue.length=0;
  box.innerHTML = '';
  S.thumbSel.clear();
  S.thumbAnchor = null;
  paintThumbSel();
  if (!S.pages.length) {
    box.innerHTML = '<p class="hint pad">还没有打开文件</p>';
    return;
  }
  for (let i = 0; i < S.pages.length; i++) {
    const spec = S.pages[i];
    const el = document.createElement('div');
    el.className = 'thumb';
    el.dataset.i = i;
    el.draggable = true;
    el.title = '单击打开；Ctrl+单击多选；Shift+单击连选；拖动多选可整组移动';
    el.innerHTML = `<div class="thumb-paper" role="img" aria-label="第 ${i+1} 页预览" data-state="waiting"><span class="thumb-status">预览加载中…</span></div><span class="no">${i + 1}</span><span class="tbadges"></span>`;
    const pick = document.createElement('button');
    pick.type = 'button';
    pick.className = 'pick-page';
    pick.setAttribute('aria-label', '选择第 ' + (i+1) + ' 页');
    pick.setAttribute('aria-pressed','false');
    pick.textContent = '✓';
    pick.title = '选择本页，可继续多选';
    el.append(pick);
    el.tabIndex = 0;
    el.setAttribute('aria-label', '打开第 ' + (i+1) + ' 页');
    el.addEventListener('keydown', event => {
      if (event.target !== el || !['Enter',' '].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === ' ') pick.click(); else el.click();
    });
    box.appendChild(el);
    el.addEventListener('click', (e) => {
      if(el.dataset.failed)requestThumb(el,true);
      if (e.ctrlKey || e.metaKey || (e.target === pick && !e.shiftKey)) {
        S.thumbSel.has(i) ? S.thumbSel.delete(i) : S.thumbSel.add(i);
        S.thumbAnchor = i;
        paintThumbSel();
        return;
      }
      if (e.shiftKey && S.thumbAnchor != null) {
        S.thumbSel.clear();
        const [a, b] = [S.thumbAnchor, i].sort((x, y) => x - y);
        for (let k = a; k <= b; k++) S.thumbSel.add(k);
        paintThumbSel();
        return;
      }
      S.thumbSel.clear();
      S.thumbAnchor = i;
      paintThumbSel();
      showPage(i);
    });
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (!S.thumbSel.has(i)) {
        S.thumbSel.clear();
        S.thumbSel.add(i);
        S.thumbAnchor = i;
        paintThumbSel();
      }
      showThumbMenu(e.clientX, e.clientY, [...S.thumbSel].sort((a, b) => a - b));
    });
    el.addEventListener('dragstart', (e) => {
      thumbDragFrom = i;
      e.dataTransfer.setData('text/plain', String(i));
      el.classList.add('drag');
      if (!S.thumbSel.has(i)) { S.thumbSel.clear(); S.thumbSel.add(i); }
      paintThumbSel();
    });
    el.addEventListener('dragend', () => { el.classList.remove('drag'); clearDropMarks(); });
    el.addEventListener('dragover', (e) => {
      if (hasFiles(e) || thumbDragFrom < 0) return;
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const after = e.clientY > r.top + r.height / 2;
      $$('#thumb-list .thumb').forEach((t) => t.classList.remove('drop-before', 'drop-after'));
      el.classList.add(after ? 'drop-after' : 'drop-before');
      showDragHint(e, thumbDragFrom < 0 ? i : thumbDragFrom, i, after);
    });
    el.addEventListener('drop', async (e) => {
      if (hasFiles(e)) return;
      e.preventDefault();
      const from = thumbDragFrom;
      clearDropMarks();
      if (from < 0 || from >= S.pages.length || !el.isConnected) return;
      const picked = pageIds(S.thumbSel.has(from) ? S.thumbSel : [from]);
      if (picked.has(spec.id)) return;
      const rect = el.getBoundingClientRect();
      const gap = dropPosition(S.pages,picked,i,e.clientY > rect.top + rect.height/2);
      const next = movePages(S.pages,picked,gap);
      if (next.every((page,k) => S.pages[k] === page)) return;
      await changePageOrder(next, '已移动 ' + picked.size + ' 页', next[gap].id);
    });
    thumbObs.observe(el);
  }
  requestAnimationFrame(drawVisibleThumbs);
  markActiveThumb();
  refreshBadges();
  if (scrollCtl) await buildScroll();
  scheduleLowScan();
  scheduleSizeMarks();
}

// The visible thumbnail job already knows its viewport; avoid loading every
// PDF.js page a second time just to generate hover text.
function updateThumbTitle(el,i,viewport) {
  const mm = n => Math.round(n*25.4/72);
  const bookmark = S.bookmarks.find(b => b.page === i);
  el.title = '第 ' + (i+1) + ' 页 · ' + mm(viewport.width) + ' × ' + mm(viewport.height) + ' mm' +
    (bookmark ? '\n书签：' + bookmark.title : '') + '\n点击打开，勾选多页或按 Shift 连选；拖动排序';
}

let scrollBuildSeq = 0;

async function buildScroll() {
  const my = ++scrollBuildSeq;
  const specs = [];
  for (const p of S.pages) {
    const doc = await getPdf(p.docId);
    const pg = await doc.getPage(p.index + 1);
    const rot = normRot(pg.rotate + p.extraRot);
    const vp = pg.getViewport({ scale: 1, rotation: rot });
    specs.push({ page: pg, rotation: rot, width: vp.width, height: vp.height });
  }
  // 等待期间又有人要求重建，这次作废
  if (my !== scrollBuildSeq || !scrollCtl) return;
  const wrap = $('#page-wrap');
  // 先把编辑器挪到 viewport 里挂住，避免重建槽位时把它一起清掉
  if (wrap.parentElement !== $('#viewport')) $('#viewport').appendChild(wrap);
  scrollCtl.build(specs);
  scrollCtl.layout(computeScale);
  scrollCtl.setActive(S.cur, wrap);
  scrollCtl.scrollTo(S.cur);
}

async function enterScroll() {
  saveCurrent();
  scrollCtl = new ScrollList({
    list: $('#scroll-list'),
    onPick: (i) => showPage(i, { readerKeepScroll: true }),
    renderPage: V.renderPage,
    onCenterPage: (i) => {
      if (!S.syncPage || i === S.cur || anno.busy) return;
      showPage(i, { readerKeepScroll: true });
    }
  });
  S.scroll = true;
  $('#scroll-list').hidden = false;
  $('#viewport').classList.add('scrolling');
  $('#btn-scroll').classList.add('active');
  await buildScroll();
  await showPage(S.cur, { noSave: true });
  scrollCtl?.scrollTo(S.cur);
  if (scrollCtl) toast('连续滚动：点任意页切换编辑，左侧缩略图与缩放同步');
}

function setFocus(on) {
  document.body.classList.toggle('focus-mode', on);
  const b = $('#btn-focus');
  if (b) b.classList.toggle('active', on);
}

$('#btn-focus').addEventListener('click', async () => {
  const on = !document.body.classList.contains('focus-mode');
  setFocus(on);
  await showPage(S.cur, { noSave: true });
  toast(on ? '专注模式：按 Esc 退出' : '已退出专注模式');
});

function exitScroll(redraw = true) {
  if (!scrollCtl) return;
  scrollBuildSeq++;
  if (redraw) saveCurrent();
  const wrap = $('#page-wrap'); // 先抓住引用：销毁槽位会把它一起摘下来
  scrollCtl.destroy();
  scrollCtl = null;
  S.scroll = false;
  $('#scroll-list').hidden = true;
  $('#viewport').classList.remove('scrolling');
  $('#btn-scroll').classList.remove('active');
  $('#viewport').insertBefore(wrap, $('#empty-hint'));
  wrap.style.margin = '';
  if (redraw) showPage(S.cur, { noSave: true });
}

function markActiveThumb() {
  $$('#thumb-list .thumb').forEach((el) => {
    const active = +el.dataset.i === S.cur;
    el.classList.toggle('active', active);
    if (active) el.setAttribute('aria-current','page'); else el.removeAttribute('aria-current');
  });
}

function paintThumbSel() {
  $$('#thumb-list .thumb').forEach((el) => {
    const selected = S.thumbSel.has(+el.dataset.i);
    el.classList.toggle('sel', selected);
    el.querySelector('.pick-page')?.setAttribute('aria-pressed',String(selected));
  });
  const n = S.thumbSel.size;
  $('#side-organize span').textContent = n ? '整理选中页 (' + n + ')' : '整理页面';
  const sc = $('#sel-count');
  if (sc && !sc.dataset.wired) {
    sc.dataset.wired = '1';
    sc.addEventListener('click', () => {
      if (!S.thumbSel.size) return;
      S.thumbSel.clear();
      paintThumbSel();
      toast('已取消页面选择', 'ok');
    });
  }
  if (sc) {
    sc.hidden = n < 2;
    let bytes = 0;
    if (n >= 2) {
      S.thumbSel.forEach((i) => {
        const spec = S.pages[i];
        const d = spec && S.docs.get(spec.docId);
        const pdf = spec && S.pdfs.get(spec.docId);
        const pages = (pdf && pdf.numPages) || 1;
        if (d && d.bytes) bytes += d.bytes.length / pages;
      });
    }
    const sizeTxt = bytes > 0 ? ` · 约 ${bytes >= 1048576 ? (bytes / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(bytes / 1024)) + ' KB'}` : '';
    sc.textContent = n >= 2 ? `已选 ${n} 页${sizeTxt}` : '';
    sc.title = n >= 2 ? '多选：右键可批量导出 PNG / 删除；Esc 取消选择' : '';
  }
}

/* ================= 工具栏 ================= */
const TOOL_KEYS = {
  KeyV: 'select', KeyP: 'pen', KeyH: 'highlight', KeyR: 'rect', KeyO: 'ellipse',
  KeyL: 'line', KeyA: 'arrow', KeyT: 'text', KeyW: 'whiteout', KeyE: 'retext',
  KeyI: 'image', KeyX: 'erase', KeyN: 'link', KeyM: 'measure',
  KeyU: 'underline', KeyK: 'strike'
};

function setTool(tool) {
  anno.setTool(tool);
  $$('#tools .tool').forEach((b) => b.classList.toggle('active', b.dataset.tool === tool));
  $('#page-wrap').classList.toggle('retext-mode', tool === 'retext' || tool === 'underline' || tool === 'strike');
  $('#page-wrap').style.cursor = tool === 'select' ? '' : 'crosshair';
}

$$('#tools .tool').forEach((b) => {
  b.addEventListener('click', () => setTool(b.dataset.tool));
});

document.addEventListener('keydown', (e) => {
  const t = e.target;
  if (e.defaultPrevented || t?.closest?.('[role=tablist]') && !e.ctrlKey && !e.metaKey) return;
  if (t && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); anno.undo() && updateChrome(); return; }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); anno.redo() && updateChrome(); return; }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); doExport(); return; }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'p') { e.preventDefault(); printDoc(); return; }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); $('#rb-find')?.focus(); return; }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'd') { if (anno.duplicateSelected()) { e.preventDefault(); updateChrome(); } return; }
  if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === 'Home' || e.key === 'End')
    && $('#annots-list') && !$('#annots-list').hidden
    && !anno.canvas.getActiveObjects().length) {
    if (annotNavStep(0, e.key === 'Home' ? 'first' : 'last')) { e.preventDefault(); return; }
  }
  if (e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp')
    && !(t && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))
    && $('#annots-list') && !$('#annots-list').hidden
    && !anno.canvas.getActiveObjects().length) {
    if (annotJumpUnresolved(e.key === 'ArrowDown' ? 1 : -1)) { e.preventDefault(); return; }
  }
  if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp')
    && !(t && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))
    && $('#annots-list') && !$('#annots-list').hidden
    && !anno.canvas.getActiveObjects().length) {
    if (annotNavStep(e.key === 'ArrowDown' ? 1 : -1)) { e.preventDefault(); return; }
  }
  if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === 'PageDown' || e.key === 'PageUp')
    && $('#annots-list') && !$('#annots-list').hidden
    && !anno.canvas.getActiveObjects().length) {
    if (annotNavStep(e.key === 'PageDown' ? 5 : -5)) { e.preventDefault(); return; }
  }
  if (e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); histGo(-1); return; }
  if (e.altKey && e.key === 'ArrowRight') { e.preventDefault(); histGo(1); return; }
  if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !$('#diff-tip').hidden && $('#diff-tip').classList.contains('sum')) {
    if (!e.altKey && !e.ctrlKey && !e.metaKey && stepDiffTip(e.key === 'ArrowRight' ? 1 : -1, e.shiftKey)) { e.preventDefault(); return; }
  }
  if (e.key === 'Tab' && !$('#diff-tip').hidden && document.activeElement && $('#diff-tip').contains(document.activeElement)) {
    const focs = [...$('#diff-tip').querySelectorAll('[data-jump],[data-act]')];
    const at = focs.indexOf(document.activeElement);
    if (focs.length && at >= 0) {
      focs[(at + (e.shiftKey ? -1 : 1) + focs.length) % focs.length].focus();
      e.preventDefault();
      return;
    }
  }
  if ((e.key === 'Home' || e.key === 'End') && !$('#diff-tip').hidden && $('#diff-tip').classList.contains('sum')) {
    setTimeout(() => {
      const cur = $('#diff-tip')?.querySelector('.jt.cur');
      if (cur && cur.scrollIntoView) cur.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }, 60);
  }
  if ((e.key === 'Enter' || e.key === ' ') && !$('#diff-tip').hidden && document.activeElement && $('#diff-tip').contains(document.activeElement)) {
    document.activeElement.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    e.preventDefault();
    return;
  }
  if (e.key === 'Escape' && !$('#diff-tip').hidden) { hideDiffTip(); return; }
  if ((e.key === 'Home' || e.key === 'End') && !$('#diff-tip').hidden && $('#diff-tip').classList.contains('sum')) {
    if (!e.altKey && !e.ctrlKey && !e.metaKey && stepDiffTip(e.key === 'Home' ? 'first' : 'last')) { e.preventDefault(); return; }
  }
  if (e.altKey && e.key === 'ArrowUp') { e.preventDefault(); jumpBookmark(-1); return; }
  if (e.altKey && e.key === 'ArrowDown') { e.preventDefault(); jumpBookmark(1); return; }
  if ((e.ctrlKey || e.metaKey) && (e.key === 'a' || e.key === 'A')
    && !(t && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))
    && !anno.canvas.getActiveObjects().length && S.pages.length) {
    e.preventDefault();
    S.thumbSel.clear();
    S.pages.forEach((_, i) => S.thumbSel.add(i));
    paintThumbSel();
    toast(`已全选 ${S.pages.length} 页`, 'ok');
    return;
  }
  if ((e.key === 'Delete' || e.key === 'Backspace') && S.thumbSel.size > 1 && !anno.canvas.getActiveObjects().length) {
    e.preventDefault();
    void deletePages([...S.thumbSel]);
    return;
  }
  if (e.key === 'Delete' || e.key === 'Backspace') { if (anno.deleteSelected()) { updateChrome(); e.preventDefault(); } return; }
  if (e.key === '?' || e.key === 'F1') { e.preventDefault(); toggleHelp(); return; }
  if (spOpen && (e.key === 'Escape' || e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
    e.preventDefault();
    if (e.key === 'Escape') closeSpread();
    else { spAt += e.key === 'ArrowRight' ? 2 : -2; renderSpread(); }
    return;
  }
  if (e.key === 'Escape' && document.body.classList.contains('focus-mode')) { setFocus(false); showPage(S.cur, { noSave: true }); return; }
  if (e.key === 'Escape' && !$('#thumb-menu').hidden) { hideThumbMenu(); return; }
  if (e.key === 'Escape' && !$('#help-mask').hidden) { toggleHelp(false); return; }
  if (e.key === 'Escape' && S.thumbSel.size) {
    S.thumbSel.clear(); S.thumbAnchor = null; paintThumbSel(); return;
  }
  if (e.key === 'Escape') { anno.canvas.discardActiveObject(); anno.canvas.renderAll(); return; }
  if (!e.ctrlKey && !e.metaKey && !e.altKey && /^Arrow(Left|Right|Up|Down)$/.test(e.key)) {
    const step = e.shiftKey ? 10 : 1;
    const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
    const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
    if (anno.nudgeSelected(dx, dy)) {
      e.preventDefault();
      opShow(opSel());
      return;
    }
  }
  const tool = TOOL_KEYS[e.code];
  if (tool && !e.ctrlKey && !e.metaKey && !e.altKey) { setTool(tool); }
});

/* ================= 样式 ================= */
const COLORS = ['#e11d48', '#f59e0b', '#22c55e', '#0ea5e9', '#6366f1', '#111827', '#ffffff'];
(function initSwatches() {
  const box = $('#swatches');
  COLORS.forEach((c, i) => {
    const b = document.createElement('button');
    b.className = 'sw' + (i === 0 ? ' active' : '');
    b.style.background = c;
    b.dataset.c = c;
    b.addEventListener('click', () => {
      $$('#swatches .sw').forEach((x) => x.classList.remove('active'));
      b.classList.add('active');
      anno.setStyle({ color: c });
    });
    box.appendChild(b);
  });
})();

$('#stroke').addEventListener('input', (e) => {
  $('#stroke-v').textContent = e.target.value;
  anno.setStyle({ width: +e.target.value });
});
$('#fsize').addEventListener('input', (e) => {
  $('#fsize-v').textContent = e.target.value;
  anno.setStyle({ fontSize: +e.target.value });
});
/* 透明度：对新画的墨迹 / 形状生效，也同步到当前选中的对象；记住上次的值 */
(function initAlpha() {
  const el = $('#alpha');
  if (!el) return;
  const v = Math.max(10, Math.min(100, +(localStorage.getItem('pdfs_alpha') || 100)));
  el.value = String(v);
  $('#alpha-v').textContent = `${v}%`;
  anno.setStyle({ opacity: v / 100 });
  el.addEventListener('input', (e) => {
    const p = +e.target.value;
    $('#alpha-v').textContent = `${p}%`;
    localStorage.setItem('pdfs_alpha', String(p));
    anno.setStyle({ opacity: p / 100 });
  });
})();
$('#btn-del-obj').addEventListener('click', () => {
  if (!anno.deleteSelected()) toast('没有选中对象');
  updateChrome();
});
$('#btn-clear-page').addEventListener('click', async () => {
  if (!(await confirmDialog('清空本页', '确定清空本页所有标注？可用撤销恢复。'))) return;
  anno.clearPage();
  updateChrome();
});
$('#btn-undo').addEventListener('click', () => { anno.undo(); updateChrome(); });
$('#btn-redo').addEventListener('click', () => { anno.redo(); updateChrome(); });

/* ================= 改字 ================= */
const editPageText = createTextEditor({
  context: () => ({ page: S.pages[S.cur], revision: documentRevision, busy,
    items: S.text, models: anno.model, scale: anno.scale }),
  ask: dialog, notify: toast,
  commit: (target, text) => {
    if (target.model) {
      anno._snapshot();
      target.model.text = text;
      anno.paintInk(); anno.onChange();
    } else anno.addRetext(target.box, text, target.size, '#ffffff', '#111827');
    updateChrome();
  }
});
anno.onNeedRetext = (event, point) => { void editPageText(point); };
$('#btn-text-edit-mode').addEventListener('click', () => setTool('retext'));
$('#btn-text-edit-add').addEventListener('click', () => setTool('text'));
$('#btn-text-edit-original').addEventListener('click', () => $('#btn-original-editor').click());
$('#btn-text-edit-ocr').addEventListener('click', event => {
  event.stopPropagation();
  document.querySelector('[data-tab="tools"]').click();
  document.querySelector('[data-ribbon-tab="tools"] .office-details')?.click();
  $('#btn-ocr').focus();
});

let markDrag = null;

function markAt(e) {
  const span = e.target && e.target.closest ? e.target.closest('#text-layer span') : null;
  if (!span || !markDrag) return false;
  const key = `${span.dataset.l},${span.dataset.t}`;
  if (markDrag.keys.has(key)) return false;
  markDrag.keys.add(key);
  const x = +span.dataset.l;
  const y = +span.dataset.t;
  const w = Math.max(+span.dataset.w || 40, 12);
  const h = Math.max(+span.dataset.h || 12, 8);
  anno.addMark({ x: x - 1, y, w: w + 2, h }, markDrag.kind);
  return true;
}

anno.onNeedMark = (e, p, kind) => {
  if (!markDrag) markDrag = { kind, keys: new Set() };
  if (!markAt(e)) toast('请点在某段文字上');
};

window.addEventListener('pointermove', (e) => {
  if (!markDrag || !e.buttons) return;
  const el = document.elementFromPoint(e.clientX, e.clientY);
  if (el) markAt({ target: el });
});
window.addEventListener('pointerup', () => {
  if (!markDrag) return;
  const n = markDrag.keys.size;
  const kind = markDrag.kind;
  markDrag = null;
  if (!n) return;
  const word = kind === 'strike' ? '删除线' : '下划线';
  toast(n > 1 ? `已加 ${n} 行${word}` : `已加${word}`);
  updateChrome();
});

/* ================= 图片 ================= */
let imageImportBusy=false, pendingImagePoint=null;
anno.onNeedImage = (point) => { pendingImagePoint={page:S.pages[S.cur]?.id,point};$('#img-input').click(); };
$('#img-input').multiple=true;
$('#img-input').addEventListener('cancel',()=>{pendingImagePoint=null;});
async function insertImageFiles(files,point){
  if(imageImportBusy)return toast('图片正在插入，请稍候。');
  imageImportBusy=true;
  const page=S.pages[S.cur],revision=documentRevision;
  try{
    const images=[];for(const file of files)images.push(await readInsertImage(file));
    if(!images.length)return;
    if(documentRevision!==revision||S.pages[S.cur]!==page)throw new Error('页面已切换，请在目标页面重新拖入图片。');
    if(!S.pages.length)await newDocument();
    const targetPage=S.pages[S.cur],targetRevision=documentRevision;
    for(let i=0;i<images.length;i++){
      const image=images[i],placement=imagePlacement(image,{width:anno.w,height:anno.h},point,i*12);
      placement.valid=()=>S.pages[S.cur]===targetPage&&documentRevision===targetRevision;
      await anno.addImage(image.src,placement);
    }
    saveCurrent();updateChrome();scheduleCurrentThumb();
    toast('已插入'+images.length+'张图片，可拖动或缩放。','ok');
  }catch(error){fail(error,'图片插入失败');}finally{imageImportBusy=false;}
}
$('#img-input').addEventListener('change',async(event)=>{
  const files=Array.from(event.target.files||[]),pending=pendingImagePoint;pendingImagePoint=null;event.target.value='';
  await insertImageFiles(files,pending?.page===S.pages[S.cur]?.id?pending.point:undefined);
});
document.addEventListener('paste',event=>{
  if ($('#page-manager').open) return;
  if(event.target.closest?.('input,textarea,[contenteditable="true"]'))return;
  const files=Array.from(event.clipboardData?.files||[]).filter(isInsertImage);if(!files.length)return;
  event.preventDefault();
  if (!$('#desk').hidden) void imagesAsDocument(files);
  else void insertImageFiles(files);
});

/* ================= 打开 / 新建 / 合并 ================= */
$('#btn-new').addEventListener('click', newDocument);
const pickPdf = createPdfPicker({
  input: $('#file-input'), hasDocument: () => S.pages.length > 0, open: openFiles,
  onBusy: value => { $('#btn-open').disabled = value; $('#btn-append').disabled = value; },
  fail: error => fail(error, '打开文件失败')
});
$('#btn-open').addEventListener('click', () => pickPdf('open'));
$('#btn-append').addEventListener('click', () => pickPdf('append'));

/* 全窗口拖放：拖到任意位置都能打开（原来是只有 #viewport 接受） */
const dropMask = $('#drop-mask');
let dragDepth = 0;
const hasFiles = (e) => {
  const dt = e.dataTransfer;
  if (!dt) return false;
  if (dt.types && Array.prototype.includes.call(dt.types, 'Files')) return true;
  return !!(dt.items && Array.prototype.some.call(dt.items, (it) => it.kind === 'file'));
};
window.addEventListener('dragenter', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  if ($('#page-manager').open) return;
  dragDepth++;
  dropMask.hidden = false;
});
window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
window.addEventListener('dragleave', (e) => {
  if (!hasFiles(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) dropMask.hidden = true;
});
window.addEventListener('drop', async (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  dropMask.hidden = true;
  if ($('#page-manager').open) return;
  try {
    const {pdf,images}=droppedFiles(e.dataTransfer.files);
    if(pdf.length)await openFiles(pdf,false);
    else if(images.length && !$('#desk').hidden)await imagesAsDocument(images);
    else if(images.length){
      const target=document.elementFromPoint(e.clientX,e.clientY),slot=target?.closest('.pv-slot');
      if(scrollCtl&&slot&&Number(slot.dataset.i)!==S.cur)await showPage(Number(slot.dataset.i));
      const paper=$('#page-wrap').getBoundingClientRect();
      const inside=S.pages.length&&e.clientX>=paper.left&&e.clientX<=paper.right&&e.clientY>=paper.top&&e.clientY<=paper.bottom;
      await insertImageFiles(images,inside?anno.ptFromEvent(e):undefined);
    }
  }catch(error){fail(error,'拖入文件失败');}
});

/* ================= 缩放 / 翻页 ================= */
reader = initReaderControls({
  state: S, surface: () => scrollCtl ? $('#scroll-list') : $('#viewport'),
  render: showPage, relayout: () => { if (scrollCtl) scrollCtl.layout(computeScale); },
  isDrawing: () => anno.busy, isEditing: () => anno.editingText, remember: markDirty
});
$('#btn-scroll').addEventListener('click', async () => {
  if (!S.pages.length) return toast('先新建或打开一个文档');
  if (scrollCtl) exitScroll();
  else await enterScroll();
});
function jumpFromPageInput(e) {
  const raw = String(e.target.value || '').trim();
  if (!raw) { updateChrome(); return; }
  let at = -1;
  let note = '';
  if (/^[+-]\d+$/.test(raw)) {
    at = S.cur + Number(raw);
    note = `第 ${S.cur + 1} 页 ${raw[0] === '+' ? '往后' : '往前'} ${Math.abs(Number(raw))} 页`;
  } else if (/^\d+(\.\d+)?%$/.test(raw)) {
    const pct = Math.min(100, Math.max(0, parseFloat(raw)));
    at = Math.round((S.pages.length * pct) / 100) - 1;
    note = `整份 ${pct}% 处`;
  } else if (/^\d+$/.test(raw)) at = +raw - 1;
  else if (/^(end|末页|最后|last)$/i.test(raw)) { at = S.pages.length - 1; note = '跳到末页'; }
  else if (/^(home|首页|第一页|first)$/i.test(raw)) { at = 0; note = '跳到首页'; }
  else {
    const q = raw.toLowerCase();
    at = pageLabelTxt.findIndex((t) => String(t || '').toLowerCase() === q);
  }
  if (at < 0 || at >= S.pages.length) {
    toast(`找不到「${raw}」这一页`, 'warn');
    updateChrome();
    return;
  }
  showPage(at);
  if (note) toast(`${note} → 第 ${at + 1} 页`, 'ok');
}
$('#page-input').addEventListener('change', jumpFromPageInput);
$('#page-input').addEventListener('keydown', e => { if(e.key==='Enter'){e.preventDefault();e.stopPropagation();jumpFromPageInput(e);} });

/* 点缩放比例，直接输百分比 */
const ZOOM_PRESETS_KEY = 'pdfs_zoom_presets';
const BASE_ZOOM = [50, 75, 100, 125, 150, 200];
function loadZoomPresets() {
  try {
    const arr = JSON.parse(localStorage.getItem(ZOOM_PRESETS_KEY) || '[]');
    return Array.isArray(arr) ? arr.filter((n) => n >= 20 && n <= 600).slice(0, 4) : [];
  } catch { return []; }
}
function addZoomPreset(pct) {
  const n = Math.round(pct);
  if (BASE_ZOOM.indexOf(n) >= 0) { toast(`${n}% 本来就在常用比例里`, 'ok'); return; }
  const list = loadZoomPresets().filter((v) => v !== n);
  list.unshift(n);
  try { localStorage.setItem(ZOOM_PRESETS_KEY, JSON.stringify(list.slice(0, 4))); } catch { /* 存不下就算了 */ }
  toast(`已记住 ${n}%（右键缩放比例就能选）`, 'ok');
}
function clearZoomPresets() {
  try { localStorage.removeItem(ZOOM_PRESETS_KEY); } catch { /* 忽略 */ }
  toast('已清空自定义比例', 'ok');
}
function setZoomPct(pct) { reader.setPercent(pct); }
$('#zoom-label').addEventListener('contextmenu', (e) => {
  e.preventDefault();
  if (!S.pages.length) return toast('先打开一份 PDF', 'warn');
  document.querySelectorAll('.ctx-menu').forEach((m) => { if (m.id !== 'thumb-menu') m.remove(); });
  const menu = document.createElement('div');
  menu.className = 'ctx-menu';
  document.body.appendChild(menu);
  const cur = Math.round((S.viewport?.scale || PDF_CSS_SCALE) / PDF_CSS_SCALE * 100);
  const items = [{ group: `常用比例（现在 ${cur}%）` }];
  const mine = loadZoomPresets();
  for (const n of BASE_ZOOM) items.push({ text: n === 100 ? '100%（标准尺寸）' : `${n}%`, run: () => setZoomPct(n) });
  for (const n of mine) items.push({ text: `★ ${n}%`, run: () => setZoomPct(n) });
  items.push({ sep: true });
  if (mine.indexOf(cur) >= 0) {
    items.push({ text: `★ 已经记住 ${cur}%`, run: () => toast(`${cur}% 已在你的常用比例里`, 'ok') });
  } else if (BASE_ZOOM.indexOf(cur) >= 0) {
    items.push({ text: `${cur}% 本来就在常用里`, run: () => toast(`${cur}% 不用记，右键菜单里就有`, 'ok') });
  } else {
    items.push({ text: `★ 记住现在 ${cur}%`, run: () => addZoomPreset(cur) });
  }
  if (mine.length) items.push({ text: `清空自定义比例（${mine.length} 个）`, run: clearZoomPresets, danger: true });
  items.push({ sep: true });
  items.push({ text: '输入其它比例…', run: () => $('#zoom-label').click() });
  for (const it of items) {
    if (it.group) { const g = document.createElement('div'); g.className = 'ctx-group'; g.textContent = it.group; menu.appendChild(g); continue; }
    if (it.sep) { const hr = document.createElement('div'); hr.className = 'ctx-sep'; menu.appendChild(hr); continue; }
    const b = document.createElement('button');
    b.className = 'ctx-item';
    b.textContent = it.text;
    b.addEventListener('click', () => { menu.remove(); it.run(); });
    menu.appendChild(b);
  }
  const r = e.currentTarget.getBoundingClientRect();
  menu.style.left = `${Math.min(r.left, window.innerWidth - menu.offsetWidth - 8)}px`;
  menu.style.top = `${Math.min(r.top - menu.offsetHeight - 6, window.innerHeight - menu.offsetHeight - 8)}px`;
});

$('#zoom-label').addEventListener('click', async () => {
  if (!S.pages.length) return;
  const v = await dialog({ title: '缩放比例', sub: '输入百分比，例如 120（20%–600%）', value: String(Math.round((S.viewport?.scale || PDF_CSS_SCALE) / PDF_CSS_SCALE * 100)) });
  if (v === null) return;
  const p = parseFloat(v);
  if (!(p > 0)) return toast('请输入数字', 'err');
  reader.setPercent(p);
});
$('#btn-insert').addEventListener('click', () => insertBlank());
$('#btn-insert2').addEventListener('click', () => insertBlank());

/* 把一份新文档的全部页插到 at 位置，返回插入的第一页下标 */
async function addDocPages(bytes, name, at) {
  const id = `d${++docSeq}`;
  const pdf = await V.openDocument(bytes);
  S.docs.set(id, { bytes, name });
  await registerForm(id, bytes);
  S.pdfs.set(id, pdf);
  const n = pdf.numPages;
  for (let k = 0; k < n; k++) {
    S.pages.splice(at + k, 0, { id: `p${++pageSeq}`, docId: id, index: k, extraRot: 0, model: [] });
  }
  const mapping = new Map(S.pages.flatMap((p,i) => i >= at && i < at+n ? [] : [[i < at ? i : i-n,i]]));
  for (const page of S.pages) if (page.docId !== id) page.model = remapLinks(page.model || [],mapping);
  remapPageData(mapping);
  markDirty();
  // 新文档自带的目录也一起带进来（合并合同 / 附件时目录不会丢）
  try {
    const ol = await pdf.getOutline();
    if (ol && ol.length) {
      const rows = [];
      const walk = async (items, depth) => {
        for (const it of items) {
          let idx = 0;
          try {
            const dest = typeof it.dest === 'string' ? await pdf.getDestination(it.dest) : it.dest;
            const ref = dest && dest[0];
            if (ref) idx = await pdf.getPageIndex(ref);
          } catch { idx = 0; }
          rows.push({ title: String(it.title || '未命名').trim() || '未命名', page: at + clamp(idx, 0, n - 1), depth: Math.min(4, depth) });
          if (it.items && it.items.length) await walk(it.items, depth + 1);
        }
      };
      await walk(ol, 1);
      S.bookmarks.push({ title: baseName(name, '') || '合并文档', page: at, depth: 0 });
      S.bookmarks.push(...rows);
    }
  } catch (e) { console.error(e); }
  return at;
}

async function insertBlank(idx = S.cur) {
  if (busy || arranging || opening) return toast('页面加载中，请稍后插入。');
  const revision = documentRevision;
  if (!S.pages.length) return toast('先新建或打开一个文档');
  if (idx < 0 || idx >= S.pages.length) idx = S.cur;
  saveCurrent();
  const spec = S.pages[idx];
  const doc = await getPdf(spec.docId);
  const page = await doc.getPage(spec.index + 1);
  const v0 = page.getViewport({ scale: 1, rotation: normRot(page.rotate + spec.extraRot) });
  const nd = await PDFDocument.create();
  nd.addPage([v0.width, v0.height]);
  const bytes = await nd.save();
  if (revision !== documentRevision || spec !== S.pages[idx]) return;
  const at = await addDocPages(bytes, '空白页.pdf', idx + 1);
  await renderThumbs();
  await showPage(at, { noSave: true });
  return at;
}

/* ================= 页面操作 ================= */
// All page actions use the same mapping, regardless of toolbar, menu or drag.
function pageIds(indexes) {
  return new Set([...indexes].map(i => S.pages[i]?.id).filter(Boolean));
}
function remapPageData(map) {
  S.bookmarks = remapBookmarks(S.bookmarks,map);
  pageLabels = pageLabels.filter(item => item.from < S.pages.length);
  for (const store of [diffMarks,diffWhy]) {
    const previous = [...store];
    store.clear();
    for (const [i,value] of previous) if (map.has(i)) store.set(map.get(i),value);
  }
  pnNoPageSet = new Set([...pnNoPageSet].filter(i => map.has(i)).map(i => map.get(i)));
  diffPrev = null;
  saveDiffMarks();
  $('#audit-out').replaceChildren();
  const past = pageHist.slice(0,histAt+1).filter(i => map.has(i)).map(i => map.get(i));
  const future = pageHist.slice(histAt+1).filter(i => map.has(i)).map(i => map.get(i));
  pageHist.splice(0,pageHist.length,...past,...future);
  histAt = past.length - 1;
  syncHistBtns();
  lowPageSet.clear(); dpiPageCache.clear(); sizeMarkCache.clear();
  resetDocumentSearch();
  // A page's undo snapshots use pre-rotation coordinates and absolute link targets.
  const ids = pageIds(S.pages.keys());
  for (const [id,history] of annotationHistory) {
    if (!ids.has(id) || [...history.undo,...history.redo].some(s => s.includes('"type":"link"'))) annotationHistory.delete(id);
  }
}

const newPageId = () => 'p' + ++pageSeq;
async function preparePageOrder(plan) {
  const byId = new Map(S.pages.map(p => [p.id,p]));
  const input = plan.map(p => {
    const original = byId.get(p.copyOf || p.id);
    if (!original) throw new Error('页序已变化，请重新打开整理页面。');
    return {...p,model:original.model};
  });
  return materializeOrder(S.pages,input,{
    rotate:rotateModel,
    async geometry(p) {
      const page = await (await getPdf(p.docId)).getPage(p.index+1);
      return page.getViewport({scale:1, rotation:normRot(page.rotate+p.extraRot)});
    }
  });
}

async function commitPageOrder(plan, focusId) {
  if (arranging || opening || $('#btn-export').disabled) throw new Error('正在处理文档，请稍后重试。');
  const revision = documentRevision;
  arranging = true;
  try {
    await waitForPageRender(revision);
    saveCurrent();
    const {pages,map} = await preparePageOrder(plan);
    if (revision !== documentRevision) throw new Error('文档已切换，整理已取消。');
    const current = S.cur;
    const target = pages.findIndex(p => p.id === focusId);
    documentRevision++;
    S.pages = pages;
    S.cur = target >= 0 ? target : map.get(current) ?? Math.min(current,pages.length-1);
    for (const p of plan) if (p.turn) annotationHistory.delete(p.id);
    remapPageData(map);
    anno.pageId = null;
    await renderThumbs();
    await showPage(S.cur,{noSave:true});
    await waitForPageRender(documentRevision);
    refreshBadges();
    if (!$('#outline-list').hidden) await renderOutline();
    if (!$('#annots-list').hidden) renderAnnots();
    const active = $('#thumb-list .thumb.active');
    if (active && !$('#thumb-list').hidden) active.scrollIntoView({block:'nearest'});
    markDirty();
  } finally { arranging = false; }
}

async function changePageOrder(plan, message, focusId) {
  try {
    await commitPageOrder(plan,focusId);
    toast(message,'ok');
  } catch (error) { fail(error,'整理页面失败'); }
}

async function openOrganizer() {
  if (!needDoc() || opening || arranging || $('#page-manager').open) return;
  const revision = documentRevision;
  try {
    await waitForPageRender(revision);
    saveCurrent();
    const original = S.pages;
    const assertCurrent = () => {
      if (revision !== documentRevision || original !== S.pages) throw new Error('文档已变化，请关闭后重新整理。');
    };
    openPageManager({
      pages:original, current:S.cur, selected:pageIds(S.thumbSel), name:$('#doc-name').textContent,
      findBlanks: (pages,signal,onProgress) => detectBlankPages(+$('#blank-thr').value || 0.005,pages,signal,onProgress),
      source:id => S.docs.get(id).name, nextId:newPageId,
      async preview(spec) {
        assertCurrent();
        const pdf = await getPdf(spec.docId);
        const page = await pdf.getPage(spec.index+1);
        const rotation = normRot(page.rotate+spec.extraRot);
        const base = page.getViewport({scale:1,rotation});
        const turn = spec.turn || 0;
        const angle = normRot(rotation+turn);
        const view = page.getViewport({scale:1,rotation:angle});
        const canvas = await V.renderThumb(page,Math.min(184,238*view.width/view.height),angle);
        if (spec.model?.length) {
          const model = rotateModel(spec.model,turn,base.width,base.height);
          await anno.paintPreview(canvas,model,view.width,view.height);
        }
        return canvas;
      },
      async apply(plan) {
        assertCurrent();
        await commitPageOrder(plan);
        toast('已更新页序，共 ' + S.pages.length + ' 页。','ok');
      },
      async download(plan) {
        assertCurrent();
        const {pages,map} = await preparePageOrder(plan);
        const bytes = await bakePdf({subset:pages, preparedMap:map, preserveEditable:true, watermark:false, pageno:false});
        assertCurrent();
        download(bytes,baseName(currentName(),'-选页-' + pages.length + '页.pdf'));
      }
    });
  } catch (e) { fail(e,'无法打开页面整理'); }
}
$('#btn-organize').addEventListener('click',openOrganizer);
$('#side-organize').addEventListener('click',openOrganizer);

$('#btn-rot-l').addEventListener('click', () => rotatePagesAt([S.cur],-90));
$('#btn-rot-r').addEventListener('click', () => rotatePagesAt([S.cur],90));
$('#btn-rot-all').addEventListener('click', async () => {
  if (!needDoc() || !await confirmDialog('全部右旋','确定让所有页向右旋转 90°？标注会随页面一起旋转。')) return;
  await rotatePagesAt([...S.pages.keys()],90);
});

// A copy shares immutable original PDF bytes but owns its annotation model.
async function copyPagesAt(indexes, at) {
  const selected = pageIds(indexes);
  if (!selected.size) return;
  const result = duplicatePages(S.pages,selected,at,newPageId);
  return changePageOrder(result.pages, '已复制 ' + selected.size + ' 页', result.pages[at].id);
}
$('#btn-copypage').addEventListener('click', () => copyPagesAt([S.cur],S.cur+1));

/* 把某一页抽出来变成一份新文档（编辑区切换过去） */
async function pageToNewDoc(idx) {
  const spec = S.pages[idx];
  const d = spec && S.docs.get(spec.docId);
  if (!d) return;
  const ok = await confirmDialog(
    '单独存成新文档',
    `把第 ${idx + 1} 页抽出来变成一份新文档？编辑区会切换成这份新文档，原文档其它页不再显示，没导出的改动会丢失。`
  );
  if (!ok) return;
  saveCurrent();
  try {
    const bytes = await bakePdf({subset:[spec],preserveEditable:true,watermark:false,pageno:false});
    await setDocument(bytes, `${baseName(d.name, '')}-P${spec.index + 1}.pdf`);
    toast(`已把第 ${idx + 1} 页单独存成新文档`, 'ok');
  } catch (e) { fail(e, '单独存成新文档失败'); }
}

const copyPageToEnd = idx => copyPagesAt([idx],S.pages.length);
const duplicatePagesToEnd = idxs => copyPagesAt(idxs,S.pages.length);

/* 把某一页复制到指定页之后 */
async function copyPageAfter(idx) {
  const total = S.pages.length;
  const v = await dialog({
    title: '复制到指定页后',
    sub: `把第 ${idx + 1} 页复制到第几页后面？（1–${total}；留空=末尾）`,
    value: String(total),
    multiline: false
  });
  if (v == null) return;
  const t = String(v).trim();
  let target = total;
  if (t) {
    const n = Number(t);
    if (!Number.isInteger(n) || n < 1 || n > total) return toast('请输入 1–' + total + ' 之间的页号','err');
    target = n;
  }
  await copyPagesAt([idx],target);
}

async function deletePages(idxs) {
  const selected = pageIds(idxs);
  if (!selected.size) return;
  if (selected.size === S.pages.length) return toast('至少保留一页','err');
  const label = rangeBrief([...idxs]);
  if (!await confirmDialog('删除页面','确定删除第 ' + label + ' 页？如需先预览或撤销，请改用「整理页面」。')) return;
  await changePageOrder(S.pages.filter(p => !selected.has(p.id)), '已删除 ' + selected.size + ' 页');
}
$('#btn-del-page').addEventListener('click', () => deletePages([S.cur]));

/* ================= 缩略图右键菜单 ================= */
function hideThumbMenu() {
  const m = $('#thumb-menu');
  if (m) m.hidden = true;
}
/* 从缩略图右键直接跳到这一页的批注：自动按页分组、展开并高亮那一组 */
async function showAnnotsForPage(i) {
  await showPage(i);
  const list = $('#annots-list');
  const n = ((S.pages[i] && S.pages[i].model) || []).filter((x) => x.type !== 'field' && x.type !== 'link' && x.type !== 'measure').length;
  if (!n) { toast(`第 ${i + 1} 页没有批注`, 'err'); return; }
  annotByPage = true;
  annotSort = 'page';
  if (list.hidden) $('#btn-annots').click();
  renderAnnots();
  const g = list.querySelector(`.annot-group[data-page="${i}"]`);
  if (!g) { toast(`第 ${i + 1} 页的批注在清单里（${n} 条）`, 'ok'); return; }
  g.open = true;
  g.scrollIntoView({ block: 'nearest' });
  g.classList.add('rb-flash');
  setTimeout(() => g.classList.remove('rb-flash'), 1200);
  toast(`第 ${i + 1} 页的批注已展开（${n} 条）`, 'ok');
}
function renderCtxMenu(menu, items, x, y) {
  menu.innerHTML = '';
  for (const it of items) {
    if (it.group) {
      const g = document.createElement('div');
      g.className = 'ctx-group';
      g.textContent = it.group;
      menu.appendChild(g);
      continue;
    }
    if (it.sep) { const hr = document.createElement('div'); hr.className = 'ctx-sep'; menu.appendChild(hr); continue; }
    const b = document.createElement('button');
    b.className = `ctx-item${it.danger ? ' danger' : ''}`;
    b.textContent = it.text;
    b.addEventListener('click', () => { hideThumbMenu(); menu.hidden = true; it.run(); });
    menu.appendChild(b);
  }
  menu.hidden = false;
  if (!menu.__keys) {
    menu.__keys = true;
    menu.tabIndex = -1;
    menu.addEventListener('keydown', (e) => {
      const bs = [...menu.querySelectorAll('.ctx-item')];
      const at = bs.indexOf(document.activeElement);
      if (e.key === 'ArrowDown') { e.preventDefault(); (bs[Math.min(bs.length - 1, at + 1)] || bs[0])?.focus(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); (bs[Math.max(0, at - 1)] || bs[0])?.focus(); }
      else if (e.key === 'Home') { e.preventDefault(); bs[0]?.focus(); }
      else if (e.key === 'End') { e.preventDefault(); bs[bs.length - 1]?.focus(); }
      else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); document.activeElement?.click(); }
      else if (e.key === 'Escape') { e.preventDefault(); hideThumbMenu(); }
    });
  }
  menu.querySelector('.ctx-item')?.focus();
  menu.style.left = `${Math.min(x, window.innerWidth - menu.offsetWidth - 8)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - menu.offsetHeight - 8)}px`;
}

async function pageText(idx) {
  const spec = S.pages[idx];
  if (!spec) return '';
  const pdf = await getPdf(spec.docId);
  const page = await pdf.getPage(spec.index + 1);
  const tc = await page.getTextContent();
  let line = '';
  const buf = [];
  for (const it of tc.items) {
    if (it.str) line += it.str;
    if (it.hasEOL) { buf.push(line.trim()); line = ''; }
  }
  if (line.trim()) buf.push(line.trim());
  return buf.join(String.fromCharCode(10));
}

/* 第二百三十批：范围输入框统一校验——认 odd/even/lastN/firstN/-N，
 * 输错了直接在框下面标红并提示，而不是静默按「全部页」处理。 */
const RANGE_INPUTS = ['#wm-range', '#wm-range2', '#iwm-range', '#gutter-range', '#bates-range', '#pn-pair-range', '#img2zip-range', '#txt-range'];
function rangeErrorOf(sel, total) {
  const el = $(sel);
  if (!el) return { idxs: [], error: '', text: '' };
  const text = (el.value || '').trim();
  const r = parseRangeEx(text, total);
  return { idxs: r.idxs, error: r.error, text };
}
/* 把记住的范围填回空框；force = 连已有的值也一起覆盖（切换记忆作用域时用） */
function refillRangeMemo(force) {
  const memo = rangeMemo();
  // 「只这份文件」时换文件要连带清掉上一份留下的写法，否则等于没分开记
  const strict = force || rangeScope() === 'file';
  for (const sel of RANGE_INPUTS) {
    const box = $(sel);
    if (!box) continue;
    const v = memo[box.id] || '';
    if (!strict && box.value.trim()) continue;
    if (box.value === v) continue;
    box.value = v;
    box.dispatchEvent(new Event('change', { bubbles: true }));
  }
}

function wireRangeChecks() {
  for (const sel of RANGE_INPUTS) {
    const el = $(sel);
    if (!el || el.dataset.rngWired) continue;
    el.dataset.rngWired = '1';
    const show = () => {
      const total = S.pages.length;
      const r = rangeErrorOf(sel, total);
      el.classList.toggle('rng-bad', !!r.error);
      el.title = r.error
        ? `${r.error}；可用写法：1-3,5 / odd / even / last3 / first2 / -3`
        : (r.text ? `生效页：${rangeBrief(r.idxs)}（共 ${r.idxs.length}/${total} 页）` : '留空=全部页；可用 1-3,5 / odd / even / last3 / first2 / -3');
    };
    el.addEventListener('input', show);
    el.addEventListener('change', show);
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      rangeQuickMenu(el, show);
    });
    el.addEventListener('change', () => memoRange(el.id, el.value));
    el.__rngShow = show;
    show();
  }
  // 第二三六批：每次换文档都把记住的写法填回空框（不覆盖用户正在写的）
  refillRangeMemo(false);
  // 换了文档页数会变，已挂过的框也要重算 title（dataset 守卫会跳过上面整段）
  for (const sel of RANGE_INPUTS) $(sel)?.__rngShow?.();
}

/* 范围输入框右键：常用的几种范围一键填，省得记语法 */
function rangeQuickMenu(el, refresh) {
  const total = S.pages.length || 0;
  const cur = S.cur + 1;
  const picked = [...S.thumbSel].map((i) => i + 1).sort((a, b) => a - b);
  const fill = (v, label) => {
    el.value = v;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    refresh();
    toast(v ? `范围已设为${label}：${v}` : '范围已清空（= 全部页）', 'ok');
  };
  document.querySelectorAll('.ctx-menu').forEach((m) => { if (m.id !== 'thumb-menu') m.remove(); });
  const menu = document.createElement('div');
  menu.className = 'ctx-menu';
  document.body.appendChild(menu);
  const items = [
    { group: '范围快捷填充' },
    { text: '全部页（清空）', run: () => fill('', '全部页') },
    { text: '奇数页', run: () => fill('odd', '奇数页') },
    { text: '偶数页', run: () => fill('even', '偶数页') },
    { text: '最后 3 页', run: () => fill('last3', '最后 3 页') },
    { text: '前 3 页', run: () => fill('first3', '前 3 页') },
    { text: `当前页（第 ${cur} 页）`, run: () => fill(String(cur), `第 ${cur} 页`) },
  ];
  if (picked.length >= 2) {
    items.push({ text: `左侧选中的 ${picked.length} 页`, hint: rangeBrief(picked.map((n) => n - 1)), run: () => fill(rangeBrief(picked.map((n) => n - 1), 99), `选中 ${picked.length} 页`) });
  }
  items.push({ sep: true });
  items.push({ text: `按现在的写法（共 ${rangeErrorOf('#' + el.id, total).idxs.length} 页）`, run: () => {} });
  if (rangeMemo()[el.id]) {
    items.push({ text: '忘记这格的记忆（下次不再自动填）', hint: `记着：${rangeMemo()[el.id]}`, run: () => { memoRange(el.id, ''); toast('这格不再记住上次的写法', 'ok'); } });
  }
  const scopeNow = rangeScope();
  items.push({ sep: true });
  items.push({ text: `${scopeNow === 'all' ? '✓ ' : '　'}范围记忆：所有文件通用`, hint: '换文件也自动填', run: () => { setRangeScope('all'); refillRangeMemo(true); toast('范围记忆已设为「所有文件通用」', 'ok'); } });
  items.push({ text: `${scopeNow === 'file' ? '✓ ' : '　'}范围记忆：只这份文件`, hint: '别的文件不自动填', run: () => { setRangeScope('file'); refillRangeMemo(true); toast('范围记忆已设为「只这份文件」', 'ok'); } });
  for (const it of items) {
    if (it.group) {
      const g = document.createElement('div');
      g.className = 'ctx-group';
      g.textContent = it.group;
      menu.appendChild(g);
      continue;
    }
    if (it.sep) {
      const hr = document.createElement('div');
      hr.className = 'ctx-sep';
      menu.appendChild(hr);
      continue;
    }
    const b = document.createElement('button');
    b.className = 'ctx-item';
    b.textContent = it.text;
    if (it.hint) b.title = it.hint;
    b.addEventListener('click', () => { menu.remove(); it.run(); });
    menu.appendChild(b);
  }
  const r = el.getBoundingClientRect();
  menu.style.left = `${Math.min(r.left, window.innerWidth - menu.offsetWidth - 8)}px`;
  menu.style.top = `${Math.min(r.bottom + 4, window.innerHeight - menu.offsetHeight - 8)}px`;
  setTimeout(() => {
    const off = (ev) => {
      if (!menu.contains(ev.target)) { menu.remove(); document.removeEventListener('mousedown', off, true); }
    };
    document.addEventListener('mousedown', off, true);
  }, 0);
}

function showThumbMenu(x, y, idxs) {
  const menu = $('#thumb-menu');
  if (!menu || !idxs.length) return;
  const one = idxs.length === 1;
  const items = [];
  items.push({ group: '查看' });
  if (one) items.push({ text: `打开第 ${idxs[0] + 1} 页`, run: () => showPage(idxs[0]) });
  if (one) items.push({ text: '看这一页的批注', run: () => showAnnotsForPage(idxs[0]) });
  items.push({ group: '复制 / 插入' });
  items.push({ text:'在整理页面中打开', run:openOrganizer });
  items.push({ text:one ? '复制这一页' : '复制选中页', run:() => copyPagesAt(idxs,idxs.at(-1)+1) });
  if (one) items.push({ text: '在末尾复制这一页', run: () => copyPageToEnd(idxs[0]) });
  if (idxs.length >= 1) items.push({ text: `把选中的 ${idxs.length} 页复制一份到末尾`, run: () => duplicatePagesToEnd(idxs) });
    if (idxs.length > 1) items.push({ text: `把选中的 ${idxs.length} 页追加到另一份 PDF…`, run: () => sendPagesToPdf(idxs) });
    if (idxs.length > 1) items.push({ text: `把选中的 ${idxs.length} 页各存为单页 PDF 压缩包`, run: () => exportPagesSplitZip(idxs) });
    if (idxs.length >= 1) {
      items.push({ text: `把选中的 ${idxs.length} 页存为「图片 + PDF」压缩包`, run: () => exportPagesMixedZip(idxs, 'both') });
      items.push({ text: `把选中的 ${idxs.length} 页只导成图片（PNG 包）`, run: () => exportPagesMixedZip(idxs, 'img') });
      items.push({ text: `把选中的 ${idxs.length} 页只导成 PDF（PDF 包）`, run: () => exportPagesMixedZip(idxs, 'pdf') });
    }
  if (one) items.push({ text: '复制到指定页后…', run: () => copyPageAfter(idxs[0]) });
  if (one) items.push({ text: '把这一页单独存成新文档', run: () => pageToNewDoc(idxs[0]) });
  if (one) items.push({ text: '把这一页追加到另一份 PDF…', run: () => sendPageToPdf(idxs[0]) });
  if (one) items.push({ text: '保存这一页为 PNG', run: () => savePagePng(idxs[0]) });
  if (idxs.length > 1) items.push({ text: `把选中的 ${idxs.length} 页右旋 90°`, run: () => rotatePagesAt(idxs, 90) });
  if (idxs.length > 1) items.push({ text: `把选中的 ${idxs.length} 页移到最前`, run: () => moveSelectedPages(idxs, 'first') });
  if (idxs.length > 1) items.push({ text: `把选中的 ${idxs.length} 页移到最后`, run: () => moveSelectedPages(idxs, 'last') });
  if (idxs.length > 1) items.push({ text: `把选中的 ${idxs.length} 页反转顺序`, run: () => reverseSelectedPages(idxs) });
  if (idxs.length >= 1) items.push({ text: `清空选中的 ${idxs.length} 页的批注…`, run: () => clearAnnotsForPages(idxs) });
  if (idxs.some((i) => diffMarks.has(i))) items.push({ text: `清除选中页的比对标记（${idxs.filter((i) => diffMarks.has(i)).length} 页）`, run: () => clearDiffMarksFor(idxs) });
  if (idxs.length > 1) items.push({ text: `把选中的 ${idxs.length} 页左旋 90°`, run: () => rotatePagesAt(idxs, -90) });
  if (idxs.length > 1) items.push({ text: `给选中的 ${idxs.length} 页加装订边…`, run: () => pickGutterMulti(idxs) });
  if (idxs.length > 1) items.push({ text: `导出这 ${idxs.length} 页为 PNG 压缩包`, run: () => exportPagesImgZip(idxs, 'png') });
  if (idxs.length > 1) items.push({ text: `导出这 ${idxs.length} 页为 PNG（高清 300dpi）`, run: () => exportPagesImgZip(idxs, 'png', 2480) });
  if (idxs.length > 1) items.push({ text: `把选中的 ${idxs.length} 页提取为新文档`, run: () => openSelectionAsNewDoc(idxs) });
  if (idxs.length > 1) items.push({ text: `导出这 ${idxs.length} 页为 JPEG 压缩包（更小）`, run: () => exportPagesImgZip(idxs, 'jpeg') });
  if (one) items.push({ text: '复制这一页为图片到剪贴板', run: () => copyPageImage(idxs[0]) });
  if (one) items.push({ text: '复制本页为 Markdown', run: async () => {
    try {
      const txt = await pageText(idxs[0]);
      if (!txt.trim()) { toast('这一页没有可提取的文字（可能是扫描件）', 'err'); return; }
      const body = txt.split(String.fromCharCode(10)).map((t) => t.trim()).filter(Boolean).join(String.fromCharCode(10, 10));
      const md = `## 第 ${idxs[0] + 1} 页` + String.fromCharCode(10, 10) + body + String.fromCharCode(10);
      let ok = false;
      try { await navigator.clipboard.writeText(md); ok = true; } catch (e1) {}
      if (!ok) {
        const ta = document.createElement('textarea');
        ta.value = md;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        try { document.execCommand('copy'); ok = true; } catch (e2) {}
        ta.remove();
      }
      toast(ok ? `已复制第 ${idxs[0] + 1} 页为 Markdown（${md.length} 字）` : '复制失败，剪贴板不可用', ok ? 'ok' : 'err');
    } catch (e) { toast('复制失败：' + e.message, 'err'); }
  } });
  if (one) items.push({ text: '复制这一页的文本', run: async () => {
    try {
      const txt = await pageText(idxs[0]);
      if (!txt.trim()) { toast('这一页没有可提取的文字（可能是扫描件）', 'err'); return; }
      let ok = false;
      try { await navigator.clipboard.writeText(txt); ok = true; } catch (e1) {}
      if (!ok) {
        const ta = document.createElement('textarea');
        ta.value = txt;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        try { document.execCommand('copy'); ok = true; } catch (e2) {}
        ta.remove();
      }
      toast(ok ? `已复制第 ${idxs[0] + 1} 页的文字（${txt.length} 字）` : '复制失败，剪贴板不可用', ok ? 'ok' : 'err');
    } catch (e) { fail(e, '提取这一页文字失败'); }
  } });
  items.push({ group: '处理' });
  items.push({ text: '在此页前插入其它 PDF 的页…', run: () => pickFiles('application/pdf', false, (files) => files[0] && insertPdfPages(files[0], idxs[0])) });
  items.push({ text: '给这一页加装订边…', run: () => pickGutter(idxs[0]) });
  items.push({ text: `把选中的 ${idxs.length} 页压到 150 dpi…`, hint: '只重压位图，文字层/批注/旋转都保留', run: () => compressPagesToDpi(idxs, 150) });
  items.push({ text: `去掉这 ${idxs.length} 页的页眉页脚…`, hint: '在白条里填顶部/底部毫米数，用白色盖住边带', run: () => stripHeaderFooter(idxs) });
  items.push({ text: `复制这 ${idxs.length} 页的文字`, hint: '只取文字层，扫描件要先 OCR', run: async () => {
    try {
      const text = await textOfPages(idxs, txtOpts());
      if (!text.replace(/===== 第 [0-9]+ 页 =====/g, '').trim()) return toast('这些页没有文字层（扫描件请先 OCR）', 'warn');
      let ok = false;
      try { await navigator.clipboard.writeText(text); ok = true; } catch (e1) {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        try { ok = document.execCommand('copy'); } catch (e2) { ok = false; }
        ta.remove();
      }
      toast(ok ? `已复制 ${idxs.length} 页的文字（${text.length} 字）` : '复制失败，剪贴板不可用', ok ? 'ok' : 'err');
    } catch (e) { fail(e, '复制文字失败'); }
  } });
  items.push({
    text: `把选中的 ${idxs.length} 页设为导出范围`,
    hint: '填进导出面板的「页码范围」，之后导出/水印/页码都只作用这些页',
    run: () => {
      const el = $('#wm-range');
      if (!el) return;
      el.value = rangeBrief(idxs, 99);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      document.querySelector('.rb-tab[data-tab="export"]')?.click();
      toast(`导出范围已设为 ${rangeBrief(idxs, 6)}（共 ${idxs.length} 页）`, 'ok');
    }
  });
  const allNo = idxs.every((i) => pnNoPageSet.has(i));
  items.push({
    text: allNo ? `恢复这 ${idxs.length} 页的页码` : `这 ${idxs.length} 页不印页码`,
    hint: '编号照常连续，只是不印出来',
    run: () => {
      idxs.forEach((i) => { if (allNo) pnNoPageSet.delete(i); else pnNoPageSet.add(i); });
      refreshBadges();
      toast(allNo ? `已恢复 ${idxs.length} 页的页码` : `已让 ${idxs.length} 页不印页码`, 'ok');
    }
  });
  if (one) items.push({ text: '选中同样纸张的页', hint: '把和这一页同尺寸的页一起选中', run: () => selectSameSize(idxs[0]) });
  if (one) items.push({ text: '用其它 PDF 的页替换这一页…', run: () => pickFiles('application/pdf', false, (files) => files[0] && replacePageWith(files[0], idxs[0])) });
  if (one) items.push({
    text: '用扫描模式重做这一页…',
    run: async () => {
      const keep = new Set(S.thumbSel);
      S.thumbSel = new Set([idxs[0]]);
      renderThumbs();
      try {
        const st = await scanPass({ deskew: true, clean: true, ...scanOpts(), suffix: '-扫描处理.pdf' });
        if (!st.changed) toast('这一页没有可处理的扫描内容（有文字层的页不会被重采样）', 'err');
        else toast(`这一页已重做：摆正 ${st.skewed}、转正 ${st.turned}、净化 ${st.cleaned}、裁边 ${st.trimmed}`, 'ok');
      } catch (e) { fail(e, '扫描处理失败'); } finally {
        S.thumbSel = keep;
        renderThumbs();
      }
    }
  });
  items.push({ text: '插入空白页', run: () => insertBlank(idxs[0]) });
  items.push({ text: '在本页后插入图片', run: () => pickFiles('image/*', true, (files) => insertImagePages(files, idxs[0])) });
  items.push({ group: '旋转' });
  items.push({ text: '左旋 90°', run: () => rotatePagesAt(idxs, 270) });
  items.push({ text: '右旋 90°', run: () => rotatePagesAt(idxs, 90) });
  items.push({ group: '导出' });
  items.push({ text: one ? '导出这一页 PDF' : `导出选中 ${idxs.length} 页 PDF`, run: () => doExport(idxs.map((i) => S.pages[i])) });
  if (one) {
    items.push({ text: '在本页加书签…', run: async () => {
      const t = await dialog({ title: '添加书签', sub: `指向第 ${idxs[0] + 1} 页`, value: `第 ${idxs[0] + 1} 页` });
      if (!t) return;
      S.bookmarks.push({ title: t.trim(), page: idxs[0], depth: 0 });
      markDirty();
      await renderOutline();
      $('#outline-list').hidden = false;
      toast('书签已添加，导出 PDF 后可在阅读器目录里看到', 'ok');
    } });
  }
  if (thumbFilter !== 'all' && S.pages.length) {
    const keepIdx = S.pages.map((_, i) => i).filter((i) => {
      const st = pageAnnotStats(i);
      if (thumbFilter === 'annot') return st.all > 0;
      if (thumbFilter === 'bm') return S.bookmarks.some((b) => b.page === i);
      return st.open > 0;
    });
    if (keepIdx.length) {
      items.push({ text: `导出当前筛选的 ${keepIdx.length} 页 PDF`, run: () => doExport(keepIdx.map((i) => S.pages[i])) });
    }
  }
  if (one) items.push({ text: '导出这一页 PNG', run: async () => { await showPage(idxs[0]); $('#btn-png').click(); } });
  items.push({ sep: true });
  items.push({ text: one ? '删除这一页' : `删除选中 ${idxs.length} 页`, danger: true, run: () => deletePages(idxs) });

  renderCtxMenu(menu, items, x, y);
}

$('#btn-extract').addEventListener('click', () => {
  const idx = parityIdx() || parseRange($('#range-input').value, S.pages.length);
  if (!idx.length) return toast('范围无效');
  doExport(idx.map((i) => S.pages[i]));
});

/* ---------- 交错合并（双面扫描件正反面） ---------- */
$('#btn-interleave').addEventListener('click', () => {
  if (!needDoc()) return;
  pickFiles('application/pdf', false, async (files) => {
    if (!files.length) return;
    try {
      const other = new Uint8Array(await files[0].arrayBuffer());
      const aFirst = $('#inter-order').value === 'a';
      await bakeAndSet((b) => T.interleavePdf(b, other, { aFirst }), baseName(currentName(), '-交错.pdf'));
      toast(`已与「${files[0].name}」交错合并`, 'ok');
    } catch (e) { fail(e, '交错合并失败'); }
  });
});

/* ---------- 双面交错（单面扫描仪扫双面） ---------- */
$('#btn-duplex').addEventListener('click', async () => {
  if (!needDoc()) return;
  const n = S.pages.length;
  if (n < 2 || n % 2) return toast(`需要偶数页才能对半拆（当前 ${n} 页）`);
  const reverseBack = ($('#dup-order')?.value || 'rev') === 'rev';
  try {
    toast('正在交错…');
    const { bytes } = await T.duplexInterleave(await bakePdf(), { reverseBack });
    await setDocument(bytes, baseName(currentName(), '-双面交错.pdf'));
    toast(`已交错 ${n} 页 → 前 ${n / 2} 页正面、后 ${n / 2} 页反面${reverseBack ? '（倒序）' : ''}`, 'ok');
  } catch (e) { fail(e, '双面交错失败'); }
});

/* ---------- 删除奇/偶页（扫描件去空白背面） ---------- */
$('#btn-del-parity').addEventListener('click', () => {
  if (!needDoc()) return;
  const idx = parityIdx();
  if (!idx) return toast('先把上面选成「只奇数页」或「只偶数页」');
  if (!idx.length) return toast('没有匹配的页', 'err');
  deletePages(idx);
});

/* ================= 表单 ================= */
let formCursor = -1;
async function registerForm(id, bytes, values, forms = S.forms) {
  try {
    const fields = await readForm(bytes);
    if (fields.length && (forms !== S.forms || S.docs.get(id)?.bytes === bytes)) {
      forms.set(id, {fields, values:Object.assign(Object.create(null), values)});
    }
  } catch (error) {
    if (values && Object.keys(values).length) throw new Error('表单数据未能恢复，已保留原草稿。',{cause:error});
  }
}

function syncFormSources() {
  const ids = [...new Set(S.pages.map(p => p.docId))].filter(id => S.forms.has(id));
  const select = $('#form-source');
  select.replaceChildren(...ids.map((id,i) => new Option((i + 1) + '. ' + S.docs.get(id).name, id)));
  $('#form-source-label').hidden = ids.length < 2;
  const id = ids.includes(S.formDocId) ? S.formDocId : ids[0] || null;
  select.value = id || '';
  if (S.formDocId !== id || (id && S.formFieldsCache !== S.forms.get(id).fields)) selectForm(id);
}

function selectForm(id) {
  S.formDocId = id;
  $('#form-filter').value = '';
  renderFormFields(S.forms.get(id)?.fields || []);
}
$('#form-source').addEventListener('change', event => {
  selectForm(event.target.value);
  markDirty();
});

function filterFormFields() {
  const query = $('#form-filter').value.trim().toLowerCase();
  const fields = S.formFieldsCache || [];
  const rows = $$('#form-fields .field');
  let shown = 0;
  rows.forEach((row,i) => {
    row.hidden = !fields[i].name.toLowerCase().includes(query);
    if (!row.hidden) shown++;
  });
  $('#form-empty').hidden = !fields.length || !!shown;
}
$('#form-filter').addEventListener('input', () => { formCursor = -1; filterFormFields(); });

function renderFormFields(fields) {
  formCursor = -1;
  S.formFieldsCache = fields;
  $('#form-actions').hidden = !fields.length;
  $('#form-count').textContent = fields.length;
  const box = $('#form-fields');
  box.innerHTML = fields.length ? '' : '<p class="tip">当前文档没有表单字段。</p>';
  for (const f of fields) {
    const row = document.createElement('div');
    row.className = 'field';
    const label = document.createElement('label');
    label.textContent = f.name;
    label.title = f.name + ' (' + f.type + ')';
    const value = fieldValue(f, S.formValues);
    const checkbox = f.type === 'PDFCheckBox';
    const choice = f.options?.length > 0;
    const input = document.createElement(choice ? 'select' : 'input');
    input.id = 'form-value-' + box.childElementCount;
    label.htmlFor = input.id;
    if (checkbox) {
      input.type = 'checkbox';
      input.checked = !!value;
    } else {
      if (choice) {
        input.append(new Option('—',''));
        for (const option of f.options) input.append(new Option(option,option));
      } else input.type = 'text';
      input.value = value ?? '';
    }
    input.addEventListener(checkbox || choice ? 'change' : 'input', () => {
      if (f.readOnly) return;
      S.formValues[f.name] = checkbox ? input.checked : input.value;
      mark();
      updateFormProgress(fields);
      markDirty();
    });
    const tShort = { PDFTextField: '文本', PDFCheckBox: '复选', PDFDropdown: '下拉', PDFRadioGroup: '单选', PDFOptionList: '列表' }[f.type] || '文本';
    if (f.required) {
      const star = document.createElement('i');
      star.className = 'freq';
      star.textContent = '*';
      star.title = '必填';
      label.appendChild(star);
    }
    if (f.readOnly) {
      row.classList.add('ro-mode');
      input.disabled = true;
      input.title = '这个字段是只读的（PDF 里锁了）';
    }
    const badge = document.createElement('i');
    badge.className = 'ftype';
    badge.textContent = tShort;
    badge.title = `${f.name}（${f.type}）`;
    const mark = () => row.classList.toggle('filled', fieldFilled(f, S.formValues));
    row.appendChild(label);
    row.appendChild(input);
    row.appendChild(badge);
    box.appendChild(row);
    mark();
  }
  filterFormFields();
  updateFormProgress(fields);
}

/** 表单填写进度：已填 N / 共 M，全填完变绿；没有字段时整行隐藏。 */
/* 跳到下一个没填的字段：必填优先，其次是空的；找不到就回到第一个并提示 */
function focusNextEmptyField() {
  const list = S.formFieldsCache || [];
  if (!list.length) return toast('这份文件没有表单字段', 'warn');
  const rows = [...document.querySelectorAll('#form-fields .field')];
  const unfilled = f => !f.readOnly && !fieldFilled(f, S.formValues);
  const required = [], empty = [];
  list.forEach((f, i) => {
    if (unfilled(f)) (f.required ? required : empty).push(i);
  });
  const candidates = required.length ? required : empty;
  if (!candidates.length) return toast('这一份的字段都填好了', 'ok');
  const focusRow = document.activeElement?.closest('#form-fields .field');
  const focusIdx = focusRow ? rows.indexOf(focusRow) : formCursor;
  const idx = candidates.find(i => i > focusIdx) ?? candidates[0];
  const pick = list[idx];
  const row = rows[idx];
  if (!row) return;
  formCursor = idx;
  if (row.hidden) { $('#form-filter').value = ''; filterFormFields(); }
  const input = row.querySelector('input, select, textarea');
  row.scrollIntoView({ block: 'nearest' });
  if (input) { input.focus({ preventScroll: true }); if (input.select) input.select(); }
  row.classList.remove('flash');
  void row.offsetWidth;
  row.classList.add('flash');
  toast(`${pick.required ? '必填' : '空着'}：${pick.name}${required.length > 1 ? '（还剩 ' + required.length + ' 个必填）' : ''}`, 'ok');
}

function updateFormProgress(fields) {
  const el = $('#form-progress');
  const btn = $('#btn-form-clear');
  const nextBtn = $('#btn-form-next');
  if (!el) return;
  if (!fields || !fields.length) {
    el.hidden = true;
    if (btn) btn.hidden = true;
    if (nextBtn) nextBtn.hidden = true;
    return;
  }
  let filled = 0;
  let preset = 0;
  let total = 0;
  for (const f of fields) {
    if (f.readOnly) continue;
    total++;
    const v = S.formValues[f.name];
    const on = fieldFilled(f, S.formValues);
    if (on) filled += 1;
    if (on && v === undefined) preset += 1;
  }
  el.hidden = false;
  const roN = fields.length - total;
  const roTxt = roN ? ` · 只读 ${roN} 个不计` : '';
  el.textContent = total === 0
    ? ` · ${fields.length} 个字段都是只读${roTxt}`
    : preset === filled && filled
      ? ` · 已填 ${filled} / ${total}（都是原文预填）${roTxt}`
      : ` · 已填 ${filled} / ${total}${roTxt}`;
  el.classList.toggle('full', total > 0 && filled === total);
  if (nextBtn) nextBtn.hidden = total === 0;
  if (btn) btn.hidden = total === 0;
  $('#btn-form-reset').disabled = !Object.keys(S.formValues).length;
}

/* ================= OCR ================= */
$('#btn-ocr').addEventListener('click', async () => {
  if (!S.pages.length) return toast('先新建或打开一个文档');
  const btn = $('#btn-ocr');
  const out = $('#ocr-out');
  const revision = documentRevision;
  btn.disabled = true;
  out.textContent = '正在加载本地识别引擎和语言包…';
  try {
    const spec = S.pages[S.cur];
    const doc = await getPdf(spec.docId);
    const page = await doc.getPage(spec.index + 1);
    const rot = normRot(page.rotate + spec.extraRot);
    const cv = document.createElement('canvas');
    await V.renderPage(page, cv, 2, rot, 1);
    const lang = $('#ocr-lang').value;
    const { recognize } = await loadOcr();
    const { text } = await recognize(cv, lang, (p) => {
      if (revision === documentRevision) out.textContent = `识别中… ${Math.round(p * 100)}%`;
    });
    if (revision !== documentRevision) return;
    out.innerHTML = '';
    const ta = document.createElement('textarea');
    ta.setAttribute('aria-label', 'OCR 识别结果');
    ta.value = text || '（没有识别到文字）';
    ta.rows = 8;
    out.appendChild(ta);
    const copy = document.createElement('button');
    copy.className = 'mini';
    copy.textContent = '复制';
    copy.onclick = async () => {
      try { await navigator.clipboard.writeText(ta.value); toast('已复制'); }
      catch { ta.focus(); ta.select(); toast('已选中识别结果，请手动复制。'); }
    };
    out.appendChild(copy);
  } catch (e) {
    console.error(e);
    if (revision === documentRevision) out.textContent = '识别失败，请检查站点的 OCR 资源后重试：' + e.message;
  } finally {
    btn.disabled = false;
  }
});

/* ================= 第八批：自动目录 / 提取图片 / 图片水印 ================= */
$('#btn-autooutline').addEventListener('click', async () => {
  if (!needDoc()) return;
  try {
    const pages = [];
    for (let i = 0; i < S.pages.length; i++) {
      const spec = S.pages[i];
      const doc = await getPdf(spec.docId);
      const page = await doc.getPage(spec.index + 1);
      const tc = await page.getTextContent();
      const items = [];
      for (const it of tc.items) {
        if (!String(it.str || '').trim()) continue;
        const tr = it.transform || [1, 0, 0, 1, 0, 0];
        items.push({ str: it.str, size: Math.hypot(tr[2], tr[3]) || it.height || 10 });
      }
      pages.push({ page: i, items });
    }
    const heads = headingsFromPages(pages);
    if (!heads.length) return toast('没识别到明显的大字号标题', 'err');
    const ok = await confirmDialog('生成目录书签？', `识别到 ${heads.length} 个标题，会替换当前的自定义书签`);
    if (!ok) return;
    S.bookmarks = heads.map((h) => ({ title: h.title, page: h.page, depth: Math.max(0, Math.min(4, (h.level || 1) - 1)) }));
    renderOutline();
    markDirty();
    toast(`已生成 ${heads.length} 条目录`, 'ok');
  } catch (e) { fail(e, '生成目录失败'); }
});

$('#btn-extractimg').addEventListener('click', async () => {
  if (!needDoc()) return;
  const label = $('#btn-extractimg span');
  const oldText = label.textContent;
  let pdf;
  label.textContent = '提取中…';
  $('#btn-extractimg').disabled = true;
  try {
    pdf = await V.openDocument(rawBytes() || (await bakePdf({ annot: false, watermark: false, pageno: false })));
    const JSZip = await loadZip();
    const zip = new JSZip();
    const mime = ($('#img-fmt') && $('#img-fmt').value) || 'image/png';
    const ext = mime === 'image/jpeg' ? 'jpg' : mime === 'image/webp' ? 'webp' : 'png';
    let n = 0;
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const imgs = await V.extractImages(page);
      for (let k = 0; k < imgs.length; k++) {
        const blob = await new Promise((r) =>
          imgs[k].canvas.toBlob(r, mime, mime === 'image/png' ? undefined : 0.9)
        );
        if (!blob) continue;
        const cv = imgs[k].canvas;
        zip.file(`p${String(i).padStart(3, '0')}-${k + 1}-${cv.width}x${cv.height}.${ext}`, blob);
        n++;
      }
    }
    if (!n) {
      toast('这份 PDF 里没有内嵌位图（纯文字或矢量图）', 'err');
      return;
    }
    const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
    download(blob, `${baseName(currentName(), '')}-图片.zip`);
    toast(`已抽出 ${n} 张图片`, 'ok');
  } catch (e) { fail(e, '提取图片失败'); } finally {
    if (pdf) await V.disposeDocument(pdf);
    label.textContent = oldText;
    $('#btn-extractimg').disabled = false;
  }
});

function renderImgWmState() {
  const el = $('#imgwm-state');
  if (!el) return;
  if (!S.imgWm) { el.textContent = ''; return; }
  const pct = +($('#iwm-scale')?.value ?? 28) || 28;
  const tile = $('#iwm-repeat')?.checked ? '平铺' : '居中';
  el.textContent = `水印：${S.imgWm.name}（${pct}% · ${tile}）`;
  updateExportSum();
}

$('#btn-imgwm').addEventListener('click', () => {
  if (!needDoc()) return;
  pickFiles('image/*', false, async (fs) => {
    const f = fs[0];
    try {
      let bytes = new Uint8Array(await f.arrayBuffer());
      let mime = f.type === 'image/jpeg' ? 'image/jpeg' : 'image/png';
      if (f.type !== 'image/jpeg' && f.type !== 'image/png') {
        // webp / gif 之类先转成 PNG，pdf-lib 只认 PNG/JPEG
        const bmp = await createImageBitmap(new Blob([bytes], { type: f.type }));
        const cv = document.createElement('canvas');
        cv.width = bmp.width;
        cv.height = bmp.height;
        cv.getContext('2d').drawImage(bmp, 0, 0);
        const blob = await new Promise((r) => cv.toBlob(r, 'image/png'));
        bytes = new Uint8Array(await blob.arrayBuffer());
        mime = 'image/png';
      }
      S.imgWm = { bytes, mime, name: f.name };
      renderImgWmState();
      markDirty();
      toast('已设置图片水印，导出时平铺到每页', 'ok');
    } catch (e) { fail(e, '读取图片失败'); }
  });
});

$('#btn-imgwm-clear').addEventListener('click', () => {
  S.imgWm = null;
  renderImgWmState();
  markDirty();
  toast('已去掉图片水印', 'ok');
});

/* ================= 导出 ================= */
/** 把当前编辑态烘焙成 PDF 字节（不下载） */
/* 装订边毫米数 → pt；没勾装订边就是 0（页码靠边时用它决定要不要翻到外侧） */
function gutterGapPt() {
  if (!$('#opt-gutter')?.checked) return 0;
  const mm = Math.max(0, +(document.querySelector('#gutter-mm')?.value || 0) || 0);
  return mm > 0 ? mm * 2.8346456693 : 0;
}
const GUTTER_SIDE_NOW = () => document.querySelector('#gutter-side')?.value || 'left';

async function bakePdf({ subset = null, preparedMap = null, annot = true, watermark = true, pageno = true, onProgress = null, preserveEditable = false } = {}) {
  if (busy || pendingPage) throw new Error('页面仍在加载，请稍后再导出。');
  saveCurrent();
  const list = subset || S.pages;
  const destinations = preparedMap || pageMapping(S.pages,list);
  const dpi = +$('#opt-dpi').value || 3;
  const withAnnot = annot ? (preserveEditable || $('#opt-annots').checked) : false;
  const pages = [];
  for (const [li, spec] of list.entries()) {
    const doc = await getPdf(spec.docId);
    const page = await doc.getPage(spec.index + 1);
    const rot = normRot(page.rotate + spec.extraRot);
    const base = page.getViewport({ scale: 1, rotation: rot });
    const model = withAnnot
      ? subset && !preparedMap ? remapLinks(spec.model || [],destinations) : spec.model || []
      : [];
    const hasInk = model.some((m) => m.type === 'pen' || m.type === 'highlight' || m.type === 'line' || m.type === 'arrow');
    pages.push({
      docId: spec.docId,
      index: spec.index,
      extraRot: spec.extraRot,
      map: makeMap(base),
      viewW: base.width,
      viewH: base.height,
      model,
      label: pageLabelTxt[subset ? S.pages.indexOf(spec) : li] || '',
      inkPng: hasInk ? anno.exportInk(model, base.width, base.height, dpi) : null
    });
  }

  const sources = new Map();
  // Only materialize the inputs used by the chosen pages (including split exports).
  const flatten = !preserveEditable && $('#opt-flatten').checked;
  for (const id of new Set(list.map(p => p.docId))) {
    const {bytes} = S.docs.get(id);
    const form = S.forms.get(id);
    sources.set(id, form && (flatten || Object.keys(form.values).length)
      ? await applyForm(bytes, form.values, flatten) : bytes);
  }

  const wmText = $('#wm-text').value.trim();
  const opts = {
    watermark: watermark && $('#opt-wm').checked && wmText
      ? {
        text: wmText, size: +$('#wm-size').value || 48, color: '#9ca3af',
        opacity: (+$('#wm-alpha').value || 12) / 100,
        angle: +($('#wm-angle')?.value ?? 45),
        tile: !!$('#wm-tile')?.checked,
        pos: $('#wm-pos')?.value || 'center',
        text2: ($('#wm-text2')?.value || '').trim(),
        range2: parseRange($('#wm-range2')?.value || '', list.length)
      }
      : null,
    pageNumber: pageno && $('#opt-pn').checked
      ? {
        enabled: true,
        size: Math.max(4, Math.min(36, +$('#pn-size')?.value || 10)),
        color: $('#pn-color')?.value || '#6b7280',
        format: ($('#pn-format')?.value || '').trim() || '{n} / {total}',
        style: $('#pn-style')?.value || 'arabic',
        start: Math.max(0, +($('#pn-start')?.value ?? 1) || 0),
        pos: $('#pn-pos')?.value || 'bottom-center',
        parity: $('#pn-parity')?.value || 'all',
        from: Math.max(0, (+($('#pn-from')?.value ?? 1) || 1) - 1),
        halo: !!$('#pn-halo')?.checked,
        haloColor: $('#pn-halo-color')?.value || '#ffffff',
        haloOpacity: pnHaloOp(),
        haloR: pnHaloR(),
        haloBorder: !!$('#pn-halo-bd')?.checked,
        haloBdColor: $('#pn-halo-bd-color')?.value || '#c9ced6',
        haloBdW: Math.max(0.1, Math.min(3, +$('#pn-halo-bd-w')?.value || 0.6)),
        outline: !!$('#pn-outline')?.checked,
        outlineColor: $('#pn-outline-color')?.value || '#ffffff',
        outlineW: Math.max(0.1, Math.min(2, +$('#pn-outline-w')?.value || 0.5)),
        noPages: pnNoPagesArr(),
        // 成对排版的生效范围：留空或全选=不生效
        pairRange: (() => {
          const picked = parseRange(($('#pn-pair-range')?.value || '').trim(), list.length);
          return picked.length && picked.length < list.length ? picked : null;
        })(),
        skip: !!$('#pn-skip')?.checked,
        noFirst: !!$('#pn-no-first')?.checked,
        noLast: !!$('#pn-no-last')?.checked,
        avoidGutter: !!$('#pn-avoid-gutter')?.checked,
        gutterGap: gutterGapPt(),
        gutterSide: GUTTER_SIDE_NOW()
      }
      : null,
    bates: pageno && $('#opt-bates')?.checked
      ? {
        enabled: true,
        prefix: $('#bates-prefix').value || '',
        start: +$('#bates-start').value || 1,
        pad: Math.max(2, Math.min(9, +($('#bates-pad')?.value || 6) || 6)),
        size: Math.max(4, Math.min(36, +$('#bates-size')?.value || 9)),
        pos: ($('#bates-pos')?.value || 'bottom-right'),
        color: $('#bates-color')?.value || '#111827',
        outline: !!$('#bates-outline')?.checked,
        outlineColor: $('#bates-outline-color')?.value || '#ffffff',
        outlineW: Math.max(0.1, Math.min(2, +$('#pn-outline-w')?.value || 0.5)),
        avoidGutter: !!$('#pn-avoid-gutter')?.checked,
        gutterGap: gutterGapPt(),
        gutterSide: GUTTER_SIDE_NOW(),
        resetInRange: !!$('#bates-range-reset')?.checked
      }
      : null,
    // 贝茨自己的页码范围：留空=全部页，与文字水印的 range 互不影响
    batesRange: (() => {
      const picked = parseRange($('#bates-range')?.value || '', list.length);
      return picked.length === list.length ? null : picked;
    })(),
    cropMarks: !preparedMap && (watermark || pageno) && $('#opt-cropmark')?.checked ? { offsetMm: 3, lenMm: 5 } : null,
    imageWatermark: watermark && S.imgWm
      ? {
        bytes: S.imgWm.bytes,
        mime: S.imgWm.mime,
        opacity: (+($('#iwm-alpha')?.value ?? 10) || 10) / 100,
        angle: +($('#iwm-angle')?.value ?? -30),
        scale: Math.max(0.05, (+($('#iwm-scale')?.value ?? 28) || 28) / 100),
        repeat: !!$('#iwm-repeat')?.checked,
        range: (() => {
          const picked = parseRange($('#iwm-range')?.value || '', list.length);
          return picked.length === list.length ? null : picked;
        })()
      }
      : null,
    range: (() => {
      const picked = parseRange($('#wm-range')?.value || '', list.length);
      return picked.length === list.length ? null : picked;
    })(),
    meta: docMetaOut(),
    bookmarks: remapBookmarks(S.bookmarks,destinations)
  };
  let built = await buildPdf({ sources, pages, opts: { ...opts, onProgress } });
  if (!subset) built = await T.copyAttachments(built, [...sources.values()]);
  if (!subset && pageLabels.length) {
    try { built = await T.setPageLabels(built, pageLabels); } catch { /* incompatible source labels */ }
  }
  return built;
}

/* 状态栏细进度条：给导出、扫描这类逐页任务共用 */
function showBar(n, total) {
  const bar = $('#export-bar');
  const barI = bar ? bar.querySelector('i') : null;
  if (!bar || !barI) return;
  bar.hidden = false;
  barI.style.width = `${Math.round((n / total) * 100)}%`;
}

function hideBar() {
  const bar = $('#export-bar');
  const barI = bar ? bar.querySelector('i') : null;
  if (bar) setTimeout(() => { bar.hidden = true; if (barI) barI.style.width = '0%'; }, 700);
}

const GUTTER_NAMES = { left: '左侧', right: '右侧', top: '上方', bottom: '下方', alternate: '左右交替' };
/* 水印不平铺时的落点，摘要与预览共用一份名字 */
const WM_POS_NAMES = { center: '居中', corners: '四角', diag: '对角' };

/** 按导出面板的装订边设置处理字节；没勾/毫米为 0 时原样返回 */
async function gutterBytes(bytes) {
  if (!$('#opt-gutter')?.checked) return { bytes, note: '' };
  const mm = +(document.querySelector('#gutter-mm')?.value || 0);
  if (!(mm > 0)) return { bytes, note: '' };
  const side = document.querySelector('#gutter-side')?.value || 'left';
  const total = S.pages.length;
  const parity = document.querySelector('#gutter-parity')?.value || 'all';
  let picked = parseRange(document.querySelector('#gutter-range')?.value || '', total);
  if (parity !== 'all') picked = picked.filter((i) => (parity === 'odd' ? i % 2 === 0 : i % 2 === 1));
  const only = picked.length && picked.length < total ? picked : null;
  const g = await T.addGutter(bytes, { side, mm, only });
  if (!g.pages) return { bytes, note: '' };
  const rangeTxt = (document.querySelector('#gutter-range')?.value || '').trim();
  const parTxt = parity === 'odd' ? '奇数页' : parity === 'even' ? '偶数页' : '';
  const scopeTxt = [rangeTxt ? `第${rangeTxt}页` : '', parTxt].filter(Boolean).join(' ');
  const scope = only && scopeTxt ? ` ${scopeTxt}` : '';
  return { bytes: g.bytes, note: `（装订边 ${mm}mm ${GUTTER_NAMES[side] || side}${scope}）` };
}

/* 导出文件名模板：{name} 原文件名 / {date} 日期 / {time} 时间 / {pages} 页数 / {label} 当前页标签 / {range} 导出范围 */
function exportFileName(extra = '', nPages = 0) {
  const stem = baseName(currentName(), '');
  const tpl = ($('#export-name-tpl')?.value || localStorage.getItem('pdfs_export_name') || '').trim();
  if (!tpl) return `${stem}${extra}.pdf`;
  const d = new Date();
  const p2 = (v) => String(v).padStart(2, '0');
  const curLabel = (pageLabelTxt && pageLabelTxt[S.cur]) || String(S.cur + 1);
  const rngTxt = ($('#wm-range')?.value || '').trim().replace(/[\\/:*?"<>|]+/g, '_') || '全部页';
  const filled = tpl
    .replace(/\{name\}/g, stem)
    .replace(/\{date\}/g, `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}`)
    .replace(/\{time\}/g, `${p2(d.getHours())}${p2(d.getMinutes())}`)
    .replace(/\{pages\}/g, String(nPages || S.pages.length))
    .replace(/\{label\}/g, curLabel)
    .replace(/\{range\}/g, rngTxt);
  const clean = filled.replace(/[\\/:*?"<>|]/g, '_').trim();
  if (!clean) return `${stem}${extra}.pdf`;
  return /\.[a-z0-9]{2,4}$/i.test(clean) ? clean : `${clean}.pdf`;
}
async function doExport(subset) {
  if ($('#btn-export').disabled && S.pages.length) return;
  if (!S.pages.length) return toast('先新建或打开一个文档');
  const list = subset || S.pages;
  const label = $('#btn-export span');
  const old = label.textContent;
  const bar = $('#export-bar');
  const barI = bar ? bar.querySelector('i') : null;
  $('#btn-export').disabled = true;
  const revision = documentRevision;
  try {
    label.textContent = '导出中…';
    await waitForPageRender(revision);
    saveCurrent();
    const openN = S.pages.reduce((acc, p) => acc + (p.model || []).filter((m) => m.type !== 'field' && m.type !== 'link' && !m.resolved).length, 0);
    if ($('#opt-precheck')?.checked) {
      const issues = [];
      if (openN) issues.push(`• 还有 ${openN} 条批注没标「已解决」`);
      const rngNow = parseRange($('#wm-range')?.value || '', S.pages.length);
      const lowNow = lowWarnPages(rngNow, S.pages).length;
      if (lowNow) issues.push(`• ${lowNow} 页分辨率不足 150 dpi（打印会糊）`);
      let mixNow = null;
      try { mixNow = await rangeSizeMix(rngNow, S.pages); } catch { mixNow = null; }
      if (mixNow && mixNow.diff) issues.push(`• ${mixNow.diff} 页纸张与首页（${mmOfKey(mixNow.first) || mixNow.first}）不同（混排会错位）`);
      let worseNow = 0;
      for (const [wi, wk] of diffMarks.entries()) {
        if (wk !== 'worse') continue;
        if (rngNow.length && !rngNow.includes(wi)) continue;
        worseNow += 1;
      }
      if (worseNow) issues.push(`• ${worseNow} 页比上次体检变差（缩略图上有红色「差」角标）`);
      const missReq = [];
      for (const id of new Set(list.map(p => p.docId))) {
        const form = S.forms.get(id);
        if (form) missReq.push(...form.fields.filter(f =>
          f.required && !f.readOnly && !fieldFilled(f, form.values)));
      }
      if (missReq.length) {
        issues.push(`• 还有 ${missReq.length} 个必填字段没填：${missReq.slice(0, 4).map((f) => f.name).join('、')}${missReq.length > 4 ? ' 等' : ''}`);
      }
      if (issues.length) {
        const go = await confirmDialog('导出前体检', `${issues.join(chr10())}${chr10()}${chr10()}仍然导出吗？`);
        if (!go) return;
      }
    }
    await waitForPageRender(revision);
    const bytes = await bakePdf({
      subset,
      onProgress: (n, total) => {
        label.textContent = `导出中 ${n}/${total}`;
        showBar(n, total);
      }
    });
    let out = bytes;
    let note = '';
    if ($('#opt-shrink')?.checked) {
      label.textContent = '瘦身中…';
      const r = await T.shrinkImages(bytes, { dpi: +(document.querySelector('#shrink-dpi')?.value || 150) });
      if (r.touched && r.bytes.length < bytes.length) {
        out = r.bytes;
        note = `（图片瘦身 ${(bytes.length / 1024).toFixed(0)}KB → ${(out.length / 1024).toFixed(0)}KB，重压 ${r.touched} 张）`;
      }
    }
    if ($('#opt-gutter')?.checked) {
      label.textContent = '加装订边…';
      const gut = await gutterBytes(out);
      out = gut.bytes;
      note += gut.note;
    }
    if ($('#opt-summary')?.checked) {
      const rows = collectAnnotRows();
      if (rows.length) {
        label.textContent = '附批注清单…';
        out = await T.appendSummaryPage(out, rows);
        note += `（附批注清单 ${rows.length} 条）`;
      }
    }
    // 瘦身/装订边/清单页都会重建文档，页标签最后统一补一次
    if (!subset && pageLabels.length) {
      try { out = await T.setPageLabels(out, pageLabels); } catch { /* 页数对不上就放弃，不拦导出 */ }
    }
    const suffix = subset ? `-p${list.length}` : '';
    download(out, exportFileName(suffix, list.length));
    const sz = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.round(b / 1024)} KB`);
    const actual = out.length || out.byteLength || 0;
    const cmp = actual ? (exportEstBytes ? ` · 实际 ${sz(actual)}（预计 ≈ ${sz(exportEstBytes)}）` : ` · ${sz(actual)}`) : '';
    toast(`已导出 ${list.length} 页${note}${cmp}`, 'ok');
    {
      const rngDone = parseRange($('#wm-range')?.value || '', S.pages.length);
      const exportedN = list.length;
      const markedN = subset ? exportedN : (rngDone.length || exportedN);
      const lowDone = lowWarnPages(rngDone, S.pages).length;
      let mixDone = 0;
      try { mixDone = (await rangeSizeMix(rngDone, S.pages)).diff; } catch { mixDone = 0; }
      const skippedN = subset ? 0 : Math.max(0, S.pages.length - exportedN);
      const markedPages = subset ? list.map((pg) => S.pages.indexOf(pg)).filter((k) => k >= 0) : (rngDone.length ? rngDone : null);
      showExportDone({ pages: exportedN, marked: markedN, markedPages, actual, est: exportEstBytes, skipped: skippedN, low: lowDone, mix: mixDone, annots: openN });
    }
  } catch (e) { fail(e, '导出失败'); } finally {
    $('#btn-export').disabled = false;
    if (bar) setTimeout(() => { bar.hidden = true; if (barI) barI.style.width = '0%'; }, 700);
    label.textContent = old;
  }
}

$('#btn-export').addEventListener('click', () => doExport());

/* 文件名模板：输入即记忆，并刷新导出摘要 */
(function initExportName() {
  const el = $('#export-name-tpl');
  if (!el) return;
  el.value = localStorage.getItem('pdfs_export_name') || '';
  el.addEventListener('input', () => {
    localStorage.setItem('pdfs_export_name', el.value.trim());
    updateExportSum();
  });
  el.addEventListener('change', () => updateExportSum());
})();

/* 文件名实时预览：改了模板或范围，立刻看到最终会叫什么 */
function paintNamePreview() {
  const el = $('#export-name-prev');
  if (!el) return;
  const tpl = ($('#export-name-tpl')?.value || '').trim();
  if (!tpl) { el.hidden = true; return; }
  el.hidden = false;
  el.textContent = `最终文件名：${exportFileName('', S.pages.length || 0)}`;
}
(function initNamePreview() {
  const el = $('#export-name-tpl');
  if (!el) return;
  el.addEventListener('input', paintNamePreview);
  el.addEventListener('change', paintNamePreview);
})();

function initExportRange() {
  const el = $('#wm-range');
  if (!el) return;
  let saved = '';
  try { saved = localStorage.getItem('pdfs_export_range') || ''; } catch {}
  if (saved && !el.value) el.value = saved;
  el.addEventListener('change', () => {
    try { localStorage.setItem('pdfs_export_range', el.value); } catch {}
    updateExportSum();
  });
}
initExportRange();

function currentName() {
  if (S.title) return S.title;
  const spec = S.pages[S.cur];
  const d = spec && S.docs.get(spec.docId);
  return d ? d.name : 'document.pdf';
}

/* ---------- 自定义字体 ---------- */
$('#font-input').addEventListener('change', async (e) => {
  const f = e.target.files && e.target.files[0];
  if (!f) return;
  try {
    setFontBuffer(await f.arrayBuffer(), f.name);
    $('#font-state').textContent = `中文字体：${f.name}（已加载）`;
    toast('字体已加载', 'ok');
  } catch (err) {
    toast('字体加载失败：' + err.message, 'err');
  }
  e.target.value = '';
});

$('#btn-copyimg').addEventListener('click', () => copyPageImage());
$('#btn-png').addEventListener('click', async () => {
  if (!S.pages.length) return toast('先新建或打开一个文档');
  saveCurrent();
  try {
    const pdfCv = $('#pdf-canvas');
    const c = document.createElement('canvas');
    c.width = pdfCv.width;
    c.height = pdfCv.height;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(pdfCv, 0, 0);
    const low = anno.canvas && anno.canvas.lowerCanvasEl;
    if (low) ctx.drawImage(low, 0, 0, c.width, c.height);
    ctx.drawImage($('#anno-canvas'), 0, 0, c.width, c.height);
    const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
    download(blob, baseName(currentName(), `-p${S.cur + 1}.png`));
    toast('已导出 PNG', 'ok');
  } catch (e) { fail(e, '导出 PNG 失败'); }
});

/* ================= 搜索 ================= */
async function ensureSearchIndex() {
  if (S.searchIndex) return S.searchIndex;
  const revision = searchRevision;
  const idx = [];
  for (let i = 0; i < S.pages.length; i++) {
    if (revision !== searchRevision) return [];
    const spec = S.pages[i];
    try {
      const doc = await getPdf(spec.docId);
      const page = await doc.getPage(spec.index + 1);
      const c = await page.getTextContent();
      const its = c.items.filter((x) => x.str && x.str.trim());
      const segs = its.map((x) => x.str);
      /* 段与段之间怎么接：换行插 \n；同一行里留了明显空隙（> 1/4 字高）就补一个空格，
         否则「Signed by」和「Zhang San」会粘成「Signed byZhang San」，人按原样搜就搜不到 */
      const pos = its.map((x) => {
        const t = x.transform || [1, 0, 0, 1, 0, 0];
        return { x: t[4], y: t[5], w: x.width || 0, h: Math.abs(t[3]) || x.height || 10 };
      });
      let text = '';
      const starts = [];
      for (let k = 0; k < segs.length; k++) {
        if (k > 0) {
          const pv = pos[k - 1];
          const cu = pos[k];
          if (Math.abs(cu.y - pv.y) > 2) text += String.fromCharCode(10);
          else if (cu.x - (pv.x + pv.w) > Math.max(1, pv.h * 0.25)) text += ' ';
        }
        starts.push(text.length);
        text += segs[k];
      }
      idx.push({ i, text, segs, starts });
    } catch {
      idx.push({ i, text: '', segs: [], starts: [] });
    }
  }
  if (revision !== searchRevision) return [];
  S.searchIndex = idx;
  return idx;
}

const escHtml = (t) => String(t).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

/* 搜索匹配口径：和「全高亮」共用 #hi-mode（包含即可 / 区分大小写 / 整词 / 整词+大小写） */
/* 用双引号（中英文都行）包起来就是短语精确匹配：不拆词、不受“整词”影响，中间的空格宽容忍多个 */
function parseSearchQuery(q) {
  const t = String(q || '').trim();
  const m = /^"([\s\S]+)"$/.exec(t) || /^“([\s\S]+)”$/.exec(t);
  if (m) return { text: m[1], phrase: true, re: false };
  /* 斜杠包起来就当正则看：/\d{3}-\d{4}/ */
  /* 斜杠包起来当正则：/\d{3}-\d{4}/，结尾可以带 i m s u 旗标 */
  if (t.length > 2 && t.charAt(0) === '/') {
    const close = t.lastIndexOf('/');
    if (close > 1) {
      const body = t.slice(1, close);
      const fl = t.slice(close + 1);
      if (/^[gimsu]*$/.test(fl)) return { text: body, phrase: false, re: true, flags: fl };
      return { text: t, phrase: false, re: false, badFlag: fl };
    }
  }
  return { text: t, phrase: false, re: false };
}
function searchRe(q, global) {
  const mode = document.querySelector('#hi-mode')?.value || 'any';
  const pq = parseSearchQuery(q);
  /* 写了 /…/ 就完全按正则语义来（区分大小写，除非自己带 i）；
     普通文字/短语才跟「匹配方式」走。非全局调用必须去掉 g，否则 lastIndex 会漏判 */
  const ownRaw = pq.re ? (pq.flags || '') : (mode.includes('case') ? '' : 'i');
  const own = global ? ownRaw : ownRaw.replace(/g/g, '');
  const flags = (global && !own.includes('g') ? 'g' : '') + own;
  if (pq.re) {
    /* 正则写错了就退回普通文字搜，不让整个搜索挂掉 */
    try { return new RegExp(pq.text, flags); } catch { /* fallthrough */ }
  }
  const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const body = pq.phrase ? esc(pq.text).replace(/\s+/g, '\\s+') : esc(pq.text);
  const core = (!pq.phrase && mode.includes('word')) ? `(?<![\\w])${body}(?![\\w])` : body;
  return new RegExp(core, flags);
}

/* 正则写错时给出具体错在哪，别让人对着「没找到」猜 */
function reError(q) {
  const pq = parseSearchQuery(q);
  if (pq.badFlag) return `结尾的旗标「${pq.badFlag}」不认识，只能是 i m s u g`;
  if (!pq.re) return '';
  try { new RegExp(pq.text, pq.flags || ''); return ''; } catch (e) { return e && e.message ? e.message : '不是合法正则'; }
}

/* 全局字符位置落在第几段（starts 是每段在整页文本里的起点） */
function segOfAt(p, pos) {
  const st = p.starts || [];
  if (!st.length) return -1;
  if (pos <= 0) return 0;
  let lo = 0;
  let hi = st.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (st[mid] <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/* 全文档搜索：每一处命中的页码 + 上下文，点条目直接跳过去 */
function collectOccurrences(idx, q) {
  const out = [];
  const re = searchRe(q, true);
  for (const p of idx) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(p.text)) && out.length < 200) {
      const at = m.index;
      /* 找出这一处落在页内哪几个文字块：跳过去滚到首块，高亮时整段都点亮 */
      const seg = segOfAt(p, at);
      const segEnd = segOfAt(p, at + Math.max(0, m[0].length - 1));
      const gs = m.length > 1 ? m.slice(1).map((x) => (x == null ? '' : String(x))) : null;
      out.push({ page: p.i, seg, segEnd, at, len: m[0].length, hit: m[0], groups: gs, snippet: p.text.slice(Math.max(0, at - 16), at + m[0].length + 16) });
      if (!m[0].length) re.lastIndex++;
    }
  }
  return out;
}

let srOpenPages = new Set();
/* 搜索框空着且面板打开时，列最近搜过的词，点一下直接再搜 */
function renderRecentSearches() {
  const box = $('#search-results');
  if (!box) return;
  if (!searchHist.length) { box.hidden = true; box.innerHTML = ''; return; }
  box.innerHTML = '<div class="sr-head">最近搜过的词（点一下重搜）</div>';
  for (const w of searchHist.slice(0, 8)) {
    const b = document.createElement('button');
    b.className = 'sr-item';
    b.innerHTML = `<i>↺</i>${escHtml(w)}`;
    b.onclick = () => {
      const inp = $('#search-input');
      inp.value = w;
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      inp.focus();
    };
    box.appendChild(b);
  }
  box.hidden = false;
}
function renderSearchList(q) {
  const box = $('#search-results');
  box.innerHTML = '';
  if (!S.searchOcc.length) {
    const rerr = reError(q);
    box.innerHTML = rerr
      ? '<div class="sr-empty">搜索条件有问题：' + escHtml(rerr) + ' <br />按「' + escHtml(parseSearchQuery(q).text) + '」也没找到</div>'
      : '<div class="sr-empty">没有找到「' + escHtml(q) + '」</div>';
    box.hidden = false;
    return;
  }
  const head = document.createElement('div');
  head.className = 'sr-head';
  const pq0 = parseSearchQuery(q);
  const gN = (() => { try { return new RegExp(`${pq0.text}|`).exec('').length - 1; } catch { return 0; } })();
  const modeTxt = pq0.re ? ` · 正则匹配${pq0.flags ? ' /' + pq0.flags : ''}${gN ? `（${gN} 个捕获组）` : ''}`
    : pq0.phrase ? ' · 短语精确匹配'
    : ({ any: '', case: ' · 区分大小写', word: ' · 整词', wordcase: ' · 整词+大小写' }[document.querySelector('#hi-mode')?.value || 'any'] || '');
  head.textContent = `共 ${S.searchOcc.length} 处 · 分布在 ${S.searchHits.length} 页${modeTxt}${searchScopeTxt()}${S.searchOcc.length >= 200 ? '（只列前 200 处）' : ''}`;
  box.appendChild(head);
  /* 按页分组：默认只展开当前页那组，其它页收起成一行页头 */
  const groups = new Map();
  S.searchOcc.forEach((o, k) => {
    if (!groups.has(o.page)) groups.set(o.page, []);
    groups.get(o.page).push({ o, k });
  });
  for (const [pg, list] of groups) {
    const open = srOpenPages.has(pg);
    const gh = document.createElement('button');
    gh.className = 'sr-ghead' + (open ? '' : ' closed');
    gh.innerHTML = `<b>第 ${pg + 1} 页</b><span>${list.length} 处</span><em>${open ? '收起' : '展开'}</em>`;
    gh.onclick = () => {
      if (srOpenPages.has(pg)) srOpenPages.delete(pg);
      else srOpenPages.add(pg);
      renderSearchList(q);
    };
    box.appendChild(gh);
    if (!open) continue;
    for (const { o, k } of list) {
      const btn = document.createElement('button');
      btn.className = 'sr-item';
      btn.dataset.k = String(k);
      if (S.searchAt === k) btn.classList.add('cur');
      const hl = escHtml(o.hit || q);
      const cross = o.segEnd != null && o.segEnd > o.seg;
      const gTxt = (o.groups && o.groups.some((g) => g))
        ? o.groups.map((g, gi) => (g ? `<em class="sr-g">$${gi + 1}=${escHtml(g)}</em>` : '')).join('')
        : '';
      const cTxt = cross ? `<em class="sr-g sr-x" title="这处命中横跨 ${o.segEnd - o.seg + 1} 个文字块">跨 ${o.segEnd - o.seg + 1} 块</em>` : '';
      btn.innerHTML = `<i>${k + 1}. 第 ${o.page + 1} 页</i>${hl ? escHtml(o.snippet).split(hl).join('<b>' + hl + '</b>') : escHtml(o.snippet)}${cTxt}${gTxt}`;
      btn.onclick = async () => {
        box.hidden = true;
        const kk = S.searchOcc.indexOf(o);
        if (kk >= 0) S.searchAt = kk;
        $('#search-info').textContent = kk >= 0 ? `${kk + 1}/${S.searchOcc.length} 处` : `${S.searchHits.length} 页`;
        if (o.page !== S.cur) await showPage(o.page);
        highlightSpans(q);
        scrollToHit(o);
      };
      box.appendChild(btn);
    }
  }
  const foot = document.createElement('div');
  foot.className = 'sr-foot';
  const cbtn = document.createElement('button');
  cbtn.className = 'mini';
  cbtn.id = 'sr-copy';
  cbtn.textContent = `复制全部 ${S.searchOcc.length} 处命中`;
  cbtn.title = '按「第 N 页：上下文」逐行复制到剪贴板';
  cbtn.onclick = async () => {
    const lines = [`共 ${S.searchOcc.length} 处 · 分布在 ${S.searchHits.length} 页（关键词「${q}」）`];
    S.searchOcc.forEach((o, k) => {
      const gs = o.groups && o.groups.some((g) => g)
        ? '  〔' + o.groups.map((g, gi) => `$${gi + 1}=${g === '' ? '（空）' : g}`).join(' ') + '〕'
        : '';
      lines.push(`  ${k + 1}. 第 ${o.page + 1} 页：${o.snippet.replace(/\s+/g, ' ').trim()}${gs}`);
    });
    const txt = lines.join(String.fromCharCode(10));
    try { await navigator.clipboard.writeText(txt); toast(`已复制 ${S.searchOcc.length} 处命中`, 'ok'); }
    catch {
      const ta = document.createElement('textarea');
      ta.value = txt;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      toast(`已复制 ${S.searchOcc.length} 处命中`, 'ok');
    }
  };
  foot.appendChild(cbtn);
  /* 把命中页一键勾进缩略图选中，接着就能右键批量处理 */
  const sbtn = document.createElement('button');
  sbtn.className = 'mini';
  sbtn.id = 'sr-select';
  sbtn.textContent = `选中这 ${S.searchHits.length} 页`;
  sbtn.title = '把有命中的页追加进缩略图选中（原有选中保留），可直接右键批量处理';
  sbtn.onclick = () => {
    const before = (S.thumbSel && S.thumbSel.size) || 0;
    const set = new Set(S.thumbSel || []);
    let added = 0;
    for (const i of S.searchHits) { if (!set.has(i)) { set.add(i); added++; } }
    S.thumbSel = set;
    paintThumbSel();
    toast(before ? `已选中 ${set.size} 页（新增 ${added} 页）` : `已选中 ${set.size} 个命中页，可右键批量处理`, 'ok');
  };
  foot.appendChild(sbtn);
  box.appendChild(foot);
  box.hidden = false;
}

let searchScope = (() => { try { return localStorage.getItem('pdfs_search_scope') || 'all'; } catch { return 'all'; } })();
function searchScopeIdx(idx) {
  if (searchScope === 'page') return idx.filter((p) => p.i === S.cur);
  if (searchScope === 'sel') {
    const set = (S.thumbSel && S.thumbSel.size) ? S.thumbSel : new Set([S.cur]);
    return idx.filter((p) => set.has(p.i));
  }
  return idx;
}
function highlightScopeIdx() {
  const all = S.pages.map((_, i) => i);
  if (searchScope === 'page') return [S.cur];
  if (searchScope === 'sel') {
    const set = (S.thumbSel && S.thumbSel.size) ? S.thumbSel : new Set([S.cur]);
    return [...set].sort((a, b) => a - b);
  }
  return all;
}
function searchScopeTxt() {
  if (searchScope === 'page') return ` \u00b7 \u4ec5\u7b2c ${S.cur + 1} \u9875`;
  if (searchScope === 'sel') {
    const n = (S.thumbSel && S.thumbSel.size) || 1;
    return ` \u00b7 \u9009\u4e2d ${n} \u9875`;
  }
  return '';
}
async function runSearch(step) {
  const q = $('#search-input').value.trim();
  if (!q) {
    $('#search-info').textContent = '';
    highlightSpans('');
    S.searchOcc = [];
    $('#search-results').hidden = true;
    $('#search-results').innerHTML = '';
    return;
  }
  const selKey = searchScope === 'sel' ? [...((S.thumbSel && S.thumbSel.size) ? S.thumbSel : [S.cur])].sort((a, b) => a - b).join(',') : '';
  const qk = `${q}|${searchScope}|${searchScope === 'page' ? S.cur : ''}|${selKey}`;
  if (!S.searchHits.length || S._searchKey !== qk) {
    const revision = searchRevision;
    const idx = searchScopeIdx(await ensureSearchIndex());
    if (revision !== searchRevision || $('#search-input').value.trim() !== q) return;
    S._searchKey = qk;
    S._searchQ = q;
    const one = searchRe(q, false);
    S.searchHits = idx.filter((p) => one.test(p.text)).map((p) => p.i);
    S.searchOcc = collectOccurrences(idx, q);
    srOpenPages = new Set();
    if (S.searchOcc.length) {
      const first = S.searchOcc.find((o) => o.page === S.cur) || S.searchOcc[0];
      srOpenPages.add(first.page);
    }
    S.searchAt = -1;
    searchHitsByPage = new Map();
    for (const o of S.searchOcc) searchHitsByPage.set(o.page, (searchHitsByPage.get(o.page) || 0) + 1);
    refreshBadges();
    renderSearchList(q);
  }
  if (!S.searchHits.length) {
    $('#search-info').textContent = '无结果';
    highlightSpans('');
    if (searchHitsByPage.size) { searchHitsByPage = new Map(); refreshBadges(); }
    return;
  }
  /* 以「处」为单位跳（同一页多处也能逐处走） */
  const occ = S.searchOcc.length;
  S.searchAt = occ
    ? (S.searchAt + (step || 1) + occ) % occ
    : (S.searchAt + (step || 1) + S.searchHits.length) % S.searchHits.length;
  const target = occ ? S.searchOcc[S.searchAt].page : S.searchHits[S.searchAt];
  $('#search-info').textContent = occ
    ? `${S.searchAt + 1}/${occ} 处 · 第 ${S.searchOcc[S.searchAt].page + 1} 页`
    : `${S.searchAt + 1}/${S.searchHits.length} 页`;
  if (target !== S.cur) await showPage(target);
  highlightSpans(q);
  scrollToHit(occ ? S.searchOcc[S.searchAt] : null);
  if (occ && !$('#search-results').hidden && !srOpenPages.has(S.searchOcc[S.searchAt].page)) {
    srOpenPages.add(S.searchOcc[S.searchAt].page);
    renderSearchList(q);
  }
  $$('#search-results .sr-item').forEach((b) => b.classList.toggle('cur', !!occ && Number(b.dataset.k) === S.searchAt));
  if (occ && !$('#search-results').hidden) {
    const at = $('#search-results .sr-item.cur');
    if (at && at.scrollIntoView) at.scrollIntoView({ block: 'nearest' });
  }
}

/* 把视图滚到当前命中那一行（文字层 span 与 segs 一一对应） */
function scrollToHit(o) {
  if (!o || o.page !== S.cur) return;
  const spans = $$('#text-layer span');
  const sp = o.seg >= 0 ? spans[o.seg] : null;
  if (!sp) return;
  sp.classList.add('hit-cur');
  setTimeout(() => sp.classList.remove('hit-cur'), 1600);
  try { sp.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'smooth' }); } catch { sp.scrollIntoView(); }
}

function highlightSpans(q) {
  const re = q ? searchRe(q, false) : null;
  const spans = $$('#text-layer span');
  const cover = new Set();
  if (re) {
    for (const o of S.searchOcc || []) {
      if (o.page !== S.cur) continue;
      for (let k = o.seg; k <= (o.segEnd == null ? o.seg : o.segEnd); k++) if (k >= 0) cover.add(k);
    }
  }
  spans.forEach((sp, k) => {
    sp.classList.toggle('hit', !!re && (re.test(sp.textContent) || cover.has(k)));
  });
}

/* 把全文所有命中的文字一次性涂成高亮（不会覆盖原文字，是矢量高亮条） */
async function highlightAllMatches() {
  if (!needDoc()) return;
  const q = ($('#search-input').value || '').trim();
  if (!q) return toast('先在搜索框里写要涂高亮的文字', 'err');
  saveCurrent();
  let added = 0;
  const hitPages = [];
  let occCount = 0;
  try {
    const re = searchRe(q, false);
    const hit = (str) => re.test(str);
    let dup = 0;
    const targets = highlightScopeIdx();
    for (const i of targets) {
      const spec = S.pages[i];
      const doc = await getPdf(spec.docId);
      const page = await doc.getPage(spec.index + 1);
      const base = page.getViewport({ scale: 1, rotation: normRot(page.rotate + (spec.extraRot || 0)) });
      const items = await V.textItems(page, base);
      /* 按字符位置换算成每一段里的那截，跨块命中会被拆成两截分别涂，视觉上连成一条 */
      const pg = (S.searchIndex || []).find((x) => x.i === i);
      const segs = items.map((it) => it.str || '');
      const occs = (S.searchOcc || []).filter((o) => o.page === i && o.at != null);
      const spans = [];
      if (pg && pg.starts && pg.segs && pg.segs.length === segs.length) {
        for (const o of occs) {
          for (let k = o.seg; k <= (o.segEnd == null ? o.seg : o.segEnd); k++) {
            const st = pg.starts[k];
            const segLen = pg.segs[k].length;
            const sOff = Math.max(o.at, st) - st;
            const eOff = Math.min(o.at + o.len, st + segLen) - st;
            if (eOff <= sOff) continue;
            const it = items[k];
            if (!it) continue;
            const per = it.width / Math.max(1, segLen);
            spans.push({ x0: it.left + sOff * per, x1: it.left + eOff * per, y: it.top + it.height * 0.55, h: it.height });
          }
        }
      }
      if (!spans.length) {
        /* 索引对不上（比如页面被换过）就退回按整段涂 */
        for (const it of items.filter((x) => hit(x.str))) {
          spans.push({ x0: it.left, x1: it.left + it.width, y: it.top + it.height * 0.55, h: it.height });
        }
      }
      if (!spans.length) continue;
      occCount += occs.length || 1;
      const model = (spec.model = spec.model || []);
      for (const sp of spans) {
        if (model.some((m) => m.type === 'highlight' && m.points && m.points[0] && Math.abs(m.points[0].x - sp.x0) < 0.6 && Math.abs(m.points[0].y - sp.y) < 0.6)) { dup++; continue; }
        model.push({
          type: 'highlight',
          points: [{ x: sp.x0, y: sp.y }, { x: sp.x1, y: sp.y }],
          color: '#ffd54f',
          width: Math.max(6, sp.h * 0.95),
          opacity: 0.35
        });
        added++;
      }
      hitPages.push(i);
    }
    if (!added) return toast(dup ? `这 ${dup} 处已经涂过了` : `没有找到「${q}」`, dup ? 'ok' : 'err');
    anno.load(S.pages[S.cur].model || []);
    renderThumbs();
    markDirty();
    const scopeTag = searchScope === 'all' ? '' : `（只处理${searchScope === 'page' ? '当前页' : '选中的 ' + targets.length + ' 页'}）`;
    const split = added > occCount ? `（跨块的命中拆成 ${added} 条）` : '';
    toast(`已在 ${hitPages.length} 页涂了 ${occCount} 处高亮${split}${scopeTag}${dup ? `，${dup} 处本来就有` : ''}`, 'ok');
  } catch (e) { fail(e, '批量高亮失败'); }
}
$('#btn-hi-all').addEventListener('click', highlightAllMatches);

let searchTimer = 0;
let searchHist = (() => { try { return JSON.parse(localStorage.getItem('pdfs_search_hist') || '[]').filter((x) => typeof x === 'string'); } catch { return []; } })();
let searchHistAt = -1;   // -1 表示没在翻历史

$('#search-input').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchHistAt = -1;
  if (!($('#search-input').value || '').trim()) {
    /* 清空搜索框：撤掉文字高亮与缩略图上的命中角标 */
    S.searchHits = []; S.searchOcc = []; S.searchAt = -1;
    srOpenPages = new Set();
    $('#search-info').textContent = '';
    highlightSpans('');
    if (searchHitsByPage.size) { searchHitsByPage = new Map(); refreshBadges(); }
    renderRecentSearches();
    return;
  }
  searchTimer = setTimeout(() => { S.searchHits = []; S.searchAt = -1; runSearch(1); }, 350);
});
/* 搜过的词记下来，↑/↓ 在输入框里翻（最多 20 条，去重） */
function rememberSearch(q) {
  q = (q || '').trim();
  if (!q) return;
  searchHist = [q, ...searchHist.filter((x) => x !== q)].slice(0, 20);
  try { localStorage.setItem('pdfs_search_hist', JSON.stringify(searchHist)); } catch { /* 忽略 */ }
}
$('#search-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    rememberSearch($('#search-input').value);
    runSearch(e.shiftKey ? -1 : 1);
    return;
  }
  if (e.key === 'ArrowUp' && searchHist.length) {
    e.preventDefault();
    searchHistAt = Math.min(searchHistAt + 1, searchHist.length - 1);
    $('#search-input').value = searchHist[searchHistAt];
    S.searchHits = []; S.searchAt = -1;
    runSearch(0);
    return;
  }
  if (e.key === 'ArrowDown' && searchHistAt >= 0) {
    e.preventDefault();
    searchHistAt -= 1;
    $('#search-input').value = searchHistAt < 0 ? '' : searchHist[searchHistAt];
    S.searchHits = []; S.searchAt = -1;
    runSearch(0);
    return;
  }
  if (e.key === 'Escape') { $('#search-results').hidden = true; }
});
document.addEventListener('click', (e) => {
  const box = $('#search-results');
  if (!box || box.hidden) return;
  if (box.contains(e.target) || e.target === $('#search-input')) return;
  box.hidden = true;
});
$('#search-next').addEventListener('click', () => runSearch(1));
$('#search-prev').addEventListener('click', () => runSearch(-1));
/* 搜索区收纳：平时只留输入框，聚焦或用着的时候才展开 */
const sbRight = document.querySelector('.sb-right');
function searchOpen(on) { if (sbRight) sbRight.classList.toggle('open', on); }
$('#search-input').addEventListener('focus', () => {
  searchOpen(true);
  if (!($('#search-input').value || '').trim()) renderRecentSearches();
});
$('#search-input').addEventListener('blur', () => {
  setTimeout(() => {
    if (!sbRight) return;
    if (sbRight.contains(document.activeElement)) return;
    if (searchLock) return;
    if (($('#search-input').value || '').trim()) return;
    searchOpen(false);
  }, 140);
});
const scopeSel = $('#search-scope');
if (scopeSel) {
  scopeSel.value = searchScope;
  if (searchScope !== 'all') searchOpen(true);
  scopeSel.addEventListener('change', () => {
    searchScope = scopeSel.value;
    try { localStorage.setItem('pdfs_search_scope', searchScope); } catch { /* 忽略 */ }
    if (searchScope === 'sel' && !(S.thumbSel && S.thumbSel.size)) toast('左侧没选页，先只搜当前页', 'ok');
    if (!($('#search-input').value || '').trim()) return;
    S.searchHits = []; S.searchAt = -1;
    runSearch(0);
  });
}
/* 锁定：勾上之后面板常开，点别处也不收起 */
let searchLock = (() => { try { return localStorage.getItem('pdfs_search_lock') === '1'; } catch { return false; } })();
const lockBtn = $('#search-lock');
function paintSearchLock() {
  if (!lockBtn) return;
  lockBtn.classList.toggle('active', searchLock);
  lockBtn.title = searchLock ? '已锁定：面板常开（点一下解锁）' : '锁定：面板一直展开，点别处不会自动收起';
}
if (lockBtn) {
  paintSearchLock();
  if (searchLock) searchOpen(true);
  lockBtn.addEventListener('click', () => {
    searchLock = !searchLock;
    try { localStorage.setItem('pdfs_search_lock', searchLock ? '1' : '0'); } catch { /* 忽略 */ }
    paintSearchLock();
    searchOpen(searchLock || !!($('#search-input').value || '').trim() || searchScope !== 'all');
    toast(searchLock ? '搜索面板已锁定，点别处也不会收起' : '已解锁，搜索框空着失焦就收起');
  });
}

$('#hi-mode').addEventListener('change', () => {
  if (!($('#search-input').value || '').trim()) return;
  S.searchHits = []; S.searchAt = -1;
  runSearch(0);
});

anno.onFieldEdit = async (name) => {
  if (!name) return;
  const model = anno.serialize();
  const f = model.find((m) => m.type === 'field' && m.name === name);
  if (!f) return;
  const nm = await dialog({ title: '修改表单域', sub: '字段名（导出后在 PDF 阅读器里按这个名字识别）', value: f.name });
  if (nm === null) return;
  if (!nm.trim()) return toast('字段名不能为空', 'err');
  if (model.some((m) => m !== f && m.type === 'field' && m.name === nm.trim())) return toast('字段名重复了', 'err');
  let val = f.value || '';
  let opts = f.options;
  if (f.kind === 'select') {
    const o = await dialog({ title: '下拉选项', sub: '用英文逗号分隔，第一项作为默认值', value: (f.options || []).join(',') });
    if (o === null) return;
    const list = o.split(',').map((t) => t.trim()).filter(Boolean);
    if (list.length) { opts = list; val = list[0]; }
  } else {
    const v = await dialog({
      title: f.kind === 'check' ? '默认勾选' : '默认值',
      sub: f.kind === 'check' ? '填 yes 表示默认勾选，其它为不勾选' : '留空表示不预填，导出后仍可在阅读器里填写',
      value: f.kind === 'check' ? (f.value === 'true' ? 'yes' : 'no') : String(f.value || '')
    });
    if (v === null) return;
    val = f.kind === 'check' ? (/^(y|yes|是|1|true)/i.test(v.trim()) ? 'true' : 'false') : v;
  }
  f.name = nm.trim();
  f.value = val;
  f.options = opts;
  anno.load(model);
  toast(`已更新表单域「${f.name}」`, 'ok');
};

/* 选字模式：只放开 text-layer 的文本选择，Ctrl+C 走原生复制 */
$('#btn-textsel').addEventListener('click', () => {
  if (!S.pages.length) return toast('先新建或打开一个文档');
  S.textSel = !S.textSel;
  $('#page-wrap').classList.toggle('textsel-mode', S.textSel);
  $('#btn-textsel').classList.toggle('active', S.textSel);
  if (S.textSel) setTool('select');
  toast(S.textSel ? '选字模式：拖选文字后按 Ctrl+C 复制' : '已退出选字模式');
});

/* ================= 面板杂项 ================= */
$('#wm-alpha').addEventListener('input', (e) => { $('#wm-alpha-v').textContent = e.target.value + '%'; });
$('#iwm-alpha').addEventListener('input', (e) => { $('#iwm-alpha-v').textContent = e.target.value + '%'; });
function applyNoSelCheckbox() {
  const on = !!$('#pn-no-sel')?.checked;
  const sel = [...(S.thumbSel || new Set())].sort((a, b) => a - b);
  if (on && sel.length) { sel.forEach((i) => pnNoPageSet.add(i)); }
  else if (!on && sel.length) { sel.forEach((i) => pnNoPageSet.delete(i)); }
  else { pnNoPageSet.clear(); }
  refreshBadges();
}
$('#pn-halo-bd-w')?.addEventListener('input', (e) => {
  const v = $('#pn-halo-bd-w-v');
  if (v) v.textContent = (+e.target.value || 0.6).toFixed(1);
});
$('#pn-no-sel')?.addEventListener('change', () => {
  applyNoSelCheckbox();
  const n = pnNoPageSet.size;
  if ($('#pn-no-sel')?.checked && !n) toast('先在左栏选中要免页码的页，再勾这一项', 'err');
  else toast(n ? `已让 ${n} 页不印页码（编号照常连续）` : '已恢复全部页的页码', 'ok');
});
$('#pn-halo-op')?.addEventListener('input', (e) => { const v = $('#pn-halo-op-v'); if (v) v.textContent = e.target.value + '%'; });
$('#pn-halo-r')?.addEventListener('input', (e) => { const v = $('#pn-halo-r-v'); if (v) v.textContent = e.target.value; });
for (const id of ['#iwm-scale', '#iwm-repeat', '#iwm-angle', '#iwm-alpha', '#iwm-range']) {
  $(id)?.addEventListener('change', () => renderImgWmState());
}

/** 摘要里每个附加项对应哪一块设置：点一下就跳过去 */
const EX_GO = {
  '含标注': ['home', '#tools'], '无标注': ['home', '#tools'],
  '水印': ['insert', '#wm-text'], '图水印': ['insert', '#btn-imgwm'],
  '页码': ['insert', '#pn-format'], '贝茨': ['insert', '#bates-prefix'],
  '装订边': ['export', '#opt-gutter'], '批注清单页': ['export', '#opt-summary'],
  '图片瘦身': ['export', '#opt-shrink'],
  '差异': ['home', '#thumb-filter'],
};
function flashControl(sel) {
  const el = $(sel);
  if (!el) return;
  const box = el.closest('.group') || el.parentElement || el;
  box.classList.add('rb-flash');
  box.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  setTimeout(() => box.classList.remove('rb-flash'), 1200);
  if (/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName)) {
    try { el.focus({ preventScroll: true }); } catch { el.focus(); }
    el.classList.add('rb-flash');
    setTimeout(() => el.classList.remove('rb-flash'), 1200);
  }
}
function extraHint(name) {
  try {
    if (name === '含标注' || name === '无标注') {
      const n = S.pages.reduce((a, p) => a + ((p.model || []).length), 0);
      return `${n} 条标注${name === '含标注' ? '会画进 PDF' : '不画进 PDF'}`;
    }
    if (name === '水印') {
      const op = Math.round((+($('#wm-opacity')?.value || 0.18)) * 100);
      const rngRaw = ($('#wm-range')?.value || '').trim();
      const rngIdx = parseRangeEx(rngRaw, S.pages.length);
      const rng = rngRaw
        ? `${rngRaw}${rngIdx.error ? `（${rngIdx.error}）` : ` → ${rangeBrief(rngIdx.idxs)} 共 ${rngIdx.idxs.length} 页`}`
        : '全部页';
      const tiled = !!$('#wm-tile')?.checked;
      const tile = tiled ? '平铺' : '单枚';
      const posTxt = tiled ? '' : ` · ${WM_POS_NAMES[$('#wm-pos')?.value || 'center'] || '居中'}`;
      const t2 = ($('#wm-text2')?.value || '').trim();
      const r2 = ($('#wm-range2')?.value || '').trim();
      const altTxt = t2 ? ` · 页「${r2 || '未指定'}」改用「${t2}」` : '';
      return `文字「${$('#wm-text')?.value.trim() || '（空）'}」· ${$('#wm-size')?.value || 36}pt · ${$('#wm-angle')?.value || 45}° · 不透明度 ${op}% · ${tile}${posTxt} · 范围 ${rng}${altTxt}`;
    }
    if (name === '图水印') {
      if (!S.imgWm) return '还没选图片';
      return `${S.imgWm.name} · 宽 ${$('#iwm-scale')?.value || 28}% · ${$('#iwm-repeat')?.checked ? '平铺' : '居中'} · 范围 ${$('#iwm-range')?.value || '全部'}`;
    }
    if (name === '页码') {
      const posTxt = { 'bottom-center': '页脚居中', 'bottom-right': '页脚靠右', 'bottom-left': '页脚靠左', 'top-center': '页眉居中', 'top-right': '页眉靠右', 'top-left': '页眉靠左', mirror: '双面交错（奇右偶左）', book: '上下交错（奇下偶上）' }[$('#pn-pos')?.value || 'bottom-center'] || '页脚居中';
      const styTxt = { arabic: '1,2,3', cn: '一二三', roman: 'I,II,III', 'roman-lower': 'i,ii,iii', alpha: 'a,b,c' }[$('#pn-style')?.value || 'arabic'] || '1,2,3';
      const parTxt = { odd: ' · 只奇数页', even: ' · 只偶数页' }[$('#pn-parity')?.value || 'all'] || '';
      const fromN = +($('#pn-from')?.value || 1) || 1;
      const fromTxt = fromN > 1 ? ` · 从第 ${fromN} 页起` : '';
      const haloTxt = $('#pn-halo')?.checked
        ? ` · 白底 ${Math.round(pnHaloOp() * 100)}%${pnHaloR() > 0 ? ' 圆角 ' + pnHaloR() : ''}${$('#pn-halo-bd')?.checked ? ' 描边' : ''}`
        : '';
      const skipTxt = $('#pn-skip')?.checked && fromN > 1 ? ' · 前几页不印但仍计数' : '';
      const pairRng = ($('#pn-pair-range')?.value || '').trim();
      const pairTxt = pairRng ? ` · 成对排版仅 ${pairRng}` : '';
      const muteTxt = ($('#pn-no-first')?.checked ? ' · 首页不印' : '') + ($('#pn-no-last')?.checked ? ' · 末页不印' : '') + (pnNoPageSet.size ? ` · 不印 ${pnNoPageSet.size} 页` : '')
      + ($('#pn-avoid-gutter')?.checked && gutterGapPt() > 0 ? ' · 避开装订边' : '');
      const pnSzTxt = ` · ${$('#pn-size')?.value || 10}pt`;
      return `格式「${$('#pn-format')?.value || '{n} / {total}'}」· ${posTxt} · ${styTxt}${pnSzTxt} · 起始 ${$('#pn-start')?.value || 1}${fromTxt}${skipTxt}${pairTxt}${muteTxt}${parTxt}${haloTxt}`;
    }
    if (name === '贝茨') {
      const bp = { 'bottom-right': '右下', 'bottom-left': '左下', 'bottom-center': '居中', 'top-right': '右上', 'top-left': '左上', book: '上下交错' }[$('#bates-pos')?.value || 'bottom-right'] || '右下';
      const rg = ($('#bates-range')?.value || '').trim();
      const rgTxt = rg ? ` · 范围 ${rg}${$('#bates-range-reset')?.checked ? '（重新起号）' : ''}` : '';
      return `前缀「${$('#bates-prefix')?.value || ''}」· 起始 ${$('#bates-start')?.value || 1} · ${$('#bates-pad')?.value || 6} 位 · ${$('#bates-size')?.value || 9}pt · ${bp}${rgTxt}`;
    }
    if (name === '装订边') {
      const par = $('#gutter-parity')?.value || 'all';
      const parTxt = par === 'odd' ? ' · 奇数页' : par === 'even' ? ' · 偶数页' : '';
      return `${$('#gutter-mm')?.value || 15}mm · ${$('#gutter-side')?.value || 'left'} · 范围 ${$('#gutter-range')?.value || '全部'}${parTxt}`;
    }
    if (name === '批注清单页') return '导出时在末尾追加一页批注清单';
    if (name.indexOf('差异') === 0) {
      const idxs = [...diffMarks.keys()].sort((a, b) => a - b).map((i) => i + 1);
      return `第 ${idxs.join('、')} 页和上次体检比对有变化，点一下跳到第一处`;
    }
    if (name === '图片瘦身') {
      const qv = $('#shrink-q')?.value || '0.72';
      const qt = qv === '0.85' ? '高画质' : qv === '0.6' ? '更小' : '标准';
      return `重压大图到 ${$('#shrink-dpi')?.value || 150} DPI · ${qt}（${qv}）`;
    }
  } catch { /* 忽略 */ }
  return '';
}

function goSetting(name) {
  if (String(name).indexOf('差异') === 0) { goFirstDiff(); return; }
  if (String(name).indexOf('批注清单') === 0) {
    const box = $('#annots-list');
    if (box && box.hidden) { const b = $('#btn-annots'); if (b) b.click(); }
    setTimeout(() => flashControl('#btn-annots'), 90);
    toast('批注清单在这里，按状态/本页/颜色都能筛');
    return;
  }
  const g = EX_GO[name];
  if (!g) return;
  const btn = $(`.rb-tab[data-tab="${g[0]}"]`);
  if (btn && !btn.classList.contains('active')) btn.click();
  setTimeout(() => flashControl(g[1]), 90);
  toast(`「${name}」在这里设置`);
}

/** 导出面板顶部的「将导出什么」摘要：页数 / 纸张 / 附加项，点导出前先看清 */
let exportSumSeq = 0;
let exportRotPages = [];   // 摘要里「旋转 N 页」对应的页下标，点它直接跳过去
let exportNameCur = '';    // 摘要里显示的导出文件名，点它复制到剪贴板
let sumExpanded = false;
try { sumExpanded = localStorage.getItem('pdfs_sum_open') === '1'; } catch {}

async function updateExportSum() {
  const el = $('#export-sum');
  if (!el) return;
  const list = S.pages;
  if (!list.length) { el.textContent = '还没有文档。新建或打开一个 PDF 后这里会显示导出摘要。'; return; }
  const rng = parseRange($('#wm-range')?.value || '', list.length);
  /* 导出页数 = 全部页；「范围」只决定水印/页码/贝茨打在哪几页，别把两件事混成一个数 */
  const n = list.length;
  const rngTxt = ($('#wm-range')?.value || '').trim();
  refreshLowWarn(rng, list);
  const spec = list[(rng[0] || 1) - 1] || list[0];
  const seq = ++exportSumSeq;
  let size = '';
  try {
    const doc = await getPdf(spec.docId);
    const page = await doc.getPage(spec.index + 1);
    const vp = page.getViewport({ scale: 1, rotation: normRot(page.rotate + (spec.extraRot || 0)) });
    size = `${Math.round((vp.width * 25.4) / 72)}×${Math.round((vp.height * 25.4) / 72)}mm`;
  } catch { size = ''; }
  if (seq !== exportSumSeq) return; // 期间又切了页，丢掉过期结果
  const extras = [$('#opt-annots')?.checked ? '含标注' : '无标注'];
  if ($('#opt-wm')?.checked && $('#wm-text')?.value.trim()) extras.push('水印');
  if (S.imgWm) extras.push('图水印');
  if ($('#opt-pn')?.checked) extras.push('页码');
  if ($('#opt-bates')?.checked) extras.push('贝茨');
  if ($('#opt-gutter')?.checked) {
    const gmm = +($('#gutter-mm')?.value ?? 0) || 0;
    const gpar = $('#gutter-parity')?.value || 'all';
    const gside = $('#gutter-side')?.value || 'left';
    const grng = ($('#gutter-range')?.value || '').trim();
    const bits = [];
    if (gmm) bits.push(`${gmm}mm`);
    if (gside === 'alternate') bits.push('左右交替');
    else bits.push(GUTTER_NAMES[gside] || gside);
    if (gpar === 'odd') bits.push('奇数页');
    if (gpar === 'even') bits.push('偶数页');
    if (grng) bits.push(`第${grng}页`);
    extras.push(`装订边 ${bits.join(' ')}`);
  }
  if ($('#opt-summary')?.checked) {
    let rows = 0;
    try { rows = collectAnnotRows(true).length; } catch { rows = 0; }
    extras.push(`批注清单 ${rows} 条`);
  }
  if ($('#opt-shrink')?.checked) extras.push('图片瘦身');
  if (diffMarks.size) {
    let dw = 0;
    let db = 0;
    let do2 = 0;
    for (const k of diffMarks.values()) {
      if (k === 'worse') dw += 1;
      else if (k === 'better') db += 1;
      else do2 += 1;
    }
    const parts = [];
    if (dw) parts.push(`变差 ${dw}`);
    if (db) parts.push(`改善 ${db}`);
    if (do2) parts.push(`纸型 ${do2}`);
    extras.push(`差异 ${diffMarks.size} 页（${parts.join(' · ')}）`);
  }
  const rotPages = (rng.length ? rng : list.map((_, i) => i)).filter((i) => S.pages[i] && S.pages[i].extraRot);
  exportRotPages = rotPages;
  el.textContent = '';
  const pgSpan = document.createElement('span');
  pgSpan.id = 'export-pages-jump';
  pgSpan.className = 'ex-jump';
  pgSpan.textContent = `将导出 ${n} 页`;
  paintNamePreview();
  pgSpan.title = '点一下填写导出页码范围';
  el.appendChild(pgSpan);
  if (rng.length && rng.length < list.length) {
    const markSpan = document.createElement('span');
    markSpan.id = 'export-mark-jump';
    markSpan.className = 'ex-jump';
    markSpan.textContent = `打标 ${rng.length} 页`;
    markSpan.title = `水印/页码/贝茨只打在第 ${rngTxt} 页；真要只导出几页，用缩略图右键「导出选中 N 页」`;
    el.appendChild(document.createTextNode(' · '));
    el.appendChild(markSpan);
  }
  if (size) {
    el.appendChild(document.createTextNode(' · 纸张 '));
    const ppSpan = document.createElement('span');
    ppSpan.id = 'export-paper-jump';
    ppSpan.className = 'ex-jump';
    ppSpan.textContent = size;
    ppSpan.title = '点一下去改页面尺寸';
    el.appendChild(ppSpan);
  }
  el.appendChild(document.createTextNode(' · '));
  const dpSpan = document.createElement('span');
  dpSpan.id = 'export-dpi-jump';
  dpSpan.className = 'ex-jump';
  dpSpan.textContent = `${+$('#opt-dpi').value || 3}x`;
  dpSpan.title = '点一下改导出分辨率（DPI）';
  el.appendChild(dpSpan);
  el.appendChild(document.createTextNode(' · '));
  extras.forEach((t, i) => {
    if (i) el.appendChild(document.createTextNode(' / '));
    const sp = document.createElement('span');
    sp.className = 'ex-jump ex-go';
    const goKey = Object.keys(EX_GO).find((k) => t === k || t.startsWith(k + ' ')) || (t.indexOf('批注清单') === 0 ? '批注清单页' : '');
    sp.dataset.go = goKey || t;
    sp.textContent = t;
    if (t.indexOf('差异 ') === 0) {
      const kinds = [['worse', 'w'], ['better', 'b'], ['info', 'i']];
      const dots = document.createElement('i');
      dots.className = 'ex-dots';
      kinds.forEach(([k, cls]) => {
        const n = [...diffMarks.values()].filter((v) => v === k).length;
        if (!n) return;
        const d = document.createElement('i');
        d.className = 'ex-dot ' + cls;
        d.title = `${k === 'worse' ? '变差' : k === 'better' ? '改善' : '纸张变化'} ${n} 页`;
        dots.appendChild(d);
      });
      sp.insertBefore(dots, sp.firstChild);
    }
    if (t.indexOf('差异 ') === 0) {
      sp.title = '左键跳到第一处差异；右键可生成比对报告或导出 CSV';
      sumChip = sp;
      sp.addEventListener('mouseenter', () => showSumTip(sp));
      sp.addEventListener('mouseleave', () => {
        setTimeout(() => { if (!$('#diff-tip')?.matches(':hover')) hideDiffTip(); }, 140);
      });
      sp.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openDiffSumMenu(sp);
      });
    }
    const hintTxt = extraHint(t);
    sp.title = goKey ? `${hintTxt ? hintTxt + '　' : ''}点一下去设置「${goKey}」` : t;
    el.appendChild(sp);
  });
  exportNameCur = exportFileName(rng.length ? `-p${n}` : '', n);
  const nm = document.createElement('span');
  nm.id = 'export-name-jump';
  nm.className = 'ex-jump';
  nm.textContent = ` / 文件名 ${exportNameCur}`;
  nm.title = '点一下把文件名复制到剪贴板';
  el.appendChild(nm);
  if (exportEstText) {
    const est = document.createElement('span');
    est.id = 'export-est-jump';
    est.className = 'ex-jump';
    est.textContent = ` / ${exportEstText}`;
    est.title = exportEstText;
    if (exportEstWarn) est.classList.add('warn');
    el.appendChild(est);
  }
  /* 页面构成（扫描页/文字页）异步补上，不拖慢摘要首屏 */
  const mixSeq = ++mixSeqC;
  countScanMix().then((m) => {
    if (mixSeq !== mixSeqC || !m.total) return;
    const lowTag = m.low ? `（低清 ${m.low}）` : '';
    const txt = m.scan && m.text ? `扫描页 ${m.scan}${lowTag} / 文字页 ${m.text}` : m.scan ? `扫描页 ${m.scan}${lowTag}` : `文字页 ${m.text}`;
    const bindMix = (node) => {
      node.style.cursor = 'pointer';
      node.onclick = (e) => {
        e.stopPropagation();
        if (!m.firstScan) { toast('整份文档都是文字页，没有扫描页可跳', 'ok'); return; }
        const target = m.firstLow || m.firstScan;
        showPage(target - 1);
        const sh = $('#opt-shrink');
        const dpiSel = $('#shrink-dpi');
        let on = false;
        if (sh && !sh.checked) { sh.checked = true; sh.dispatchEvent(new Event('change', { bubbles: true })); on = true; }
        if (dpiSel && dpiSel.value !== '150') { dpiSel.value = '150'; dpiSel.dispatchEvent(new Event('change', { bubbles: true })); }
        const extra = on ? '，已顺手勾上「图片瘦身」（150 dpi）' : '';
        if (m.firstLow) toast(`已跳到第 ${target} 页（低清扫描页，等效低于 150 dpi，放大会糊）${extra}`, 'ok');
        else toast(`已跳到第 ${target} 页（扫描页，勾「图片瘦身」收益最大）${extra}`, 'ok');
      };
    };
    const lowNums = [...lowPageSet].sort((a, b) => a - b).map((x) => x + 1);
    const lowListTxt = lowNums.length
      ? ` · 低清页：${lowNums.slice(0, 10).join('、')}${lowNums.length > 10 ? ` 等 ${lowNums.length} 页` : ''}`
      : '';
    const mixTitle = `整份文档的页面构成：扫描页（整页位图）勾「图片瘦身」收益最大；点一下跳到第一个低清扫描页${lowListTxt}`;
    const old = el.querySelector('#export-mix-jump');
    if (old) { old.textContent = ` / ${txt}`; old.title = mixTitle; bindMix(old); return; }
    const sp = document.createElement('span');
    sp.id = 'export-mix-jump';
    sp.className = 'ex-jump';
    sp.textContent = ` / ${txt}`;
    sp.title = mixTitle;
    bindMix(sp);
    el.appendChild(sp);
  });
  if (rotPages.length) {
    const sp = document.createElement('span');
    sp.id = 'export-rot-jump';
    sp.className = 'ex-jump';
    sp.textContent = ` / 旋转 ${rotPages.length} 页`;
    sp.title = `有 ${rotPages.length} 页被旋转过，点一下跳到第 ${rotPages[0] + 1} 页`;
    el.appendChild(sp);
  }
  const plainSum = el.textContent.trim();
  el.title = plainSum;
  if (sumExpanded) el.classList.add('sum-open');
  const bar = el.parentElement;
  if (bar) {
    bar.querySelector('#export-sum-copy')?.remove();
    bar.querySelector('#export-sum-toggle')?.remove();  // 摘要每次重算都会重建这两个按钮，先清掉旧的，否则「展开」会越叠越多
    const cp = document.createElement('button');
    cp.id = 'export-sum-copy';
    cp.className = 'mini';
    cp.textContent = '复制';
    cp.title = '把这段导出摘要复制到剪贴板（贴给同事说明你用了哪些设置）';
    cp.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        await navigator.clipboard.writeText(plainSum);
        toast('已复制导出摘要', 'ok');
      } catch {
        toast('复制失败，可手动选中摘要文字', 'warn');
      }
    });
    bar.appendChild(cp);
    const tg = document.createElement('button');
    tg.id = 'export-sum-toggle';
    tg.className = 'mini';
    tg.textContent = sumExpanded ? '收起' : '展开';
    tg.title = sumExpanded ? '收起到两行' : '展开看完整摘要';
    tg.addEventListener('click', (e) => {
      e.stopPropagation();
      sumExpanded = !sumExpanded;
      try { localStorage.setItem('pdfs_sum_open', sumExpanded ? '1' : '0'); } catch {}
      el.classList.toggle('sum-open', sumExpanded);
      tg.textContent = sumExpanded ? '收起' : '展开';
      tg.title = sumExpanded ? '收起到两行' : '展开看完整摘要';
    });
    bar.appendChild(tg);
  }
  exportPrevPages = (rng.length ? rng : list.map((_, i) => i)).map((i) => i + 1);
  if (exportPrevAt >= exportPrevPages.length) exportPrevAt = 0;
  updateExportPrev();
}

/* 导出预览：把导出范围里某一页画成小图，选项一动就跟着重画；
   ‹ › 可以在范围内翻着看，不必真的导出一次才知道效果 */
let exportPrevSeq = 0;
let exportPrevPages = [];
let exportPrevAt = 0;
let exportEstText = '';
let exportEstWarn = false;
let exportEstSeq = 0;
let exportEstCtx = null;
/* 把 [1,2,3,5] 压成 "1-3,5"，用于拆页模板的 {pages} */
function compressPages(nums) {
  const a = [...new Set(nums.filter((n) => Number.isFinite(n)))].sort((x, y) => x - y);
  const out = [];
  for (let i = 0; i < a.length; i++) {
    let j = i;
    while (j + 1 < a.length && a[j + 1] === a[j] + 1) j++;
    out.push(j > i ? `${a[i]}-${a[j]}` : String(a[i]));
    i = j;
  }
  return out.join(',');
}
/* 整份文档有多少页是「整页位图」——决定勾「图片瘦身」到底值不值 */
const imgPageCache = new Map();
let mixSeqC = 0;
async function countScanMix() {
  const total = Math.min(S.pages.length, 200);
  let scan = 0, text = 0, firstScan = 0, low = 0, firstLow = 0;
  let dpiRenders = 0;
  for (let i = 0; i < total; i++) {
    const spec = S.pages[i];
    if (!spec) continue;
    const key = `${spec.docId}:${spec.index}:${spec.extraRot || 0}`;
    let r = imgPageCache.get(key);
    if (r == null) {
      try {
        const doc = await getPdf(spec.docId);
        const page = await doc.getPage(spec.index + 1);
        r = await V.imageAreaRatio(page, normRot(page.rotate + (spec.extraRot || 0)));
      } catch { r = 0; }
      imgPageCache.set(key, r);
    }
    if (r >= 0.35) {
      scan += 1;
      if (!firstScan) firstScan = i + 1;
      let d = dpiPageCache.get(key);
      if (d == null) {
        let rendered = false;
        try {
          const doc = await getPdf(spec.docId);
          const page = await doc.getPage(spec.index + 1);
          const rotN = normRot(page.rotate + (spec.extraRot || 0));
          let info = await V.imageDpi(page, rotN);
          if ((!info || !info.dpi) && dpiRenders < 20) {
            /* 页面没渲染过时 pdf.js 的 page.objs 里还没有图像数据，先出一张极小图把它填上 */
            dpiRenders += 1;
            rendered = true;
            const cv = document.createElement('canvas');
            await V.renderPage(page, cv, 0.18, rotN, 1);
            info = await V.imageDpi(page, rotN);
          }
          d = info && info.dpi ? info.dpi : 0;
        } catch { d = 0; }
        if (d || rendered) dpiPageCache.set(key, d);
      }
      if (d && d < 150) { low += 1; if (!firstLow) firstLow = i + 1; lowPageSet.add(i); }
    } else text += 1;
  }
  if (low) refreshBadges();
  return { scan, text, total, firstScan, low, firstLow };
}
let exportEstBytes = 0;
let exportImgRatio = 0;
let exportImgDpi = null;

/* 把预计体积同时写到预览块和导出摘要条上 */
function paintEst() {
  const el = $('#export-est');
  if (el) {
    el.textContent = exportEstText || '预计：—';
    el.classList.toggle('warn', exportEstWarn);
  }
  const sum = $('#export-sum');
  if (!sum) return;
  let sp = document.getElementById('export-est-jump');
  if (!exportEstText) { if (sp) sp.remove(); return; }
  if (!sp) {
    sp = document.createElement('span');
    sp.id = 'export-est-jump';
    sp.className = 'ex-jump';
    sum.appendChild(sp);
  }
  sp.textContent = ` / ${exportEstText}`;
  sp.title = exportEstText;
  sp.classList.toggle('warn', exportEstWarn);
}

/* 预计体积：把这一页按导出清晰度整页渲染一次、用当前质量档压成 JPEG 量一下，
   再乘页数。扫描件几乎就是最终体积；纯文字页会偏大（矢量文字本来就很小） */
/* 体积对比：点「预计」弹出三档质量的实际大小，直接选一档 */
let estPop = null;
let estTargetKb = 0;
try {
  estTargetKb = Math.max(0, +localStorage.getItem('pdfs_est_target') || 0);
} catch { estTargetKb = 0; }
function closeEstPop() {
  if (estPop) { estPop.remove(); estPop = null; }
}
async function showEstCompare() {
  if (estPop) { closeEstPop(); return; }
  const ctx = exportEstCtx;
  const anchor = $('#export-est');
  if (!ctx || !anchor) return;
  const scale = +($('#opt-dpi')?.value || 2) || 2;
  const total = exportPrevPages.length || 1;
  const cv = document.createElement('canvas');
  try {
    await V.renderPage(ctx.page, cv, scale, ctx.rot, 1);
  } catch { return; }
  const rows = [['0.85', '高画质'], ['0.72', '标准'], ['0.6', '更小']].map(([q, name]) => {
    const bytes = cv.toDataURL('image/jpeg', +q).length * 0.75 * total * 1.06;
    const txt = bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;
    return { q, name, bytes, txt };
  });
  const maxBytes = Math.max(...rows.map((r) => r.bytes)) || 1;
  const cur = ($('#shrink-q')?.value || '0.72');
  const pop = document.createElement('div');
  pop.id = 'est-pop';
  pop.className = 'est-pop';
  const head = document.createElement('div');
  head.className = 'ep-head';
  head.textContent = `整页 JPEG 估算 · ${scale}x 渲染 · ${total} 页 · 按第 ${ctx.pageNo || 1} 页`;
  const kind = document.createElement('div');
  kind.className = 'ep-kind';
  const dpiTxt = exportImgDpi ? ` · 原图 ${exportImgDpi.pxW}×${exportImgDpi.pxH} px ≈ ${exportImgDpi.dpi} dpi` : '';
  kind.textContent = (exportImgRatio >= 0.35 ? `本页图像占 ${Math.round(exportImgRatio * 100)}%，按图像重压估算` : `本页图像只占 ${Math.round(exportImgRatio * 100)}%，导出以矢量为主`) + dpiTxt;
  if (exportImgDpi) kind.title = `本页最大一张图：显示 ${exportImgDpi.ptW}×${exportImgDpi.ptH} pt，原始 ${exportImgDpi.pxW}×${exportImgDpi.pxH} px，等效 ${exportImgDpi.dpi} dpi（低于 150 dpi 放大会糊）`;
  if (exportImgDpi && exportImgDpi.dpi && exportImgDpi.dpi < 150) kind.classList.add('warn');
  head.appendChild(kind);
  if (exportImgDpi && exportImgDpi.ptW && exportImgDpi.ptH) {
    const needW = Math.round((exportImgDpi.ptW / 72) * 150);
    const needH = Math.round((exportImgDpi.ptH / 72) * 150);
    const short = exportImgDpi.dpi && exportImgDpi.dpi < 150;
    const line = document.createElement('div');
    line.className = 'ep-need' + (short ? ' low' : '');
    line.textContent = `按 150 dpi 打印需 ${needW}×${needH} px（当前 ${exportImgDpi.pxW}×${exportImgDpi.pxH}）`;
    head.appendChild(line);
  }
  if (exportImgDpi && exportImgDpi.images && exportImgDpi.images.length) {
    const list = document.createElement('div');
    list.className = 'ep-dpi';
    exportImgDpi.images.slice(0, 3).forEach((im, i) => {
      const row = document.createElement('div');
      row.className = 'ep-dpi-row' + (im.dpi && im.dpi < 150 ? ' low' : '');
      row.textContent = `图${i + 1} ${im.pxW}×${im.pxH} px · ${im.dpi} dpi`;
      row.title = `显示尺寸 ${im.ptW}×${im.ptH} pt`;
      list.appendChild(row);
    });
    if (exportImgDpi.images.length > 3) {
      const more = document.createElement('div');
      more.className = 'ep-dpi-row more';
      more.textContent = `另有 ${exportImgDpi.images.length - 3} 张…`;
      list.appendChild(more);
    }
    head.appendChild(list);
  }
  pop.appendChild(head);
  for (const r of rows) {
    const b = document.createElement('button');
    b.className = 'ep-row' + (r.q === cur ? ' cur' : '');
    b.dataset.q = r.q;
    b.dataset.bytes = String(Math.round(r.bytes));
    b.innerHTML = `<span class="ep-q">${r.name} ${r.q}</span><span class="ep-v">${r.txt}</span>`
      + `<i class="ep-bar" style="width:${Math.max(4, Math.round((r.bytes / maxBytes) * 100))}%"></i>`;
    b.title = `改用 ${r.name}（质量 ${r.q}）`;
    b.addEventListener('click', () => {
      const el = $('#shrink-q');
      if (el) { el.value = r.q; el.dispatchEvent(new Event('change', { bubbles: true })); }
      closeEstPop();
      toast(`质量档已改为${r.name}（${r.q}）`, 'ok');
    });
    pop.appendChild(b);
  }
  /* 目标体积反推：填一个上限，直接告诉你该选哪一档；三档都超就换算成需要多少倍渲染 */
  const tRow = document.createElement('div');
  tRow.className = 'ep-target';
  const tLab = document.createElement('label');
  tLab.textContent = '目标 ≤';
  tLab.htmlFor = 'est-target';
  const tInp = document.createElement('input');
  tInp.type = 'number';
  tInp.id = 'est-target';
  tInp.min = '1';
  tInp.step = '50';
  tInp.placeholder = '不限';
  tInp.value = estTargetKb ? String(estTargetKb) : '';
  const tUnit = document.createElement('span');
  tUnit.textContent = 'KB';
  const tRes = document.createElement('span');
  tRes.className = 'ep-tres';
  tRow.append(tLab, tInp, tUnit, tRes);
  pop.appendChild(tRow);

  const applyTarget = () => {
    const kb = +tInp.value;
    estTargetKb = kb > 0 ? kb : 0;
    try {
      if (estTargetKb) localStorage.setItem('pdfs_est_target', String(estTargetKb));
      else localStorage.removeItem('pdfs_est_target');
    } catch { /* 隐私模式忽略 */ }
    pop.querySelectorAll('.ep-row').forEach((b) => {
      b.classList.remove('rec');
      const old = b.querySelector('.ep-rec');
      if (old) old.remove();
    });
    if (!(kb > 0)) {
      tRes.textContent = '';
      tRes.className = 'ep-tres';
      return;
    }
    const limit = kb * 1024;
    const hit = PF.pickQualityByTarget(rows, limit);
    if (hit && hit.q) {
      const btn = pop.querySelector(`.ep-row[data-q="${hit.q}"]`);
      if (btn) {
        btn.classList.add('rec');
        const chip = document.createElement('em');
        chip.className = 'ep-rec';
        chip.textContent = '推荐';
        btn.appendChild(chip);
      }
      tRes.textContent = `${hit.name} ${hit.q} 可满足`;
      tRes.className = 'ep-tres ok';
    } else {
      const ratio = hit ? hit.needScale : 0;
      tRes.textContent = `三档都超，需 ${Math.max(1, Math.floor(scale * ratio * 10) / 10)}x 渲染`;
      tRes.className = 'ep-tres warn';
    }
  };
  tInp.addEventListener('input', applyTarget);
  tInp.addEventListener('click', (e) => e.stopPropagation());
  if (estTargetKb) applyTarget();

  const goBtn = document.createElement('button');
  goBtn.className = 'ep-go';
  goBtn.id = 'est-go';
  goBtn.textContent = '按目标导出';
  goBtn.title = '按填写的目标体积选档；压不进去就降渲染倍数，然后直接导出';
  goBtn.addEventListener('click', () => {
    const kb = +tInp.value;
    if (!(kb > 0)) {
      toast('先填一个目标体积（KB）', 'warn');
      return;
    }
    const hit = PF.pickQualityByTarget(rows, kb * 1024);
    const sq = $('#shrink-q');
    const sh = $('#opt-shrink');
    if (sh && !sh.checked) {
      sh.checked = true;
      sh.dispatchEvent(new Event('change', { bubbles: true }));
    }
    if (hit && hit.q) {
      if (sq && sq.value !== hit.q) {
        sq.value = hit.q;
        sq.dispatchEvent(new Event('change', { bubbles: true }));
      }
    } else if (hit && hit.needScale) {
      const sel = $('#opt-dpi');
      if (sel) {
        const fit = PF.pickScaleAtMost([...sel.options].map((o) => +o.value), hit.needScale);
        if (sel.value !== String(fit)) {
          sel.value = String(fit);
          sel.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }
      if (sq && sq.value !== '0.6') {
        sq.value = '0.6';
        sq.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }
    closeEstPop();
    setTimeout(() => $('#btn-export')?.click(), 150);
  });
  pop.appendChild(goBtn);

  /* 有低清页时提示：压缩救不了，得重扫；顺手给出需要的像素尺寸 */
  if (lowPageSet.size) {
    const rs = document.createElement('div');
    rs.className = 'ep-rescan';
    const nums = [...lowPageSet];
    const ds = nums.map((i) => pageDpi(i)).filter((d) => d > 0);
    const lowest = ds.length ? Math.min(...ds) : 0;
    const span = document.createElement('span');
    span.textContent = `低清 ${nums.length} 页${lowest ? `（最低 ${lowest} dpi）` : ''}：压缩救不了，需重扫`;
    const rb = document.createElement('button');
    rb.className = 'ep-rescan-btn';
    rb.textContent = '重扫尺寸';
    rb.title = '复制这些页在 150 dpi 下需要的像素尺寸';
    rb.addEventListener('click', (e) => {
      e.stopPropagation();
      copyRescanList();
    });
    rs.append(span, rb);
    pop.appendChild(rs);
  }

  const tip = document.createElement('div');
  tip.className = 'ep-tip';
  tip.textContent = '点一行即切换质量档；填目标体积可反推档位；实际体积随内容浮动';
  pop.appendChild(tip);
  document.body.appendChild(pop);
  const rr = anchor.getBoundingClientRect();
  pop.style.left = `${Math.max(8, Math.min(window.innerWidth - 236, rr.left - 60))}px`;
  pop.style.top = `${rr.bottom + 4}px`;
  estPop = pop;
  setTimeout(() => {
    document.addEventListener('click', (e) => {
      if (!estPop) return;
      if (estPop.contains(e.target) || e.target === anchor) return;
      closeEstPop();
    }, { capture: true, once: true });
  }, 0);
}

$('#export-est')?.addEventListener('click', (e) => {
  e.stopPropagation();
  showEstCompare();
});

async function estimateSize(page, rot, pageNo = 0) {
  exportEstCtx = page ? { page, rot, pageNo } : null;
  const el = $('#export-est');
  if (!el) return;
  const seq = ++exportEstSeq;
  const total = exportPrevPages.length || 1;
  const nImg = (S.pages || []).reduce((n, p) => n + ((p.model || []).filter((m) => m.type === 'image').length), 0);
  if (!($('#opt-shrink')?.checked)) {
    exportEstText = `预计：矢量导出，体积随内容（图像 ${nImg} 张）`;
    exportEstWarn = false;
    paintEst();
    /* 不开瘦身也要量一下原图 dpi：诊断报告要据此给出「压到 150 dpi 省多少」 */
    try {
      const info = await V.imageDpi(page, rot);
      if (seq === exportEstSeq) exportImgDpi = info;
    } catch { /* 取不到就沿用上一次 */ }
    return;
  }
  const q = shrinkQ();
  const scale = Math.max(1, +($('#opt-dpi')?.value || 2) || 2);
  try {
    const c = document.createElement('canvas');
    await V.renderPage(page, c, scale, rot, 1);
    if (seq !== exportEstSeq) return;
    const bytes = c.toDataURL('image/jpeg', q).length * 0.75 * total * 1.06;
    /* 瘦身只重压图像、文字仍是矢量：先量本页图像面积占比，占比低就不能按整页 JPEG 报 */
    let imgRatio = 0;
    try { imgRatio = await V.imageAreaRatio(page, rot); } catch { imgRatio = 0; }
    if (seq !== exportEstSeq) return;
    exportImgRatio = imgRatio;
    let dpiInfo = null;
    try { dpiInfo = await V.imageDpi(page, rot); } catch { dpiInfo = null; }
    if (seq !== exportEstSeq) return;
    exportImgDpi = dpiInfo;
    if (imgRatio < 0.35) {
      const tb = Math.max(30, Math.round(total * 42));
      exportEstText = `预计 ≈ ${tb} KB（文字页矢量导出 · 图像占 ${Math.round(imgRatio * 100)}%）`;
      exportEstBytes = 0;
      exportEstWarn = false;
      paintEst();
      return;
    }
    const mb = bytes / 1048576;
    exportEstText = `预计 ≈ ${mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`}（整页 JPEG ${q} · ${total} 页 · 图像占 ${Math.round(imgRatio * 100)}%）`;
    exportEstBytes = bytes;
    exportEstWarn = mb >= 10;
    paintEst();
  } catch {
    exportEstText = '预计：—';
    exportEstBytes = 0;
    exportEstWarn = false;
    paintEst();
  }
}

async function updateExportPrev() {
  const cv = $('#export-prev');
  const cap = $('#export-prev-cap');
  const at = $('#export-prev-at');
  if (!cv) return;
  const pageNo = exportPrevPages[exportPrevAt] || 1;
  const spec = S.pages[pageNo - 1];
  if (!spec) { if (cap) cap.textContent = '—'; if (at) at.textContent = '-/-'; return; }
  if (at) at.textContent = `${exportPrevAt + 1}/${exportPrevPages.length}`;
  /* 页码先落地：取文档/页面要 await，光等它会把文字拖慢一整拍 */
  if (cap) cap.textContent = `第 ${pageNo} 页`;
  const seq = ++exportPrevSeq;
  try {
    const doc = await getPdf(spec.docId);
    const page = await doc.getPage(spec.index + 1);
    const rot = normRot(page.rotate + (spec.extraRot || 0));
    const vp = page.getViewport({ scale: 1, rotation: rot });
    const w = 92;
    const scale = w / vp.width;
    if (seq !== exportPrevSeq) return;
    /* 先把页码/尺寸写出去，像素晚一点到 —— 否则翻页时文字比图慢一拍 */
    cv.style.width = `${Math.round(vp.width * scale)}px`;
    cv.style.height = `${Math.round(vp.height * scale)}px`;
    /* 当前页的批注还在画布上（未 saveCurrent），取实时模型才不会少数 */
    const liveModel = pageNo === S.cur + 1 ? anno.serialize() : (spec.model || []);
    const nAn = liveModel.filter((m) => !m.resolved && m.type !== 'field' && m.type !== 'link' && m.type !== 'measure').length;
    const mmW = Math.round((vp.width * 25.4) / 72);
    const mmH = Math.round((vp.height * 25.4) / 72);
    if (cap) {
      cap.textContent = `第 ${pageNo} 页 · ${mmW}×${mmH}mm${nAn ? ` · ${nAn} 条批注` : ''}`;
      cap.title = `第 ${pageNo} 页 · ${Math.round(vp.width)}×${Math.round(vp.height)} pt`;
    }
    await V.renderPage(page, cv, scale, rot, 2);
    paintPreviewAnnots(page, spec, scale, 2);
    estimateSize(page, rot, pageNo);
  } catch {
    if (cap) cap.textContent = '预览不可用';
  }
}

/* 预览里把会烧进 PDF 的标注叠上去（框、涂白、椭圆、线、手写、下划线、文字）。
   水印/页码/贝茨是导出时才画在纸上的，预览看不到，这里只负责模型层 */
const epAnnotsOn = () => !!($('#ep-annots')?.checked ?? true);
let epOrig = false;
/* 装订边落点标记（叠加层像素坐标）：点它直接去改页码/贝茨位置 */
var epMarkHit = null;
function setEpOrig(v) {
  epOrig = !!v;
  const b = $('#ep-orig');
  if (b) {
    b.textContent = epOrig ? '看效果' : '看原图';
    b.classList.toggle('on', epOrig);
    b.title = epOrig ? '回到导出效果预览（叠标注/水印/页码）' : '切到原图看：预览里不叠标注/水印/页码';
  }
  updateExportPrev();
}
function paintPreviewAnnots(page, spec, scale, dpr = 2, target = null, baseCv = null) {
  const ov = target || $('#export-prev-ov');
  if (!ov) return;
  const base = baseCv || (target ? null : $('#export-prev'));
  if (base) { ov.width = base.width; ov.height = base.height; }
  const g = ov.getContext('2d');
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.clearRect(0, 0, ov.width, ov.height);
  epMarkHit = null;
  /* 正在编辑的那一页用画布上的实时模型，别用还没保存回去的旧数据 */
  const live = S.pages.indexOf(spec) === S.cur && anno ? anno.serialize() : null;
  const model = live || spec?.model || [];
  if (!ov.width) return;
  const rot = normRot(page.rotate + (spec.extraRot || 0));
  const vp1 = page.getViewport({ scale: 1, rotation: rot });
  const t = vp1.transform;
  const H = page.view[3] - page.view[1];
  const s = ov.width / vp1.width;
  const P = (x, y) => [(t[0] * x + t[2] * (H - y) + t[4]) * s, (t[1] * x + t[3] * (H - y) + t[5]) * s];
  for (const md of ((!epOrig && epAnnotsOn()) ? model : [])) {
    const col = md.color || '#e11d48';
    g.globalAlpha = md.opacity ?? 1;
    g.strokeStyle = col;
    g.fillStyle = col;
    g.lineWidth = Math.max(1, (md.width || 1) * s * 0.7);
    if (md.type === 'whiteout') {
      const a = P(md.x, md.y);
      const b = P(md.x + md.w, md.y + md.h);
      g.globalAlpha = 1;
      g.fillStyle = md.color || '#ffffff';
      g.fillRect(Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1]));
    } else if (md.type === 'rect') {
      const a = P(md.x, md.y);
      const b = P(md.x + md.w, md.y + md.h);
      const x = Math.min(a[0], b[0]);
      const y = Math.min(a[1], b[1]);
      const w = Math.abs(b[0] - a[0]);
      const hh = Math.abs(b[1] - a[1]);
      if (md.fill) g.fillRect(x, y, w, hh); else g.strokeRect(x, y, w, hh);
    } else if (md.type === 'ellipse') {
      const c2 = P(md.x + md.w / 2, md.y + md.h / 2);
      g.beginPath();
      g.ellipse(c2[0], c2[1], Math.abs(md.w / 2) * s, Math.abs(md.h / 2) * s, 0, 0, Math.PI * 2);
      if (md.fill) g.fill(); else g.stroke();
    } else if (md.type === 'mark') {
      const yy = md.y + (md.kind === 'strike' ? md.h * 0.55 : md.h * 0.92);
      const a = P(md.x, yy);
      const b = P(md.x + md.w, yy);
      g.beginPath();
      g.moveTo(a[0], a[1]);
      g.lineTo(b[0], b[1]);
      g.stroke();
    } else if (Array.isArray(md.points) && md.points.length) {
      if (md.type === 'highlight') {
        g.globalAlpha = md.opacity ?? 0.35;
        g.lineWidth = Math.max(2, (md.width || 8) * s * 0.7);
      }
      g.beginPath();
      md.points.forEach((p, i) => {
        const q = P(p.x, p.y);
        if (i) g.lineTo(q[0], q[1]); else g.moveTo(q[0], q[1]);
      });
      g.stroke();
    } else if (md.type === 'text') {
      const a = P(md.x, md.y);
      const fs = Math.max(6, (md.fontSize || 12) * s);
      g.font = `${fs}px "Noto Sans SC", "Microsoft YaHei", sans-serif`;
      g.fillText(String(md.text || ''), a[0], a[1] + fs * 0.9);
    }
  }
  g.globalAlpha = 1;
  paintPreviewExtras(g, pageNoOf(spec), ov, page);
}

/* 水印 / 页码 / 贝茨是导出时才画在纸上的，预览里按当前选项示意一遍，
   免得导出后才发现压在正文上 */
function pageNoOf(spec) {
  const i = S.pages.indexOf(spec);
  return i < 0 ? 1 : i + 1;
}
/* 装订边示意色记住上次选择（只影响预览，不影响导出） */
try {
  const gtInit = $('#gutter-tint');
  const gtSaved = localStorage.getItem('pdfs_gutter_tint');
  if (gtInit && gtSaved) gtInit.value = gtSaved;
  gtInit?.addEventListener('change', () => {
    try { localStorage.setItem('pdfs_gutter_tint', gtInit.value); } catch {}
  });
} catch {}

function paintPreviewExtras(g, pageNo, ov, page = null) {
  if (epOrig) return;
  const total = S.pages.length;
  const W = ov.width;
  const H = ov.height;
  const wmAltRange = parseRange(($('#wm-range2')?.value || '').trim(), total);
  const wmAltText = ($('#wm-text2')?.value || '').trim();
  const wmAltHit = !!(wmAltText && wmAltRange.includes(pageNo - 1));
  const wmText = wmAltHit ? wmAltText : ($('#wm-text')?.value || '').trim();
  if (wmText && $('#opt-wm')?.checked) {
    const size = +($('#wm-size')?.value || 36);
    const alpha = (+($('#wm-alpha')?.value || 12)) / 100;
    const angle = +($('#wm-angle')?.value ?? 45);
    const tile = !!$('#wm-tile')?.checked;
    g.save();
    g.globalAlpha = alpha;
    g.fillStyle = '#9ca3af';
    g.font = `600 ${Math.max(7, size * (W / 595))}px "Noto Sans SC", "Microsoft YaHei", sans-serif`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    const rad = (-angle * Math.PI) / 180;
    const put = (cx, cy) => {
      g.save();
      g.translate(cx, cy);
      g.rotate(rad);
      g.fillText(wmText, 0, 0);
      g.restore();
    };
    const wmPos = $('#wm-pos')?.value || 'center';
    if (tile) {
      for (let iy = -1; iy <= 1; iy++) for (let ix = -1; ix <= 1; ix++) put(W / 2 + ix * W * 0.5, H / 2 + iy * H * 0.32);
    } else if (wmPos === 'corners') {
      const mx = W * 0.24;
      const my = H * 0.18;
      put(mx, my); put(W - mx, my); put(mx, H - my); put(W - mx, H - my);
    } else if (wmPos === 'diag') {
      put(W * 0.3, H * 0.7);
      put(W * 0.7, H * 0.3);
    } else {
      put(W / 2, H / 2);
    }
    g.restore();
  }
  /* 图片水印：和导出用同一套参数（宽度百分比 / 透明度 / 角度 / 平铺 / 页码范围） */
  syncIwmImg();
  const iwmRange = parseRange(($('#iwm-range')?.value || '').trim(), total);
  const iwmIn = !iwmRange.length || iwmRange.includes(pageNo - 1);
  if (S.imgWm && iwmImg && iwmImg.naturalWidth && iwmIn) {
    const pct = Math.max(5, +($('#iwm-scale')?.value ?? 28) || 28) / 100;
    const alpha = Math.max(0.03, (+($('#iwm-alpha')?.value ?? 10) || 10) / 100);
    const ang = ((-(+($('#iwm-angle')?.value ?? -30) || 0)) * Math.PI) / 180;
    const rep = !!$('#iwm-repeat')?.checked;
    const iw = Math.max(6, W * pct);
    const ih = iw * (iwmImg.naturalHeight / iwmImg.naturalWidth || 1);
    const put = (cx, cy) => {
      g.save();
      g.translate(cx, cy);
      g.rotate(ang);
      g.drawImage(iwmImg, -iw / 2, -ih / 2, iw, ih);
      g.restore();
    };
    g.save();
    g.globalAlpha = alpha;
    if (rep) {
      for (let y = -ih; y < H + ih; y += ih * 2.2) for (let x = -iw; x < W + iw; x += iw * 1.6) put(x, y);
    } else {
      put(W / 2, H / 2);
    }
    g.restore();
  }
  /* 图片水印实际尺寸：让人一眼知道这枚水印在纸面上有多大 */
  if (S.imgWm && iwmIn) {
    const pct = Math.max(5, +($('#iwm-scale')?.value ?? 28) || 28) / 100;
    const vpW = page ? page.getViewport({ scale: 1 }).width : 595;
    const ptW = Math.round(vpW * pct);
    const ptH = Math.round(ptW * ((iwmImg && iwmImg.naturalHeight / iwmImg.naturalWidth) || 1));
    g.save();
    g.globalAlpha = 0.95;
    g.fillStyle = '#0e7490';
    g.font = `600 ${Math.max(6, 8 * (W / 595))}px system-ui, sans-serif`;
    g.textAlign = 'right';
    g.textBaseline = 'bottom';
    const iwmAlphaPct = Math.round(Math.max(3, (+($('#iwm-alpha')?.value ?? 10) || 10)));
    g.fillText(`图水印 ${ptW}×${ptH}pt · ${iwmAlphaPct}%`, W * 0.95, H * 0.97);
    g.restore();
  }
  /* 图片水印设了页码范围时，没被盖到的页标一下，免得以为漏了 */
  if (S.imgWm && iwmRange.length && !iwmIn) {
    g.save();
    g.globalAlpha = 0.9;
    g.fillStyle = '#b45309';
    g.font = `600 ${Math.max(6, 9 * (W / 595))}px "Noto Sans SC", "Microsoft YaHei", sans-serif`;
    g.textAlign = 'left';
    g.textBaseline = 'top';
    g.fillText('无水印', W * 0.05, H * 0.03);
    g.restore();
  }
  const start = Math.max(0, +($('#pn-start')?.value ?? 1) || 0);
  const pnFrom = pnFromIdx();
  const pnSkipOn = !!$('#pn-skip')?.checked;
  const n = pnSkipOn ? pageNo - 1 + start : pageNo - 1 - pnFrom + start;
  const totalN = Math.max(start, pnSkipOn ? total + start - 1 : total - pnFrom + start - 1);
  const pnPar = $('#pn-parity')?.value || 'all';
  const parHit = pnPar === 'all' || (pnPar === 'odd' ? (pageNo - 1) % 2 === 0 : (pageNo - 1) % 2 === 1);
  const pnNoFirst = !!$('#pn-no-first')?.checked;
  const pnNoLast = !!$('#pn-no-last')?.checked;
  const pnMuted = (pnNoFirst && pageNo === 1) || (pnNoLast && pageNo === total);
  const pnNoThis = pnNoPageSet.has(pageNo - 1);
  const pairRng = parseRange(($('#pn-pair-range')?.value || '').trim(), total);
  const pairNarrow = pairRng.length > 0 && pairRng.length < total;
  const pairOut = pairNarrow && !pairRng.includes(pageNo - 1);
  if ($('#opt-pn')?.checked && parHit && pageNo - 1 >= pnFrom && !pnMuted && !pnNoThis && !pairOut) {
    const fmt = ($('#pn-format')?.value || '').trim() || '{n} / {total}';
    const pnStyle = $('#pn-style')?.value || 'arabic';
    const styleTag = { arabic: '数字', cn: '中文', roman: '罗马', 'roman-lower': '小写罗马', alpha: '字母' }[pnStyle] || '';
    const txt = fmt.replace(/\{n\}/g, fmtPageNo(n, pnStyle)).replace(/\{total\}/g, fmtPageNo(totalN, pnStyle)).replace(/\{label\}/g, pageLabelTxt[pageNo - 1] || fmtPageNo(n, pnStyle)) + (pnStyle === 'arabic' ? '' : ` · ${styleTag}`);
    const posRaw = $('#pn-pos')?.value || 'bottom-center';
    let pos = posRaw === 'mirror' ? ((pageNo - 1) % 2 === 0 ? 'bottom-right' : 'bottom-left')
      : posRaw === 'book' ? ((pageNo - 1) % 2 === 0 ? 'bottom-center' : 'top-center') : posRaw;
    if (gutterGapPt() > 0 && $('#pn-avoid-gutter')?.checked) {
      const gs = GUTTER_SIDE_NOW() === 'alternate' ? ((pageNo - 1) % 2 === 0 ? 'left' : 'right') : GUTTER_SIDE_NOW();
      const sideNow = pos === 'bottom-left' || pos === 'top-left' ? 'left' : pos === 'bottom-right' || pos === 'top-right' ? 'right' : '';
      const topNow = pos === 'top-left' || pos === 'top-right' || pos === 'top-center';
      if (sideNow && sideNow === gs) pos = `${topNow ? 'top' : 'bottom'}-${gs === 'left' ? 'right' : 'left'}`;
    }
    g.save();
    const pnSz = Math.max(4, Math.min(36, +$('#pn-size')?.value || 10));
    g.globalAlpha = 0.85;
    g.fillStyle = $('#pn-color')?.value || '#6b7280';
    g.font = `${Math.max(6, pnSz * (W / 595))}px "Noto Sans SC", "Microsoft YaHei", sans-serif`;
    g.textBaseline = 'middle';
    const mx = W * 0.05;
    const my = H * 0.035;
    if ($('#pn-halo')?.checked) {
      const hw = g.measureText(txt).width;
      const hh = Math.max(6, pnSz * (W / 595)) * 1.6;
      const hx = pos === 'bottom-right' || pos === 'top-right' ? W - mx - hw : pos === 'bottom-left' || pos === 'top-left' ? mx : W / 2 - hw / 2;
      const hy = pos === 'top-center' || pos === 'top-right' || pos === 'top-left' ? my - hh / 2 : H - my - hh / 2;
      const rr = pnHaloR();
      g.save();
      g.globalAlpha = pnHaloOp();
      g.fillStyle = $('#pn-halo-color')?.value || '#ffffff';
      g.beginPath();
      if (rr > 0 && g.roundRect) g.roundRect(hx - 3, hy, hw + 6, hh, rr);
      else g.rect(hx - 3, hy, hw + 6, hh);
      g.fill();
      if ($('#pn-halo-bd')?.checked) {
        g.globalAlpha = Math.min(1, pnHaloOp() + 0.1);
        g.strokeStyle = $('#pn-halo-bd-color')?.value || '#c9ced6';
        g.lineWidth = Math.max(0.4, (+$('#pn-halo-bd-w')?.value || 0.6) * (W / 595));
        g.stroke();
      }
      g.restore();
    }
    if (pos === 'top-center') { g.textAlign = 'center'; g.fillText(txt, W / 2, my); }
    else if (pos === 'top-right') { g.textAlign = 'right'; g.fillText(txt, W - mx, my); }
    else if (pos === 'top-left') { g.textAlign = 'left'; g.fillText(txt, mx, my); }
    else if (pos === 'bottom-right') { g.textAlign = 'right'; g.fillText(txt, W - mx, H - my); }
    else if (pos === 'bottom-left') { g.textAlign = 'left'; g.fillText(txt, mx, H - my); }
    else { g.textAlign = 'center'; g.fillText(txt, W / 2, H - my); }
    if ($('#pn-outline')?.checked) {
      /* 描边字预览：白描边压在字外围，看着比真导出略细一点，够判断 */
      g.save();
      g.globalAlpha = 0.85;
      g.strokeStyle = $('#pn-outline-color')?.value || '#ffffff';
      g.lineWidth = Math.max(1, Math.max(0.1, +$('#pn-outline-w')?.value || 0.5) * 2 * (W / 595));
      g.lineJoin = 'round';
      const ox = pos === 'bottom-right' || pos === 'top-right' ? W - mx : pos === 'bottom-left' || pos === 'top-left' ? mx : W / 2;
      const oy = pos === 'top-center' || pos === 'top-right' || pos === 'top-left' ? my : H - my;
      g.textAlign = pos === 'bottom-right' || pos === 'top-right' ? 'right' : pos === 'bottom-left' || pos === 'top-left' ? 'left' : 'center';
      g.strokeText(txt, ox, oy);
      g.restore();
    }
    g.restore();
  }
  const batesRng = parseRange(($('#bates-range')?.value || '').trim(), total);
  const batesNarrow = batesRng.length && batesRng.length < total;
  const batesIn = (!batesNarrow || batesRng.includes(pageNo - 1)) && !pairOut;
  if ($('#opt-bates')?.checked && batesIn) {
    const prefix = ($('#bates-prefix')?.value || '').trim();
    const bstart = +($('#bates-start')?.value || 1) || 1;
    const bpad = Math.max(2, Math.min(9, +($('#bates-pad')?.value || 6) || 6));
    // 范围 + 重新起号：3-10 页从 0001 开始，而不是 0003
    const inRange = batesNarrow;
    const bnum = inRange && $('#bates-range-reset')?.checked ? Math.max(0, batesRng.indexOf(pageNo - 1)) : pageNo - 1;
    const txt = `${prefix}${String(bstart + Math.max(0, bnum)).padStart(bpad, '0')}`;
    const k = W / 595;
    const bposCfg = $('#bates-pos')?.value || 'bottom-right';
    let bpos = bposCfg;
    if (gutterGapPt() > 0 && $('#pn-avoid-gutter')?.checked) {
      const gs = GUTTER_SIDE_NOW() === 'alternate' ? ((pageNo - 1) % 2 === 0 ? 'left' : 'right') : GUTTER_SIDE_NOW();
      const sideNow = bpos === 'bottom-left' || bpos === 'top-left' ? 'left' : 'right';
      if (sideNow === gs) bpos = gs === 'left' ? (bpos === 'top-left' ? 'top-right' : 'bottom-right') : 'bottom-left';
    }
    /* book：奇下偶上，双面装订后都落在切口一侧 */
    if (bpos === 'book') bpos = (pageNo - 1) % 2 === 0 ? 'bottom-right' : 'top-right';
    const bx = bpos === 'bottom-left' || bpos === 'top-left' ? 28 * k : bpos === 'bottom-center' ? W / 2 : W - 28 * k;
    const byPos = bpos === 'top-right' || bpos === 'top-left' ? 22 * k : H - 18 * k;
    g.save();
    const btSz = Math.max(4, Math.min(36, +$('#bates-size')?.value || 9));
    g.globalAlpha = 0.9;
    g.fillStyle = $('#bates-color')?.value || '#111827';
    g.font = `${Math.max(6, btSz * k)}px "Menlo", monospace`;
    g.textAlign = bpos === 'bottom-left' || bpos === 'top-left' ? 'left' : bpos === 'bottom-center' ? 'center' : 'right';
    g.textBaseline = 'alphabetic';
    if ($('#bates-outline')?.checked) {
      g.save();
      g.globalAlpha = 0.9;
      g.strokeStyle = $('#bates-outline-color')?.value || '#ffffff';
      g.lineWidth = Math.max(1, Math.max(0.1, +$('#pn-outline-w')?.value || 0.5) * 2 * k);
      g.lineJoin = 'round';
      g.textAlign = g.textAlign;
      g.strokeText(txt, bx, byPos);
      g.restore();
    }
    g.fillText(txt, bx, byPos);
    g.restore();
    g.save();
    g.globalAlpha = 0.9;
    g.fillStyle = '#111827';
    g.font = `600 ${Math.max(6, 8 * k)}px "Noto Sans SC", "Microsoft YaHei", sans-serif`;
    g.textAlign = 'left';
    g.textBaseline = 'bottom';
    const rngTxt = inRange ? ` · 第 ${batesRng[0] + 1}-${batesRng[batesRng.length - 1] + 1} 页` : '';
    g.fillText(`贝茨 ${bpad} 位 · ${{ 'bottom-right': '右下', 'bottom-left': '左下', 'bottom-center': '居中', 'top-right': '右上', 'top-left': '左上', 'book': '上下交错' }[bposCfg] || '右下'}${rngTxt}`, W * 0.05, H * 0.97);
    g.restore();
    if (!batesIn) {
      g.save();
      g.globalAlpha = 0.9;
      g.fillStyle = '#b45309';
      g.font = `600 ${Math.max(6, 9 * k)}px "Noto Sans SC", "Microsoft YaHei", sans-serif`;
      g.textAlign = 'left';
      g.textBaseline = 'top';
      g.fillText('不在编号范围', W * 0.05, H * 0.03);
      g.restore();
    }
  } else if ($('#opt-bates')?.checked && !batesIn) {
    g.save();
    g.globalAlpha = 0.9;
    g.fillStyle = '#b45309';
    g.font = `600 ${Math.max(6, 9 * (W / 595))}px "Noto Sans SC", "Microsoft YaHei", sans-serif`;
    g.textAlign = 'left';
    g.textBaseline = 'top';
    g.fillText(`不在编号范围（第 ${batesRng[0] + 1}-${batesRng[batesRng.length - 1] + 1} 页）`, W * 0.05, H * 0.03);
    g.restore();
  }
  /* 右上角标一下本页有几条批注，核对分布时不用来回翻清单 */
  const cntA = (S.pages[pageNo - 1]?.model || []).filter((m) => m.type !== 'field' && m.type !== 'link' && m.type !== 'measure').length;
  if (cntA) {
    g.save();
    g.fillStyle = '#1a6dff';
    g.font = `600 ${Math.max(6, 9 * (W / 595))}px "Noto Sans SC", "Microsoft YaHei", sans-serif`;
    g.textAlign = 'right';
    g.textBaseline = 'top';
    g.fillText(`批注 ${cntA}`, W * 0.95, H * 0.03);
    g.restore();
  }
  /* 左上角标一下文字水印的实际参数，核对字号/角度时不用回头翻设置 */
  if (wmText && $('#opt-wm')?.checked) {
    const wSize = +($('#wm-size')?.value || 36);
    const wAng = +($('#wm-angle')?.value ?? 45);
    const wTile = $('#wm-tile')?.checked ? '平铺' : '居中';
    g.save();
    g.globalAlpha = 0.9;
    g.fillStyle = '#7c3aed';
    g.font = `600 ${Math.max(6, 8 * (W / 595))}px "Noto Sans SC", "Microsoft YaHei", sans-serif`;
    g.textAlign = 'left';
    g.textBaseline = 'top';
    g.fillText(`水印 ${wSize}pt ${wAng}° ${wTile}`, W * 0.05, H * 0.03);
    g.restore();
  }
  /* 装订边与裁切标记：按 pt 换算成预览像素，示意最终页面长什么样 */
  const pw = page ? page.getViewport({ scale: 1 }).width : 595;
  const k = W / (pw || 595);
  const MM2PT = 2.8346456693;
  /* 左下角标本页尺寸（按当前旋转后的视口算，单位 mm） */
  if (page) {
    const vpS = page.getViewport({ scale: 1 });
    const mmW = Math.round((vpS.width * 25.4) / 72);
    const mmH = Math.round((vpS.height * 25.4) / 72);
    g.save();
    g.globalAlpha = 0.9;
    g.fillStyle = '#64748b';
    g.font = `600 ${Math.max(6, 8.5 * (W / 595))}px "Noto Sans SC", "Microsoft YaHei", sans-serif`;
    g.textAlign = 'left';
    g.textBaseline = 'bottom';
    g.fillText(`${mmW}×${mmH}mm`, W * 0.05, H * 0.97);
    g.restore();
  }

  if ($('#opt-gutter')?.checked) {
    const mm = Math.max(0, +($('#gutter-mm')?.value || 0) || 0);
    const sideRaw = $('#gutter-side')?.value || 'left';
    const side = sideRaw === 'alternate' ? ((pageNo - 1) % 2 === 0 ? 'left' : 'right') : sideRaw;
    const gutRange = parseRange(($('#gutter-range')?.value || '').trim(), total);
    const gutPar = $('#gutter-parity')?.value || 'all';
    const gutIn = (!gutRange.length || gutRange.includes(pageNo - 1))
      && (gutPar === 'all' || (gutPar === 'odd' ? (pageNo - 1) % 2 === 0 : (pageNo - 1) % 2 === 1));
    if (mm > 0 && gutIn) {
      const gw = Math.max(2, mm * MM2PT * k);
      g.save();
      const tintMap = { gray: '148,163,184', blue: '96,165,250', green: '110,231,183', amber: '251,191,36' };
      const tintKey = $('#gutter-tint')?.value || 'gray';
      g.fillStyle = `rgba(${tintMap[tintKey] || tintMap.gray},0.35)`;
      g.fillRect(side === 'right' ? W - gw : 0, 0, gw, H);
      g.strokeStyle = 'rgba(100,116,139,0.9)';
      g.lineWidth = 1;
      g.setLineDash([3, 3]);
      const lx = side === 'right' ? W - gw : gw;
      g.beginPath();
      g.moveTo(lx, 0);
      g.lineTo(lx, H);
      g.stroke();
      g.save();
      g.translate(side === 'right' ? W - gw / 2 : gw / 2, H / 2);
      g.rotate(-Math.PI / 2);
      g.fillStyle = '#475569';
      g.font = `600 ${Math.max(5, 7 * (W / 595))}px system-ui, sans-serif`;
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText(`装订边 ${mm}mm`, 0, 0);
      g.restore();
      g.restore();

      /* 装订边吃掉一角时，把页码/贝茨的落点标出来，免得导出后才发现被折进书脊 */
      if ($('#pn-avoid-gutter')?.checked) {
        const gsNow = side;
        const marks = [];
        const pnOn = $('#opt-pn')?.checked;
        const btOn = $('#opt-bates')?.checked;
        const pnSide = (() => {
          const p = $('#pn-pos')?.value || 'bottom-center';
          if (p === 'bottom-left' || p === 'top-left') return 'left';
          if (p === 'bottom-right' || p === 'top-right') return 'right';
          if (p === 'mirror') return (pageNo - 1) % 2 === 0 ? 'right' : 'left';
          return '';
        })();
        if (pnOn && pnSide) marks.push({ side: pnSide, label: '页码' });
        const bSide = (() => {
          const b = $('#bates-pos')?.value || 'bottom-right';
          return b === 'bottom-left' ? 'left' : 'right';
        })();
        if (btOn) marks.push({ side: bSide, label: '贝茨' });
        const moved = marks.filter((m) => m.side === gsNow);
        if (moved.length) {
          const toLeft = gsNow !== 'left';
          const cx = toLeft ? 28 * k : W - 28 * k;
          const pTop = (() => {
            const p = $('#pn-pos')?.value || 'bottom-center';
            return p === 'top-left' || p === 'top-right' || p === 'top-center';
          })();
          const bTop = (() => {
            const b = $('#bates-pos')?.value || 'bottom-right';
            if (b === 'top-left' || b === 'top-right') return true;
            if (b === 'book') return (pageNo - 1) % 2 === 1;
            return false;
          })();
          const anyTop = (pnOn && pTop) || (btOn && bTop);
          const cy = anyTop ? 18 * k : H - 18 * k;
          epMarkHit = { x: cx, y: cy, r: Math.max(10, 12 * k) };
          g.save();
          g.globalAlpha = 0.95;
          g.strokeStyle = '#0f766e';
          g.fillStyle = 'rgba(15,118,110,0.12)';
          g.lineWidth = 1.2;
          g.setLineDash([3, 2]);
          g.beginPath();
          g.arc(cx, cy, 9 * k, 0, Math.PI * 2);
          g.fill();
          g.stroke();
          g.setLineDash([]);
          g.beginPath();
          g.moveTo(cx + (toLeft ? 14 : -14) * k, cy);
          g.lineTo(cx + (toLeft ? 4 : -4) * k, cy);
          g.lineTo(cx + (toLeft ? 8 : -8) * k, cy - 4 * k);
          g.moveTo(cx + (toLeft ? 4 : -4) * k, cy);
          g.lineTo(cx + (toLeft ? 8 : -8) * k, cy + 4 * k);
          g.stroke();
          g.fillStyle = '#0f766e';
          g.font = `600 ${Math.max(6, 8 * k)}px "Noto Sans SC", "Microsoft YaHei", sans-serif`;
          g.textAlign = toLeft ? 'left' : 'right';
          g.textBaseline = 'middle';
          g.fillText(`${moved.map((m) => m.label).join(' / ')}移到外侧 · 让开 ${mm}mm`, toLeft ? cx + 18 * k : cx - 18 * k, cy);
          g.restore();
        }
      }
    }
  }
  if ($('#opt-cropmark')?.checked) {
    const off = 3 * MM2PT * k;
    const len = 5 * MM2PT * k;
    g.save();
    g.strokeStyle = '#111827';
    g.lineWidth = 1;
    const seg = (x1, y1, x2, y2) => { g.beginPath(); g.moveTo(x1, y1); g.lineTo(x2, y2); g.stroke(); };
    seg(off, 0, off, len);
    seg(off, H - len, off, H);
    seg(W - off, 0, W - off, len);
    seg(W - off, H - len, W - off, H);
    seg(0, off, len, off);
    seg(W - len, off, W, off);
    seg(0, H - off, len, H - off);
    seg(W - len, H - off, W, H - off);
    g.restore();
  }
}

/* 预览用的图片水印位图：按 name+字节长度做键，换图才重建 */
let iwmImg = null;
let iwmImgKey = '';
function syncIwmImg() {
  const key = S.imgWm ? `${S.imgWm.name}:${S.imgWm.bytes.length}` : '';
  if (key === iwmImgKey) return;
  iwmImgKey = key;
  iwmImg = null;
  if (!S.imgWm) return;
  const url = URL.createObjectURL(new Blob([S.imgWm.bytes], { type: S.imgWm.mime }));
  const im = new Image();
  im.onload = () => {
    iwmImg = im;
    URL.revokeObjectURL(url);
    if ($('.rb-tab.active')?.dataset.tab === 'export') updateExportPrev();
  };
  im.src = url;
}

$('#thumb-filter')?.addEventListener('change', (e) => {
  thumbFilter = e.target.value;
  localStorage.setItem('pdfs_thumb_filter', thumbFilter);
  const n = applyThumbFilter();
  toast(thumbFilter === 'all' ? '显示全部页' : `只看${thumbFilter === 'annot' ? '有批注' : '未解决'}的页：${n} 页`, 'ok');
  /* 当前页被过滤掉时，自动跳到第一个命中的页，免得右侧还是看不见的那页 */
  if (thumbFilter !== 'all' && n > 0) {
    const vis = $$('#thumb-list .thumb').findIndex((t) => !t.classList.contains('hidden'));
    const curHidden = $$('#thumb-list .thumb')[S.cur]?.classList.contains('hidden');
    if (vis >= 0 && curHidden) showPage(vis);
  }
});

/* 导出面板里任何选项变动都刷新摘要（面板整体委托，省得逐个绑） */
document.querySelector('.rb-panel[data-panel="export"]')?.addEventListener('change', () => updateExportSum());

$('#opt-annots').addEventListener('change', () => {});
$('#opt-syncpage').addEventListener('change', (e) => {
  S.syncPage = e.target.checked;
  toast(S.syncPage ? '滚动时会自动切到最靠中间的页' : '已关闭滚动同步当前页');
});

/* ================= 功能区切换 ================= */
/* 折叠功能区：点标题栏按钮或双击标签，整块 ribbon 收起来，文档区吃满窗口 */
function applyRibbon(collapsed) {
  document.body.classList.toggle('ribbon-collapsed', collapsed);
  const btn = $('#btn-ribbon');
  btn.textContent = collapsed ? '展开工具栏' : '折叠工具栏';
  btn.title = collapsed ? '展开功能区（也可双击标签）' : '折叠功能区（也可双击任意标签），把整块高度让给文档';
  localStorage.setItem('pdfs_ribbon', collapsed ? '0' : '1');
}
const ribbonCollapsed = () => document.body.classList.contains('ribbon-collapsed');
$('#btn-ribbon').addEventListener('click', () => applyRibbon(!ribbonCollapsed()));
$$('.rb-tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    if (ribbonCollapsed()) applyRibbon(false);
    $$('.rb-tab').forEach((t) => t.classList.toggle('active', t === tab));
    $$('.rb-panel').forEach((p) => p.classList.toggle('active', p.dataset.panel === tab.dataset.tab));
    if (tab.dataset.tab === 'export') updateExportSum();
    try { localStorage.setItem('pdfs_rb_tab', tab.dataset.tab); } catch {}
  });
  tab.addEventListener('dblclick', () => applyRibbon(!ribbonCollapsed()));
});
applyRibbon(localStorage.getItem('pdfs_ribbon') === '0');
(function restoreTab() {
  let t = null;
  try { t = localStorage.getItem('pdfs_rb_tab'); } catch {}
  if (!t || t === 'home') return;
  const btn = $(`.rb-tab[data-tab="${t}"]`);
  if (btn) btn.click();
})();

/* 左侧页面栏折叠：折叠时把网格第一列压成 0，侧栏仍留在网格里
   （直接 display:none 会让页面区掉进那一列，跟功能区折叠踩过同一个坑） */
function applySide(collapsed) {
  document.body.classList.toggle('side-collapsed', collapsed);
  const b = $('#btn-side');
  if (b) {
    b.textContent = collapsed ? '展开页面侧栏' : '折叠页面侧栏';
    b.title = collapsed ? '展开左侧页面栏' : '折叠左侧页面栏，把宽度让给文档（再点一次展开）';
  }
  localStorage.setItem('pdfs_side', collapsed ? '0' : '1');
}
$('#btn-side').addEventListener('click', () => {
  if (matchMedia('(max-width:700px)').matches) document.body.classList.toggle('mobile-sidebar-open');
  else applySide(!document.body.classList.contains('side-collapsed'));
});
applySide(localStorage.getItem('pdfs_side') === '0');
$('#btn-insert-img').addEventListener('click', () => {
  setTool('image');
  $('#img-input').click();
});

/* ================= 文档级工具（WPS 对应功能） ================= */
/** 用给定字节整体替换当前文档 */
async function setDocument(bytes, name) {
  const id = `d${++docSeq}`;
  const pdf = await V.openDocument(bytes);
  releasePdfCache();
  S.docs.clear();
  S.docs.set(id, { bytes, name });
  S.pdfs.set(id, pdf);
  await registerForm(id, bytes);
  S.pages = [];
  for (let i = 0; i < pdf.numPages; i++) {
    S.pages.push({ id: `p${++pageSeq}`, docId: id, index: i, extraRot: 0, model: [] });
  }
  S.cur = 0;
  S.zoom = 1;
  S.viewMode = 'page';
  if (S.thumbSel) { S.thumbSel.clear(); paintThumbSel(); }
  S.searchIndex = null;
  S.searchHits = [];
  S.searchAt = -1;
  lowPageSet.clear();
  diffMarks.clear();
  diffWhy.clear();
  pnNoPageSet.clear();
  S.title = name;
  S.bookmarks = await outlinePages(pdf,0);
  $('#doc-name').textContent = name;
  document.title = `${name} · PDF Studio`;
  $('#empty-hint').hidden = true;
  $('#form-count').textContent = '0';
  resetDocMeta(name);
  srcMeta = { created: '', modified: '' };
  await renderThumbs();
  await loadPageLabels(bytes);
  await showPage(0, { noSave: true });
  markDirty();
  scanLowPages().catch(() => {});
  wireRangeChecks();
  loadTxtOpts();
}

/** 把烘焙后的 PDF 每页渲染成图片 */
async function pagesToImages(bytes, { scale = 1.5, mime = 'image/png', quality } = {}) {
  const pdf = await V.openDocument(bytes);
  const out = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const vp = page.getViewport({ scale: 1 });
    const cv = document.createElement('canvas');
    await V.renderPage(page, cv, scale, 0, 1);
    const blob = await new Promise((res) => cv.toBlob(res, mime, quality));
    out.push({ bytes: new Uint8Array(await blob.arrayBuffer()), w: vp.width, h: vp.height });
  }
  return out;
}

const needDoc = () => { if (!S.pages.length) { toast('先新建或打开一个文档'); return false; } return true; };
/* 统一失败出口（原来 40 处 handler 各抄一遍 console.error + toast） */
const fail = (e, prefix = '失败') => { console.error(e); toast(`${prefix}：${e && e.message ? e.message : e}`, 'err'); };

/* 按「全部/奇数页/偶数页」下拉取页序号（0 基）；全部页返回 null 表示不筛选 */
function parityIdx() {
  const mode = $('#page-parity') ? $('#page-parity').value : 'all';
  if (mode === 'all') return null;
  const out = [];
  for (let i = 0; i < S.pages.length; i++) if ((i % 2 === 0) === (mode === 'odd')) out.push(i);
  return out;
}

/* 烘焙当前文档 → 交给 fn 变换 → 用结果替换当前文档（名字默认沿用，可覆盖） */
async function bakeAndSet(fn, name = null, opts = undefined) {
  const out = await fn(await bakePdf(opts));
  await setDocument(out, name || currentName());
  return out;
}

/* ---------- 图片转 PDF ---------- */
async function imagesAsDocument(files) {
  if (imageImportBusy) return toast('图片正在处理，请稍候。');
  imageImportBusy = true;
  try {
    toast('正在合成 ' + files.length + ' 张图片…');
    const items = [];
    for (const file of files) {
      const image = await readInsertImage(file);
      const bytes = Uint8Array.from(atob(image.src.split(',')[1]), ch => ch.charCodeAt(0));
      items.push({ bytes, type: 'image/png' });
    }
    const bytes = await T.imagesToPdf(items, { size: $('#resize-size').value || 'A4' });
    await setDocument(bytes, '图片合成.pdf');
    toast('已生成 ' + items.length + ' 页', 'ok');
  } catch (e) { fail(e, '合成失败'); }
  finally { imageImportBusy = false; }
}
$('#btn-img2pdf').addEventListener('click', () => {
  pickFiles('image/png,image/jpeg,image/webp,image/gif,image/bmp', true, imagesAsDocument);
});

/* ---------- 页眉页脚 ---------- */
$('#btn-hf').addEventListener('click', async () => {
  if (!needDoc()) return;
  const pos = $('#hf-pos').value;
  let header = '';
  let footer = '';
  if (pos !== 'footer') header = (await dialog({ title: '页眉文字', sub: '显示在每页顶部（留空则不加）；可用 {n} 页码、{total} 总页数', value: '' })) || '';
  if (pos !== 'header') footer = (await dialog({ title: '页脚文字', sub: '显示在每页底部，可用 {n} 表示页码、{total} 总页数（留空则不加）', value: '' })) || '';
  if (!header && !footer) return;
  try {
    const align = $('#hf-align')?.value || 'center';
    const parity = $('#hf-parity')?.value || 'all';
    const size = Math.max(6, Math.min(24, +($('#hf-size')?.value || 10) || 10));
    const color = $('#hf-color')?.value || '#6b7280';
    const rngTxt = ($('#hf-range')?.value || '').trim();
    const picked = rngTxt ? parseRange(rngTxt, S.pages.length) : null;
    const range = picked && picked.length && picked.length < S.pages.length ? picked : null;
    await bakeAndSet((b) => T.headerFooter(b, { header, footer, size, color, align, parity, range }), null, { watermark: false, pageno: false });
    const bits = [];
    if (align !== 'center') bits.push(align === 'left' ? '靠左' : '靠右');
    if (parity !== 'all') bits.push(parity === 'odd' ? '只奇数页' : '只偶数页');
    if (range) bits.push(`第 ${range[0] + 1}-${range[range.length - 1] + 1} 页`);
    toast(`页眉页脚已应用${bits.length ? `（${bits.join(' · ')}）` : ''}`, 'ok');
  } catch (e) { fail(e); }
});

/* 去掉页眉页脚：给选中页的顶部/底部盖白条（文字仍在内容流里，只是被盖住） */
async function stripHeaderFooter(idxs) {
  if (!idxs || !idxs.length) return;
  const v = await dialog({
    title: '去掉页眉页脚',
    sub: `盖住选中 ${idxs.length} 页的顶部/底部边带。填“顶部,底部”毫米数（只填一个就上下一样）；文字还在原处，只是被白条盖住看不见`,
    value: '18,18'
  });
  if (v == null) return;
  const parts = String(v).split(/[,，、\s]+/).map((x) => parseFloat(x)).filter((n) => !isNaN(n));
  const topMm = Math.max(0, parts.length ? parts[0] : 18);
  const bottomMm = Math.max(0, parts.length > 1 ? parts[1] : topMm);
  if (!topMm && !bottomMm) return toast('顶部和底部都是 0，没有可盖的', 'err');
  const name = currentName();
  showBar(0, idxs.length);
  let done = 0;
  for (let n = 0; n < idxs.length; n++) {
    const at = idxs[n];
    const sp = S.pages[at];
    try {
      const src = S.docs.get(sp.docId);
      const one = await T.extractPagePdf(src.bytes, [sp.index]);
      const nb = await T.stripBands(one, { topMm, bottomMm });
      const id = `d${++docSeq}`;
      S.docs.set(id, { bytes: nb, name: `${baseName(name, '')}-p${at + 1}.pdf` });
      S.pdfs.delete(id);
      S.pages[at] = { ...sp, docId: id, index: 0 };
      pageSizeCache.clear();
      done++;
    } catch { /* 单页失败不影响其它页 */ }
    showBar(n + 1, idxs.length);
  }
  hideBar();
  await renderThumbs();
  await showPage(S.cur, { noSave: true });
  markDirty();
  updateExportSum();
  toast(done ? `已盖住 ${done} 页的页眉页脚（顶 ${topMm}mm / 底 ${bottomMm}mm）` : '这几页都没处理成功', done ? 'ok' : 'err');
}

/* ---------- 裁剪 ---------- */
$('#btn-crop').addEventListener('click', async () => {
  if (!needDoc()) return;
  const v = await dialog({ title: '裁剪', sub: '四边各裁掉多少毫米（当前页）', value: '5' });
  if (v == null) return;
  const mm = Math.max(0, parseFloat(v) || 0);
  if (!mm) return toast('请输入大于 0 的毫米数', 'err');
  try {
    await bakeAndSet((b) => T.cropPdf(b, { top: mm, right: mm, bottom: mm, left: mm }, [S.cur]));
    toast(`已裁掉四边各 ${mm}mm`, 'ok');
  } catch (e) { fail(e, '裁剪失败'); }
});

/* ---------- 页面尺寸 ---------- */
$('#btn-resize').addEventListener('click', async () => {
  if (!needDoc()) return;
  const key = $('#resize-size').value;
  const mode = $('#resize-mode').value;
  const [w, h] = T.SIZES[key];
  try {
    await bakeAndSet((b) => T.resizePdf(b, { width: w, height: h, mode }));
    toast(`已统一为 ${key}${mode === 'center' ? '（居中加白边）' : ''}`, 'ok');
  } catch (e) { fail(e); }
});

$('#btn-resize-custom').addEventListener('click', async () => {
  if (!needDoc()) return;
  const wmm = +$('#resize-w').value;
  const hmm = +$('#resize-h').value;
  if (!(wmm >= 10 && hmm >= 10)) { toast('请填宽和高（毫米，至少 10）', 'err'); return; }
  const mode = $('#resize-mode').value;
  try {
    await bakeAndSet((b) => T.resizePdf(b, { width: wmm * T.MM, height: hmm * T.MM, mode }));
    toast(`已统一为 ${wmm}×${hmm} mm${mode === 'center' ? '（居中加白边）' : ''}`, 'ok');
  } catch (e) { fail(e); }
});

/* ---------- 删空白页 ---------- */
$('#btn-unify').addEventListener('click', async () => {
  if (!needDoc()) return;
  const mode = $('#unify-mode').value;
  try {
    const bytes = await bakePdf();
    const r = await T.unifySizes(bytes, { mode });
    if (!r.changed) { toast(`所有页面已经是 ${Math.round(r.width)}×${Math.round(r.height)} pt`, 'ok'); return; }
    setDocument(r.bytes, currentName());
    toast(`已把 ${r.changed} 页统一成 ${Math.round(r.width)}×${Math.round(r.height)} pt`, 'ok');
  } catch (e) { fail(e, '统一尺寸失败'); }
});

$('#btn-delblank').addEventListener('click', async () => {
  if (!needDoc()) return;
  const blanks = [];
  for (let i = 0; i < S.pages.length; i++) {
    const spec = S.pages[i];
    if ((spec.model || []).length) continue;
    try {
      const pdf = await getPdf(spec.docId);
      const page = await pdf.getPage(spec.index + 1);
      const tc = await page.getTextContent();
      if (tc.items.some((it) => it.str && it.str.trim())) continue;
      const ops = await page.getOperatorList();
      const O = V.pdfjs.OPS;
      const draws = ops.fnArray.some((fn) => fn === O.paintImageXObject || fn === O.paintInlineImageXObject
        || fn === O.paintJpegXObject || fn === O.constructPath || fn === O.paintFormXObjectBegin);
      if (!draws) blanks.push(i);
    } catch { /* 读不出来就跳过 */ }
  }
  if (!blanks.length) return toast('没有找到空白页', 'ok');
  const ok = await confirmDialog('删除空白页', `共找到 ${blanks.length} 页空白（第 ${blanks.slice(0, 12).map((i) => i + 1).join(', ')}${blanks.length > 12 ? '…' : ''} 页），确认删除？`);
  if (!ok) return;
  const keep = S.pages.filter((_, i) => !blanks.includes(i));
  if (!keep.length) return toast('整份都是空白页，删完就没内容了', 'err');
  try {
    const bytes = await bakePdf({ subset: keep });
    await setDocument(bytes, currentName());
    toast(`已删除 ${blanks.length} 页空白`, 'ok');
  } catch (e) { fail(e); }
});

/* ---------- 压缩 ---------- */
$('#btn-compress').addEventListener('click', async () => {
  if (!needDoc()) return;
  const level = $('#cmp-level').value;
  const cfg = level === 'high' ? { scale: 2, quality: 0.92 } : level === 'low' ? { scale: 1.2, quality: 0.5 } : { scale: 1.6, quality: 0.72 };
  try {
    const baked = await bakePdf();
    const before = baked.length;
    const imgs = await pagesToImages(baked, { scale: cfg.scale, mime: 'image/jpeg', quality: cfg.quality });
    const out = await T.pdfFromJpegs(imgs);
    const after = out.length;
    if (after >= before) {
      return toast(`这份 PDF 主要是文字，转图片后反而更大（${(before / 1024).toFixed(0)}KB → ${(after / 1024).toFixed(0)}KB），已保留原样`, 'err');
    }
    await setDocument(out, currentName());
    const pct = before ? Math.round((1 - after / before) * 100) : 0;
    toast(`压缩完成：${(before / 1024).toFixed(0)}KB → ${(after / 1024).toFixed(0)}KB（${pct > 0 ? '-' + pct + '%' : '反而变大'}，文字层已转图片）`, 'ok');
  } catch (e) { fail(e, '压缩失败'); }
});

/* 瘦身质量档：高画质更清晰、更小优先压体积，0.72 是原来写死的默认值 */
const shrinkQ = () => {
  const v = +($('#shrink-q')?.value || 0.72);
  return Math.min(0.95, Math.max(0.3, Number.isFinite(v) ? v : 0.72));
};

/* ---------- 图片瘦身（保留文字层） ---------- */
$('#btn-shrink').addEventListener('click', async () => {
  if (!needDoc()) return;
  const dpi = +(document.querySelector('#shrink-dpi')?.value || 150);
  try {
    const baked = await bakePdf();
    const before = baked.length;
    const r = await T.shrinkImages(baked, { dpi, quality: shrinkQ() });
    if (!r.touched) return toast('没有可重压的大图（页面里的图都已经是低分辨率，或不是 JPEG）', 'err');
    const after = r.bytes.length;
    if (after >= before) return toast(`重压了 ${r.touched} 张图但总体积没变小（${(before / 1024).toFixed(0)}KB → ${(after / 1024).toFixed(0)}KB），已保留原样`, 'err');
    await setDocument(r.bytes, currentName());
    const pct = Math.round((1 - after / before) * 100);
    toast(`图片瘦身：${(before / 1024).toFixed(0)}KB → ${(after / 1024).toFixed(0)}KB（-${pct}%，重压 ${r.touched} 张图，文字层保留）`, 'ok');
  } catch (e) { fail(e, '瘦身失败'); }
});

/* ---------- 整份转图片（zip） ---------- */
$('#btn-2img').addEventListener('click', async () => {
  if (!needDoc()) return;
  try {
    const mime = $('#img2zip-fmt').value;
    const scale = +$('#img2zip-scale').value || 2;
    const byDoc = $('#img2zip-folder').checked;
    const rngRaw = ($('#img2zip-range')?.value || '').trim();
    const rngIdx = rngRaw ? parseRangeEx(rngRaw, S.pages.length).idxs : null;
    if (rngIdx && !rngIdx.length) return toast('范围「' + rngRaw + '」里没有可导出的页', 'warn');
    const picked = rngIdx ? rngIdx.map((i) => S.pages[i]) : null;
    const imgs = await pagesToImages(await bakePdf(picked ? { subset: picked } : {}), { scale, mime, quality: 0.92 });
    const JSZip = await loadZip();
    const zip = new JSZip();
    const stem = baseName(currentName(), '');
    const ext = mime === 'image/jpeg' ? 'jpg' : 'png';
    const pad = Math.max(2, String(imgs.length).length);
    imgs.forEach((im, i) => {
      const at = rngIdx ? rngIdx[i] : i;
      const page = String(at + 1).padStart(pad, '0');
      let dir = '';
      if (byDoc) {
        const spec = S.pages[at];
        const nm = spec ? S.docs.get(spec.docId)?.name : '';
        dir = `${baseName(nm || stem, '')}/`;
      }
      zip.file(`${dir}${stem}-${page}.${ext}`, im.bytes);
    });
    const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
    download(blob, `${stem}-${ext}.zip`);
    toast(`已导出 ${imgs.length} 张 ${ext.toUpperCase()}（${scale}x${rngIdx ? ' · 范围 ' + rngRaw : ''}）`, 'ok');
  } catch (e) {
    fail(e);
  }
});

/* ---------- 提取文字 ---------- */
/* 取若干页的文字（按真实页号标注），提取 / 复制全文 / 右键菜单共用一份实现。
 * 第二百三十六批：按每行的起始 x 还原缩进——原来一律 trim()，转成 txt 后段落层级全平了。 */
const RANGE_MEMO_KEY = 'pdfs_range_memo';
const RANGE_MEMO_FILE_KEY = 'pdfs_range_memo_file';
const RANGE_SCOPE_KEY = 'pdfs_range_scope';
/* 记住的范围是「全站通用」还是「只这份文件」：处理一整套合同（每份页数不一样）时后者更安全 */
function rangeScope() {
  try { return localStorage.getItem(RANGE_SCOPE_KEY) === 'file' ? 'file' : 'all'; } catch { return 'all'; }
}
function setRangeScope(v) {
  try { localStorage.setItem(RANGE_SCOPE_KEY, v === 'file' ? 'file' : 'all'); } catch {}
}
function rangeMemoBucket() {
  if (rangeScope() !== 'file') return RANGE_MEMO_KEY;
  return `${RANGE_MEMO_FILE_KEY}:${currentName() || '未命名'}`;
}
function rangeMemo() {
  try { return JSON.parse(localStorage.getItem(rangeMemoBucket()) || '{}') || {}; } catch { return {}; }
}
function memoRange(id, value) {
  const v = (value || '').trim();
  const m = rangeMemo();
  if (v) m[id] = v; else delete m[id];
  try { localStorage.setItem(rangeMemoBucket(), JSON.stringify(m)); } catch {}
}
/* 提取文字的各种勾选统一从这里读，三处调用（提取 / 复制 / 右键复制）共用 */
/* 第二百三十九批：提取文字的三项选项记住上次的选择（缩进档 / 表格用 | / 不带页码） */
const TXT_OPTS_KEY = 'pdfs_txt_opts';
/** 和范围记忆共用「作用域」：只这份文件时，提取文字的选项也按文件分开记 */
function txtOptsBucket() {
  return rangeScope() === 'file' ? `${TXT_OPTS_KEY}:${currentName() || '未命名'}` : TXT_OPTS_KEY;
}
function loadTxtOpts() {
  let o = {};
  try { o = JSON.parse(localStorage.getItem(txtOptsBucket()) || '{}') || {}; } catch { o = {}; }
  const ind = document.querySelector('#txt-indent');
  if (ind) ind.value = String(o.indent !== undefined ? o.indent : 8);
  const tab = document.querySelector('#txt-table');
  if (tab) tab.checked = typeof o.tables === 'boolean' ? o.tables : true;
  const nh = document.querySelector('#txt-nohead');
  if (nh) nh.checked = typeof o.noHead === 'boolean' ? o.noHead : false;
}
function saveTxtOpts() {
  const o = {
    indent: +(document.querySelector('#txt-indent')?.value ?? 8),
    tables: !!document.querySelector('#txt-table')?.checked,
    noHead: !!document.querySelector('#txt-nohead')?.checked,
  };
  try { localStorage.setItem(txtOptsBucket(), JSON.stringify(o)); } catch { /* 存不下就算了 */ }
}
for (const sel of ['#txt-indent', '#txt-table', '#txt-nohead']) {
  const el = document.querySelector(sel);
  el?.addEventListener('change', saveTxtOpts);
}
loadTxtOpts();

function txtOpts() {
  return {
    withHead: !$('#txt-nohead')?.checked,
    tables: $('#txt-table') ? !!$('#txt-table').checked : true,
    maxPad: +($('#txt-indent')?.value ?? 8) || 0
  };
}

/* 把文字层聚成视觉行：垂直范围重叠过半就算同一行（与表格识别同一套判据） */
function groupTextLines(items) {
  const list = items.slice().sort((a, b) => a.top - b.top || a.left - b.left);
  const lines = [];
  for (const it of list) {
    const last = lines[lines.length - 1];
    const bottom = it.top + it.height;
    if (last) {
      const overlap = Math.min(last.bottom, bottom) - Math.max(last.top, it.top);
      const minH = Math.min(last.bottom - last.top, it.height);
      if (overlap > 0 && overlap >= minH * 0.5) {
        last.x0 = Math.min(last.x0, it.left);
        last.bottom = Math.max(last.bottom, bottom);
        last.text += it.str;
        last.size = Math.max(last.size, it.height);
        continue;
      }
    }
    lines.push({ x0: it.left, top: it.top, bottom, text: it.str, size: it.height });
  }
  return lines;
}

async function textOfPages(idxs, opts = {}) {
  const withHead = opts.withHead !== false;
  const wantTables = opts.tables !== false;
  const maxPad = Number.isFinite(opts.maxPad) ? opts.maxPad : 8;
  const order = idxs || S.pages.map((_, i) => i);
  const parts = [];
  for (const i of order) {
    const spec = S.pages[i];
    if (!spec) continue;
    const pdf = await getPdf(spec.docId);
    const page = await pdf.getPage(spec.index + 1);
    const base = page.getViewport({ scale: 1, rotation: normRot(page.rotate + (spec.extraRot || 0)) });
    const items = await V.textItems(page, base);
    const lines = groupTextLines(items);
    const tables = wantTables ? detectTables(items) : [];
    // 表格覆盖的行换成「a | b | c」，只在该表第一条被覆盖的行上输出一次
    const rows = [];
    for (const ln of lines) {
      const hit = tables.find((t) => ln.top >= t.top - 1 && ln.top <= t.bottom);
      if (hit) {
        if (!hit.__done) {
          hit.__done = true;
          for (const raw of tableToText(hit)) rows.push({ raw });
        }
        continue;
      }
      rows.push({ x0: ln.x0, text: ln.text, size: ln.size });
    }
    const out = indentText(rows, maxPad);
    parts.push(withHead ? `===== 第 ${i + 1} 页 =====\n${out.join('\n')}` : out.join('\n'));
  }
  return parts.join('\n\n');
}

$('#btn-txt').addEventListener('click', async () => {
  if (!needDoc()) return;
  try {
    const rngRaw = ($('#txt-range')?.value || '').trim();
    const rngIdx = rngRaw ? parseRangeEx(rngRaw, S.pages.length).idxs : null;
    if (rngIdx && !rngIdx.length) return toast(`范围「${rngRaw}」里没有可提取的页`, 'warn');
    const text = await textOfPages(rngIdx, txtOpts());
    download(new Blob([text], { type: 'text/plain;charset=utf-8' }), baseName(currentName(), rngRaw ? `-文字-${rngRaw.replace(/[^\w-]+/g, '_')}.txt` : '.txt'));
    toast(rngIdx ? `已导出 ${rngIdx.length} 页的文字（范围 ${rngRaw}）` : '已导出文字（扫描件请先用 OCR）', 'ok');
  } catch (e) { fail(e); }
});

/* 从渲染好的页面上量一段文字的主色：只取最暗的那一批像素，抗锯齿的边缘像素会把颜色冲淡 */
function textColorAt(cv, line) {
  const ctx = cv.getContext('2d');
  const x = Math.max(0, Math.floor(line.left) - 1);
  const y = Math.max(0, Math.floor(line.top) - 1);
  const w = Math.min(Math.ceil((line.right || 0) - (line.left || 0)) + 2, cv.width - x);
  const h = Math.min(Math.ceil((line.bottom || line.top + (line.size || 10)) - line.top) + 2, cv.height - y);
  if (w <= 0 || h <= 0) return '';
  const d = ctx.getImageData(x, y, w, h).data;
  const lumAt = (i) => 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
  let minLum = 255;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] < 40) continue;
    const lum = lumAt(i);
    if (lum < minLum) minLum = lum;
  }
  if (minLum > 170) return ''; // 这一块里没有文字
  const cut = minLum + 14; // 只统计最暗的一小撮像素，边缘混白的都排除
  let r = 0, g = 0, b = 0, n = 0;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] < 40) continue;
    if (lumAt(i) > cut) continue;
    r += d[i]; g += d[i + 1]; b += d[i + 2]; n++;
  }
  if (n < 6) return '';
  r = Math.round(r / n); g = Math.round(g / n); b = Math.round(b / n);
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  if (max <= 70 && max - min <= 32) return ''; // 近黑（含轻微偏色）＝正文默认色，不写 w:color
  return [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('');
}

/* 「2」「2-5」 → [2,2] / [2,5]；留空或写错返回 null（=全部行） */
function parseRowRange(text) {
  const t = String(text || '').trim();
  const one = /^(\d+)$/.exec(t);
  if (one) return [+one[1], +one[1]];
  const two = /^(\d+)\s*-\s*(\d+)$/.exec(t);
  if (two) return [Math.min(+two[1], +two[2]), Math.max(+two[1], +two[2])];
  return null;
}

/* ---------- 导出预设：打印 / 投稿 / 存档 ---------- */
const PRESET_BTNS = [
  ['#preset-print', 'print'],
  ['#preset-submit', 'submit'],
  ['#preset-archive', 'archive']
];
function markExportPreset(name) {
  for (const [id, key] of PRESET_BTNS) {
    const b = $(id);
    if (b) b.classList.toggle('active', key === name);
  }
  try { localStorage.setItem('pdfs_export_preset', name || ''); } catch {}
}
function clearExportPreset() {
  for (const [id] of PRESET_BTNS) {
    const b = $(id);
    if (b) b.classList.remove('active');
  }
  try { localStorage.removeItem('pdfs_export_preset'); } catch {}
}
for (const id of ['#opt-dpi', '#opt-annots', '#opt-flatten', '#opt-bates', '#opt-cropmark', '#opt-shrink', '#opt-precheck', '#opt-summary', '#opt-open-only']) {
  const el = $(id);
  if (el) el.addEventListener('change', clearExportPreset);
}

function applyExportPreset(name) {
  const chk = (sel, v) => {
    const el = $(sel);
    if (!el) return;
    el.checked = v;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const val = (sel, v) => {
    const el = $(sel);
    if (!el) return;
    el.value = v;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  if (name === 'print') {
    val('#opt-dpi', '2');
    chk('#opt-annots', true);
    chk('#opt-flatten', true);
    chk('#opt-cropmark', true);
    chk('#opt-bates', false);
    chk('#opt-shrink', true);
    chk('#opt-summary', false);
    chk('#opt-precheck', false);
    val('#shrink-q', '0.72');
    toast('打印预设：2x 清晰度 + 带标注 + 裁切标记 + 压图片（标准质量）', 'ok');
  } else if (name === 'submit') {
    val('#opt-dpi', '3');
    chk('#opt-annots', false);
    chk('#opt-flatten', true);
    chk('#opt-cropmark', false);
    chk('#opt-shrink', true);
    chk('#opt-summary', false);
    chk('#opt-precheck', true);
    chk('#opt-open-only', true);
    val('#shrink-q', '0.6');
    toast('投稿预设：3x 清晰度 + 不印标注 + 压图片（更小质量，体积优先）', 'ok');
  } else {
    val('#opt-dpi', '3');
    chk('#opt-annots', true);
    chk('#opt-flatten', false);
    chk('#opt-bates', true);
    chk('#opt-shrink', false);
    chk('#opt-summary', false);
    chk('#opt-precheck', true);
    val('#shrink-q', '0.85');
    val('#bates-pos', 'bottom-right');
    toast('存档预设：3x 清晰度 + 带标注 + 贝茨编号（右下）+ 保留表单域', 'ok');
  }
  markExportPreset(name);
}
// 刷新后恢复上次用的预设高亮
(() => {
  let saved = '';
  try { saved = localStorage.getItem('pdfs_export_preset') || ''; } catch {}
  if (saved) markExportPreset(saved);
})();
for (const [id, key] of [['#preset-print', 'print'], ['#preset-submit', 'submit'], ['#preset-archive', 'archive']]) {
  const btn = $(id);
  if (btn) btn.addEventListener('click', () => applyExportPreset(key));
}

/* ---------- 转 Word / 提取表格 ---------- */
$('#btn-docx').addEventListener('click', async () => {
  if (!needDoc()) return;
  try {
    toast('正在整理文字…');
    const pages = [];
    let nTab = 0;
    let nImg = 0;
    let nScan = 0;
    const raw = [];
    const withImg = $('#opt-docx-img') ? $('#opt-docx-img').checked : true;
    const scanQ = +($('#docx-scan-q') ? $('#docx-scan-q').value : 2) || 2;
    const thead = $('#opt-docx-thead') ? $('#opt-docx-thead').checked : true;
    const pnStyle = ($('#docx-pn-style') && $('#docx-pn-style').value) || 'arabic';
    const scanClean = $('#docx-scan-clean') ? $('#docx-scan-clean').checked : false;
    const scanGray = $('#docx-scan-gray') ? $('#docx-scan-gray').checked : false;
    const scanBW = $('#docx-scan-bw') ? $('#docx-scan-bw').checked : false;
    const scanTrim = $('#docx-scan-trim') ? $('#docx-scan-trim').checked : false;
    const scanDeskew = $('#docx-scan-deskew') ? $('#docx-scan-deskew').checked : false;
    const tableCompact = $('#docx-compact') ? $('#docx-compact').checked : false;
    const imgCap = $('#docx-img-cap') ? $('#docx-img-cap').checked : true;
    const imgCapFmt = ($('#docx-img-cap-fmt') && $('#docx-img-cap-fmt').value.trim()) || '第 {page} 页扫描图{deg}';
    const rowH = +($('#docx-rowh') ? $('#docx-rowh').value : 0) || 0;
    const zebra = $('#docx-zebra') ? $('#docx-zebra').checked : false;
    const theadColor = ($('#docx-thead-color') && $('#docx-thead-color').value) || 'F2F4F7';
    const zebraColor = ($('#docx-zebra-color') && $('#docx-zebra-color').value) || 'F8FAFC';
    const colMode = ($('#docx-colw') && $('#docx-colw').value) || 'pitch';
    const theadFill = $('#docx-thead-fill') ? $('#docx-thead-fill').checked : false;
    const cleanStr = ($('#docx-clean-str') && $('#docx-clean-str').value) || 'std';
    const pnStart = Math.max(1, +($('#docx-pn-start') ? $('#docx-pn-start').value : 1) || 1);
    const hfSize = +($('#docx-hf-size') ? $('#docx-hf-size').value : 9) || 9;
    const hfColor = ($('#docx-hf-color') && $('#docx-hf-color').value) || '666666';
  const hfRule = $('#docx-hf-rule') ? $('#docx-hf-rule').checked : false;
  const pnFmt = ($('#docx-pn-fmt') && $('#docx-pn-fmt').value) || 'keep';
  const cols = ($('#docx-cols') && $('#docx-cols').value) || 'auto';
  const withColor = $('#opt-docx-color') ? $('#opt-docx-color').checked : true;
  const firstIndent = $('#opt-docx-indent') ? $('#opt-docx-indent').checked : false;
    let pageSize = null;
    const skewDegs = [];
    for (let i = 0; i < S.pages.length; i++) {
      const spec = S.pages[i];
      const pdf = await getPdf(spec.docId);
      const page = await pdf.getPage(spec.index + 1);
      const base = page.getViewport({ scale: 1, rotation: normRot(page.rotate + (spec.extraRot || 0)) });
      const items = await V.textItems(page, base);
      // 双栏模式：两栏文字每行都「两格」，很容易被当成表格，所以这一档不做表格识别
      const tables = cols === '2' ? [] : detectTables(items);
      nTab += tables.length;
      if (!pageSize) pageSize = { width: base.width, height: base.height };
      let imgs = [];
      if (withImg) {
        try {
          imgs = await V.imagePlacements(page, normRot(page.rotate + (spec.extraRot || 0)));
        } catch (err) { console.warn('取图片失败，这一页按纯文字导出', err); }
      }
      // 扫描页没有文字层：整页渲染成图插进 Word，比只留一句「没有可提取的文字」有用
      if (!items.length && withImg) {
        try {
          const sc = Math.min(scanQ, 1600 / Math.max(1, base.width));
          let cv = document.createElement('canvas');
          await V.renderPage(page, cv, sc, normRot(page.rotate + (spec.extraRot || 0)), 1);
          // 纠偏赶在去底色/二值化之前：先把纸摆正，后面的阈值处理才准
          let pageDeg = 0;
          if (scanDeskew) {
            const deg = edgeSkew(cv);
            if (Math.abs(deg) >= 0.5) { pageDeg = deg; skewDegs.push(deg); cv = rotateBy(cv, deg); }
          }
          if (scanClean) whitePointCanvas(cv, cleanStr);
          if (scanGray) grayCanvas(cv);
          if (scanBW) bwCanvas(cv);
          let out = cv;
          if (scanTrim) {
            const b = contentBounds(cv);
            if (b) out = cropCanvas(cv, b.x, b.y, b.w, b.h);
          }
          imgs = [{
            canvas: out,
            top: 0,
            width: base.width,
            height: Math.round(base.width * (out.height / out.width) * 10) / 10,
            caption: imgCap
              ? imgCapFmt.replace(/\{name\}/g, currentName().replace(/\.pdf$/i, '')).replace(/\{page\}/g, spec.index + 1).replace(/\{total\}/g, S.pages.length).replace(/\{deg\}/g, pageDeg ? ` · 已纠偏 ${Math.abs(pageDeg).toFixed(1)}°` : '')
              : ''
          }];
          nScan++;
        } catch (err) { console.warn('扫描页转图失败', err); }
      }
      nImg += imgs.length;
      const lines = groupLines(items, base.height, base.width, { splitColumns: cols === '2' });
      // 文字颜色 PDF 里没有语义，只能按渲染结果量：默认关闭会更快，打开就多渲染一遍这页
      if (withColor && lines.length) {
        try {
          const cv = document.createElement('canvas');
          await V.renderPage(page, cv, 1, normRot(page.rotate + (spec.extraRot || 0)), 1);
          for (const l of lines) {
            const c = textColorAt(cv, l);
            if (c) l.color = c;
          }
        } catch (err) { console.warn('取文字颜色失败，这一页按默认黑色', err); }
      }
      raw.push({ lines, tables, imgs, height: base.height });
    }
    // 页眉页脚在 PDF 里就是普通文字行，转 Word 前先按「跨页重复 + 落在上下边带」剔掉
    const kept = stripMargins(raw.map((r) => r.lines), raw.map((r) => r.height));
    for (let i = 0; i < raw.length; i++) pages.push(pageBlocks(kept.pages[i], raw[i].tables, raw[i].imgs, { thead, cols }));
    const blob = await buildDocx(pages, { pageSize, header: kept.header, footer: kept.footer, pnStyle, pnStart, hfSize, hfColor, hfRule, pnFmt, firstIndent, theadFill, colMode, zebra, theadColor, zebraColor, compact: tableCompact, rowH });
    download(blob, baseName(currentName(), '.docx'));
    const n = pages.reduce((sum, blocks) => sum + blocks.filter((b) => b.type === 'p').length, 0);
    toast(
      `已导出 Word（${pages.length} 页 · ${n} 段文字${nTab ? ` · ${nTab} 张表格` : ''}${nImg ? ` · ${nImg} 张图片` : ''}${nScan ? `（含 ${nScan} 页整页扫描图）` : ''}${skewDegs.length ? `（纠偏 ${skewDegs.length} 页：${skewDegs.map((d) => d.toFixed(1)).join(' / ')}°）` : ''}${kept.dropped ? `（忽略 ${kept.dropped} 行页眉页脚${kept.header.length || kept.footer.length ? '，已写成 Word 页眉页脚' : ''}）` : ''}）`,
      'ok'
    );
  } catch (e) { fail(e); }
});

$('#btn-table').addEventListener('click', async () => {
  if (!needDoc()) return;
  try {
    const rng = await dialog({
      title: '导出哪些页的表格',
      sub: `共 ${S.pages.length} 页。留空=全部页；也可以写 2-5 或 1,3`,
      value: ''
    });
    if (rng === null) return;
    const sep = ($('#csv-sep') && $('#csv-sep').value) || ',';
    const colsRaw = (($('#csv-cols') && $('#csv-cols').value) || '').trim();
    const keepCols = colsRaw ? colsRaw.split(/[,，\s]+/).map(Number).filter((n) => n >= 1) : null;
    const keepRows = parseRowRange(($('#csv-rows') && $('#csv-rows').value) || '');
    const split = /分开|单独|每表|split/i.test(rng);
    const picked = parseRange(rng.replace(/分开|单独|每表|split/gi, ''), S.pages.length);
    toast('正在找表格…');
    const pages = S.pages.map(() => []);
    for (const i of picked) {
      const spec = S.pages[i];
      const pdf = await getPdf(spec.docId);
      const page = await pdf.getPage(spec.index + 1);
      const base = page.getViewport({ scale: 1, rotation: normRot(page.rotate + (spec.extraRot || 0)) });
      pages[i] = detectTables(await V.textItems(page, base));
    }
    const total = pages.reduce((sum, ts) => sum + ts.length, 0);
    if (!total) {
      toast('这几页没找到像表格的内容（需要文字层，且至少 3 行对齐）');
      return;
    }
    if (split) {
      const { tablesToCsvFiles } = await import('./tables.js');
      const files = tablesToCsvFiles(pages, null, sep, keepCols, keepRows);
      const JSZip = (await import('jszip')).default;
      const zip = new JSZip();
      files.forEach((f) => zip.file(f.name, '\ufeff' + f.csv));
      const blob = await zip.generateAsync({ type: 'blob' });
      download(blob, baseName(currentName(), '-表格.zip'));
      toast(`已提取 ${total} 张表格，打包成 ${files.length} 个 CSV`, 'ok');
      return;
    }
    const csv = '\ufeff' + tablesToCsv(pages, null, sep, keepCols, keepRows);
    download(new Blob([csv], { type: 'text/csv;charset=utf-8' }), baseName(currentName(), '-表格.csv'));
    toast(`已提取 ${total} 张表格（CSV，Excel 可直接打开）`, 'ok');
  } catch (e) { fail(e); }
});

/* 表格导出成真正的 xlsx：每张表格一个工作表，数字保持数字，列宽自适应 */
$('#btn-xlsx').addEventListener('click', async () => {
  if (!needDoc()) return;
  try {
    const rng = await dialog({
      title: '导出哪些页的表格（Excel）',
      sub: `共 ${S.pages.length} 页。留空=全部页；也可以写 2-5 或 1,3`,
      value: ''
    });
    if (rng === null) return;
    const colsRaw = (($('#csv-cols') && $('#csv-cols').value) || '').trim();
    const keepCols = colsRaw ? colsRaw.split(/[,，\s]+/).map(Number).filter((n) => n >= 1) : null;
    const keepRows = parseRowRange(($('#csv-rows') && $('#csv-rows').value) || '');
    const picked = parseRange(rng, S.pages.length);
    toast('正在找表格…');
    const pages = S.pages.map(() => []);
    for (const i of picked) {
      const spec = S.pages[i];
      const pdf = await getPdf(spec.docId);
      const page = await pdf.getPage(spec.index + 1);
      const base = page.getViewport({ scale: 1, rotation: normRot(page.rotate + (spec.extraRot || 0)) });
      pages[i] = detectTables(await V.textItems(page, base));
    }
    const total = pages.reduce((sum, ts) => sum + ts.length, 0);
    if (!total) {
      toast('这几页没找到像表格的内容（需要文字层，且至少 3 行对齐）');
      return;
    }
    // 列/行筛选在这里统一做，xlsx 只负责排版
    const filtered = pages.map((ts) =>
      ts.map((t) => {
        let rows = keepCols && keepCols.length ? t.rows.map((r) => keepCols.map((ci) => r[ci - 1] ?? '')) : t.rows;
        if (keepRows) rows = rows.slice(Math.max(0, keepRows[0] - 1), Math.max(0, keepRows[1]));
        return { ...t, rows };
      })
    );
    const { tablesToXlsx } = await import('./xlsx.js');
    const blob = await tablesToXlsx(filtered, null);
    download(blob, baseName(currentName(), '-表格.xlsx'));
    toast(`已导出 ${total} 张表格到 Excel（每表一个工作表）`, 'ok');
  } catch (e) { fail(e); }
});

/* ---------- 文档属性 ---------- */
$('#btn-copytext').addEventListener('click', async () => {
  if (!needDoc()) return;
  try {
    const text = await textOfPages(null, txtOpts());
    if (!text.replace(/===== 第 [0-9]+ 页 =====/g, '').trim()) { toast('这份 PDF 没有可提取的文字（可能是扫描件）', 'err'); return; }
    let ok = false;
    try { await navigator.clipboard.writeText(text); ok = true; } catch (e1) {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { ok = document.execCommand('copy'); } catch (e2) { ok = false; }
      ta.remove();
    }
    toast(ok ? `已复制 ${text.length} 个字符到剪贴板` : '复制失败，请用「提取文字」导出 txt', ok ? 'ok' : 'err');
  } catch (e) { fail(e, '复制失败'); }
});

function openMetaDialog() {
  return new Promise((resolve) => {
    const dlg = $('#meta-dlg');
    const titleEl = $('#meta-title');
    const authorEl = $('#meta-author');
    const subjectEl = $('#meta-subject');
    const kwEl = $('#meta-keywords');
    const creEl = $('#meta-created');
    const modEl = $('#meta-modified');
    const hintEl = $('#meta-date-hint');
    titleEl.value = docMeta.title || '';
    authorEl.value = docMeta.author || '';
    subjectEl.value = docMeta.subject || '';
    kwEl.value = docMeta.keywords || '';
    if (creEl) creEl.value = isoToLocalInput(docMeta.created || srcMeta.created);
    if (modEl) modEl.value = isoToLocalInput(docMeta.modified || srcMeta.modified);
    if (hintEl) {
      const c = fmtMetaTime(srcMeta.created);
      const m = fmtMetaTime(srcMeta.modified);
      hintEl.innerHTML = srcMeta.created || srcMeta.modified
        ? `原文件：创建 <b>${c}</b> · 修改 <b>${m}</b>　（导出会重建文件，留空=<b>导出那一刻</b>；想保留原样就别改这两格）`
        : '原文件没写创建 / 修改时间，留空就用导出那一刻';
    }
    dlg.hidden = false;
    titleEl.focus();
    titleEl.select();
    const done = (ok) => {
      dlg.hidden = true;
      $('#meta-ok').onclick = $('#meta-cancel').onclick = null;
      dlg.onkeydown = null;
      resolve(ok ? {
        title: titleEl.value.trim(), author: authorEl.value.trim(),
        subject: subjectEl.value.trim(), keywords: kwEl.value.trim(),
        created: creEl ? localInputToIso(creEl.value) : '',
        modified: modEl ? localInputToIso(modEl.value) : ''
      } : null);
    };
    $('#meta-ok').onclick = () => done(true);
    $('#meta-cancel').onclick = () => done(false);
    dlg.onkeydown = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); done(false); }
      if (e.key === 'Enter') { e.preventDefault(); done(true); }
    };
  });
}

$('#btn-meta').addEventListener('click', async () => {
  if (!needDoc()) return;
  try {
    const m = await openMetaDialog();
    if (!m) return;
    const next = {
      title: m.title || '', author: m.author || '', subject: m.subject || '', keywords: m.keywords || '',
      created: m.created || '', modified: m.modified || ''
    };
    docMeta = next;
    const bytes = await bakePdf();
    const out = await T.setMeta(bytes, docMeta);
    await setDocument(out, m.title ? `${m.title}.pdf` : currentName());
    docMeta = { ...next };
    // 存完这份就是新的「原件」，时间戳参照也跟着更新
    srcMeta = { created: next.created || srcMeta.created, modified: next.modified || srcMeta.modified };
    const when = next.created || next.modified ? ` · 时间戳 ${fmtMetaTime(next.created || next.modified)}` : '';
    toast(`属性已更新，以后再导出也会带上${when}`, 'ok');
  } catch (e) { fail(e); }
});

/* ---------- 批注清单 CSV ---------- */
/* 把勾选的批注统一改颜色/粗细 */
function applyColorStatus(resolved) {
  if (annotColor === 'all') return toast('先在左边选一个颜色，再点这两个按钮', 'err');
  saveCurrent();
  let n = 0;
  S.pages.forEach((p) => (p.model || []).forEach((m) => {
    if ((m.color || '-') === annotColor) { m.resolved = resolved; n++; }
  }));
  if (!n) return toast('这个颜色下没有批注', 'err');
  anno.load(S.pages[S.cur].model || []);
  renderAnnots();
  markDirty();
  toast(`已把 ${n} 条${annotColor === '-' ? '无颜色' : annotColor}的批注标为${resolved ? '已解决' : '未解决'}`, 'ok');
}


function applyPageStatus(resolved) {
  saveCurrent();
  const model = S.pages[S.cur]?.model || [];
  if (!model.length) return toast('这一页没有批注', 'err');
  let n = 0;
  model.forEach((m) => { if (!!m.resolved !== resolved) { m.resolved = resolved; n++; } });
  if (!n) return toast(resolved ? '这一页的批注都已经是已解决' : '这一页的批注都还是未解决', 'err');
  anno.load(model);
  renderAnnots();
  markDirty();
  toast(`第 ${S.cur + 1} 页 ${n} 条批注已标为${resolved ? '已解决' : '未解决'}`, 'ok');
}


function applyAnnotBatch(patch) {
  if (!annotSel.size) return toast('先勾选要改的批注', 'err');
  saveCurrent();
  let n = 0;
  for (const key of annotSel) {
    const [pi, mi] = key.split(':').map(Number);
    const m = (S.pages[pi]?.model || [])[mi];
    if (!m) continue;
    Object.assign(m, patch);
    n++;
  }
  if (!n) return toast('勾选的批注已经不在了，刷新一下清单', 'err');
  anno.load(S.pages[S.cur].model || []);
  renderAnnots();
  markDirty();
  const what = patch.resolved === true ? '标为已解决'
    : patch.resolved === false ? '标为未解决'
      : patch.color ? `颜色改成 ${patch.color}` : `粗细改成 ${patch.width}px`;
  toast(`已把 ${n} 条批注${what}`, 'ok');
}

function dataUrlBytes(url) {
  const bin = atob(url.slice(url.indexOf(',') + 1));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/* 批注 HTML 报告：每页缩略图 + 批注表格，可离线打开、直接发给别人 */
async function annotsHtmlReport() {
  if (!needDoc()) return;
  saveCurrent();
  const rows = collectAnnotRows(true);
  if (!rows.length) return toast('文档里还没有批注', 'err');
  const byPage = new Map();
  for (const r of rows) {
    if (!byPage.has(r.page)) byPage.set(r.page, []);
    byPage.get(r.page).push(r);
  }
  const thumbs = new Map();
  for (const pno of byPage.keys()) {
    const spec = S.pages[pno - 1];
    if (!spec) continue;
    const doc = await getPdf(spec.docId);
    const page = await doc.getPage(spec.index + 1);
    const rot = normRot(page.rotate + (spec.extraRot || 0));
    const base = page.getViewport({ scale: 1, rotation: rot });
    const cv = document.createElement('canvas');
    await V.renderPage(page, cv, Math.min(2, 240 / base.width), rot, 2);
    thumbs.set(pno, cv.toDataURL('image/jpeg', 0.72));
  }
  const esc = (t) => String(t == null ? '' : t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const secs = [...byPage.keys()].sort((a, b) => a - b).map((pno) => {
    const list = byPage.get(pno);
    const trs = list.map((r, i) => `<tr><td>${i + 1}</td><td>${esc(r.type)}</td><td>${esc(r.text)}</td><td>${esc(r.xy)}</td></tr>`).join('');
    return `<section><h2>第 ${pno} 页 <small>${list.length} 条</small></h2><img src="${thumbs.get(pno) || ''}" alt="第 ${pno} 页"><table><thead><tr><th>#</th><th>类型</th><th>内容</th><th>坐标</th></tr></thead><tbody>${trs}</tbody></table></section>`;
  }).join('');
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${esc(currentName())} 批注报告</title><style>body{font:14px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;color:#1f2733;max-width:920px;margin:0 auto;padding:28px}h1{font-size:20px;margin:0 0 4px}h2{font-size:15px;margin:26px 0 8px;border-left:3px solid #1a6dff;padding-left:8px}small{color:#8a94a6;font-weight:400}img{max-width:100%;border:1px solid #e2e6ee;border-radius:6px;display:block}table{border-collapse:collapse;width:100%;margin-top:10px;font-size:13px}th,td{border:1px solid #e2e6ee;padding:5px 8px;text-align:left}th{background:#f5f7fb;font-weight:600}td:first-child{width:34px;color:#8a94a6;text-align:center}</style></head><body><h1>${esc(annotsTitle(rows.length))}</h1><p><small>共 ${rows.length} 条批注，涉及 ${byPage.size} 页${annotFilterNote() ? ` · 筛选：${esc(annotFilterNote())}` : ''} · 生成于 ${new Date().toLocaleString('zh-CN')}</small></p>${secs}</body></html>`;
  download(new Blob([html], { type: 'text/html;charset=utf-8' }), baseName(currentName(), `-批注报告${annotFilterTag()}.html`));
  toast(`已导出批注报告（${rows.length} 条 · ${byPage.size} 页）`, 'ok');
}

/* 缩略图总览页：每页一张小图排成网格，接到文末 */
async function thumbIndexPage() {
  if (!needDoc()) return;
  const opt = await dialog({
    title: '页面总览',
    sub: '每行几列（3-6）。默认「4+页码」= 每行 4 格并标原页码；不想标页码就写「4」或「4 不标页码」',
    value: '4+页码'
  });
  if (opt == null) return;
  const cols = clamp(parseInt((opt.match(/(\d+)/) || [])[1] || '4', 10) || 4, 3, 6);
  const labels = !/不标|无|-/.test(opt);
  saveCurrent();
  const imgs = [];
  for (let i = 0; i < S.pages.length; i++) {
    const spec = S.pages[i];
    const doc = await getPdf(spec.docId);
    const page = await doc.getPage(spec.index + 1);
    const rot = normRot(page.rotate + (spec.extraRot || 0));
    const base = page.getViewport({ scale: 1, rotation: rot });
    const cv = document.createElement('canvas');
    await V.renderPage(page, cv, Math.min(2, 150 / base.width), rot, 1);
    imgs.push({ jpeg: dataUrlBytes(cv.toDataURL('image/jpeg', 0.72)), page: i + 1 });
    if (i % 10 === 9) toast(`正在生成缩略图 ${i + 1}/${S.pages.length}`);
  }
  const { bytes, pages } = await T.appendThumbIndex(await bakePdf(), imgs, { cols, labels });
  setDocument(bytes, baseName(currentName(), '-总览.pdf'));
  toast(`已生成 ${pages} 页总览（每行 ${cols} 格${labels ? '，格下标页码' : ''}）`, 'ok');
}

$('#btn-thumbindex').addEventListener('click', () => thumbIndexPage());

/* 当前筛选是否生效（决定导出清单要不要只导筛选结果） */
function annotFilterActive() {
  return annotFilter !== 'all' || annotOnlyOpen || annotPageOnly || annotColor !== 'all' || !!annotQuery || annotStatus !== 'all';
}
/* 一条批注是否通过当前筛选：和 renderAnnots 里的判断保持一致 */
function annotPasses(pi, m) {
  if (annotFilter !== 'all' && m.type !== annotFilter) return false;
  if (annotPageOnly && pi !== S.cur) return false;
  if (annotOnlyOpen && m.resolved) return false;
  if (annotStatus === 'open' && m.resolved) return false;
  if (annotStatus === 'done' && !m.resolved) return false;
  if (annotColor !== 'all' && (m.color || '-') !== annotColor) return false;
  if (annotQuery) {
    const hay = `${annotBrief(m)} ${m.text || ''} ${m.name || ''}${annotQType ? ' ' + (ANNOT_NAMES[m.type] || m.type) : ''}`;
    if (!annotRe().test(hay)) return false;
  }
  return true;
}
/* 批注清单的搜索口径（包含即可 / 区分大小写 / 整词 / 整词+大小写），和文档搜索共用一套规则 */
let annotMatchMode = 'any';   // 真正的初值在 annotMem 读出来之后设置（否则 TDZ 会打崩整个模块）
function annotRe() {
  const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const core = annotMatchMode.includes('word') ? `(?<![\\w])${esc(annotQuery)}(?![\\w])` : esc(annotQuery);
  return new RegExp(core, annotMatchMode.includes('case') ? '' : 'i');
}
function collectAnnotRows(filtered = false) {
  saveCurrent();
  const rows = [];
  S.pages.forEach((spec, i) => {
    for (const m of spec.model || []) {
      const xy = m.x != null
        ? `${Math.round(m.x)},${Math.round(m.y)}`
        : m.points && m.points.length
          ? `${Math.round(m.points[0].x)},${Math.round(m.points[0].y)}`
          : '';
      if (openOnly() && m.resolved) continue;
      if (filtered && annotFilterActive() && !annotPasses(i, m)) continue;
      const text = m.text != null ? String(m.text).replace(/\s+/g, ' ') : annotBrief(m);
      rows.push({ page: i + 1, type: ANNOT_NAMES[m.type] || m.type, text: m.resolved ? `[已解决] ${text}` : text, xy, color: m.color || '', resolved: !!m.resolved });
    }
  });
  return rows;
}

async function annotsSummaryPageNow() {
  if (!needDoc()) return;
  const rows = collectAnnotRows();
  if (!rows.length) return toast('当前文档还没有标注');
  try {
    const out = await T.annotsSummaryPage(await bakePdf(), rows, { title: annotsTitle(rows.length) });
    await setDocument(out, baseName(currentName(), '-批注汇总.pdf'));
    toast(`已生成汇总页（${rows.length} 条）`, 'ok');
  } catch (e) { fail(e, '生成汇总页失败'); }
}

/* 批注清单导成 Word：一张表，列是 页 / 类型 / 内容 / 坐标 */
async function annotsDocxReport() {
  if (!needDoc()) return;
  const rows = collectAnnotRows(true);
  if (!rows.length) return toast('文档里还没有批注', 'err');
  const nDone = rows.filter((r) => r.resolved).length;
  const tally = new Map();
  for (const r of rows) tally.set(r.type, (tally.get(r.type) || 0) + 1);
  const byType = [...tally.entries()].map(([k, v]) => `${k} ${v}`).join(' · ');
  // 缩略图列：每页只渲染一次，放在这页第一条批注那一行（省得每行重复同一张图）
  saveCurrent();
  const thumbs = new Map();
  try {
    for (const pno of new Set(rows.map((r) => r.page))) {
      const spec = S.pages[pno - 1];
      if (!spec) continue;
      const pdf = await getPdf(spec.docId);
      const page = await pdf.getPage(spec.index + 1);
      const rot = normRot(page.rotate + (spec.extraRot || 0));
      const base = page.getViewport({ scale: 1, rotation: rot });
      const cv = document.createElement('canvas');
      await V.renderPage(page, cv, Math.min(1, 110 / Math.max(1, base.width)), rot, 1);
      thumbs.set(pno, { cv, ratio: base.height / Math.max(1, base.width) });
    }
  } catch (err) { console.warn('缩略图渲染失败，清单只出文字', err); }

  const table = [['缩略图', '页', '类型', '内容', '坐标', '状态']];
  const cellImgs = [];
  const seenPage = new Set();
  rows.forEach((r) => {
    table.push(['', String(r.page), r.type, r.text.replace(/^\[已解决\]\s*/, ''), r.xy, r.resolved ? '已解决' : '待办']);
    const t = thumbs.get(r.page);
    if (t && !seenPage.has(r.page)) {
      seenPage.add(r.page);
      cellImgs.push({ ri: table.length - 1, ci: 0, canvas: t.cv, w: 34, h: Math.round(34 * t.ratio * 10) / 10 });
    }
  });
  const blocks = [
    { type: 'p', text: annotsTitle(rows.length), size: 15, bold: true, left: 60, align: 'left' },
    { type: 'p', text: `共 ${rows.length} 条 · 已解决 ${nDone} · 待办 ${rows.length - nDone} · ${new Date().toLocaleString('zh-CN')}`, size: 9, left: 60, align: 'left' },
    { type: 'p', text: `按类型：${byType}`, size: 9, left: 60, align: 'left' },
    ...(annotFilterNote() ? [{ type: 'p', text: `筛选条件：${annotFilterNote()}（只含符合当前筛选的批注）`, size: 9, left: 60, align: 'left' }] : []),
    {
      type: 'table',
      rows: table,
      spans: table.map(() => [1, 1, 1, 1, 1, 1]),
      widths: [14, 8, 18, 78, 20, 20],
      cellImgs
    }
  ];
  try {
    const blob = await buildDocx([blocks]);
    download(blob, baseName(currentName(), `-批注清单${annotFilterTag()}.docx`));
    toast(`已导出批注清单 Word（${rows.length} 条）`, 'ok');
  } catch (e) { fail(e, '导出批注清单失败'); }
}

/* 批注清单导出成 xlsx（一行一条批注，已解决/待办都在状态列） */
async function annotsXlsxReport() {
  if (!needDoc()) return;
  saveCurrent();
  const rows = collectAnnotRows(true);
  if (!rows.length) return toast('文档里还没有批注', 'err');
  // 缩略图：每页渲染一次，用浮动图片钉在这页第一条批注那一行（Excel 的 drawing 层）
  const thumbs = new Map();
  try {
    for (const pno of new Set(rows.map((r) => r.page))) {
      const spec = S.pages[pno - 1];
      if (!spec) continue;
      const pdf = await getPdf(spec.docId);
      const page = await pdf.getPage(spec.index + 1);
      const rot = normRot(page.rotate + (spec.extraRot || 0));
      const base = page.getViewport({ scale: 1, rotation: rot });
      const cv = document.createElement('canvas');
      await V.renderPage(page, cv, Math.min(1, 110 / Math.max(1, base.width)), rot, 1);
      thumbs.set(pno, { cv, ratio: base.height / Math.max(1, base.width) });
    }
  } catch (err) { console.warn('缩略图渲染失败，清单只出文字', err); }

  const table = [['缩略图', '页', '类型', '内容', '坐标', '状态']];
  const imgs = [];
  const rowStyle = {};
  const cellStyle = {};
  const seen = new Set();
  rows.forEach((r) => {
    table.push(['', String(r.page), r.type, r.text.replace(/^\[已解决\]\s*/, ''), r.xy, r.resolved ? '已解决' : '待办']);
    const t = thumbs.get(r.page);
    if (t && !seen.has(r.page)) {
      seen.add(r.page);
      imgs.push({ sheet: 0, row: table.length - 1, col: 0, canvas: t.cv, w: 34, h: Math.round(34 * t.ratio * 10) / 10 });
    }
    // 已解决的条目整行浅灰底 + 状态列绿字，扫一眼就知道哪些还没处理
    if (r.resolved) {
      rowStyle[`0:${table.length - 1}`] = '2';
      cellStyle[`0:${table.length - 1}:5`] = '3';
    } else {
      // 待办的状态格标琥珀色底：一屏里先看到没处理的
      cellStyle[`0:${table.length - 1}:5`] = '4';
    }
  });
  try {
    const { tablesToXlsx } = await import('./xlsx.js');
    const blob = await tablesToXlsx([[{ rows: table }]], null, {
    imgs,
    rowStyle,
    cellStyle,
    note: annotFilterNote() ? `筛选：${annotFilterNote()}（共 ${rows.length} 条）` : '',
    validations: [{ sheet: 0, col: 5, from: 2, to: table.length, list: '待办,已解决' }],
    cf: [{ sheet: 0, col: 5, from: 2, to: table.length, rules: [{ text: '已解决', dxfId: 0 }, { text: '待办', dxfId: 1 }] }]
  });
    download(blob, baseName(currentName(), `-批注清单${annotFilterTag()}.xlsx`));
    toast(`已导出批注清单 Excel（${rows.length} 条）`, 'ok');
  } catch (e) { fail(e, '导出批注清单失败'); }
}

/* 当前筛选的一句话摘要，拼进导出文件名，避免几次导出互相覆盖 */
function annotFilterNote() {
  if (!annotFilterActive()) return '';
  const parts = [];
  if (annotFilter !== 'all') parts.push(ANNOT_NAMES[annotFilter] || annotFilter);
  if (annotOnlyOpen) parts.push('未解决');
  if (annotStatus === 'done') parts.push('已解决');
  if (annotPageOnly) parts.push(`第${S.cur + 1}页`);
  if (annotColor !== 'all') parts.push('按色');
  if (annotQuery) parts.push(`搜${annotQuery}`);
  return parts.join(' · ');
}
function annotFilterTag() {
  const note = annotFilterNote();
  return note ? `-${note.split(' · ').join('-')}` : '';
}
function annotCsvRows() {
  const rows = [['页码', '类型', '内容', '状态', 'x', 'y', '宽', '高']];
  S.pages.forEach((spec, i) => {
    for (const m of spec.model || []) {
      if (openOnly() && m.resolved) continue;
      if (annotFilterActive() && !annotPasses(i, m)) continue;
      const t = ANNOT_NAMES[m.type] || m.type;
      const text = m.text != null ? String(m.text).replace(/"/g, '""') : '';
      const box = m.x != null
        ? [Math.round(m.x), Math.round(m.y), Math.round(m.w || 0), Math.round(m.h || 0)]
        : m.points && m.points.length
          ? [Math.round(m.points[0].x), Math.round(m.points[0].y), '', '']
          : ['', '', '', ''];
      rows.push([i + 1, t, `"${text}"`, m.resolved ? '已解决' : '待办', ...box]);
    }
  });
  return rows;
}
function csvText(rows) {
  const fnote = annotFilterNote();
  const note = fnote ? [`# 筛选：${fnote}（共 ${rows.length - 1} 条）`] : [];
  return '\ufeff' + note.concat(rows.map((r) => r.join(','))).join('\r\n');
}
function annotsCsvReport() {
  if (!needDoc()) return;
  saveCurrent();
  const rows = annotCsvRows();
  if (rows.length === 1) return toast('当前文档没有批注', 'ok');
  download(new Blob([csvText(rows)], { type: 'text/csv;charset=utf-8' }), baseName(currentName(), `-批注${annotFilterTag()}.csv`));
  toast(`已导出 ${rows.length - 1} 条批注`, 'ok');
}
/* 批注清单按页拆成多个 Word 打包：每页一个文件，按页分派时对方只看到自己那页 */
function splitTagOf(pno, o = {}) {
  const d0 = new Date();
  const stamp = `${d0.getFullYear()}${String(d0.getMonth() + 1).padStart(2, '0')}${String(d0.getDate()).padStart(2, '0')}`;
  const safe = String(pno).replace(/[\\/:*?"<>|]/g, '_');
  if (o.tpl) {
    const t = String(o.tpl).replace(/\{key\}/g, safe).replace(/\{page\}/g, String(pno)).replace(/\{date\}/g, stamp).replace(/\{total\}/g, String(S.pages.length)).replace(/\{n\}/g, String(o.idx || 1)).replace(/\{pages\}/g, compressPages(o.pages || [pno])).replace(/\{count\}/g, String(o.count || 0));
    if (t.trim()) return t.trim();
  }
  if (o.byColor) return `色${String(pno).replace('#', '')}`;
  if (o.byStatus || o.byType) return safe;
  return `P${pno}`;
}

/* 自定义文件名也要能用在按颜色/状态/类型分组上：先选分组方式，再套模板 */
function pickSplitBy(kind, tpl) {
  const menu = document.createElement('div');
  menu.className = 'ctx-menu';
  const run = (by) => () => (kind === 'xlsx' ? annotsXlsxSplit(by, tpl) : annotsDocxSplit(by, tpl));
  renderCtxMenu(menu, [
    { group: '按什么分组拆' },
    { text: '按页', run: run('page') },
    { text: '按颜色', run: run('color') },
    { text: '按状态', run: run('status') },
    { text: '按批注类型', run: run('type') }
  ], Math.max(8, Math.round(window.innerWidth / 2 - 110)), 180);
  document.body.appendChild(menu);
}

async function askSplitTpl(cb) {
  const tpl = await dialog({
    title: '自定义文件名',
    sub: '用 {key} 代表分组名（按页拆分时是页码），例如 批注-{key}',
    value: '批注-{key}',
  });
  if (tpl == null) return;
  cb(String(tpl).trim());
}

async function annotsDocxSplit(by = 'page', tpl = '') {
  if (!needDoc()) return;
  saveCurrent();
  const rng = ($('#annots-range')?.value || '').trim();
  const picked = rng ? parseRange(rng, S.pages.length).map((i) => i + 1) : null;
  const rows = collectAnnotRows(true).filter((r) => !picked || picked.includes(r.page));
  if (!rows.length) return toast(picked ? '这些页没有批注' : '文档里还没有批注', 'err');
  const byColor = by === 'color';
  const byStatus = by === 'status';
  const byType = by === 'type';
  const byPage = new Map();
  rows.forEach((r) => {
    const key = byColor ? (r.color || '未标色') : byStatus ? (r.resolved ? '已解决' : '待办') : byType ? (r.type || '未分类') : r.page;
    if (!byPage.has(key)) byPage.set(key, []);
    byPage.get(key).push(r);
  });
  const JSZip = await loadZip();
  const zip = new JSZip();
  const base = baseName(currentName(), '');
  let done = 0;
  let splitIdx = 0;
  for (const [pno, list] of byPage) {
    splitIdx += 1;
    const nDone = list.filter((r) => r.resolved).length;
    const table = [['缩略图', '页', '类型', '内容', '坐标', '状态']];
    const cellImgs = [];
    list.forEach((r) => {
      table.push(['', String(r.page), r.type, r.text.replace(/^\[已解决\]\s*/, ''), r.xy, r.resolved ? '已解决' : '待办']);
    });
    try {
      const spec = S.pages[((byColor || byStatus || byType) ? (list[0] && list[0].page) || 1 : pno) - 1];
      if (spec) {
        const pdf = await getPdf(spec.docId);
        const page = await pdf.getPage(spec.index + 1);
        const rot = normRot(page.rotate + (spec.extraRot || 0));
        const vp0 = page.getViewport({ scale: 1, rotation: rot });
        const cv = document.createElement('canvas');
        await V.renderPage(page, cv, Math.min(1, 110 / Math.max(1, vp0.width)), rot, 1);
        cellImgs.push({ ri: 1, ci: 0, canvas: cv, w: 34, h: Math.round(34 * (vp0.height / Math.max(1, vp0.width)) * 10) / 10 });
      }
    } catch (err) { console.warn('缩略图渲染失败', err); }
    const blocks = [
      { type: 'p', text: `${annotsTitle(list.length)} · ${byColor ? `颜色 ${pno}` : byStatus ? `状态 ${pno}` : byType ? `类型 ${pno}` : `第 ${pno} 页`}`, size: 14, bold: true, left: 60, align: 'left' },
      { type: 'p', text: `${byColor ? `该颜色 ${list.length} 条` : byStatus ? `该状态 ${list.length} 条` : byType ? `该类型 ${list.length} 条` : `本页 ${list.length} 条`} · 已解决 ${nDone} · 待办 ${list.length - nDone} · ${new Date().toLocaleString('zh-CN')}`, size: 9, left: 60, align: 'left' },
      ...(annotFilterNote() ? [{ type: 'p', text: `筛选条件：${annotFilterNote()}`, size: 9, left: 60, align: 'left' }] : []),
      { type: 'table', rows: table, spans: table.map(() => [1, 1, 1, 1, 1, 1]), widths: [14, 8, 18, 78, 20, 20], cellImgs }
    ];
    const blob = await buildDocx([blocks]);
    zip.file(`${base}-${splitTagOf(pno, { byColor, byStatus, byType, tpl, idx: splitIdx, pages: [...new Set(list.map((r) => r.page))], count: list.length })}-批注.docx`, blob);
    done++;
    showBar(done, byPage.size);
  }
  hideBar();
  const out = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
  download(out, `${base}-批注-${byColor ? `按色${byPage.size}组` : byStatus ? `按状态${byPage.size}组` : byType ? `按类型${byPage.size}组` : `${byPage.size}页`}-Word.zip`);
  toast(byColor ? `已按颜色拆成 ${byPage.size} 个 Word` : byStatus ? `已按状态拆成 ${byPage.size} 个 Word` : byType ? `已按类型拆成 ${byPage.size} 个 Word` : `已按页拆成 ${byPage.size} 个 Word`, 'ok');
}

/* 批注清单按页拆成多个 Excel 打包：每页一个文件，方便按页分派修改 */
async function annotsXlsxSplit(by = 'page', tpl = '') {
  if (!needDoc()) return;
  saveCurrent();
  const rng = ($('#annots-range')?.value || '').trim();
  const picked = rng ? parseRange(rng, S.pages.length).map((i) => i + 1) : null;
  const rows = collectAnnotRows(true).filter((r) => !picked || picked.includes(r.page));
  if (!rows.length) return toast(picked ? '这些页没有批注' : '文档里还没有批注', 'err');
  const byColor = by === 'color';
  const byStatus = by === 'status';
  const byType = by === 'type';
  const byPage = new Map();
  rows.forEach((r) => {
    const key = byColor ? (r.color || '未标色') : byStatus ? (r.resolved ? '已解决' : '待办') : byType ? (r.type || '未分类') : r.page;
    if (!byPage.has(key)) byPage.set(key, []);
    byPage.get(key).push(r);
  });
  const { tablesToXlsx } = await import('./xlsx.js');
  const JSZip = await loadZip();
  const zip = new JSZip();
  const base = baseName(currentName(), '');
  let done = 0;
  let splitIdx = 0;
  for (const [pno, list] of byPage) {
    splitIdx += 1;
    const table = [['缩略图', '页', '类型', '内容', '坐标', '状态']];
    const imgs = [];
    const rowStyle = {};
    const cellStyle = {};
    list.forEach((r) => {
      table.push(['', String(r.page), r.type, r.text.replace(/^\[已解决\]\s*/, ''), r.xy, r.resolved ? '已解决' : '待办']);
      if (r.resolved) { rowStyle[`0:${table.length - 1}`] = '2'; cellStyle[`0:${table.length - 1}:5`] = '3'; }
      else cellStyle[`0:${table.length - 1}:5`] = '4';
    });
    try {
      const spec = S.pages[((byColor || byStatus || byType) ? (list[0] && list[0].page) || 1 : pno) - 1];
      if (spec) {
        const pdf = await getPdf(spec.docId);
        const page = await pdf.getPage(spec.index + 1);
        const rot = normRot(page.rotate + (spec.extraRot || 0));
        const vp0 = page.getViewport({ scale: 1, rotation: rot });
        const cv = document.createElement('canvas');
        await V.renderPage(page, cv, Math.min(1, 110 / Math.max(1, vp0.width)), rot, 1);
        imgs.push({ sheet: 0, row: 1, col: 0, canvas: cv, w: 34, h: Math.round(34 * (vp0.height / Math.max(1, vp0.width)) * 10) / 10 });
      }
    } catch (err) { console.warn('缩略图渲染失败', err); }
    const blob = await tablesToXlsx([[{ rows: table }]], null, {
      imgs,
      rowStyle,
      cellStyle,
      note: `${annotFilterNote() ? `筛选：${annotFilterNote()}（` : ''}${byColor ? `该颜色 ${list.length} 条` : byStatus ? `该状态 ${list.length} 条` : byType ? `该类型 ${list.length} 条` : `本页 ${list.length} 条`}${annotFilterNote() ? '）' : ''}`,
      validations: [{ sheet: 0, col: 5, from: 2, to: table.length, list: '待办,已解决' }],
      cf: [{ sheet: 0, col: 5, from: 2, to: table.length, rules: [{ text: '已解决', dxfId: 0 }, { text: '待办', dxfId: 1 }] }]
    });
    zip.file(`${base}-${splitTagOf(pno, { byColor, byStatus, byType, tpl, idx: splitIdx, pages: [...new Set(list.map((r) => r.page))], count: list.length })}-批注.xlsx`, blob);
    done++;
    showBar(done, byPage.size);
  }
  hideBar();
  const out = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
  download(out, `${base}-批注-${byColor ? `按色${byPage.size}组` : byStatus ? `按状态${byPage.size}组` : byType ? `按类型${byPage.size}组` : `${byPage.size}页`}-Excel.zip`);
  toast(byColor ? `已按颜色拆成 ${byPage.size} 个 Excel` : byStatus ? `已按状态拆成 ${byPage.size} 个 Excel` : byType ? `已按类型拆成 ${byPage.size} 个 Excel` : `已按页拆成 ${byPage.size} 个 Excel`, 'ok');
}

async function annotsCsvSplit() {
  if (!needDoc()) return;
  saveCurrent();
  const all = annotCsvRows();
  if (all.length === 1) return toast('当前文档没有批注', 'ok');
  const head = all[0];
  const byPage = new Map();
  for (const r of all.slice(1)) {
    const k = r[0];
    if (!byPage.has(k)) byPage.set(k, []);
    byPage.get(k).push(r);
  }
  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();
  const keys = [...byPage.keys()].sort((a, b) => a - b);
  for (const k of keys) {
    zip.file(`P${k}.csv`, csvText([head, ...byPage.get(k)]));
  }
  const fnote = annotFilterNote();
  const idxLines = [];
  if (fnote) idxLines.push(`# 筛选：${fnote}（共 ${all.length - 1} 条批注）`);
  idxLines.push(`# 共 ${byPage.size} 页有批注，合计 ${all.length - 1} 条（全文 ${S.pages.length} 页）`);
  const totalN = all.length - 1;
  idxLines.push('页码,条数,文件,占比');
  for (const k of keys) idxLines.push(`${k},${byPage.get(k).length},P${k}.csv,${Math.round((byPage.get(k).length / totalN) * 100)}%`);
  idxLines.push(`合计,${totalN},,100%`);
  zip.file('索引.csv', '\ufeff' + idxLines.join('\r\n'));
  download(await zip.generateAsync({ type: 'blob' }), baseName(currentName(), `-批注分页${annotFilterTag()}.zip`));
  toast(`已导出 ${byPage.size} 个 CSV（共 ${all.length - 1} 条）`, 'ok');
}

/* ---------- 转 HTML（图片版） ---------- */
$('#btn-tohtml').addEventListener('click', async () => {
  if (!needDoc()) return;
  try {
    const bytes = await bakePdf();
    const imgs = await pagesToImages(bytes, { scale: 2, mime: 'image/jpeg', quality: 0.9 });
    const b64 = (u8) => {
      let s = '';
      const CH = 0x8000;
      for (let i = 0; i < u8.length; i += CH) s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
      return btoa(s);
    };
    const name = baseName(currentName(), '');
    const body = imgs.map((im, i) => `<figure><img src="data:image/jpeg;base64,${b64(im.bytes)}" alt="第 ${i + 1} 页"><figcaption>第 ${i + 1} 页 / 共 ${imgs.length} 页</figcaption></figure>`).join('\n');
    const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>${escHtml(name)}</title>
<style>
body{margin:0;background:#e9ebf0;font:14px/1.6 "Microsoft YaHei",sans-serif}
main{max-width:900px;margin:0 auto;padding:24px 16px 60px}
figure{margin:0 0 22px;background:#fff;box-shadow:0 1px 6px rgba(0,0,0,.14);padding:10px}
img{display:block;width:100%;height:auto}
figcaption{text-align:center;color:#8a90a0;font-size:12px;padding-top:8px}
@media print{body{background:#fff}figure{box-shadow:none;page-break-after:always}figcaption{display:none}}
</style></head>
<body><main>
${body}
</main></body></html>`;
    download(new Blob([html], { type: 'text/html;charset=utf-8' }), `${name}.html`);
    toast('已导出离线 HTML', 'ok');
  } catch (e) { fail(e); }
});

/* ---------- 加密 / 解密 ---------- */
$('#btn-encrypt').addEventListener('click', async () => {
  if (!needDoc()) return;
  const pw = await dialog({ title: '设置打开密码', sub: '导出后的 PDF 需要该密码才能打开，请妥善保管。', password:true, multiline:false });
  if (!pw) return;
  try {
    const bytes = await bakePdf();
    const out = await T.encryptPdf(bytes, {
      userPassword: pw,
      algorithm: $('#enc-algo').value,
      permissions: { printing: $('#enc-print').checked, copying: $('#enc-copy').checked }
    });
    download(out, baseName(currentName(), '-加密.pdf'));
    toast('已导出加密 PDF，请妥善保管密码', 'ok');
  } catch (e) { fail(e, '加密失败'); }
});

$('#btn-decrypt').addEventListener('click', async () => {
  if (!needDoc()) return;
  const spec = S.pages[0];
  const raw = S.docs.size === 1 ? S.docs.get(spec.docId).bytes : await bakePdf();
  if (!T.isEncrypted(raw)) return toast('当前文档没有加密', 'ok');
  const pw = await dialog({ title: '移除密码', sub: '输入当前 PDF 的打开密码', password:true, multiline:false });
  if (!pw) return;
  try {
    const out = await T.decryptPdf(raw, pw);
    await setDocument(out, currentName());
    toast('密码已移除，可正常导出', 'ok');
  } catch (e) {
    console.error(e);
    toast('密码不正确或文档未加密', 'err');
  }
});

/* ---------- 手写签名 ---------- */
/** 手写板：返回裁掉空白的 PNG dataURL，取消返回 null */
function signaturePad() {
  return new Promise((resolve) => {
    const ov = document.createElement('div');
    ov.className = 'sig-mask';
    ov.innerHTML = `<div class="sig-box">
      <div class="sig-t">手写签名</div>
      <canvas class="sig-cv" width="1040" height="380"></canvas>
      <div class="sig-bar">
        <button class="btn" data-a="clear">重写</button>
        <span class="tip">按住鼠标或手指书写，签好后点「插入」</span>
        <button class="btn" data-a="cancel">取消</button>
        <button class="btn primary" data-a="ok">插入</button>
      </div>
    </div>`;
    document.body.appendChild(ov);
    const cv = ov.querySelector('.sig-cv');
    const cx = cv.getContext('2d');
    cx.lineWidth = 5;
    cx.lineCap = 'round';
    cx.lineJoin = 'round';
    cx.strokeStyle = '#111';
    let drawing = false;
    let dirty = false;
    const at = (e) => {
      const r = cv.getBoundingClientRect();
      return { x: ((e.clientX - r.left) * cv.width) / r.width, y: ((e.clientY - r.top) * cv.height) / r.height };
    };
    cv.addEventListener('pointerdown', (e) => {
      drawing = true;
      dirty = true;
      cv.setPointerCapture(e.pointerId);
      const p = at(e);
      cx.beginPath();
      cx.moveTo(p.x, p.y);
    });
    cv.addEventListener('pointermove', (e) => {
      if (!drawing) return;
      const p = at(e);
      cx.lineTo(p.x, p.y);
      cx.stroke();
    });
    cv.addEventListener('pointerup', () => { drawing = false; });
    const done = (v) => { ov.remove(); resolve(v); };
    ov.addEventListener('click', (e) => {
      const a = e.target && e.target.dataset && e.target.dataset.a;
      if (a === 'clear') { cx.clearRect(0, 0, cv.width, cv.height); dirty = false; }
      else if (a === 'cancel') done(null);
      else if (a === 'ok') {
        const url = dirty ? trimCanvas(cv) : null;
        if (url) saveSign(url);
        done(url);
      }
    });
  });
}

/** 去掉四周透明留白，输出 PNG dataURL */
function trimCanvas(cv) {
  const cx = cv.getContext('2d');
  const { data } = cx.getImageData(0, 0, cv.width, cv.height);
  let x0 = cv.width, y0 = cv.height, x1 = -1, y1 = -1;
  for (let y = 0; y < cv.height; y++) {
    for (let x = 0; x < cv.width; x++) {
      if (data[(y * cv.width + x) * 4 + 3] > 8) {
        if (x < x0) x0 = x;
        if (y < y0) y0 = y;
        if (x > x1) x1 = x;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) return null;
  const pad = 12;
  const w = x1 - x0 + 1 + pad * 2;
  const h = y1 - y0 + 1 + pad * 2;
  const out = document.createElement('canvas');
  out.width = w;
  out.height = h;
  out.getContext('2d').drawImage(cv, x0 - pad, y0 - pad, w, h, 0, 0, w, h);
  return out.toDataURL('image/png');
}

$('#btn-sign').addEventListener('click', async () => {
  if (!needDoc()) return;
  const url = await signaturePad();
  if (!url) return;
  setTool('select');
  anno.addImage(url);
  toast('签名已插入，可拖动、缩放后放到任意位置', 'ok');
});

/* ================= 第二批：印章 / 拼版 / 拆分 / 长图 / 真密文 / OCR 文字层 ================= */

/** 生成红色电子印章（透明底 PNG） */
function makeStamp(text) {
  const S0 = 440;
  const cv = document.createElement('canvas');
  cv.width = cv.height = S0;
  const cx = cv.getContext('2d');
  const c = S0 / 2;
  const red = '#d92b2b';
  cx.strokeStyle = red;
  cx.fillStyle = red;
  cx.lineWidth = 11;
  cx.beginPath();
  cx.arc(c, c, c - 16, 0, Math.PI * 2);
  cx.stroke();
  // 五角星
  const R = 40, r0 = 16, starY = c - 104;
  cx.beginPath();
  for (let i = 0; i < 10; i++) {
    const ang = -Math.PI / 2 + (i * Math.PI) / 5;
    const rad = i % 2 ? r0 : R;
    const x = c + Math.cos(ang) * rad, y = starY + Math.sin(ang) * rad;
    i ? cx.lineTo(x, y) : cx.moveTo(x, y);
  }
  cx.closePath();
  cx.fill();
  cx.textAlign = 'center';
  cx.textBaseline = 'middle';
  const chars = [...text];
  const fs = Math.max(16, Math.min(40, Math.floor(560 / Math.max(3, chars.length))));
  cx.font = `bold ${fs}px "Microsoft YaHei","PingFang SC",sans-serif`;
  cx.fillText(text, c, c + 40);
  cx.font = 'bold 26px "Microsoft YaHei","PingFang SC",sans-serif';
  cx.fillText('专 用 章', c, c + 130);
  return cv.toDataURL('image/png');
}

$('#btn-stamp').addEventListener('click', async () => {
  if (!needDoc()) return;
  const t = await dialog({ title: '电子印章', sub: '印章上的单位名称（单行文字）', value: '示例科技有限公司' });
  if (!t || !t.trim()) return;
  setTool('select');
  const url = makeStamp(t.trim());
  anno.addImage(url);
  saveStamp(t.trim(), url);
  toast('印章已插入并存入印章库，可拖动 / 缩放后盖章', 'ok');
});

$('#btn-nup').addEventListener('click', async () => {
  if (!needDoc()) return;
  const m = $('#nup-mode').value;
  const grid = m === 'v2' ? [1, 2] : m === 'h2' ? [2, 1] : m === 'g4' ? [2, 2] : [3, 3];
  const label = $('#btn-nup span');
  const old = label.textContent;
  label.textContent = '拼版中…';
  try {
    await bakeAndSet((b) => T.nupPdf(b, { cols: grid[0], rows: grid[1], size: $('#resize-size').value }), baseName(currentName(), `-${grid[0]}x${grid[1]}.pdf`));
    toast(`已按 ${grid[0]}×${grid[1]} 拼版`, 'ok');
  } catch (e) { fail(e, '拼版失败'); } finally {
    label.textContent = old;
  }
});

$('#btn-split').addEventListener('click', async () => {
  if (!needDoc()) return;
  try {
    const baked = await bakePdf();
    const pdf = await V.openDocument(baked);
    const stem = baseName(currentName(), '');
    const step = Math.max(1, +($('#split-size')?.value || 1));
    const JSZip = await loadZip();
    const zip = new JSZip();
    const n = pdf.numPages;
    for (let s = 0; s < n; s += step) {
      const end = Math.min(n, s + step);
      const idx = [];
      for (let i = s; i < end; i++) idx.push(i);
      const name = step === 1
        ? `${stem}-${String(s + 1).padStart(3, '0')}.pdf`
        : `${stem}-${s + 1}-${end}.pdf`;
      zip.file(name, await T.extractPagePdf(baked, idx));
    }
    const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
    download(blob, `${stem}-拆分.zip`);
    toast(`已拆成 ${Math.ceil(n / step)} 份`, 'ok');
  } catch (e) { fail(e, '拆分失败'); }
});

/* 空白页检测：没有文字层、墨迹占比又极低的页当作空白（扫描件夹的空白背面） */
async function detectBlankPages(thr, pages = S.pages, signal, onProgress) {
  const revision = documentRevision;
  const cv = document.createElement('canvas');
  const out = [];
  for (let i = 0; i < pages.length; i++) {
    if (signal?.aborted) return [];
    if (revision !== documentRevision) throw new Error('文档已切换，检测已取消。');
    onProgress?.(i+1,pages.length);
    const spec = pages[i];
    if (spec.model?.length) continue;
    const doc = await getPdf(spec.docId);
    const page = await doc.getPage(spec.index + 1);
    const rot = normRot(page.rotate + (spec.extraRot || 0));
    const base = page.getViewport({ scale: 1, rotation: rot });
    if ((await page.getAnnotations()).length) continue;
    const tc = await page.getTextContent();
    if (tc.items.some((it) => it.str && it.str.trim())) continue;
    await V.renderPage(page, cv, Math.min(1, 190 / base.width, 360 / base.height), rot, 1);
    const d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
    let dark = 0;
    for (let k = 0; k < d.length; k += 4) {
      if ((d[k] + d[k + 1] + d[k + 2]) / 3 < 200) dark++;
    }
    const ratio = dark / (cv.width * cv.height);
    if (ratio <= thr) out.push({ i, ratio });
  }
  return out;
}

$('#btn-blank').addEventListener('click', async () => {
  if (!needDoc()) return;
  const thr = +(document.querySelector('#blank-thr')?.value || 0.005);
  const btn = $('#btn-blank');
  const old = btn.textContent;
  btn.textContent = '检测中…';
  btn.disabled = true;
  try {
    saveCurrent();
    const revision = documentRevision;
    const blanks = await detectBlankPages(thr);
    if (revision !== documentRevision) return;
    if (!blanks.length) return toast('没找到空白页，这份文档挺干净', 'ok');
    const ok = await confirmDialog(
      `找到 ${blanks.length} 个空白页`,
      `第 ${blanks.map((b) => b.i + 1).join('、')} 页几乎没有墨迹（都低于 ${(thr * 100).toFixed(1)}%）。删掉这几页吗？`
    );
    if (!ok) return toast('没有改动');
    const drop = new Set(blanks.map((b) => b.i));
    const keep = S.pages.map((_, i) => i).filter((i) => !drop.has(i));
    if (!keep.length) return toast('不能把整份文档删空', 'err');
    if (revision !== documentRevision) return;
    await changePageOrder(keep.map(i => S.pages[i]),'已删除 ' + blanks.length + ' 个空白页，剩 ' + keep.length + ' 页');
  } catch (e) { fail(e, '删空白页失败'); } finally {
    btn.textContent = old;
    btn.disabled = false;
  }
});

/* 按写的分组各出一个 PDF：1-3,4-8,9 → 三个文件打包 */
$('#btn-split-ranges').addEventListener('click', async () => {
  if (!needDoc()) return;
  const text = (document.querySelector('#split-ranges')?.value || '').trim();
  if (!text) return toast('先写分组，例如 1-3,4-8,9', 'err');
  try {
    const baked = await bakePdf();
    const n = S.pages.length;
    const parts = text.split(/[,，;；]+/).map((t) => t.trim()).filter(Boolean);
    const JSZip = await loadZip();
    const zip = new JSZip();
    const stem = baseName(currentName(), '');
    let made = 0;
    const used = new Set();
    for (const part of parts) {
      const [rangePart, namePart] = part.split(/[:：]/).map((t) => (t || '').trim());
      const idx = parseRange(rangePart, n);
      if (!idx.length) continue;
      const label = idx.length === 1 ? `${idx[0] + 1}` : `${idx[0] + 1}-${idx[idx.length - 1] + 1}`;
      const base = (namePart || label).replace(/[\\/:*?"<>|]/g, '_');
      let file = `${stem}-${base}`;
      let k = 2;
      while (used.has(file)) file = `${stem}-${base}(${k++})`;
      used.add(file);
      zip.file(`${file}.pdf`, await T.extractPagePdf(baked, idx));
      made++;
    }
    if (!made) return toast('这些范围里没有有效页', 'err');
    const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
    download(blob, `${stem}-分组拆分.zip`);
    toast(`已按 ${made} 个分组拆成 ${made} 份`, 'ok');
  } catch (e) { fail(e, '按组拆分失败'); }
});

/* ---------- 文档体检 ---------- */
$('#btn-audit').addEventListener('click', async () => {
  if (!needDoc()) return;
  try {
    const revision = documentRevision;
    await waitForPageRender(revision);
    const bytes = rawBytes() || await bakePdf({preserveEditable:true,watermark:false,pageno:false});
    const first = S.docs.size === 1 ? [...S.docs.values()][0] : null;
    const r = await T.auditPdf(bytes, first ? first.password : undefined);
    const esc = (t) => String(t).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
    const html = [];
    html.push(`<div class="au-row"><b>${r.pages}</b> 页 · <b>${Math.round(r.bytes / 1024)}</b> KB · 图片 <b>${r.images}</b> 个${r.encrypted ? ' · <span class="au-tag warn">已加密</span>' : ''}</div>`);
    html.push('<div class="au-sec">页面尺寸</div>');
    for (const sz of r.sizes) html.push(`<div class="au-row">${esc(sz.label)} × <b>${sz.count}</b> 页</div>`);
    html.push('<div class="au-sec">字体</div>');
    if (!r.fonts.length) html.push('<div class="au-row">没有字体对象（纯图片文档）</div>');
    for (const f of r.fonts) {
      const pg = f.pages || [];
      const span = pg.length ? `第 ${pg[0]}${pg.length > 1 ? `–${pg[pg.length - 1]}` : ''} 页` : '';
      html.push(`<div class="au-row${pg.length ? ' au-jump' : ''}"${pg.length ? ` data-jump="${pg[0]}"` : ''}><b>${esc(f.name)}</b><span class="au-tag">${esc(f.type)}</span>${f.embedded ? '<span class="au-tag">已内嵌</span>' : '<span class="au-tag warn">未内嵌</span>'}${f.subset ? '<span class="au-tag">子集</span>' : ''}${span ? `<span class="au-tag">${span}</span>` : ''}</div>`);
    }
    if (revision !== documentRevision) return;
    $('#audit-out').innerHTML = html.join('');
    const miss = r.fonts.filter((f) => !f.embedded).length;
    toast(miss ? `有 ${miss} 个字体没内嵌，换台机器可能显示异常` : '字体全部内嵌，可以放心分发', miss ? 'err' : 'ok');
  } catch (e) { fail(e, '体检失败'); }
});

document.addEventListener('click', (e) => {
  const m = $('#thumb-menu');
  if (m && !m.hidden && !m.contains(e.target)) hideThumbMenu();
});
document.addEventListener('scroll', hideThumbMenu, true);

$('#audit-out').addEventListener('click', (e) => {
  const row = e.target.closest('.au-jump');
  if (!row) return;
  const p = +row.dataset.jump;
  if (p >= 1 && p <= S.pages.length) showPage(p - 1);
});

/* ---------- 批量旋转选中页 ---------- */
async function rotatePagesAt(idxs, deg) {
  const selected = pageIds(idxs);
  if (!selected.size) return toast('页面范围是空的','err');
  await changePageOrder(turnPages(S.pages,selected,deg),'已旋转 ' + selected.size + ' 页');
}
$('#btn-rot-range-r').addEventListener('click', async () => {
  if (!needDoc()) return;
  await rotatePagesAt(parseRange($('#range-input').value, S.pages.length), 90);
});
$('#btn-rot-range-l').addEventListener('click', async () => {
  if (!needDoc()) return;
  await rotatePagesAt(parseRange($('#range-input').value, S.pages.length), 270);
});

/* ---------- 导出预设 ---------- */
const PRESET_KEY = 'pdfs_presets_v1';
function readExportCfg() {
  return {
    dpi: $('#opt-dpi').value,
    annots: $('#opt-annots').checked,
    flatten: $('#opt-flatten').checked,
    wmText: $('#wm-text').value,
    wmText2: $('#wm-text2')?.value || '',
    wmRange2: $('#wm-range2')?.value || '',
    wmSize: $('#wm-size').value,
    wmAlpha: $('#wm-alpha').value,
    optWm: $('#opt-wm').checked,
    optPn: $('#opt-pn').checked,
    optShrink: !!($('#opt-shrink') && $('#opt-shrink').checked),
    optPrecheck: !!($('#opt-precheck') && $('#opt-precheck').checked),
    pnFormat: $('#pn-format') ? $('#pn-format').value : '',
    pnStyle: $('#pn-style') ? $('#pn-style').value : 'arabic',
    pnStart: $('#pn-start') ? $('#pn-start').value : '1',
    pnPos: $('#pn-pos') ? $('#pn-pos').value : 'bottom-center',
    pnParity: $('#pn-parity') ? $('#pn-parity').value : 'all',
    pnPairRange: $('#pn-pair-range') ? $('#pn-pair-range').value : '',
    pnFrom: $('#pn-from') ? $('#pn-from').value : '1',
    pnSkip: !!($('#pn-skip') && $('#pn-skip').checked),
    pnHalo: !!($('#pn-halo') && $('#pn-halo').checked),
    pnHaloColor: $('#pn-halo-color') ? $('#pn-halo-color').value : '#ffffff',
    pnHaloOp: $('#pn-halo-op') ? $('#pn-halo-op').value : '85',
    pnHaloR: $('#pn-halo-r') ? $('#pn-halo-r').value : '0',
    pnHaloBd: !!($('#pn-halo-bd') && $('#pn-halo-bd').checked),
    pnHaloBdColor: $('#pn-halo-bd-color') ? $('#pn-halo-bd-color').value : '#c9ced6',
    pnNoFirst: !!($('#pn-no-first') && $('#pn-no-first').checked),
    pnNoLast: !!($('#pn-no-last') && $('#pn-no-last').checked),
    pnNoSel: !!($('#pn-no-sel') && $('#pn-no-sel').checked),
    pnHaloBdW: $('#pn-halo-bd-w') ? $('#pn-halo-bd-w').value : '0.6',
    bates: !!($('#opt-bates') && $('#opt-bates').checked),
    batesPrefix: $('#bates-prefix').value,
    batesStart: $('#bates-start').value,
    batesPos: $('#bates-pos') ? $('#bates-pos').value : 'bottom-right',
    batesPad: $('#bates-pad') ? $('#bates-pad').value : '6',
    pnSize: $('#pn-size') ? $('#pn-size').value : '10',
    pnColor: $('#pn-color') ? $('#pn-color').value : '#6b7280',
    pnOutline: !!$('#pn-outline')?.checked,
    pnOutlineColor: $('#pn-outline-color') ? $('#pn-outline-color').value : '#ffffff',
    pnOutlineW: $('#pn-outline-w') ? $('#pn-outline-w').value : '0.5',
    batesOutline: !!$('#bates-outline')?.checked,
    batesOutlineColor: $('#bates-outline-color') ? $('#bates-outline-color').value : '#ffffff',
    batesSize: $('#bates-size') ? $('#bates-size').value : '9',
    batesColor: $('#bates-color') ? $('#bates-color').value : '#111827',
    batesRange: $('#bates-range') ? $('#bates-range').value : '',
    batesRangeReset: !!($('#bates-range-reset') && $('#bates-range-reset').checked),
    pnAvoidGutter: !!($('#pn-avoid-gutter') && $('#pn-avoid-gutter').checked),
    shrinkQ: $('#shrink-q') ? $('#shrink-q').value : '0.72',
    wmRange: $('#wm-range').value,
    wmPos: $('#wm-pos') ? $('#wm-pos').value : 'center',
    splitSize: $('#split-size') ? $('#split-size').value : '1'
  };
}
function applyExportCfg(c) {
  if (!c) return;
  const setVal = (sel, v) => { const el = $(sel); if (el && v != null) el.value = v; };
  const setChk = (sel, v) => { const el = $(sel); if (el) el.checked = !!v; };
  setVal('#opt-dpi', c.dpi);
  setChk('#opt-annots', c.annots);
  setChk('#opt-flatten', c.flatten);
  setVal('#wm-text', c.wmText);
  if (c.wmText2) setVal('#wm-text2', c.wmText2);
  if (c.wmRange2) setVal('#wm-range2', c.wmRange2);
  setVal('#wm-size', c.wmSize);
  setVal('#wm-alpha', c.wmAlpha);
  $('#wm-size').dispatchEvent(new Event('input', { bubbles: true }));
  $('#wm-alpha').dispatchEvent(new Event('input', { bubbles: true }));
  setChk('#opt-wm', c.optWm);
  setChk('#opt-pn', c.optPn);
  setChk('#opt-shrink', c.optShrink);
  setChk('#opt-precheck', c.optPrecheck);
  setVal('#pn-format', c.pnFormat);
  if (c.pnStyle) setVal('#pn-style', c.pnStyle);
  setVal('#pn-start', c.pnStart);
  setVal('#pn-pos', c.pnPos);
  if (c.pnParity) setVal('#pn-parity', c.pnParity);
  setVal('#pn-pair-range', c.pnPairRange);
  setVal('#pn-from', c.pnFrom);
  setChk('#pn-skip', c.pnSkip);
  setChk('#pn-halo', c.pnHalo);
  setVal('#pn-halo-color', c.pnHaloColor);
  setVal('#pn-halo-op', c.pnHaloOp);
  setVal('#pn-halo-r', c.pnHaloR);
  setChk('#pn-halo-bd', c.pnHaloBd);
  setVal('#pn-halo-bd-color', c.pnHaloBdColor);
  setChk('#pn-no-first', c.pnNoFirst);
  setChk('#pn-no-last', c.pnNoLast);
  setChk('#pn-no-sel', c.pnNoSel);
  setVal('#pn-halo-bd-w', c.pnHaloBdW);
  $('#pn-halo-op')?.dispatchEvent(new Event('input', { bubbles: true }));
  $('#pn-halo-r')?.dispatchEvent(new Event('input', { bubbles: true }));
  setChk('#opt-bates', c.bates);
  setVal('#bates-prefix', c.batesPrefix);
  setVal('#bates-start', c.batesStart);
  setVal('#bates-pos', c.batesPos);
  setVal('#bates-pad', c.batesPad);
  setVal('#pn-size', c.pnSize);
  setVal('#pn-color', c.pnColor);
  setChk('#pn-outline', c.pnOutline);
  setVal('#pn-outline-color', c.pnOutlineColor);
  setVal('#pn-outline-w', c.pnOutlineW);
  setChk('#bates-outline', c.batesOutline);
  setVal('#bates-outline-color', c.batesOutlineColor);
  setVal('#bates-size', c.batesSize);
  setVal('#bates-color', c.batesColor);
  setVal('#bates-range', c.batesRange);
  setChk('#bates-range-reset', c.batesRangeReset === true ? true : c.batesRangeReset === false ? false : undefined);
  setChk('#pn-avoid-gutter', c.pnAvoidGutter);
  setVal('#shrink-q', c.shrinkQ);
  setVal('#wm-range', c.wmRange);
  if (c.wmPos) setVal('#wm-pos', c.wmPos);
  setVal('#split-size', c.splitSize);
}
/* 导出设置自动记忆：改哪项记哪项，下次打开还是上次的样子 */
const EXPORT_CFG_KEY = 'pdfs_export_cfg';
let DEFAULT_EXPORT_CFG = null;
function saveExportCfg() {
  try { localStorage.setItem(EXPORT_CFG_KEY, JSON.stringify(readExportCfg())); } catch {}
}
function restoreExportCfg() {
  DEFAULT_EXPORT_CFG = readExportCfg();
  try {
    const raw = localStorage.getItem(EXPORT_CFG_KEY);
    if (raw) applyExportCfg(JSON.parse(raw));
  } catch {}
}
const EXPORT_CFG_IDS = /^(opt-dpi|opt-annots|opt-flatten|opt-shrink|opt-precheck|opt-wm|wm-text|wm-size|wm-alpha|wm-range|opt-pn|pn-format|pn-style|pn-start|pn-from|pn-halo|pn-halo-color|pn-halo-op|pn-halo-r|pn-halo-bd|pn-halo-bd-color|pn-no-first|pn-no-last|pn-no-sel|pn-halo-bd-w|pn-skip|pn-pos|pn-parity|pn-size|pn-color|pn-outline|pn-outline-color|pn-outline-w|opt-bates|bates-outline|bates-outline-color|bates-prefix|bates-start|bates-pos|bates-pad|bates-size|bates-color|bates-range|bates-range-reset|pn-avoid-gutter|pn-pair-range|shrink-q|split-size|wm-pos|wm-tile|wm-angle|wm-text2|wm-range2)$/;
function loadPresets() {
  try { return JSON.parse(localStorage.getItem(PRESET_KEY) || '[]'); } catch { return []; }
}
function savePresets(list) {
  try { localStorage.setItem(PRESET_KEY, JSON.stringify(list)); } catch (e) { console.warn(e); }
}
function renderPresets(sel) {
  const list = loadPresets();
  const el = $('#preset-list');
  el.innerHTML = '<option value="">— 选择 —</option>' + list.map((p, i) => `<option value="${i}">${escHtml(p.name)}</option>`).join('');
  if (sel != null) el.value = String(sel);
}
$('#btn-preset-save').addEventListener('click', async () => {
  const name = await dialog({ title: '保存导出预设', sub: '记住当前的水印、页码、DPI 等设置', value: '默认预设' });
  if (!name) return;
  const list = loadPresets();
  const cfg = readExportCfg();
  const at = list.findIndex((p) => p.name === name);
  if (at >= 0) list[at] = { name, cfg };
  else list.push({ name, cfg });
  savePresets(list.slice(-12));
  renderPresets(at >= 0 ? at : list.length - 1);
  toast(`预设「${name}」已保存`, 'ok');
});
$('#btn-preset-apply').addEventListener('click', () => {
  const idx = $('#preset-list').value;
  if (idx === '') return toast('先选一个预设', 'err');
  const p = loadPresets()[+idx];
  if (!p) return;
  applyExportCfg(p.cfg);
  toast(`已套用「${p.name}」`, 'ok');
});
$('#btn-preset-export')?.addEventListener('click', () => {
  const list = loadPresets();
  if (!list.length) return toast('还没有存过预设', 'err');
  const json = JSON.stringify({ app: 'pdf-studio', kind: 'presets', version: 1, savedAt: new Date().toISOString(), presets: list }, null, 2);
  download(new Blob([json], { type: 'application/json' }), baseName(currentName(), '-导出预设.json'));
  toast(`已导出 ${list.length} 个预设到 JSON`, 'ok');
});
$('#btn-preset-import')?.addEventListener('click', () => {
  pickFiles('.json,application/json', false, async (files) => {
    try {
      const text = await files[0].text();
      const data = JSON.parse(text);
      const arr = Array.isArray(data) ? data : Array.isArray(data.presets) ? data.presets : null;
      if (!arr) throw new Error('这个 JSON 里没有预设列表');
      const list = loadPresets();
      let added = 0;
      let merged = 0;
      for (const p of arr) {
        if (!p || typeof p.name !== 'string' || !p.cfg) continue;
        const at = list.findIndex((x) => x.name === p.name);
        if (at >= 0) { list[at] = { name: p.name, cfg: p.cfg }; merged++; } else { list.push({ name: p.name, cfg: p.cfg }); added++; }
      }
      if (!added && !merged) throw new Error('里面没有可用的预设');
      savePresets(list.slice(-12));
      renderPresets(added + merged - 1);
      toast(`导入完成：新增 ${added} 个、覆盖 ${merged} 个`, 'ok');
    } catch (e) { toast('导入失败：' + e.message, 'err'); }
  });
});
$('#btn-preset-del').addEventListener('click', () => {
  const idx = $('#preset-list').value;
  if (idx === '') return toast('先选一个预设', 'err');
  const list = loadPresets();
  const p = list[+idx];
  if (!p) return;
  list.splice(+idx, 1);
  savePresets(list);
  renderPresets();
  toast(`已删除「${p.name}」`, 'ok');
});
$('#btn-export-reset')?.addEventListener('click', () => {
  try { localStorage.removeItem(EXPORT_CFG_KEY); } catch {}
  if (DEFAULT_EXPORT_CFG) applyExportCfg(DEFAULT_EXPORT_CFG);
  try { updateExportSum(); updateExportPrev(); } catch {}
  toast('导出设置已恢复默认', 'ok');
});

/* ---------- 按书签拆分 ---------- */
$('#btn-split-bm').addEventListener('click', async () => {
  if (!needDoc()) return;
  const parts = bookmarkSections(S.bookmarks,S.pages.length);
  if (!parts.length) return toast('没有可用书签，请先添加书签或自动生成目录。','warn');
  const revision = documentRevision;
  const button = $('#btn-split-bm');
  button.disabled = true;
  try {
    await waitForPageRender(revision);
    const bytes = await bakePdf();
    const JSZip = await loadZip();
    const zip = new JSZip();
    const stem = baseName(currentName(), '');
    for (const [k,{start,end,title}] of parts.entries()) {
      if (revision !== documentRevision) throw new Error('文档已切换，本次拆分已取消。');
      const idx = Array.from({length:end-start},(_,i) => start+i);
      const safe = title.replace(/[\\/:*?"<>|]/g,'_').slice(0,40) || '章节';
      zip.file(String(k+1).padStart(2,'0') + '-' + safe + '.pdf',await T.extractPagePdf(bytes,idx));
      showBar(k+1,parts.length);
    }
    const blob = await zip.generateAsync({type:'blob',compression:'STORE'});
    if (revision !== documentRevision) return;
    download(blob,stem + '-按书签拆分.zip');
    toast('已按一级书签拆成 ' + parts.length + ' 份，包含全部 ' + S.pages.length + ' 页。','ok');
  } catch (e) { fail(e,'按书签拆分失败'); }
  finally { button.disabled = false; hideBar(); }
});

/* ---------- 查找替换（覆盖式） ---------- */
/* 替换前的命中预演：和「全部替换」用同一套逐 item 计算，数字才对得上 */
async function countFind(q, previewSet = null) {
  let total = 0;
  let page = 0;
  const previews = [];
  const counts = [];
  if (!q || !S.pages.length) return { total, page, previews, counts };
  for (let i = 0; i < S.pages.length; i++) {
    const spec = S.pages[i];
    let n = 0;
    try {
      const doc = await getPdf(spec.docId);
      const p = await doc.getPage(spec.index + 1);
      const rot = normRot(p.rotate + spec.extraRot);
      const base = p.getViewport({ scale: 1, rotation: rot });
      const items = await V.textItems(p, base);
      for (const it of items) {
        const str = it.str || '';
        let at = str.indexOf(q);
        while (at >= 0) {
          n++;
          if (previews.length < 3 && (!previewSet || previewSet.has(i))) {
            previews.push({ page: i, snippet: str.slice(Math.max(0, at - 12), at + q.length + 12).trim() });
          }
          at = str.indexOf(q, at + q.length);
        }
      }
    } catch { n = 0; }
    counts[i] = n;
    if (i === S.cur) page = n;
    total += n;
  }
  return { total, page, previews, counts };
}
let findCountTimer = 0;
function paintFindCount() {
  const el = $('#find-count');
  if (!el) return;
  const q = $('#find-text').value;
  if (!q) { el.textContent = ''; el.title = ''; return; }
  el.textContent = '\u6838\u7b97\u4e2d\u2026';
  clearTimeout(findCountTimer);
  findCountTimer = setTimeout(async () => {
    try {
      const r = await countFind(q);
      el.textContent = r.total ? `\u5168\u6587 ${r.total} \u5904 \u00b7 \u672c\u9875 ${r.page} \u5904` : '\u6ca1\u627e\u5230';
      el.title = r.total ? `\u5168\u6587 ${r.total} \u5904 \u3001\u5f53\u524d\u7b2c ${S.cur + 1} \u9875 ${r.page} \u5904` : `\u6ca1\u627e\u5230\u300c${q}\u300d`;
    } catch { el.textContent = ''; }
  }, 320);
}
$('#find-text').addEventListener('input', paintFindCount);
$('#find-text').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('#btn-replace-all').click(); } });

/* 列出来：把查找词直接丢进底栏搜索，逐处跳着看 */
$('#btn-find-list').addEventListener('click', async () => {
  if (!needDoc()) return;
  const q = $('#find-text').value.trim();
  if (!q) return toast('先填要查找的文字', 'err');
  const inp = $('#search-input');
  searchOpen(true);
  inp.value = q;
  searchHistAt = -1;
  rememberSearch(q);
  S.searchHits = [];
  S.searchAt = -1;
  await runSearch(0);
  toast(`已列出「${q}」的全部命中`, 'ok');
});

$('#btn-replace-all').addEventListener('click', async () => {
  if (!needDoc()) return;
  const q = $('#find-text').value;
  const rep = $('#replace-text').value;
  if (!q) return toast('先填要查找的文字', 'err');
  const onlyCur = $('#opt-replace-page').checked;
  const onlySel = !onlyCur && $('#opt-replace-sel')?.checked && S.thumbSel && S.thumbSel.size > 0;
  const targets = onlySel ? [...S.thumbSel].sort((a, b) => a - b)
    : onlyCur ? [S.cur] : S.pages.map((_, i) => i);
  /* 先算一遍要改多少处，不然点下去就是盲替换 */
  const pre = await countFind(q, onlySel ? new Set(S.thumbSel) : onlyCur ? new Set([S.cur]) : null);
  const willDo = onlySel ? targets.reduce((a, i) => a + (pre.counts[i] || 0), 0) : onlyCur ? pre.page : pre.total;
  if (!willDo) return toast(`没找到「${q}」${onlyCur ? '（本页）' : onlySel ? '（选中的页）' : ''}`, 'err');
  let firstAt = -1;
  const pv = pre.previews.map((p) => `第 ${p.page + 1} 页「${p.snippet}」`).join(' · ');
  const subTxt = `原文「${q}」→新文「${rep || '（留空）'}」${onlySel ? '，只处理选中的 ' + targets.length + ' 页' : onlyCur ? '，只处理第 ' + (S.cur + 1) + ' 页' : '，全文 ' + S.pages.length + ' 页'}。白块盖住原文再写，导出后生效。${pv ? ` 前 ${pre.previews.length} 处：${pv}` : ''}`;
  if (!(await confirmDialog(`替换 ${willDo} 处？`, subTxt))) return;
  let hits = 0;
  try {
    for (const i of targets) {
      const spec = S.pages[i];
      const doc = await getPdf(spec.docId);
      const page = await doc.getPage(spec.index + 1);
      const rot = normRot(page.rotate + spec.extraRot);
      const base = page.getViewport({ scale: 1, rotation: rot });
      const items = await V.textItems(page, base);
      const model = i === S.cur ? anno.serialize() : (spec.model || []).slice();
      for (const it of items) {
        const str = it.str || '';
        let at = str.indexOf(q);
        if (at < 0) continue;
        const per = it.width / Math.max(1, str.length);
        while (at >= 0) {
          const w = q.length * per;
          model.push({
            type: 'retext',
            x: it.left + at * per,
            y: it.top,
            w: Math.max(w, 4),
            h: it.height,
            text: rep,
            size: Math.max(4, it.height * 0.9),
            color: '#111827',
            mask: '#ffffff'
          });
          if (firstAt < 0) firstAt = i;
          hits++;
          at = str.indexOf(q, at + q.length);
        }
      }
      if (i === S.cur) anno.load(model);
      else spec.model = model;
    }
    if (!hits) return toast(`没找到「${q}」`, 'err');
    if (firstAt >= 0 && firstAt !== S.cur) await showPage(firstAt);
    const fc = $('#find-count');
    if (fc) { fc.textContent = `已替换 ${hits} 处（导出后生效）`; fc.title = ''; }
    toast(`替换 ${hits} 处${onlySel ? '（选中的页）' : onlyCur ? '' : '（全文）'}，导出后生效`, 'ok');
  } catch (e) { fail(e, '替换失败'); }
});

$('#btn-longimg').addEventListener('click', async () => {
  if (!needDoc()) return;
  try {
    const pdf = await V.openDocument(await bakePdf());
    const cvs = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const cv = document.createElement('canvas');
      await V.renderPage(page, cv, 2, 0, 1);
      cvs.push(cv);
    }
    const gap = 12;
    const W = Math.max(...cvs.map((c) => c.width));
    const H = cvs.reduce((s, c) => s + c.height, 0) + gap * (cvs.length - 1);
    const out = document.createElement('canvas');
    out.width = W;
    out.height = H;
    const cx = out.getContext('2d');
    cx.fillStyle = '#fff';
    cx.fillRect(0, 0, W, H);
    let y = 0;
    for (const c of cvs) {
      cx.drawImage(c, Math.round((W - c.width) / 2), y);
      y += c.height + gap;
    }
    const blob = await new Promise((res) => out.toBlob(res, 'image/png'));
    download(blob, baseName(currentName(), '-长图.png'));
    toast(`已拼成 ${cvs.length} 页长图`, 'ok');
  } catch (e) { fail(e, '生成失败'); }
});

$('#btn-redact').addEventListener('click', async () => {
  if (!needDoc()) return;
  saveCurrent();
  const dark = [];
  S.pages.forEach((sp, i) => {
    if ((sp.model || []).some((m) => m.type === 'whiteout')) dark.push(i);
  });
  if (!dark.length) return toast('先用「白块」把要隐藏的内容盖住，再点这里生成真密文', 'err');
  try {
    const baked = await bakePdf();
    const pdf = await V.openDocument(baked);
    const raster = new Map();
    for (const i of dark) {
      const page = await pdf.getPage(i + 1);
      const vp = page.getViewport({ scale: 1 });
      const cv = document.createElement('canvas');
      await V.renderPage(page, cv, 2, 0, 1);
      const blob = await new Promise((res) => cv.toBlob(res, 'image/png'));
      raster.set(i, { bytes: new Uint8Array(await blob.arrayBuffer()), w: vp.width, h: vp.height });
    }
    const out = await T.redactPages(baked, new Set(dark), raster);
    download(out, baseName(currentName(), '-密文.pdf'));
    toast(`第 ${dark.map((i) => i + 1).join('、')} 页已整页栅格化，原文无法再复制或搜索`, 'ok');
  } catch (e) { fail(e, '密文化失败'); }
});

$('#btn-ocrpdf').addEventListener('click', async () => {
  if (!needDoc()) return;
  saveCurrent();
  const idx = S.cur;
  const baked = await bakePdf();
  const pdf = await V.openDocument(baked);
  const page = await pdf.getPage(idx + 1);
  const vp = page.getViewport({ scale: 1 });
  const cv = document.createElement('canvas');
  const K = 2;
  await V.renderPage(page, cv, K, 0, 1);
  const lang = $('#ocr-lang').value || 'chi_sim+eng';
  toast('正在识别当前页…');
  try {
    const { recognize } = await loadOcr();
    const r = await recognize(cv, lang);
    const words = (r.words || []).filter((w) => w.text.trim() && (w.confidence ?? 0) > 35);
    if (!words.length) return toast('这一页没有识别到文字', 'err');
    const sx = vp.width / cv.width, sy = vp.height / cv.height;
    const layer = [];
    for (const w of words) {
      const x = w.bbox.x0 * sx, yTop = w.bbox.y0 * sy;
      const ww = (w.bbox.x1 - w.bbox.x0) * sx, hh = (w.bbox.y1 - w.bbox.y0) * sy;
      const [px, py] = vp.convertToPdfPoint(x, yTop + hh);
      layer.push({ text: w.text.replace(/\s+/g, ''), x: px, y: py, size: Math.max(4, hh || ww) });
    }
    const res = await T.addTextLayer(baked, [{ index: idx, words: layer }]);
    await setDocument(res.bytes, currentName());
    toast(`已为第 ${idx + 1} 页写入 ${res.count} 个词的可搜索文字层`, 'ok');
  } catch (e) { fail(e, '识别失败'); }
});


/* ================= 第三批：表单域 / 全篇OCR / 脱敏 / 证件 / 朗读 / 夜间 ================= */
anno.onNeedField = async (rect) => {
  const kind = $('#field-kind').value;
  S.fieldSeq = (S.fieldSeq || 0) + 1;
  const def = (kind === 'check' ? 'check_' : kind === 'select' ? 'select_' : 'text_') + S.fieldSeq;
  const name = await dialog({
    title: '新建表单域',
    sub: '字段名（建议英文 / 数字，导出后可在任意 PDF 阅读器里填写）',
    value: def
  });
  if (!name || !name.trim()) return;
  const model = anno.serialize();
  model.push({
    type: 'field',
    kind,
    name: name.trim(),
    x: rect.x, y: rect.y, w: rect.w, h: rect.h,
    options: kind === 'select' ? ['选项一', '选项二'] : null,
    value: ''
  });
  anno.load(model);
  toast(`已添加${kind === 'check' ? '复选框' : kind === 'select' ? '下拉框' : '文本框'}「${name.trim()}」`, 'ok');
};

anno.onNeedLink = async (rect) => {
  const raw = await dialog({
    title: '添加链接',
    sub: '填网址（https://…）做外链；填 #3 表示跳到本文档第 3 页',
    value: 'https://'
  });
  const v = (raw || '').trim();
  if (!v) return;
  const model = anno.serialize();
  const base = { type: 'link', x: rect.x, y: rect.y, w: rect.w, h: rect.h };
  const jump = v.match(/^#\s*(\d+)$/);
  if (jump) {
    const p = Math.max(1, Math.min(S.pages.length, +jump[1]));
    model.push({ ...base, page: p });
    toast(`已添加跳转到第 ${p} 页的链接`, 'ok');
  } else {
    model.push({ ...base, url: /^[a-z]+:/i.test(v) ? v : 'https://' + v });
    toast('已添加外链', 'ok');
  }
  anno.load(model);
};

anno.onLinkEdit = async (rect, meta) => {
  const cur = meta.url ? String(meta.url) : `#${meta.page || 1}`;
  const raw = await dialog({
    title: '编辑链接',
    sub: '改网址、改成 #页码 做内跳；清空则删除这个链接',
    value: cur
  });
  if (raw === null) return;
  const v = raw.trim();
  const model = anno.serialize();
  const at = model.findIndex((m) => m.type === 'link'
    && Math.abs(m.x - rect.x) < 1.5 && Math.abs(m.y - rect.y) < 1.5);
  if (at < 0) return;
  if (!v) {
    model.splice(at, 1);
    anno.load(model);
    return toast('已删除链接', 'ok');
  }
  const jump = v.match(/^#\s*(\d+)$/);
  if (jump) {
    model[at] = { ...model[at], url: '', page: Math.max(1, Math.min(S.pages.length, +jump[1])) };
    toast(`链接已改为跳到第 ${model[at].page} 页`, 'ok');
  } else {
    model[at] = { ...model[at], url: /^[a-z]+:/i.test(v) ? v : 'https://' + v, page: 0 };
    toast('链接已更新', 'ok');
  }
  anno.load(model);
};

$('#btn-field').addEventListener('click', () => {
  if (!needDoc()) return;
  setTool('field');
  toast('在页面上拖出一个框，放置表单域', 'ok');
});

$('#btn-ocrall').addEventListener('click', async () => {
  if (!needDoc()) return;
  const lab = $('#btn-ocrall span');
  const old = lab.textContent;
  const lang = $('#ocr-lang').value || 'chi_sim+eng';
  try {
    const baked = await bakePdf();
    const pdf = await V.openDocument(baked);
    const layers = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      lab.textContent = `OCR ${i}/${pdf.numPages}`;
      const page = await pdf.getPage(i);
      const vp = page.getViewport({ scale: 1 });
      const cv = document.createElement('canvas');
      const K = 2;
      await V.renderPage(page, cv, K, 0, 1);
      const { recognize } = await loadOcr();
    const r = await recognize(cv, lang);
      const words = (r.words || []).filter((w) => w.text.trim() && (w.confidence ?? 0) > 35);
      if (!words.length) continue;
      const sx = vp.width / cv.width, sy = vp.height / cv.height;
      const list = [];
      for (const w of words) {
        const x = w.bbox.x0 * sx, yTop = w.bbox.y0 * sy;
        const ww = (w.bbox.x1 - w.bbox.x0) * sx, hh = (w.bbox.y1 - w.bbox.y0) * sy;
        const [px, py] = vp.convertToPdfPoint(x, yTop + hh);
        list.push({ text: w.text.replace(/\s+/g, ''), x: px, y: py, size: Math.max(4, hh || ww) });
      }
      layers.push({ index: i - 1, words: list });
    }
    if (!layers.length) return toast('全篇没有识别到文字', 'err');
    const res = await T.addTextLayer(baked, layers);
    await setDocument(res.bytes, currentName());
    toast(`已为 ${layers.length} 页写入 ${res.count} 个词的可搜索文字层`, 'ok');
  } catch (e) { fail(e, '批量识别失败'); } finally {
    lab.textContent = old;
  }
});

$('#btn-maskword').addEventListener('click', async () => {
  if (!needDoc()) return;
  const q = $('#mask-word').value.trim();
  if (!q) return toast('先输入要遮盖的关键词', 'err');
  saveCurrent();
  let hits = 0, pages = 0;
  for (let i = 0; i < S.pages.length; i++) {
    const spec = S.pages[i];
    const doc = await getPdf(spec.docId);
    const page = await doc.getPage(spec.index + 1);
    const rot = normRot(page.rotate + spec.extraRot);
    const vp = page.getViewport({ scale: 1, rotation: rot });
    const items = await V.textItems(page, vp);
    const model = (spec.model || []).slice();
    let n = 0;
    for (const it of items) {
      if (!it.str || !it.str.includes(q)) continue;
      model.push({
        type: 'whiteout',
        x: it.left - 2, y: it.top - 1,
        w: it.width + 4, h: it.height + 2,
        color: '#111827', opacity: 1
      });
      n++;
    }
    if (n) {
      spec.model = model;
      hits += n;
      pages++;
    }
  }
  if (!hits) return toast(`没有找到「${q}」`, 'err');
  await showPage(S.cur, { noSave: true });
  toast(`已在 ${pages} 页遮盖 ${hits} 处「${q}」；需要彻底删除原文再点「真密文」`, 'ok');
});

$('#btn-idcopy').addEventListener('click', () => {
  const inp = document.createElement('input');
  inp.type = 'file';
  inp.accept = 'image/*';
  inp.multiple = true;
  inp.style.display = 'none';
  document.body.appendChild(inp);
  inp.addEventListener('change', async () => {
    const files = [...inp.files];
    inp.remove();
    if (!files.length) return;
    try {
      const items = [];
      for (const f of files.slice(0, 4)) {
        items.push({ bytes: new Uint8Array(await f.arrayBuffer()), mime: f.type || 'image/png' });
      }
      const out = await T.idCopyPdf(items, { size: $('#resize-size').value });
      await setDocument(out, '证件复印.pdf');
      toast(`已把 ${items.length} 张图按 1:1 排到一页`, 'ok');
    } catch (e) { fail(e, '排版失败'); }
  });
  inp.click();
});

let ttsOn = false;
$('#btn-tts').addEventListener('click', async () => {
  if (!needDoc()) return;
  const btn = $('#btn-tts');
  if (ttsOn) {
    speechSynthesis.cancel();
    ttsOn = false;
    btn.classList.remove('active');
    return;
  }
  const spec = S.pages[S.cur];
  const doc = await getPdf(spec.docId);
  const page = await doc.getPage(spec.index + 1);
  const tc = await page.getTextContent();
  const text = tc.items.map((i) => i.str).join(' ').replace(/\s+/g, ' ').trim();
  if (!text) return toast('这一页没有可朗读的文字', 'err');
  const u = new SpeechSynthesisUtterance(text);
  u.lang = /[\u4e00-\u9fff]/.test(text) ? 'zh-CN' : 'en-US';
  u.onend = () => {
    ttsOn = false;
    btn.classList.remove('active');
  };
  speechSynthesis.cancel();
  speechSynthesis.speak(u);
  ttsOn = true;
  btn.classList.add('active');
  toast('开始朗读当前页', 'ok');
});

/* 深色主题：本地记忆，Ctrl+Shift+D 切换 */
function applyTheme(dark) {
  document.body.classList.toggle('theme-dark', !!dark);
  const bt = $('#btn-theme');
  if (bt) {
    bt.classList.toggle('active', !!dark);
    bt.title = dark ? '切换到浅色主题（Ctrl+Shift+D）' : '深色主题：整套界面换深色，不动文档内容（Ctrl+Shift+D）';
  }
}
function themeOn() { return document.body.classList.contains('theme-dark'); }
/* 纸张柔光：纸面压暗，轻/中/深三档，点一下加一档、右键直接选档 */
const PS_NAMES = ['关', '轻', '中', '深'];
const PS_FACES = ['\u25d0', '\u25d4', '\u25d1', '\u25d5'];
const PS_AUTO_FACE = '\u25c8';
const PS_NIGHT_FACE = '\u263e';
const PS_NIGHT_KEY = 'pdfs_paper_night';
// 夜间时间段：默认 19:00 - 07:00，可改（存 "19:00-7:00"）
function psNightRange() {
  const raw = (localStorage.getItem(PS_NIGHT_KEY) || '').trim();
  const m = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/.exec(raw);
  if (!m) return { from: 19, to: 7, label: '19:00-7:00' };
  const from = Math.min(23, Math.max(0, +m[1] || 0)) + (+m[2] || 0) / 60;
  const to = Math.min(23, Math.max(0, +m[3] || 0)) + (+m[4] || 0) / 60;
  return { from, to, label: raw };
}
function psInNight(now = new Date()) {
  const { from, to } = psNightRange();
  const t = now.getHours() + now.getMinutes() / 60;
  return from <= to ? t >= from && t < to : t >= from || t < to;
}
let psAuto = false;
let psNight = false;
const psDarkQuery = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
function psAutoLevel() { return psDarkQuery && psDarkQuery.matches ? 2 : 0; }
function applyPaperSoft(level) {
  psAuto = level === 'auto';
  psNight = level === 'night';
  const lv = psNight ? (psInNight() ? 2 : 0) : psAuto ? psAutoLevel() : Math.max(0, Math.min(3, +level || 0));
  document.body.classList.toggle('paper-soft', lv > 0);
  document.body.classList.toggle('ps-1', lv === 1);
  document.body.classList.toggle('ps-2', lv === 2);
  document.body.classList.toggle('ps-3', lv === 3);
  const bt = $('#btn-paper');
  if (bt) {
    bt.classList.toggle('active', lv > 0);
    bt.textContent = `纸张柔光 · ${psNight ? '定时' : psAuto ? '自动' : PS_NAMES[lv]}`;
    bt.title = psNight
      ? `纸张柔光：按时间段（${psNightRange().label}，现在${PS_NAMES[lv]}档；点一下=换档，右键可直接选）`
      : psAuto
      ? `纸张柔光：跟随系统（现在是${PS_NAMES[lv]}档；右键可直接选档）`
      : lv === 0
        ? '纸张柔光：把白纸压暗一点，夜里看不刺眼（点一下=轻档，右键直接选档）'
        : `纸张柔光：${PS_NAMES[lv]}档（点一下加一档，右键直接选；不改文件内容）`;
  }
}
function paperSoftOn() { return document.body.classList.contains('paper-soft'); }
function paperSoftLevel() {
  const b = document.body.classList;
  const lv = b.contains('ps-3') ? 3 : b.contains('ps-2') ? 2 : b.contains('ps-1') ? 1 : 0;
  return lv;
}
function paperSoftAuto() { return psAuto; }
function paperSoftNight() { return psNight; }
function setPaperSoft(level, quiet) {
  applyPaperSoft(level);
  try { localStorage.setItem('pdfs_paper_soft', String(level)); } catch { /* 忽略 */ }
  if (quiet) return;
  if (level === 'auto') toast(`纸张柔光：跟随系统（现在是${PS_NAMES[psAutoLevel()]}档）`, 'ok');
  else if (level === 'night') toast(`纸张柔光：按时间段（${psNightRange().label}，现在是${PS_NAMES[psInNight() ? 2 : 0]}档）`, 'ok');
  else toast(level === 0 ? '纸张恢复纯白' : `纸张柔光：${PS_NAMES[+level] || '关'}档`, 'ok');
}
const PS_SAVED = localStorage.getItem('pdfs_paper_soft');
applyPaperSoft(PS_SAVED === 'auto' || PS_SAVED === 'night' ? PS_SAVED : (+PS_SAVED || 0));
/* 按时间段自动切档：每分钟看一次，跨过时间段边界就换 */
setInterval(() => { if (psNight) applyPaperSoft('night'); }, 60000);
psDarkQuery?.addEventListener?.('change', () => { if (psAuto) applyPaperSoft('auto'); });
$('#btn-paper')?.addEventListener('click', () => setPaperSoft((paperSoftLevel() + 1) % 4));
$('#btn-paper')?.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  const el = document.createElement('div');
  el.className = 'ctx-menu';
  document.querySelectorAll('.ctx-menu').forEach((m) => { if (m.id !== 'thumb-menu') m.remove(); });
  document.body.appendChild(el);
  const items = [{ group: '纸张柔光强度' }];
  [1, 2, 3, 0].forEach((lv) => {
    items.push({ text: lv === 0 ? '关（恢复纯白）' : `${PS_NAMES[lv]}档`, run: () => setPaperSoft(lv) });
  });
  items.push({ group: '自动' });
  items.push({ text: '跟随系统深色模式（深色=中档）', run: () => setPaperSoft('auto') });
  items.push({
    text: `按时间段（${psNightRange().label}，夜间=中档${psNight ? ' · 已启用' : ''}）`,
    run: () => setPaperSoft('night'),
  });
  items.push({
    text: '设置时间段…',
    run: async () => {
      const cur = psNightRange().label;
      const v = await dialog('夜间时间段', '格式 时:分-时:分，例如 20:30-7:00。到了这段就自动切到中档，白天恢复纯白。', cur);
      if (v == null) return;
      const txt = String(v).trim();
      if (!/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/.test(txt)) {
        toast('时间段格式不对，示例：19:00-7:00', 'warn');
        return;
      }
      try { localStorage.setItem(PS_NIGHT_KEY, txt); } catch { /* 忽略 */ }
      if (psNight) applyPaperSoft('night');
      toast(`夜间时间段已设为 ${txt}`, 'ok');
    },
  });
  setTimeout(() => renderCtxMenu(el, items, e.clientX, e.clientY), 0);
});
applyTheme(localStorage.getItem('pdfs_theme') === 'dark');
$('#btn-theme')?.addEventListener('click', () => {
  const on = !themeOn();
  applyTheme(on);
  try { localStorage.setItem('pdfs_theme', on ? 'dark' : 'light'); } catch {}
  toast(on ? '深色主题已开启' : '已切回浅色主题');
});
document.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey && e.shiftKey) || e.key.toLowerCase() !== 'd') return;
  e.preventDefault();
  $('#btn-theme')?.click();
});

$('#btn-night').addEventListener('click', () => {
  const on = document.body.classList.toggle('night');
  $('#btn-night').classList.toggle('active', on);
  toast(on ? '夜间阅读已开启' : '夜间阅读已关闭');
});

/* ================= 第四批：小册子 / SVG / 附件 / PDF-A / 对比 / 书签 ================= */
/* 页标签（PageLabels）：只影响「显示与引用」，不改页面本身 */
var pageLabels = [];
var pageLabelTxt = [];
// Reusing the original bytes after a deletion could bring the deleted page
// back via attachment editing, image extraction or the document inspector.
function rawBytes() {
  if (S.docs.size !== 1 || busy || arranging) return null;
  saveCurrent();
  const [id,doc] = S.docs.entries().next().value;
  if (Object.keys(S.forms.get(id)?.values || {}).length) return null;
  return isOriginalLayout(S.pages,id,S.pdfs.get(id)?.numPages) ? doc.bytes : null;
}

/** 动态 file input，用完自动移除（避免在 index.html 里堆控件） */
function pickFiles(accept, multiple, cb) {
  const inp = document.createElement('input');
  inp.type = 'file';
  inp.accept = accept;
  inp.multiple = multiple;
  inp.style.display = 'none';
  document.body.appendChild(inp);
  inp.addEventListener('cancel', () => inp.remove(), { once: true });
  inp.addEventListener('change', () => {
    const fs = [...inp.files];
    inp.remove();
    if (fs.length) cb(fs);
  });
  inp.click();
}

/* ---- 骑马钉小册子 ---- */
$('#btn-booklet').addEventListener('click', async () => {
  if (!needDoc()) return;
  const lab = $('#btn-booklet span');
  const old = lab.textContent;
  lab.textContent = '排版中…';
  try {
    await bakeAndSet((b) => T.bookletPdf(b, { size: $('#resize-size').value }), baseName(currentName(), '-小册子.pdf'));
    toast('已按骑马钉排版：双面打印后沿中线对折即成册', 'ok');
  } catch (e) { fail(e, '小册子排版失败'); } finally {
    lab.textContent = old;
  }
});

/* ---- 插入 SVG（矢量，放大不糊） ---- */
$('#btn-svg').addEventListener('click', () => {
  pickFiles('.svg,image/svg+xml', false, async (files) => {
    try {
      const out = await T.svgToPdf(await files[0].text(), { size: $('#resize-size').value });
      await setDocument(out, baseName(files[0].name, '') + '.pdf');
      toast('SVG 已转成矢量页', 'ok');
    } catch (e) { fail(e, 'SVG 转换失败'); }
  });
});

/* ---- 页标签 ---- */
const PL_STYLES = [
  ['D', '1, 2, 3（十进制）'],
  ['r', 'i, ii, iii（小写罗马）'],
  ['R', 'I, II, III（大写罗马）'],
  ['a', 'a, b, c（小写字母）'],
  ['A', 'A, B, C（大写字母）'],
  ['none', '只显示前缀']
];

/* 把当前文档的页标签读进内存，并在状态栏显示当前页的标签 */
async function loadPageLabels(bytes) {
  pageLabels = [];
  try {
    const src = bytes || rawBytes();
    if (src) pageLabels = await T.getPageLabels(src);
  } catch { pageLabels = []; }
  refreshPageLabelTxt();
}

function refreshPageLabelTxt() {
  pageLabelTxt = PF.labelList(pageLabels, S.pages.length);
  const el = $('#page-label');
  if (!el) return;
  const cur = pageLabelTxt[S.cur];
  const shown = cur && cur !== String(S.cur + 1);
  el.textContent = shown ? `标签 ${cur}` : '';
  el.hidden = !shown;
  el.title = shown ? `这一页的页标签是「${cur}」，阅读器地址栏与打印页码会用它；点一下改页码样式` : '';
  el.classList.toggle('clickable', shown);
  refreshThumbLabels();
}

/* 缩略图左下角的页标签胶囊：只在标签与物理页码不一致时出现 */
function refreshThumbLabels() {
  $$('#thumb-list .thumb').forEach((el, i) => {
    const lb = pageLabelTxt[i];
    const diff = lb && lb !== String(i + 1);
    let box = el.querySelector('.lb');
    if (diff) {
      if (!box) { box = document.createElement('span'); box.className = 'lb'; el.appendChild(box); }
      box.textContent = lb;
      box.title = `页标签「${lb}」（物理第 ${i + 1} 页）`;
    } else if (box) box.remove();
  });
}

// 状态栏的页标签胶囊：点一下直接改页码样式（纸上没标签时不可点）
$('#page-label')?.addEventListener('click', () => {
  if ($('#page-label')?.classList.contains('clickable')) $('#btn-plabel')?.click();
});
$('#btn-plabel').addEventListener('click', async () => {
  if (!needDoc()) return;
  try {
    const now = pageLabels;
    const sample = PF.labelList(now, Math.min(3, S.pages.length)).join(' ');
    const line = await dialog({
      title: '页码样式',
      sub: `共 ${S.pages.length} 页。当前：${now.length ? `已分 ${now.length} 段（前几页 ${sample}）` : '没有设置（就是 1, 2, 3…）'}`
        + `${chr10()}写法：段起点-样式-起始值-前缀，每段一行；不写起点就是第 1 页起。`
        + `${chr10()}样式：D 十进制 / r 小写罗马 / R 大写罗马 / a 小写字母 / A 大写字母 / none 只前缀。`
        + `${chr10()}例：1-r-1 表示第 1 页起用 i, ii, iii；3-D-1-P- 表示第 3 页起 P-1, P-2…`
        + `${chr10()}留空等于清除页标签。`,
      value: now.length ? now.map((r) => [r.from + 1, r.style, r.start, r.prefix].join('-').replace(/-$/, '')).join(chr10()) : ''
    });
    if (line == null) return;
    const txt = String(line).trim();
    let spec = null;
    if (txt) {
      spec = [];
      const bad = [];
      txt.split(/[\n\r]+/).forEach((raw, k) => {
        const one = raw.trim();
        if (!one) return;
        const bits = one.split('-');
        const from = +bits[0];
        if (!Number.isInteger(from) || from < 1 || from > S.pages.length) { bad.push(`第 ${k + 1} 行起点「${bits[0]}」不是 1–${S.pages.length} 的页码`); return; }
        const style = (bits[1] || 'D').trim();
        if (!PL_STYLES.some(([k2]) => k2 === style)) { bad.push(`第 ${k + 1} 行样式「${style}」不认识`); return; }
        const start = bits[2] ? +bits[2] : 1;
        if (!Number.isSafeInteger(start) || start < 1) { bad.push(`第 ${k + 1} 行起始值「${bits[2]}」不是正整数`); return; }
        spec.push({ from: from - 1, style, start: Math.floor(start), prefix: bits.slice(3).join('-').trim() });
      });
      if (bad.length) return toast(bad[0], 'err');
      spec.sort((a, b) => a.from - b.from);
      if (!spec.length || spec[0].from !== 0) spec.unshift({ from: 0, style: 'D', start: 1, prefix: '' });
    }
    if (!spec) { pageLabels = []; toast('已清除页码样式，恢复 1, 2, 3…', 'ok'); }
    else { pageLabels = spec; toast(`页码样式已设置（${spec.length} 段），导出时会写进 PDF`, 'ok'); }
    refreshPageLabelTxt();
    markDirty();
  } catch (e) { fail(e, '设置页码样式失败'); }
});

/* ---- 删附件 ---- */
$('#btn-attach-del').addEventListener('click', async () => {
  if (!needDoc()) return;
  try {
    const bytes = rawBytes() || await bakePdf({preserveEditable:true,watermark:false,pageno:false});
    const list = await T.listAttachments(bytes);
    if (!list.length) return toast('这份文档没有内嵌附件', 'err');
    const name = await dialog({
      title: '删附件',
      sub: `文档里有 ${list.length} 个附件，填名字删掉其中一个：${chr10()}${list.map((a) => `${a.name}（${a.size < 1024 ? `${a.size} B` : szTxt(a.size)}）`).join(chr10())}`,
      value: list[0].name
    });
    if (name == null) return;
    const want = name.trim();
    if (!want) return;
    if (!list.some((a) => a.name === want)) return toast(`没有叫「${want}」的附件`, 'err');
    const r = await T.removeAttachment(bytes, want);
    if (!r.removed) return toast('没删掉，可能这份文档的附件结构比较特殊', 'err');
    await setDocument(r.bytes, currentName());
    const left = await T.listAttachments(r.bytes);
    toast(left.length ? `已删掉「${want}」，还剩 ${left.length} 个` : `已删掉「${want}」，文档里没有附件了`, 'ok');
  } catch (e) { fail(e, '删附件失败'); }
});

/* ---- 内嵌附件 ---- */
$('#btn-attach').addEventListener('click', () => {
  if (!needDoc()) return;
  pickFiles('*/*', true, async (files) => {
    try {
      const items = [];
      for (const f of files) {
        items.push({ bytes: new Uint8Array(await f.arrayBuffer()), name: f.name, mime: f.type });
      }
      await bakeAndSet((b) => T.attachFiles(b, items));
      toast(`已嵌入 ${items.length} 个附件`, 'ok');
    } catch (e) { fail(e, '加附件失败'); }
  });
});

$('#btn-attach-get').addEventListener('click', async () => {
  if (!needDoc()) return;
  try {
    const bytes = rawBytes() || await bakePdf({preserveEditable:true,watermark:false,pageno:false});
    const list = await T.listAttachments(bytes);
    if (!list.length) return toast('这份文档没有内嵌附件', 'err');
    let name = list[0].name;
    if (list.length > 1) {
      name = await dialog({
        title: '导出附件',
        sub: '可选：' + list.map((a) => a.name).join(' / '),
        value: list[0].name
      });
      if (!name) return;
    }
    const data = await T.getAttachment(bytes, name.trim());
    if (!data) return toast('没有找到该附件', 'err');
    download(data, name.trim());
    toast(`已导出 ${name.trim()}`, 'ok');
  } catch (e) { fail(e, '导出附件失败'); }
});

/* ---- PDF/A 归档 ---- */
$('#btn-pdfa').addEventListener('click', async () => {
  if (!needDoc()) return;
  const lab = $('#btn-pdfa span');
  const old = lab.textContent;
  lab.textContent = '转换中…';
  try {
    const out = await T.toPdfA(await bakePdf(), '2B');
    download(out, baseName(currentName(), '-PDFA.pdf'));
    toast('已生成 PDF/A 候选文件，正式归档前请用 PDF/A 验证器检查。', 'ok');
  } catch (e) { fail(e, 'PDF/A 转换失败'); } finally {
    lab.textContent = old;
  }
});

/* ---- 两版对比 ---- */
$('#btn-compare').addEventListener('click', () => {
  if (!needDoc()) return;
  pickFiles('application/pdf,.pdf', false, async (files) => {
    let A, B;
    try {
      A = await V.openDocument(await bakePdf());
      B = await V.openDocument(new Uint8Array(await files[0].arrayBuffer()));
      openCompare(A, B, files[0].name);
    } catch (e) { await Promise.all([V.disposeDocument(A), V.disposeDocument(B)]); fail(e, '打开对比文件失败'); }
  });
});

function openCompare(A, B, name) {
  const mask = document.createElement('div');
  mask.className = 'cmp-mask';
  const box = document.createElement('div');
  box.className = 'cmp-box';
  box.innerHTML =
    '<div class="cmp-head">' +
    '<b>两版对比</b>' +
    '<span id="cmp-info">正在比较…</span>' +
    '<span class="cmp-nav">' +
    '<button class="mini" id="cmp-prev" title="上一页">‹</button>' +
    '<span id="cmp-page">1 / 1</span>' +
    '<button class="mini" id="cmp-next" title="下一页">›</button>' +
    '<button class="mini" id="cmp-close" title="关闭">✕</button>' +
    '</span></div>' +
    '<div class="cmp-body">' +
    '<div class="cmp-col"><canvas id="cmp-a"></canvas><div class="cmp-cap">当前文档</div></div>' +
    '<div class="cmp-col"><canvas id="cmp-b"></canvas><div class="cmp-cap"></div></div>' +
    '</div>';
  mask.appendChild(box);
  document.body.appendChild(mask);
  box.querySelector('.cmp-col:last-child .cmp-cap').textContent = name;

  const cvsA = box.querySelector('#cmp-a');
  const cvsB = box.querySelector('#cmp-b');
  const info = box.querySelector('#cmp-info');
  const pageLab = box.querySelector('#cmp-page');
  const total = Math.max(A.numPages, B.numPages);
  let at = 0;

  const draw = async () => {
    info.textContent = '正在比较…';
    const pa = at < A.numPages ? await A.getPage(at + 1) : null;
    const pb = at < B.numPages ? await B.getPage(at + 1) : null;
    const W = 520;
    const va = pa ? pa.getViewport({ scale: W / pa.getViewport({ scale: 1 }).width }) : null;
    const vb = pb ? pb.getViewport({ scale: W / pb.getViewport({ scale: 1 }).width }) : null;
    const H = Math.max(va ? va.height : 0, vb ? vb.height : 0) || 1;
    for (const [cv, vp, pg] of [[cvsA, va, pa], [cvsB, vb, pb]]) {
      cv.width = Math.round(W);
      cv.height = Math.round(H);
      const cx = cv.getContext('2d', { alpha: false });
      cx.fillStyle = '#fff';
      cx.fillRect(0, 0, cv.width, cv.height);
      if (pg && vp) await pg.render({ canvasContext: cx, viewport: vp }).promise;
    }
    const da = cvsA.getContext('2d').getImageData(0, 0, cvsA.width, cvsA.height).data;
    const db = cvsB.getContext('2d').getImageData(0, 0, cvsB.width, cvsB.height).data;
    let diff = 0;
    for (let i = 0; i < da.length; i += 4) {
      if (Math.abs(da[i] - db[i]) + Math.abs(da[i + 1] - db[i + 1]) + Math.abs(da[i + 2] - db[i + 2]) > 48) diff++;
    }
    const pct = ((diff / (da.length / 4)) * 100).toFixed(2);
    info.textContent = `第 ${at + 1} 页差异 ${pct}%`;
    pageLab.textContent = `${at + 1} / ${total}`;
  };

  const go = (d) => {
    if (drawing) return;
    at = clamp(at + d, 0, total - 1);
    refresh();
  };
  box.querySelector('#cmp-prev').addEventListener('click', () => go(-1));
  box.querySelector('#cmp-next').addEventListener('click', () => go(1));
  const close = () => {
    if (!mask.isConnected) return;
    mask.remove();
    document.removeEventListener('keydown', esc);
    void Promise.all([V.disposeDocument(A), V.disposeDocument(B)]);
  };
  box.querySelector('#cmp-close').addEventListener('click', close);
  mask.addEventListener('click', (e) => {
    if (e.target === mask) close();
  });
  function esc(e) { if (e.key === 'Escape') close(); }
  document.addEventListener('keydown', esc);
  let drawing = false;
  async function refresh() {
    drawing = true;
    try { await draw(); }
    catch (e) { if (mask.isConnected) fail(e, '对比失败'); }
    finally { drawing = false; }
  }
  refresh();
}

/* ---- 书签目录（读取原大纲 + 自定义书签写入） ---- */
function olItem(text, depth, onClick, onDel, acts) {
  const el = document.createElement('div');
  el.className = 'ol-item';
  el.style.paddingLeft = 8 + depth * 12 + 'px';
  el.textContent = text;
  el.title = text;
  el.addEventListener('click', onClick);
  if (acts && acts.length) {
    const bar = document.createElement('span');
    bar.className = 'ol-acts';
    for (const a of acts) {
      const b = document.createElement('button');
      b.className = 'ol-act';
      if (a.cls) b.classList.add(a.cls);
      b.textContent = a.text;
      b.title = a.title;
      b.addEventListener('click', (e) => { e.stopPropagation(); a.run(); });
      bar.appendChild(b);
    }
    el.appendChild(bar);
  }
  if (onDel) {
    const x = document.createElement('button');
    x.className = 'ol-del';
    x.textContent = '✕';
    x.title = '删除这个书签';
    x.addEventListener('click', (e) => {
      e.stopPropagation();
      onDel();
    });
    el.appendChild(x);
  }
  return el;
}

/** 目录条目右键：跳到该页并关面板 / 在这一页加书签 / 复制标题 */
async function addBookmarkAt(pi) {
  const t = await dialog({
    title: '加书签',
    sub: `给第 ${pi + 1} 页起个名字（导出后在阅读器左侧目录里显示）`,
    value: `第 ${pi + 1} 页`,
    multiline: false,
  });
  if (t == null) return;
  const title = String(t).trim() || `第 ${pi + 1} 页`;
  const at = S.bookmarks.findIndex((b) => b.page > pi);
  const bm = { title, page: pi, depth: 0 };
  if (at < 0) S.bookmarks.push(bm); else S.bookmarks.splice(at, 0, bm);
  markDirty();
  await renderOutline();
  toast(`已加书签「${title}」`, 'ok');
}

/* 取一条批注的左上角坐标：手绘类只有 points，矩形/文字类才有 x/y */
function annotXY(m) {
  if (Array.isArray(m.points) && m.points.length) {
    let x = Infinity;
    let y = Infinity;
    for (const p of m.points) {
      if (p.x < x) x = p.x;
      if (p.y < y) y = p.y;
    }
    return [Math.round(x), Math.round(y)];
  }
  return [Math.round(m.x || 0), Math.round(m.y || 0)];
}
function showAnnotMenu(x, y, pi, mi, m) {
  const menu = $('#thumb-menu');
  if (!menu) return;
  const items = [];
  items.push({ group: `第 ${pi + 1} 页 · ${ANNOT_NAMES[m.type] || m.type}` });
  items.push({ text: '跳到该页（清单留着）', run: async () => { await showPage(pi); flashAnnot(m); } });
  items.push({
    text: '跳到该页并收起清单',
    run: async () => { await showPage(pi); flashAnnot(m); const box = $('#annots-list'); if (box) box.hidden = true; }
  });
  items.push({ text: '只看这一页的批注', run: () => { annotPageOnly = true; renderAnnots(); } });
  items.push({ sep: true });
  items.push({
    text: '复制这一条内容',
    run: () => {
      const t = `${ANNOT_NAMES[m.type] || m.type}${annotBrief(m) ? ' · ' + annotBrief(m) : ''}`;
      navigator.clipboard?.writeText(t).then(() => toast(`已复制：${t}`, 'ok'), () => toast('复制失败', 'err'));
    }
  });
  items.push({
    text: '复制坐标（x, y）',
    run: () => {
      const [cx, cy] = annotXY(m);
      const t = `${cx}, ${cy}`;
      navigator.clipboard?.writeText(t).then(() => toast(`已复制坐标：${t}`, 'ok'), () => toast('复制失败', 'err'));
    }
  });
  items.push({
    text: '复制为 Markdown 行',
    run: () => {
      const [cx, cy] = annotXY(m);
      const body = (m.text || '').replace(/\s+/g, ' ').trim() || annotBrief(m) || '（无内容）';
      const line = `- 第 ${pi + 1} 页 · ${ANNOT_NAMES[m.type] || m.type}${m.resolved ? '（已解决）' : ''}：${body}（${cx}, ${cy}）`;
      navigator.clipboard?.writeText(line).then(() => toast('已复制 Markdown 行', 'ok'), () => toast('复制失败', 'err'));
    }
  });
  items.push({
    text: '复制这条批注到本页',
    run: () => {
      const clone = JSON.parse(JSON.stringify(m));
      if (Array.isArray(clone.points)) clone.points = clone.points.map((pt) => ({ ...pt, x: pt.x + 12, y: pt.y - 12 }));
      else {
        clone.x = (clone.x || 0) + 12;
        clone.y = (clone.y || 0) - 12;
      }
      clone.resolved = false;
      const model = [...(S.pages[pi].model || []), clone];
      S.pages[pi].model = model;
      if (pi === S.cur) anno.load(model);
      markDirty();
      renderAnnots();
      toast('已复制一条批注（偏移 12pt）', 'ok');
    }
  });
  items.push({
    text: m.resolved ? '标为未解决' : '标为已解决',
    run: () => {
      m.resolved = !m.resolved;
      if (pi === S.cur && anno.model[mi]) anno.model[mi].resolved = m.resolved;
      markDirty();
      renderAnnots();
    }
  });
  items.push({ sep: true });
  items.push({ text: '只保留这一条', run: () => {
    const model = S.pages[pi] && S.pages[pi].model;
    if (!model || model.length < 2) { toast('这一页只有这一条批注', 'ok'); return; }
    const keep = model[mi];
    const drop = model.length - 1;
    S.pages[pi].model = [keep];
    if (pi === S.cur) anno.load(S.pages[pi].model);
    markDirty();
    renderAnnots();
    toast(`已删除这一页的其它 ${drop} 条批注`, 'ok');
  } });
  items.push({ text: '只保留未解决', run: () => {
    const model = S.pages[pi] && S.pages[pi].model;
    if (!model || !model.length) return;
    const kept = model.filter((x) => !x.resolved);
    const drop = model.length - kept.length;
    if (!drop) { toast('这一页没有已解决的批注', 'ok'); return; }
    if (!kept.length) { toast('这一页的批注都已解决，保留 0 条等于清空，已取消', 'err'); return; }
    S.pages[pi].model = kept;
    if (pi === S.cur) anno.load(S.pages[pi].model);
    markDirty();
    renderAnnots();
    toast(`已删除这一页 ${drop} 条已解决的批注`, 'ok');
  } });
  items.push({ text: '全文档只保留未解决', run: async () => {
    const total = S.pages.reduce((n, p) => n + ((p.model || []).length), 0);
    const keepN = S.pages.reduce((n, p) => n + (p.model || []).filter((x) => !x.resolved).length, 0);
    const drop = total - keepN;
    if (!drop) { toast('全文没有已解决的批注', 'ok'); return; }
    const ok = await confirmDialog('全文档只保留未解决', `将删除全文 ${drop} 条已解决的批注，保留 ${keepN} 条未解决。`);
    if (!ok) return;
    S.pages.forEach((p) => { if (p.model) p.model = p.model.filter((x) => !x.resolved); });
    if (S.pages[S.cur] && S.pages[S.cur].model) anno.load(S.pages[S.cur].model);
    markDirty();
    renderAnnots();
    toast(`已删除全文 ${drop} 条已解决的批注`, 'ok');
  } });
  items.push({ text: '删除这一条', danger: true, run: () => removeAnnot(pi, mi) });
  renderCtxMenu(menu, items, x, y);
}

function showOlMenu(el, ev) {
  const menu = $('#thumb-menu');
  if (!menu || !el) return;
  ev.preventDefault();
  ev.stopPropagation();
  const hasPage = el.dataset.page != null && el.dataset.page !== '';
  const pi = hasPage ? +el.dataset.page : -1;
  const items = [];
  items.push({ group: '目录' });
  items.push({ text: '跳到该页并关闭目录', run: () => el.click() });
  if (pi >= 0) items.push({ text: `在第 ${pi + 1} 页加书签…`, run: () => addBookmarkAt(pi) });
  items.push({ sep: true });
  items.push({
    text: '复制这一条标题',
    run: () => {
      const t = (el.textContent || '').replace(/[⤵⤴✕]/g, '').replace(/\s+/g, ' ').trim();
      if (!t) return;
      navigator.clipboard?.writeText(t).then(() => toast(`已复制：${t}`, 'ok'), () => toast('复制失败', 'err'));
    }
  });
  renderCtxMenu(menu, items, ev.clientX, ev.clientY);
}

/* 把书签拖到目录列表的空白处 = 追加到末尾 */
(function initOutlineTailDrop() {
  const box = $('#outline-list');
  if (!box) return;
  box.addEventListener('dragover', (e) => {
    if (!String((e.dataTransfer && e.dataTransfer.types) || '').includes('text/plain')) return;
    if (e.target.closest && e.target.closest('.ol-item')) return;
    e.preventDefault();
    box.classList.add('ol-tail');
  });
  box.addEventListener('dragleave', (e) => { if (!box.contains(e.relatedTarget)) box.classList.remove('ol-tail'); });
  box.addEventListener('drop', async (e) => {
    if (e.target.closest && e.target.closest('.ol-item')) return;
    box.classList.remove('ol-tail');
    const raw = (e.dataTransfer && e.dataTransfer.getData('text/plain')) || '';
    if (!raw.startsWith('bm:')) return;
    e.preventDefault();
    const from = +raw.slice(3);
    if (!Number.isFinite(from) || from < 0 || from >= S.bookmarks.length) return;
    const [moved] = S.bookmarks.splice(from, 1);
    S.bookmarks.push(moved);
    markDirty();
    await renderOutline();
    toast('书签已移到末尾', 'ok');
  });
})();

$('#outline-list')?.addEventListener('contextmenu', (e) => {
  const el = e.target.closest && e.target.closest('.ol-item');
  if (!el) return;
  showOlMenu(el, e);
});

let olQuery = '';
let olCurOnly = (() => { try { return localStorage.getItem('pdfs_ol_curonly') === '1'; } catch { return false; } })();   // 目录只列指向当前页的书签（记住上次）

async function renderOutline() {
  const box = $('#outline-list');
  box.innerHTML = '';
  const qWrap = document.createElement('div');
  qWrap.className = 'ol-qwrap';
  const qIn = document.createElement('input');
  qIn.type = 'search';
  qIn.className = 'ol-q';
  qIn.placeholder = '搜书签';
  qIn.value = olQuery;
  qIn.addEventListener('input', () => {
    olQuery = qIn.value.trim();
    renderOutline();
    const nq = $('#outline-list .ol-q');
    if (nq) { nq.focus(); nq.setSelectionRange(nq.value.length, nq.value.length); }
  });
  qWrap.appendChild(qIn);
  const curLbl = document.createElement('label');
  curLbl.className = 'chk ol-curonly';
  curLbl.title = '只列出指向当前页的书签';
  curLbl.innerHTML = `<input type="checkbox"${olCurOnly ? ' checked' : ''} /> 本页`;
  curLbl.querySelector('input').addEventListener('change', (e) => {
    olCurOnly = e.target.checked;
    try { localStorage.setItem('pdfs_ol_curonly', olCurOnly ? '1' : '0'); } catch { /* 忽略 */ }
    renderOutline();
  });
  qWrap.appendChild(curLbl);
  box.appendChild(qWrap);
  const spec = S.pages[S.cur];
  const doc = await getPdf(spec.docId);

  if (S.bookmarks.length) {
    const h = document.createElement('div');
    h.className = 'ol-head';
    h.textContent = '自定义书签（导出后写入目录）';
    box.appendChild(h);
    const swap = async (i, d) => {
      const j = i + d;
      if (j < 0 || j >= S.bookmarks.length) return;
      const t = S.bookmarks[i];
      S.bookmarks[i] = S.bookmarks[j];
      S.bookmarks[j] = t;
      markDirty();
      await renderOutline();
    };
    S.bookmarks.forEach((bm, i) => {
      if (olCurOnly && bm.page !== S.cur) return;
      const row = olItem(
          `${bm.title}${bm.title === `第 ${bm.page + 1} 页` ? '' : `　第 ${bm.page + 1} 页`}`,
          bm.depth || 0,
          async () => {
            await showPage(bm.page);
            box.hidden = true;
          },
          null,
          [
            {
              text: '⤵',
              title: '降一级（成为上一项的子书签）',
              cls: 'depth',
              run: async () => {
                bm.depth = Math.min(4, (bm.depth || 0) + 1);
                markDirty();
                await renderOutline();
              }
            },
            {
              text: '⤴',
              title: '升一级',
              cls: 'depth',
              run: async () => {
                bm.depth = Math.max(0, (bm.depth || 0) - 1);
                markDirty();
                await renderOutline();
              }
            },
            {
              text: '✎',
              title: '重命名这个书签',
              run: async () => {
                const v = await dialog({ title: '重命名书签', sub: `指向第 ${bm.page + 1} 页`, value: bm.title });
                if (v === null) return;
                const t = v.trim();
                if (!t) { toast('标题不能为空', 'err'); return; }
                bm.title = t;
                markDirty();
                await renderOutline();
              }
            },
            { text: '↑', title: '上移', run: () => swap(i, -1) },
            { text: '↓', title: '下移', run: () => swap(i, 1) },
            {
              text: '✕',
              title: '删除这个书签',
              run: async () => {
                S.bookmarks.splice(i, 1);
                markDirty();
                await renderOutline();
              }
            }
          ]
        );
      row.dataset.page = bm.page;
      row.draggable = true;
      row.title = `${bm.title}（可拖动调整顺序）`;
      row.addEventListener('dragstart', (e) => {
        e.dataTransfer.setData('text/plain', `bm:${i}`);
        e.dataTransfer.effectAllowed = 'move';
        row.classList.add('ol-dragging');
      });
      row.addEventListener('dragend', () => {
        row.classList.remove('ol-dragging');
        $$('#outline-list .ol-item').forEach((x) => x.classList.remove('ol-over', 'ol-over-after', 'ol-nest'));
      });
      row.addEventListener('dragover', (e) => {
        if (!String((e.dataTransfer && e.dataTransfer.types) || '').includes('text/plain')) return;
        e.preventDefault();
        const r = row.getBoundingClientRect();
        const nest = e.clientX > r.left + 34;
        const after = !nest && e.clientY > r.top + r.height / 2;
        row.classList.toggle('ol-over-after', after);
        row.classList.toggle('ol-nest', nest);
        row.classList.add('ol-over');
      });
      row.addEventListener('dragleave', () => row.classList.remove('ol-over', 'ol-over-after', 'ol-nest'));
      row.addEventListener('drop', async (e) => {
        const raw = e.dataTransfer.getData('text/plain') || '';
        if (!raw.startsWith('bm:')) return;
        e.preventDefault();
        const from = +raw.slice(3);
        if (!Number.isFinite(from) || from < 0 || from >= S.bookmarks.length) return;
        const r = row.getBoundingClientRect();
        const nest = e.clientX > r.left + 34;
        if (nest) {
          const [moved0] = S.bookmarks.splice(from, 1);
          let ti = i;
          if (from < ti) ti -= 1;
          const tgt = S.bookmarks[ti];
          if (!tgt) { S.bookmarks.splice(from, 0, moved0); return; }
          moved0.depth = Math.min(4, (tgt.depth || 0) + 1);
          S.bookmarks.splice(ti + 1, 0, moved0);
          markDirty();
          await renderOutline();
          toast(`「${moved0.title}」已收进「${tgt.title}」下面`, 'ok');
          return;
        }
        const after = e.clientY > r.top + r.height / 2;
        let to = after ? i + 1 : i;
        if (from < to) to -= 1;   // 先移除源，落点索引会左移一格
        to = Math.max(0, Math.min(S.bookmarks.length, to));
        if (to === from) { row.classList.remove('ol-over', 'ol-over-after'); return; }
        const tgtDepth = (S.bookmarks[Math.min(to, S.bookmarks.length - 1)] || {}).depth || 0;
        const [moved] = S.bookmarks.splice(from, 1);
        moved.depth = tgtDepth;
        S.bookmarks.splice(to, 0, moved);
        markDirty();
        await renderOutline();
        toast(`书签已移到第 ${to + 1} 位`, 'ok');
      });
      row.dataset.bm = '1';
      box.appendChild(row);
    });
    if (olCurOnly && !box.querySelector('.ol-item[data-bm="1"]')) {
      const p = document.createElement('div');
      p.className = 'ol-empty';
      p.textContent = `本页（第 ${S.cur + 1} 页）没有书签，全文共 ${S.bookmarks.length} 个书签。`;
      box.appendChild(p);
      const bmPages = [...new Set(S.bookmarks.map((b) => b.page))].sort((a, b) => a - b);
      const mkJump = (text, pick) => {
        const btn = document.createElement('button');
        btn.className = 'mini ol-empty-jump';
        btn.textContent = text;
        btn.onclick = () => { const t = pick(bmPages); if (t != null) showPage(t); };
        p.appendChild(btn);
      };
      if (bmPages.length) {
        mkJump('← 上一个', (ps) => [...ps].reverse().find((x) => x < S.cur) ?? ps[ps.length - 1]);
        mkJump('下一个 →', (ps) => ps.find((x) => x > S.cur) ?? ps[0]);
      }
    }
  }

  let outline = null;
  try {
    outline = await doc.getOutline();
  } catch (e) {
    console.error(e);
  }
  const flat = [];
  const walk = (items, depth) => {
    for (const it of items) {
      flat.push({ title: it.title, dest: it.dest, depth });
      if (it.items && it.items.length) walk(it.items, depth + 1);
    }
  };
  if (outline && outline.length) walk(outline, 0);

  if (flat.length) {
    const h = document.createElement('div');
    h.className = 'ol-head';
    h.textContent = '原文档目录';
    box.appendChild(h);
    flat.forEach((it) => {
      box.appendChild(
        olItem(it.title, it.depth, async () => {
          try {
            const dest = typeof it.dest === 'string' ? await doc.getDestination(it.dest) : it.dest;
            const ref = dest && dest[0];
            const idx = await doc.getPageIndex(ref);
            const target = S.pages.findIndex((p) => p.docId === spec.docId && p.index === idx);
            if (target >= 0) {
              await showPage(target);
              box.hidden = true;
            }
          } catch (e) { fail(e, '跳转失败'); }
        })
      );
    });
  }

  if (!S.bookmarks.length && !flat.length) {
    const p = document.createElement('div');
    p.className = 'ol-empty';
    p.textContent = '还没有书签。点上方「＋书签」把当前页加进目录，导出后阅读器左侧就能看到。';
    box.appendChild(p);
  }
  if (olQuery) {
    const q = olQuery.toLowerCase();
    let shown = 0;
    $$('#outline-list .ol-item').forEach((el) => {
      const hit = el.textContent.toLowerCase().includes(q);
      el.hidden = !hit;
      if (hit) shown++;
    });
    if (!shown) {
      const p = document.createElement('div');
      p.className = 'ol-empty';
      p.textContent = `没有匹配「${olQuery}」的书签。`;
      box.appendChild(p);
    }
  }
  refreshBadges();
  markActiveOutline();
}

$('#btn-outline').addEventListener('click', async () => {
  const box = $('#outline-list');
  if (!box.hidden) {
    box.hidden = true;
    return;
  }
  if (!needDoc()) return;
  await renderOutline();
  box.hidden = false;
});

/* 粘贴一段目录文本，自动按缩进/编号分层、按行尾页码定位 */
function exportBmHtml() {
  if (!needDoc()) return;
  if (!S.bookmarks.length) { toast('还没有书签', 'err'); return; }
  const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const lis = S.bookmarks.map((b) => `<li style="margin-left:${(b.depth || 0) * 18}px"><span class="pg">第 ${b.page + 1} 页</span> ${esc(b.title)}</li>`).join('');
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>目录 · ${esc(currentName() || '文档')}</title>`
    + '<style>body{font:14px/1.7 -apple-system,"Segoe UI",sans-serif;max-width:760px;margin:40px auto;padding:0 20px;color:#1f2328}'
    + 'h1{font-size:20px;border-bottom:1px solid #e5e7eb;padding-bottom:8px}ul{list-style:none;padding:0}'
    + 'li{padding:3px 0;border-bottom:1px dashed #f0f1f3}.pg{color:#1a6dff;font-variant-numeric:tabular-nums;margin-right:6px}</style>'
    + `</head><body><h1>目录 · ${esc(currentName() || '文档')}</h1><ul>${lis}</ul></body></html>`;
  download(new Blob([html], { type: 'text/html;charset=utf-8' }), baseName(currentName(), '-目录.html'));
  toast(`已导出目录 HTML（${S.bookmarks.length} 条）`, 'ok');
}

function exportBmMd() {
  if (!needDoc()) return;
  if (!S.bookmarks.length) { toast('还没有书签', 'err'); return; }
  const lines = ['# 目录 · ' + (currentName() || '文档'), ''];
  for (const b of S.bookmarks) {
    const pad = '  '.repeat(Math.max(0, Math.min(4, b.depth || 0)));
    lines.push(`${pad}- 第 ${b.page + 1} 页　${b.title}`);
  }
  const md = lines.join(String.fromCharCode(10)) + String.fromCharCode(10);
  download(new Blob([md], { type: 'text/markdown;charset=utf-8' }), baseName(currentName(), '-目录.md'));
  toast(`已导出目录（${S.bookmarks.length} 条）`, 'ok');
}

/* 目录导出 CSV：序号 / 层级 / 标题 / 页码，Excel 双击即可打开 */
function exportBmCsv() {
  if (!needDoc()) return;
  if (!S.bookmarks.length) { toast('还没有书签', 'err'); return; }
  const q = (t) => '"' + String(t == null ? '' : t).replace(/"/g, '""') + '"';
  const rows = ['序号,层级,标题,页码'];
  S.bookmarks.forEach((b, i) => {
    rows.push([i + 1, (b.depth || 0) + 1, q(b.title), b.page + 1].join(','));
  });
  const csv = String.fromCharCode(65279) + rows.join(String.fromCharCode(13, 10));
  download(new Blob([csv], { type: 'text/csv;charset=utf-8' }), baseName(currentName(), '-目录.csv'));
  toast(`已导出目录 CSV（${S.bookmarks.length} 条）`, 'ok');
}

$('#btn-bm-export')?.addEventListener('click', (e) => {
  if (!needDoc()) return;
  if (!S.bookmarks.length) { toast('还没有书签', 'err'); return; }
  const menu = $('#thumb-menu');
  if (!menu) return;
  const r = e.currentTarget.getBoundingClientRect();
  renderCtxMenu(menu, [
    { text: '导出 Markdown（.md）', run: exportBmMd },
    { text: '导出 HTML（可打印）', run: exportBmHtml },
    { text: '导出 CSV（Excel 可开）', run: exportBmCsv },
  ], r.left, r.bottom + 4);
});

$('#btn-bm-paste').addEventListener('click', async () => {
  if (!needDoc()) return;
  const txt = await dialog({
    title: '粘贴目录',
    sub: '一行一条：标题 + 页码（支持「… 12」「…p12」「…第12页」）。行首缩进两格或「1.2」这类编号会自动变成层级',
    value: ''
  });
  if (txt === null) return;
  const rows = [];
  let skipped = 0;
  for (const raw of String(txt).split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const indent = raw.match(/^[\s\u3000]*/)[0].replace(/\t/g, '  ').length;
    const line = raw.trim().replace(/[.·…]{2,}\s*/g, ' ');
    const m =
      line.match(/^(.*?)\s*第\s*(\d+)\s*页$/) ||
      line.match(/^(.*?)[\s.·…]*[pP]\.?\s*(\d+)$/) ||
      line.match(/^(.*?)[\s.·…]+(\d+)$/) ||
      line.match(/^(.*\D)\s*(\d+)$/);
    if (!m) { skipped++; continue; }
    const title = m[1].trim().replace(/[\s.·…]+$/, '');
    if (!title) { skipped++; continue; }
    const numDepth = (title.match(/^\d+(\.\d+)+/) || [''])[0].split('.').length - 1;
    const depth = Math.min(4, Math.max(Math.floor(indent / 2), numDepth));
    const page = Math.min(S.pages.length - 1, Math.max(0, +m[2] - 1));
    rows.push({ title, page, depth });
  }
  if (!rows.length) return toast('没解析出目录行，检查一下是不是「标题 + 页码」的格式', 'err');
  S.bookmarks.push(...rows);
  await renderOutline();
  markDirty();
  toast(`已导入 ${rows.length} 条书签${skipped ? `（${skipped} 行没认出页码，已跳过）` : ''}`, 'ok');
});

$('#btn-bm-add').addEventListener('click', async () => {
  if (!needDoc()) return;
  const title = await dialog({
    title: '添加书签',
    sub: `指向第 ${S.cur + 1} 页`,
    value: `第 ${S.cur + 1} 页`
  });
  if (!title?.trim()) return;
  S.bookmarks.push({ title: title.trim(), page: S.cur, depth: 0 });
  markDirty();
  refreshBadges();
  await renderOutline();
  $('#outline-list').hidden = false;
  toast('书签已添加，导出 PDF 后可在阅读器目录里看到', 'ok');
});

/* 跳到上一个 / 下一个书签：按页码排序后取相邻，跨层级也认 */
function jumpBookmark(dir) {
  if (!S.bookmarks.length) { toast('还没有书签', 'err'); return; }
  const pages = [...new Set(S.bookmarks.map((b) => b.page))].sort((a, b) => a - b);
  const target = dir > 0 ? pages.find((p) => p > S.cur) : [...pages].reverse().find((p) => p < S.cur);
  if (target == null) { toast(dir > 0 ? '已经是最后一个书签' : '已经是第一个书签'); return; }
  const bm = S.bookmarks.find((b) => b.page === target);
  showPage(target);
  const ord = pages.indexOf(target) + 1;
  toast(`${dir > 0 ? '下一个' : '上一个'}书签：${bm ? bm.title : `第 ${target + 1} 页`}（第 ${target + 1} 页 · ${ord}/${pages.length}）`, 'ok');
}
$('#btn-bm-prev')?.addEventListener('click', () => jumpBookmark(-1));
$('#btn-bm-next')?.addEventListener('click', () => jumpBookmark(1));

/* ---- 签名库（localStorage） ---- */
const SIGN_KEY = 'pdfs_signs_v1';

function loadSigns() {
  try {
    return JSON.parse(localStorage.getItem(SIGN_KEY) || '[]');
  } catch {
    return [];
  }
}

function saveSign(url) {
  const list = loadSigns().filter((u) => u !== url);
  list.unshift(url);
  try {
    localStorage.setItem(SIGN_KEY, JSON.stringify(list.slice(0, 8)));
    renderSigns();
  } catch {
    toast('签名已插入，但保存到签名库失败（浏览器存储限制）', 'err');
  }
}

function renderSigns() {
  const box = $('#sign-list');
  if (!box) return;
  const list = loadSigns();
  box.innerHTML = '';
  box.hidden = !list.length;
  list.forEach((url, i) => {
    const w = document.createElement('div');
    w.className = 'sign-thumb';
    w.title = '点击插入这个签名';
    const img = document.createElement('img');
    img.src = url;
    w.appendChild(img);
    const x = document.createElement('button');
    x.className = 'sign-del';
    x.textContent = '✕';
    x.title = '从签名库删除';
    x.addEventListener('click', (e) => {
      e.stopPropagation();
      const l = loadSigns();
      l.splice(i, 1);
      localStorage.setItem(SIGN_KEY, JSON.stringify(l));
      renderSigns();
    });
    w.appendChild(x);
    w.addEventListener('click', () => {
      if (!needDoc()) return;
      setTool('select');
      anno.addImage(url);
      toast('签名已插入，可拖动缩放', 'ok');
    });
    box.appendChild(w);
  });
}

/* ---- 插入图片页 ---- */
async function insertImagePages(files, idx = S.cur) {
  if (!S.pages.length) return toast('先新建或打开一个文档');
  if (idx < 0 || idx >= S.pages.length) idx = S.cur;
  saveCurrent();
  try {
    {
      const spec = S.pages[idx];
      const src = await getPdf(spec.docId);
      const page = await src.getPage(spec.index + 1);
      const vp = page.getViewport({ scale: 1, rotation: normRot(page.rotate + spec.extraRot) });
      const W = vp.width;
      const H = vp.height;
      const out = await PDFDocument.create();
      for (const f of files) {
        const bytes = new Uint8Array(await f.arrayBuffer());
        const img = await T.embedImage(out, bytes, f.type);
        const p = out.addPage([W, H]);
        const k = Math.min(W / img.width, H / img.height);
        const w = img.width * k;
        const h = img.height * k;
        p.drawImage(img, { x: (W - w) / 2, y: (H - h) / 2, width: w, height: h });
      }
      const outBytes = await out.save();
      const at = await addDocPages(outBytes, `图片页-${files.length}.pdf`, idx + 1);
      await renderThumbs();
      await showPage(at, { noSave: true });
      toast(`已插入 ${files.length} 个图片页（纸张 ${Math.round(W)}×${Math.round(H)}pt）`, 'ok');
      return at;
    }
  } catch (e) { fail(e, '插入图片页失败'); }
}

$('#btn-imgpage').addEventListener('click', () => {
  if (!needDoc()) return;
  pickFiles('image/*', true, (files) => insertImagePages(files, S.cur));
});

/* ---- 表单数据 CSV 导出 / 导入 ---- */
function csvCell(v) {
  return `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
}

function currentFormFields() {
  return S.formDocId ? S.formFieldsCache || [] : [];
}

$('#btn-form-next')?.addEventListener('click', () => {
  if (!needDoc()) return;
  focusNextEmptyField();
});

async function replaceFormValues(reset) {
  const fields = currentFormFields();
  if (!fields.length) return toast('当前文档没有表单字段');
  const revision = documentRevision;
  if (!await confirmDialog(reset ? '恢复原始填写？' : '清空可填写字段？',
    reset ? '将撤销本次填写和 CSV 导入，恢复 PDF 原有的表单值。' : '可编辑字段将变为空，包括原文预填值。可用“恢复原值”还原。')) return;
  if (revision !== documentRevision || fields !== currentFormFields()) return;
  S.forms.get(S.formDocId).values = Object.assign(Object.create(null), reset ? {} : clearedForm(fields));
  renderFormFields(fields);
  markDirty();
  toast(reset ? '已恢复原值' : '已清空可填写字段', 'ok');
}
$('#btn-form-clear').addEventListener('click', () => replaceFormValues(false));
$('#btn-form-reset').addEventListener('click', () => replaceFormValues(true));

$('#btn-form-csv').addEventListener('click', async () => {
  if (!needDoc()) return;
  const fields = currentFormFields();
  if (!fields.length) return toast('当前文档没有表单字段', 'err');
  const lines = ['字段名,类型,值'];
  for (const f of fields) {
    const v = fieldValue(f, S.formValues);
    lines.push([csvCell(f.name), csvCell(f.type), csvCell(v)].join(','));
  }
  download(new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv' }), baseName(S.docs.get(S.formDocId).name, '-表单数据.csv'));
  toast(`已导出 ${fields.length} 个字段`, 'ok');
});

$('#btn-form-load').addEventListener('click', () => {
  if (!needDoc()) return;
  const revision = documentRevision;
  const fields = currentFormFields();
  if (!fields.length) return toast('当前文档没有可导入的表单字段。','err');
  pickFiles('.csv,text/csv', false, async (files) => {
    try {
      const {changes,skipped} = importFormCsv(await files[0].text(),fields);
      if (revision !== documentRevision || fields !== currentFormFields()) throw new Error('文档已切换，请重新导入。');
      const count = Object.keys(changes).length;
      if (count) {
        Object.assign(S.formValues, changes);
        renderFormFields(fields);
        markDirty();
      }
      toast('已导入 ' + count + ' 个字段' + (skipped ? '，跳过 ' + skipped + ' 行（只读、无效或未匹配）' : '') + '。', skipped ? 'warn' : 'ok');
    } catch (e) { fail(e, '导入失败'); }
  });
});


/* ================= 标注清单 ================= */
/* 把批注模型整理成 Markdown（供清单面板一键导出） */
const openOnly = () => !!document.querySelector('#opt-open-only')?.checked;

/* 批注清单标题模板：支持 {name} 文件名 / {total} 条数 / {date} 日期 */
let annotTitleTpl = localStorage.getItem('pdfs_annot_title') || '批注清单 · {name}';
function annotsTitle(total) {
  return annotTitleTpl
    .replace(/\{name\}/g, baseName(currentName(), '') || '未命名')
    .replace(/\{total\}/g, String(total))
    .replace(/\{date\}/g, new Date().toLocaleDateString('zh-CN'));
}

async function annotsMarkdown() {
  saveCurrent();
  const lines = ['# __TITLE__', '', `导出时间：${new Date().toLocaleString('zh-CN')}`, ''];
  /* 顶部类型小计：先扫一遍再写，长清单一眼看出都是什么批注 */
  const tally = new Map();
  for (const p of S.pages) {
    for (const m of (p.model || [])) {
      if (openOnly() && m.resolved) continue;
      const k = ANNOT_NAMES[m.type] || m.type;
      tally.set(k, (tally.get(k) || 0) + 1);
    }
  }
  if (tally.size) {
    const sum = [...tally.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(' · ');
    lines.push(`共 ${[...tally.values()].reduce((a, b) => a + b, 0)} 条：${sum}`, '');
  }
  let total = 0;
  /* 目录：长清单直接点锚点跳页 */
  const tocPages = S.pages
    .map((p, pi) => ({ pi, n: (p.model || []).filter((m) => !(openOnly() && m.resolved)).length }))
    .filter((x) => x.n > 0);
  if (tocPages.length > 1) {
    lines.push('## 目录', '');
    for (const x of tocPages) lines.push(`- [第 ${x.pi + 1} 页（${x.n} 条）](#第-${x.pi + 1}-页)`);
    lines.push('');
  }
  for (let pi = 0; pi < S.pages.length; pi++) {
    const p = S.pages[pi];
    const list = p.model || [];
    if (!list.length) continue;
    lines.push(`## 第 ${pi + 1} 页`, '');
    /* 每页配一张小图，Markdown 里直接看图对位置（失败不影响清单本身） */
    try {
      const pdf = await getPdf(p.docId);
      const pg = await pdf.getPage(p.index + 1);
      const rot2 = normRot(pg.rotate + p.extraRot);
      const vp2 = pg.getViewport({ scale: 1, rotation: rot2 });
      const cv2 = document.createElement('canvas');
      await V.renderPage(pg, cv2, Math.min(1, 170 / vp2.width), rot2, 1);
      lines.push(`![第 ${pi + 1} 页](${cv2.toDataURL('image/jpeg', 0.72)})`, '');
    } catch (err) { /* 忽略：清单仍然可用 */ }
    list.forEach((m, i) => {
      if (openOnly() && m.resolved) return;
      total++;
      const name = ANNOT_NAMES[m.type] || m.type;
      const bits = [];
      if (m.text) bits.push(`「${String(m.text).replace(/\n/g, ' ')}」`);
      if (Array.isArray(m.points)) bits.push(`${m.points.length} 个点`);
      else bits.push(`(${Math.round(m.x || 0)}, ${Math.round(m.y || 0)})`);
      if (m.w && m.h) bits.push(`${Math.round(m.w)}×${Math.round(m.h)}pt`);
      if (m.name) bits.push(`字段 ${m.name}`);
      if (m.resolved) bits.push('已解决');
      lines.push(`- ${i + 1}. **${name}** — ${bits.join(' · ')}`);
    });
    lines.push('');
  }
  if (!total) lines.push('_当前文档还没有标注。_');
  return { text: lines.join('\n').replace('__TITLE__', annotsTitle(total)), total };
}

const ANNOT_NAMES = {
  pen: '画笔', highlight: '高亮', line: '直线', arrow: '箭头', rect: '矩形',
  ellipse: '椭圆', text: '文字', image: '图片', whiteout: '涂白', retext: '改字', field: '表单域', link: '链接',
  measure: '测量', mark: '下划线/删除线'
};

function annotBrief(m) {
  if (m.type === 'text' || m.type === 'retext') return String(m.text || '').replace(/\s+/g, ' ').slice(0, 22);
  if (m.type === 'field') return m.name || '';
  if (m.type === 'link') return m.url ? String(m.url).slice(0, 40) : `跳到第 ${m.page || 1} 页`;
  if (m.type === 'mark') return m.kind === 'strike' ? '删除线' : '下划线';
  if (m.type === 'image') return '图片';
  if (m.type === 'measure' && m.points && m.points.length > 1) {
    const a = m.points[0];
    const b = m.points[m.points.length - 1];
    return `${(Math.hypot(b.x - a.x, b.y - a.y) * mmPerPt).toFixed(1)} mm`;
  }
  return '';
}

/* ---- 转换/导出面板的选项记忆（localStorage） ---- */
const OPT_KEY = 'pdfs_convert_opts';
const OPT_IDS = ['opt-docx-img', 'opt-docx-thead', 'opt-docx-color', 'opt-docx-indent', 'docx-scan-q',
  'docx-scan-clean', 'docx-scan-gray', 'docx-scan-bw', 'docx-scan-trim', 'docx-scan-str',
  'docx-thead-fill', 'docx-zebra', 'docx-compact', 'docx-scan-deskew', 'docx-thead-color', 'docx-zebra-color', 'docx-rowh',
  'docx-pn-style', 'docx-pn-fmt', 'docx-pn-start', 'docx-hf-size', 'docx-hf-color', 'docx-hf-rule',
  'docx-cols', 'docx-colw', 'csv-sep', 'csv-cols', 'csv-rows', 'img-fmt',
  'opt-shrink', 'opt-summary'];

let resetConvertOpts = null;

function initOptMemory() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(OPT_KEY) || '{}'); } catch { saved = {}; }
  const opts = [];
  for (const id of OPT_IDS) {
    const el = document.getElementById(id);
    if (!el) continue;
    const key = el.type === 'checkbox' ? 'checked' : 'value';
    const def = el.type === 'checkbox' ? el.defaultChecked : el.value;
    if (saved[id] != null && saved[id] !== '') {
      if (el.type === 'checkbox') el.checked = !!saved[id];
      else el.value = saved[id];
    }
    opts.push([id, el, key, def]);
  }
  const flush = () => {
    const out = {};
    for (const [id, el, key] of opts) out[id] = el[key];
    try { localStorage.setItem(OPT_KEY, JSON.stringify(out)); } catch (e) { console.warn(e); }
  };
  for (const [, el] of opts) {
    el.addEventListener('change', flush);
    if (el.type !== 'checkbox') el.addEventListener('input', flush);
  }
  // 「恢复默认」：回到 HTML 里写的初值，并把记忆清掉
  resetConvertOpts = () => {
    for (const [, el, , def] of opts) {
      if (el.type === 'checkbox') el.checked = !!def;
      else el.value = def;
    }
    flush();
  };
}

/* 测量比例：1pt 对应多少毫米，标定后记在 localStorage */
let mmPerPt = (() => {
  const v = parseFloat(localStorage.getItem('pdfs_mmpt') || '');
  return v > 0 ? v : 25.4 / 72;
})();
anno.mmPerPt = mmPerPt;
let calibMode = false;
function syncCalibLabel() {
  const el = $('#calib-state');
  if (el) el.textContent = `1pt = ${mmPerPt.toFixed(3)}mm`;
}
syncCalibLabel();

$('#btn-calib').addEventListener('click', () => {
  if (!needDoc()) return;
  calibMode = true;
  setTool('measure');
  toast('在页面上拉一条已知长度的线，松手后输入它实际多长');
});

/* 画完一条测量线：标定模式下拿它当尺子，算出比例并把这条线撤掉 */
anno.onMeasure = async (m) => {
  if (!calibMode || !m || !m.points || m.points.length < 2) return;
  calibMode = false;
  const a = m.points[0], b = m.points[m.points.length - 1];
  const pt = Math.hypot(b.x - a.x, b.y - a.y);
  if (pt < 4) return toast('这条线太短，重新拉一条', 'err');
  const v = await dialog({ title: '测量标定', sub: `这条线在页面上长 ${pt.toFixed(1)}pt，它实际是多少毫米？`, value: '100' });
  if (v === null) { anno.model.pop(); anno.paintInk(); anno.onChange(); return; }
  const mm = parseFloat(v);
  if (!(mm > 0)) { toast('请输入正数', 'err'); anno.model.pop(); anno.paintInk(); anno.onChange(); return; }
  mmPerPt = mm / pt;
  anno.mmPerPt = mmPerPt;
  try { localStorage.setItem('pdfs_mmpt', String(mmPerPt)); } catch { /* 忽略 */ }
  anno.model.pop();          // 尺子本身不留在页面上
  anno.paintInk();
  anno.onChange();
  syncCalibLabel();
  toast(`比例已标定：1pt = ${mmPerPt.toFixed(3)}mm`, 'ok');
};

const ANNOT_FILTER_KEY = 'pdfs_annot_filter';
const annotMem = (() => { try { return JSON.parse(localStorage.getItem(ANNOT_FILTER_KEY) || '{}') || {}; } catch { return {}; } })();
let annotFilter = ANNOT_NAMES[annotMem.type] ? annotMem.type : 'all';
let annotOnlyOpen = !!annotMem.open;   // 只看未解决
let annotSel = new Set();
let annotByPage = false;
let annotSort = (() => { try { return localStorage.getItem('pdfs_annot_sort') || 'page'; } catch { return 'page'; } })();
let annotColor = 'all';
let annotClip = null;   // page 按页 / open 未解决优先 / done 已解决优先 / type 按类型
/* 按页分组时哪些页被折叠过：记住上次的状态，下次打开清单不用再折一遍 */
let annotFolded = new Set((() => {
  try { return JSON.parse(localStorage.getItem('pdfs_annot_fold') || '[]'); } catch { return []; }
})());
let annotQuery = annotMem.q || '';
let annotQType = !!annotMem.qtype;   // 搜索时把类型名也算进去（搜「画笔」能命中画笔批注）   // 搜索词也记住，下次打开清单还是上次搜的
let annotPageOnly = !!annotMem.page;   // 只看当前页的批注
let annotStatus = ['all', 'open', 'done'].includes(annotMem.status) ? annotMem.status : 'all';   // 全部 / 只看未解决 / 只看已解决
annotMatchMode = ['any', 'case', 'word', 'wordcase'].includes(annotMem.qmode) ? annotMem.qmode : 'any';
/* 筛选条件（类型 / 只看未解决 / 只看本页）跟着渲染一起存，下次打开清单还是这套筛选 */
function saveAnnotFilter() {
  try {
    localStorage.setItem(ANNOT_FILTER_KEY, JSON.stringify({ type: annotFilter, open: annotOnlyOpen, page: annotPageOnly, q: annotQuery, qtype: annotQType, status: annotStatus, qmode: annotMatchMode }));
  } catch { /* 忽略 */ }
}
/* 批注清单键盘导航：↑/↓ 逐条走，走到哪页就跳到哪页 */
function annotJumpUnresolved(dir) {
  const box = $('#annots-list');
  if (!box || box.hidden) return false;
  const all = [...box.querySelectorAll('.annot-item')];
  const open = all.filter((r) => !r.querySelector('.ai-done-btn.on'));
  if (!open.length) { toast('没有未解决的批注'); return true; }
  const cur = all.findIndex((r) => r.classList.contains('ai-cur'));
  let target;
  if (dir > 0) target = open.find((r) => all.indexOf(r) > cur) || open[0];
  else target = [...open].reverse().find((r) => all.indexOf(r) < cur) || open[open.length - 1];
  all.forEach((r) => r.classList.remove('ai-cur'));
  target.classList.add('ai-cur');
  target.scrollIntoView({ block: 'nearest' });
  const pi = +target.dataset.pi;
  const mi = +target.dataset.mi;
  const tb = document.querySelector('#thumb-list .thumb[data-i="' + pi + '"]');
  if (tb) { tb.classList.add('tb-nav'); setTimeout(() => tb.classList.remove('tb-nav'), 900); }
  if (pi !== S.cur) showPage(pi).then(() => flashAnnot(anno.model[mi] || null)).catch(() => {});
  else flashAnnot(anno.model[mi] || null);
  return true;
}
function annotNavStep(dir, edge) {
  const box = $('#annots-list');
  if (!box || box.hidden) return false;
  const rows = [...box.querySelectorAll('.annot-item')];
  if (!rows.length) return false;
  const cur = rows.findIndex((r) => r.classList.contains('ai-cur'));
  if (!edge && cur >= 0 && ((dir > 0 && cur === rows.length - 1) || (dir < 0 && cur === 0))) {
    toast(dir > 0 ? '已经是最后一条批注' : '已经是第一条批注');
    return true;
  }
  let next = edge === 'first' ? 0 : edge === 'last' ? rows.length - 1 : cur < 0 ? (dir > 0 ? 0 : rows.length - 1) : cur + dir;
  next = Math.max(0, Math.min(rows.length - 1, next));
  const row = rows[next];
  rows.forEach((r) => r.classList.remove('ai-cur'));
  row.classList.add('ai-cur');
  row.scrollIntoView({ block: 'nearest' });
  const pi = +row.dataset.pi;
  const tb = document.querySelector('#thumb-list .thumb[data-i="' + pi + '"]');
  if (tb) {
    tb.classList.add('tb-nav');
    setTimeout(() => tb.classList.remove('tb-nav'), 900);
    tb.scrollIntoView({ block: 'nearest' });
  }
  const mi = +row.dataset.mi;
  if (pi !== S.cur) showPage(pi).then(() => flashAnnot(anno.model[mi] || null)).catch(() => {});
  else flashAnnot(anno.model[mi] || null);
  return true;
}
function renderAnnots() {
  const box = $('#annots-list');
  if (!box) return;
  saveCurrent();
  saveAnnotFilter();
  box.innerHTML = '';

  const bar = document.createElement('div');
  bar.className = 'annot-filter';
  const sel = document.createElement('select');
  sel.className = 'rb-select';
  sel.innerHTML = '<option value="all">全部类型</option>'
    + Object.entries(ANNOT_NAMES).map(([k, v]) => `<option value="${k}">${v}</option>`).join('');
  sel.value = annotFilter;
  sel.addEventListener('change', () => { annotFilter = sel.value; renderAnnots(); });
  bar.appendChild(sel);
  const pageOnly = document.createElement('label');
  pageOnly.className = 'chk af-pageonly';
  pageOnly.title = '只显示当前页的批注（和其它筛选叠加）';
  pageOnly.innerHTML = `<input type="checkbox"${annotPageOnly ? ' checked' : ''} /> 本页`;
  pageOnly.querySelector('input').addEventListener('change', (e) => {
    annotPageOnly = e.target.checked;
    renderAnnots();
  });
  bar.appendChild(pageOnly);
  const allM = [];
  S.pages.forEach((p) => (p.model || []).forEach((mm) => allM.push(mm)));
  const nAll = allM.length;
  const nOpen = allM.filter((mm) => !mm.resolved).length;
  const seg = document.createElement('div');
  seg.className = 'af-seg';
  seg.title = '按处理状态筛选（可和类型 / 本页 / 颜色 / 搜索叠加）';
  [['all', '全部', nAll], ['open', '未解决', nOpen], ['done', '已解决', nAll - nOpen]].forEach(([v, label, n]) => {
    const sb = document.createElement('button');
    sb.className = 'af-segb' + (annotStatus === v ? ' on' : '');
    sb.textContent = `${label} ${n}`;
    sb.title = v === 'open' ? '只看还没处理完的批注' : v === 'done' ? '只看已经标为已解决的批注' : '显示全部状态';
    sb.addEventListener('click', () => { annotStatus = v; renderAnnots(); });
    seg.appendChild(sb);
  });
  bar.appendChild(seg);
  if (annotFilterActive()) {
    const clr = document.createElement('button');
    clr.className = 'mini af-clear';
    clr.textContent = '清除筛选';
    clr.title = '把类型 / 本页 / 未解决 / 颜色 / 搜索词一次性复位';
    clr.addEventListener('click', () => {
      annotFilter = 'all';
      annotOnlyOpen = false;
      annotPageOnly = false;
      annotStatus = 'all';
      annotColor = 'all';
      annotQuery = '';
      renderAnnots();
      toast('已清除全部筛选', 'ok');
    });
    bar.appendChild(clr);
  }
  const foldBtn = document.createElement('button');
  foldBtn.className = 'mini af-fold';
  foldBtn.textContent = '展开/收起';
  foldBtn.title = '按页分组时：全部展开或全部收起（状态会记住）';
  foldBtn.addEventListener('click', () => {
    const gs = [...box.querySelectorAll('.annot-group')];
    if (!gs.length) { toast('先勾上「按页分组」'); return; }
    const anyOpen = gs.some((g) => g.open);
    for (const g of gs) {
      const pi = +g.dataset.page;
      g.open = !anyOpen;
      if (anyOpen) annotFolded.add(pi); else annotFolded.delete(pi);
    }
    try { localStorage.setItem('pdfs_annot_fold', JSON.stringify([...annotFolded])); } catch { /* 忽略 */ }
    toast(anyOpen ? `已收起 ${gs.length} 个分组` : `已展开 ${gs.length} 个分组`, 'ok');
  });
  bar.appendChild(foldBtn);
  const cnt = document.createElement('span');
  cnt.className = 'af-count';
  const md = document.createElement('button');
  md.className = 'mini';
  md.textContent = 'MD';
  md.title = '把全部批注导出成 Markdown 清单';
  md.addEventListener('click', async () => {
    const r = await annotsMarkdown();
    const blob = new Blob([r.text], { type: 'text/markdown;charset=utf-8' });
    download(blob, `${baseName(currentName(), '')}-批注.md`);
    toast(`已导出 ${r.total} 条批注`, 'ok');
  });
  const tplIn = document.createElement('input');
  tplIn.type = 'text';
  tplIn.className = 'af-title';
  tplIn.value = annotTitleTpl;
  tplIn.title = '清单标题模板，支持 {name} 文件名 / {total} 条数 / {date} 日期';
  tplIn.placeholder = '批注清单 · {name}';
  tplIn.addEventListener('input', () => {
    annotTitleTpl = tplIn.value || '批注清单 · {name}';
    localStorage.setItem('pdfs_annot_title', annotTitleTpl);
  });
  bar.appendChild(tplIn);
  const grp = document.createElement('label');
  grp.className = 'af-grp';
  grp.title = '把批注按页折叠成组';
  const grpCb = document.createElement('input');
  grpCb.type = 'checkbox';
  grpCb.checked = annotByPage;
  grpCb.addEventListener('change', () => { annotByPage = grpCb.checked; renderAnnots(); });
  grp.appendChild(grpCb);
  grp.appendChild(document.createTextNode('按页分组'));
  const openLbl = document.createElement('label');
  openLbl.className = 'af-grp';
  openLbl.title = '只看还没处理的批注';
  const openCb = document.createElement('input');
  openCb.type = 'checkbox';
  openCb.checked = annotOnlyOpen;
  openCb.addEventListener('change', () => { annotOnlyOpen = openCb.checked; renderAnnots(); });
  openLbl.appendChild(openCb);
  openLbl.appendChild(document.createTextNode('只看未解决'));
  bar.appendChild(openLbl);
  const allN = S.pages.reduce((a, p) => a + (p.model || []).length, 0);
  const doneN = S.pages.reduce((a, p) => a + (p.model || []).filter((m) => m.resolved).length, 0);
  if (allN) {
    const stat = document.createElement('div');
    stat.className = 'annot-stat';
    stat.title = '点一下切换「只看未解决」';
    stat.innerHTML = `<span>未解决 ${allN - doneN}</span><i class="as-bar"><b style="width:${Math.round((doneN / allN) * 100)}%"></b></i><span>已解决 ${doneN} / ${allN}</span>`;
    stat.addEventListener('click', () => { annotOnlyOpen = !annotOnlyOpen; renderAnnots(); });
    bar.appendChild(stat);
  }
  const qIn = document.createElement('input');
  qIn.type = 'search';
  qIn.className = 'af-q';
  qIn.placeholder = annotQType ? '搜文字 / 类型' : '搜文字';
  qIn.title = '搜索批注内容（摘要、文字批注）。勾上「含类型」后类型名也参与匹配';
  qIn.value = annotQuery;
  qIn.addEventListener('input', () => {
    annotQuery = qIn.value.trim();
    renderAnnots();
    const nq = $('#annots-list .af-q');
    if (nq) { nq.focus(); nq.setSelectionRange(nq.value.length, nq.value.length); }
  });
  const qType = document.createElement('label');
  qType.className = 'chk af-qtype';
  qType.title = '搜索时把批注类型名也算进去（比如搜「画笔」「矩形」）';
  qType.innerHTML = `<input type="checkbox"${annotQType ? ' checked' : ''} /> 含类型`;
  qType.querySelector('input').addEventListener('change', (e) => {
    annotQType = e.target.checked;
    renderAnnots();
  });
  const qMode = document.createElement('select');
  qMode.className = 'af-qmode';
  qMode.title = '批注搜索的匹配方式';
  qMode.innerHTML = '<option value="any">包含即可</option><option value="case">区分大小写</option><option value="word">整词</option><option value="wordcase">整词+大小写</option>';
  qMode.value = annotMatchMode;
  qMode.addEventListener('change', () => {
    annotMatchMode = qMode.value;
    saveAnnotFilter();
    renderAnnots();
  });
  bar.appendChild(qType);
  bar.appendChild(qMode);
  bar.appendChild(cnt);
  bar.appendChild(md);
  const hb = document.createElement('button');
  hb.className = 'mini';
  hb.textContent = 'HTML';
  hb.title = '把批注连同每页缩略图导出成一份 HTML 报告（可离线打开、直接发出去）';
  hb.addEventListener('click', () => annotsHtmlReport());
  bar.appendChild(hb);
  const cb2 = document.createElement('button');
  cb2.className = 'mini';
  cb2.textContent = 'CSV';
  cb2.title = '把全部批注导出成 CSV 清单（Excel 直接打开）';
  cb2.addEventListener('click', () => annotsCsvReport());
  bar.appendChild(cb2);
  const cb3 = document.createElement('button');
  cb3.className = 'mini';
  cb3.textContent = 'CSV页';
  cb3.title = '按页拆成多个 CSV，打包成一个 zip（每页一个文件，适合按页分派修改）';
  cb3.addEventListener('click', () => annotsCsvSplit());
  bar.appendChild(cb3);
  const pb = document.createElement('button');
  pb.className = 'mini';
  pb.textContent = '汇总页';
  pb.title = '把批注清单排成文末一页（打印 / 归档用）';
  pb.addEventListener('click', () => annotsSummaryPageNow());
  bar.appendChild(pb);
  const wb = document.createElement('button');
  wb.className = 'mini';
  wb.id = 'btn-annots-docx';
  wb.textContent = 'Word';
  wb.title = '把批注清单导成 Word 表格（页 / 类型 / 内容 / 坐标 / 状态）';
  wb.addEventListener('click', () => annotsDocxReport());
  bar.appendChild(wb);
  const xb = document.createElement('button');
  xb.className = 'mini';
  xb.id = 'btn-annots-xlsx';
  xb.textContent = 'Excel';
  xb.title = '把批注清单导出成 Excel（一行一条，含状态列，数字列可直接排序筛选）';
  xb.addEventListener('click', () => annotsXlsxReport());
  bar.appendChild(xb);
  const splitBtn = document.createElement('button');
  splitBtn.className = 'mini';
  splitBtn.textContent = '拆页 ▾';
  splitBtn.title = '把批注清单按页拆成多个文件，打包成一个 zip（每页一个，方便按页分派）';
  splitBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    let menu = document.querySelector('#split-menu');
    if (!menu) {
      menu = document.createElement('div');
      menu.id = 'split-menu';
      menu.className = 'ctx-menu';
      menu.hidden = true;
      document.body.appendChild(menu);
      document.addEventListener('click', (e) => {
        if (menu.hidden) return;
        if (e.target === splitBtn || splitBtn.contains(e.target) || menu.contains(e.target)) return;
        menu.hidden = true;
      }, true);
    }
    const r = splitBtn.getBoundingClientRect();
    renderCtxMenu(menu, [
      { text: '拆成多个 Excel（每页一个）', run: () => annotsXlsxSplit() },
      { text: '拆成多个 Excel（按颜色分组）', run: () => annotsXlsxSplit('color') },
      { text: '拆成多个 Word（每页一个）', run: () => annotsDocxSplit() },
      { text: '拆成多个 Word（按颜色分组）', run: () => annotsDocxSplit('color') },
      { text: '拆成多个 Excel（按状态分组）', run: () => annotsXlsxSplit('status') },
      { text: '拆成多个 Word（按状态分组）', run: () => annotsDocxSplit('status') },
      { text: '拆成多个 Excel（按批注类型）', run: () => annotsXlsxSplit('type') },
      { text: '拆成多个 Word（按批注类型）', run: () => annotsDocxSplit('type') },
      { text: '拆成多个 Word（自定义文件名…）', run: () => askSplitTpl((tpl) => pickSplitBy('docx', tpl)) },
      { text: '拆成多个 Excel（自定义文件名…）', run: () => askSplitTpl((tpl) => pickSplitBy('xlsx', tpl)) }
    ], r.left, r.bottom + 4);
  });
  const rngInp = document.createElement('input');
  rngInp.id = 'annots-range';
  rngInp.className = 'rb-input';
  rngInp.placeholder = '页码范围';
  rngInp.title = '只拆这些页，如 1-3,5；留空 = 全部有批注的页';
  rngInp.style.width = '64px';
  rngInp.style.height = '22px';
  rngInp.style.fontSize = '10px';
  bar.appendChild(rngInp);
  bar.appendChild(splitBtn);
  const allBtn = document.createElement('button');
  allBtn.className = 'mini';
  allBtn.textContent = '全选';
  allBtn.title = '勾选当前列表里的全部批注';
  allBtn.addEventListener('click', () => {
    document.querySelectorAll('#annots-list .annot-item .annot-check').forEach((cb) => {
      if (!cb.checked) { cb.checked = true; cb.dispatchEvent(new Event('change')); }
    });
  });
  const doneSelBtn = document.createElement('button');
  doneSelBtn.className = 'mini';
  doneSelBtn.textContent = '标为已解决';
  doneSelBtn.title = '把勾选的批注一次标成已解决';
  doneSelBtn.addEventListener('click', () => applyAnnotBatch({ resolved: true }));
  const openSelBtn = document.createElement('button');
  openSelBtn.className = 'mini';
  openSelBtn.textContent = '标为未解决';
  openSelBtn.title = '把勾选的批注一次改回未解决';
  openSelBtn.addEventListener('click', () => applyAnnotBatch({ resolved: false }));
  const delSelBtn = document.createElement('button');
  delSelBtn.className = 'mini danger';
  delSelBtn.textContent = '删除选中';
  delSelBtn.title = '删除已勾选的批注';
  delSelBtn.addEventListener('click', () => deleteSelectedAnnots());
  bar.appendChild(doneSelBtn);
  bar.appendChild(openSelBtn);
  const colorSel = document.createElement('select');
  colorSel.className = 'af-sort';
  colorSel.title = '按颜色筛选批注';
  const cols = [];
  S.pages.forEach((p) => (p.model || []).forEach((mm) => { const c = mm.color || '-'; if (!cols.includes(c)) cols.push(c); }));
  colorSel.appendChild(new Option('全部颜色', 'all'));
  cols.forEach((c) => colorSel.appendChild(new Option(c === '-' ? '无颜色' : c, c)));
  colorSel.value = annotColor;
  colorSel.addEventListener('change', () => { annotColor = colorSel.value; renderAnnots(); });
  const copyBtn = document.createElement('button');
  copyBtn.className = 'mini';
  copyBtn.textContent = '复制';
  copyBtn.title = '复制勾选的批注，切到别的页点「粘贴」';
  copyBtn.addEventListener('click', () => {
    const items = [];
    S.pages.forEach((p, pi) => (p.model || []).forEach((m2, mi) => {
      if (annotSel.has(`${pi}:${mi}`)) items.push({ pi, m: JSON.parse(JSON.stringify(m2)) });
    }));
    if (!items.length) return toast('先勾选要复制的批注');
    annotClip = items;
    toast(`已复制 ${items.length} 条批注，切到目标页点「粘贴」`);
  });
  const pasteBtn = document.createElement('button');
  pasteBtn.className = 'mini';
  pasteBtn.textContent = '粘贴';
  pasteBtn.title = '把复制的批注粘到当前页（粘回原页会自动错开一点）';
  pasteBtn.addEventListener('click', () => {
    if (!annotClip || !annotClip.length) return toast('剪贴板是空的，先勾选并点「复制」');
    const page = S.pages[S.cur];
    if (!page) return;
    saveCurrent();
    const same = annotClip.some((it) => it.pi === S.cur);
    const dx = same ? 12 : 0;
    const dy = same ? -12 : 0;
    page.model = page.model || [];
    for (const it of annotClip) {
      const c = JSON.parse(JSON.stringify(it.m));
      if (Array.isArray(c.points)) c.points = c.points.map((pt) => ({ x: pt.x + dx, y: pt.y + dy }));
      if (typeof c.x === 'number') c.x += dx;
      if (typeof c.y === 'number') c.y += dy;
      page.model.push(c);
    }
    anno.load(page.model);
    annotSel.clear();
    renderAnnots();
    markDirty();
    toast(`已粘贴 ${annotClip.length} 条批注到第 ${S.cur + 1} 页`);
  });
  bar.appendChild(allBtn);
  bar.appendChild(delSelBtn);
  bar.appendChild(copyBtn);
  bar.appendChild(pasteBtn);
  bar.appendChild(colorSel);
  const colorDone = document.createElement('button');
  colorDone.className = 'mini';
  colorDone.textContent = '该色已解决';
  colorDone.title = '把当前筛选颜色下的所有批注标为已解决';
  colorDone.addEventListener('click', () => applyColorStatus(true));
  const colorOpen = document.createElement('button');
  colorOpen.className = 'mini';
  colorOpen.textContent = '该色未解决';
  colorOpen.title = '把当前筛选颜色下的所有批注标为未解决';
  colorOpen.addEventListener('click', () => applyColorStatus(false));

  bar.appendChild(colorDone);
  bar.appendChild(colorOpen);
  const pageDone = document.createElement('button');
  pageDone.className = 'mini';
  pageDone.textContent = '本页已解决';
  pageDone.title = '把当前这一页的所有批注标为已解决';
  pageDone.addEventListener('click', () => applyPageStatus(true));
  const pageOpen = document.createElement('button');
  pageOpen.className = 'mini';
  pageOpen.textContent = '本页未解决';
  pageOpen.title = '把当前这一页的所有批注标为未解决';
  pageOpen.addEventListener('click', () => applyPageStatus(false));
  bar.appendChild(pageDone);
  bar.appendChild(pageOpen);
  const batchCol = document.createElement('input');
  batchCol.type = 'color';
  batchCol.className = 'af-col';
  batchCol.value = '#e11d48';
  batchCol.title = '把勾选的批注统一改成这个颜色（立即生效，可撤销）';
  batchCol.addEventListener('change', () => applyAnnotBatch({ color: batchCol.value }));
  bar.appendChild(batchCol);
  const batchW = document.createElement('select');
  batchW.className = 'af-sort';
  batchW.title = '把勾选的批注统一改成这个粗细';
  batchW.innerHTML = '<option value="">粗细</option>' + [1, 2, 3, 4, 6, 8].map((v) => `<option value="${v}">${v}px</option>`).join('');
  batchW.addEventListener('change', () => {
    if (!batchW.value) return;
    applyAnnotBatch({ width: +batchW.value });
    batchW.value = '';
  });
  bar.appendChild(batchW);
  bar.appendChild(grp);
  const sortSel = document.createElement('select');
  sortSel.className = 'af-sort';
  sortSel.id = 'annot-sort';
  sortSel.title = '批注排序（排序时不按页分组）';
  for (const [v, t] of [['page', '按页'], ['open', '未解决优先'], ['done', '已解决优先'], ['type', '按类型']]) {
    const o = document.createElement('option');
    o.value = v;
    o.textContent = t;
    o.selected = annotSort === v;
    sortSel.appendChild(o);
  }
  sortSel.addEventListener('change', () => {
    annotSort = sortSel.value;
    try { localStorage.setItem('pdfs_annot_sort', annotSort); } catch {}
    renderAnnots();
  });
  bar.appendChild(sortSel);
  bar.appendChild(qIn);
  box.appendChild(bar);

  /* 类型统计条：一眼看出各类批注各有多少条，点一下只看这一类 */
  const tally = new Map();
  S.pages.forEach((p) => (p.model || []).forEach((mm) => {
    if (mm.type === 'field' || mm.type === 'link') return;
    tally.set(mm.type, (tally.get(mm.type) || 0) + 1);
  }));
  if (tally.size) {
    const stats = document.createElement('div');
    stats.className = 'af-stats';
    const maxN = Math.max(1, ...tally.values());
    [...tally.entries()].sort((a, b) => b[1] - a[1]).forEach(([k, v]) => {
      const row = document.createElement('div');
      row.className = 'af-stat';
      if (annotFilter === k) row.classList.add('on');
      row.title = `${ANNOT_NAMES[k] || k}：${v} 条（点一下只看这一类）`;
      row.innerHTML = `<span>${escHtml(ANNOT_NAMES[k] || k)}</span><i style="width:${Math.round((v / maxN) * 100)}%"></i><b>${v}</b>`;
      row.addEventListener('click', () => { annotFilter = annotFilter === k ? 'all' : k; renderAnnots(); });
      stats.appendChild(row);
    });
    box.appendChild(stats);
  }

  let n = 0;
  let total = 0;
  let group = null;
  let groupPi = -1;
  // 先收集过滤后的批注再输出：排序要跨页，嵌套 append 做不到
  const flat = [];
  S.pages.forEach((p, pi) => {
    (p.model || []).forEach((m, mi) => {
      total++;
      if (annotFilter !== 'all' && m.type !== annotFilter) return;
      if (annotPageOnly && pi !== S.cur) return;
      if (annotOnlyOpen && m.resolved) return;
      if (annotStatus === 'open' && m.resolved) return;
      if (annotStatus === 'done' && !m.resolved) return;
      if (annotColor !== 'all' && (m.color || '-') !== annotColor) return;
      if (annotQuery) {
        const hay = `${annotBrief(m)} ${m.text || ''} ${m.name || ''}${annotQType ? ' ' + (ANNOT_NAMES[m.type] || m.type) : ''}`;
        if (!annotRe().test(hay)) return;
      }
      flat.push({ pi, mi, m });
    });
  });
  const byPos = (a, b) => a.pi - b.pi || a.mi - b.mi;
  if (annotSort === 'open') flat.sort((a, b) => (a.m.resolved ? 1 : 0) - (b.m.resolved ? 1 : 0) || byPos(a, b));
  else if (annotSort === 'done') flat.sort((a, b) => (b.m.resolved ? 1 : 0) - (a.m.resolved ? 1 : 0) || byPos(a, b));
  else if (annotSort === 'type') flat.sort((a, b) => String(a.m.type).localeCompare(String(b.m.type)) || byPos(a, b));
  const grouped = annotByPage;
  let rows = flat;
  if (grouped) {
    // 分组优先：页序固定，组内再按所选方式排序
    const cmp = (a, b) => (annotSort === 'open'
      ? (a.m.resolved ? 1 : 0) - (b.m.resolved ? 1 : 0)
      : annotSort === 'done' ? (b.m.resolved ? 1 : 0) - (a.m.resolved ? 1 : 0)
        : annotSort === 'type' ? String(a.m.type).localeCompare(String(b.m.type)) : 0) || byPos(a, b);
    const buckets = new Map();
    for (const it of flat) {
      if (!buckets.has(it.pi)) buckets.set(it.pi, []);
      buckets.get(it.pi).push(it);
    }
    rows = [];
    for (const p of [...buckets.keys()].sort((a, b) => a - b)) rows.push(...buckets.get(p).sort(cmp));
  }
  for (const { pi, mi, m } of rows) {
    n++;
    let host = box;
    if (grouped) {
        if (pi !== groupPi) {
          groupPi = pi;
          group = document.createElement('details');
          group.className = 'annot-group';
          group.dataset.page = pi;
          group.open = !annotFolded.has(pi);
          const sum = document.createElement('summary');
          // 折叠状态记忆：点标题就一定会翻转，直接按翻转后的状态记录（toggle 事件在元素被重建时会丢）
          sum.addEventListener('click', () => {
            // 点标题一定会翻转：当前开着就是要折起来
            if (group.open) annotFolded.add(pi); else annotFolded.delete(pi);
            try { localStorage.setItem('pdfs_annot_fold', JSON.stringify([...annotFolded])); } catch { /* 忽略 */ }
          });
          const shown = (S.pages[pi].model || []).filter((x) => (annotFilter === 'all' || x.type === annotFilter) && (!annotOnlyOpen || !x.resolved)
            && (annotStatus !== 'open' || !x.resolved) && (annotStatus !== 'done' || x.resolved)
            && (!annotQuery || annotRe().test(`${annotBrief(x)} ${x.text || ''} ${x.name || ''}${annotQType ? ' ' + (ANNOT_NAMES[x.type] || x.type) : ''}`)));
          const k = shown.length;
          const kOpen = shown.filter((x) => !x.resolved).length;
          sum.textContent = `第 ${pi + 1} 页 · ${k} 条` + (k && kOpen !== k ? `（未解决 ${kOpen}）` : '');
          group.appendChild(sum);
          box.appendChild(group);
        }
        host = group;
      }
      const row = document.createElement('div');
      row.className = 'annot-item';
      row.dataset.pi = pi;
      row.dataset.mi = mi;
      row.title = `第 ${pi + 1} 页 · ${ANNOT_NAMES[m.type] || m.type}（点击跳到该页）`;
      const label = document.createElement('span');
      label.className = 'ai-txt';
      const brief = annotBrief(m);
      const rowTxt = (grouped ? '' : `${pi + 1}. `) + `${ANNOT_NAMES[m.type] || m.type}${brief ? ' · ' + brief : ''}`;
      const qm = annotQuery ? annotRe().exec(rowTxt) : null;
      const qHit = qm ? qm.index : -1;
      if (qHit >= 0 && qm[0]) {
        // 搜过的词在条目里标黄，一眼看出命中在哪
        label.appendChild(document.createTextNode(rowTxt.slice(0, qHit)));
        const mk = document.createElement('mark');
        mk.className = 'ai-mark';
        mk.textContent = rowTxt.slice(qHit, qHit + qm[0].length);
        label.appendChild(mk);
        label.appendChild(document.createTextNode(rowTxt.slice(qHit + qm[0].length)));
      } else {
        label.textContent = rowTxt;
      }
      if (m.resolved) label.classList.add('ai-done');
      const doneBtn = document.createElement('button');
      doneBtn.className = `ai-done-btn${m.resolved ? ' on' : ''}`;
      doneBtn.textContent = '✓';
      doneBtn.title = m.resolved ? '标为未解决' : '标为已解决（处理完了）';
      doneBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        m.resolved = !m.resolved;
        if (pi === S.cur && anno.model[mi]) anno.model[mi].resolved = m.resolved;   // 同步给画布层，别被 saveCurrent 覆盖
        renderAnnots();
      });
      row.appendChild(doneBtn);
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.className = 'annot-check';
      cb.checked = annotSel.has(`${pi}:${mi}`);
      cb.title = '勾选后可批量删除';
      cb.addEventListener('click', (e) => e.stopPropagation());
      cb.addEventListener('change', () => {
        const key = `${pi}:${mi}`;
        if (cb.checked) annotSel.add(key); else annotSel.delete(key);
      });
      row.appendChild(cb);
      const dot = document.createElement('i');
      dot.className = 'ai-dot';
      dot.style.background = m.color || '#e11d48';
      dot.title = '这条批注的颜色';
      row.appendChild(dot);
      row.appendChild(label);
      const del = document.createElement('button');
      del.className = 'annot-del';
      del.textContent = '✕';
      del.title = '删除这条标注';
      del.addEventListener('click', (e) => {
        e.stopPropagation();
        removeAnnot(pi, mi);
      });
      row.appendChild(del);
      row.addEventListener('click', async () => { await showPage(pi); flashAnnot(m); });
      row.addEventListener('dblclick', (e) => {
        e.preventDefault();
        if (m.type === 'text' || m.type === 'retext') editAnnotText(pi, mi);
      });
      row.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        showAnnotMenu(e.clientX, e.clientY, pi, mi, m);
      });
    host.appendChild(row);
  }
  cnt.textContent = total ? `${n} / ${total} 条` : '';
  if (!n) {
    const tip = document.createElement('p');
    tip.className = 'annot-empty';
    tip.textContent = total ? (annotQuery ? '没有匹配的批注。' : '这个类型下没有标注。') : '当前文档还没有标注。';
    box.appendChild(tip);
  }
}

async function deleteSelectedAnnots() {
  if (!annotSel.size) { toast('先勾选要删除的批注'); return; }
  const byPage = new Map();
  for (const key of annotSel) {
    const [pi, mi] = key.split(':').map(Number);
    if (!byPage.has(pi)) byPage.set(pi, []);
    byPage.get(pi).push(mi);
  }
  const ok = await confirmDialog('删除选中的批注？', `共 ${annotSel.size} 条，删除后不可撤销。`);
  if (!ok) return;
  let removed = 0;
  let touchedCur = false;
  for (const [pi, list] of byPage) {
    const model = S.pages[pi] && S.pages[pi].model;
    if (!model) continue;
    list.sort((a, b) => b - a).forEach((mi) => {
      if (mi >= 0 && mi < model.length) { model.splice(mi, 1); removed++; if (pi === S.cur) touchedCur = true; }
    });
  }
  annotSel.clear();
  if (touchedCur && S.pages[S.cur]) anno.load(S.pages[S.cur].model || []);
  renderAnnots();
  updateChrome();
  toast(`已删除 ${removed} 条批注`);
}

function flashAnnot(m) {
  const wrap = $('#page-wrap');
  if (!wrap || !m) return;
  const s = anno.scale || 1;
  let { x, y, w, h } = m;
  if (m.points && m.points.length) {
    const xs = m.points.map((p) => p.x);
    const ys = m.points.map((p) => p.y);
    x = Math.min(...xs); y = Math.min(...ys);
    w = Math.max(...xs) - x; h = Math.max(...ys) - y;
  }
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  const pad = 6;
  const d = document.createElement('div');
  d.className = 'anno-flash';
  d.style.left = `${x * s - pad}px`;
  d.style.top = `${y * s - pad}px`;
  d.style.width = `${Math.max((w || 0) * s, 10) + pad * 2}px`;
  d.style.height = `${Math.max((h || 0) * s, 10) + pad * 2}px`;
  wrap.appendChild(d);
  setTimeout(() => d.remove(), 1400);
}

function clearDropMarks() {
  $$('#thumb-list .thumb').forEach((t) => t.classList.remove('drop-before', 'drop-after'));
  const h = $('#drag-hint');
  if (h) h.hidden = true;
  thumbDragFrom = -1;
}

/* 拖动缩略图时在鼠标旁提示「第 3 页 → 第 1 位」，省得松手才发现放错地方 */
function showDragHint(e, from, to, after) {
  let h = $('#drag-hint');
  if (!h) {
    h = document.createElement('div');
    h.id = 'drag-hint';
    h.className = 'drag-hint';
    document.body.appendChild(h);
  }
  const sel = S.thumbSel.has(from) ? [...S.thumbSel].sort((a, b) => a - b) : [from];
  const pos = S.pages.slice(0, to).filter((_, k) => !sel.includes(k)).length + (after ? 1 : 0) + 1;
  const label = sel.length > 1 ? `${sel.length} 页（${sel.map((k) => k + 1).join(',')}）` : `第 ${from + 1} 页`;
  h.textContent = `${label} → 第 ${Math.max(1, pos)} 位`;
  h.hidden = false;
  h.style.left = `${e.clientX + 14}px`;
  h.style.top = `${e.clientY + 12}px`;
}

async function editAnnotText(pi, mi) {
  saveCurrent();
  const p = S.pages[pi];
  const m = p && p.model && p.model[mi];
  if (!m || (m.type !== 'text' && m.type !== 'retext')) return;
  const v = await dialog({ title: '修改标注文字', sub: '只改这条标注的文字，不动原文', value: m.text || '' });
  if (v === null || v === m.text) return;
  m.text = v;
  if (pi === S.cur) anno.load(p.model);
  markDirty();
  renderAnnots();
  toast('已修改', 'ok');
}

function removeAnnot(pi, mi) {
  saveCurrent();
  const p = S.pages[pi];
  if (!p || !p.model || mi >= p.model.length) return;
  p.model.splice(mi, 1);
  if (pi === S.cur) anno.load(p.model);
  markDirty();
  updateChrome();
  renderAnnots();
  toast('已删除这条标注', 'ok');
}

$('#btn-annots').addEventListener('click', () => {
  const box = $('#annots-list');
  if (box.hidden) {
    $('#outline-list').hidden = true;
    renderAnnots();
    box.hidden = false;
  } else {
    box.hidden = true;
  }
});

/* ================= 最近打开的文件 ================= */
const library = initLibrary({store:D, open:openFiles, confirm:confirmDialog, toast});

async function renderRecent() {
  const box = $('#recent-drop');
  if (!box) return;
  const list = await D.listRecent().catch(() => []);
  box.innerHTML = '';
  if (!list.length) {
    box.innerHTML = '<p class="annot-empty">还没有最近打开的文件。</p>';
    return;
  }
  for (const r of list) {
    const row = document.createElement('div');
    row.className = 'r-item';
    row.title = `${r.name}\n${fmtRecentTime(r.at)}`;
    const name = document.createElement('span');
    name.className = 'r-name';
    name.textContent = r.name;
    const size = document.createElement('span');
    size.className = 'r-size';
    size.textContent = formatSize(r.size);
    const del = document.createElement('button');
    del.className = 'r-del';
    del.textContent = '✕';
    del.title = '从最近列表移除（不影响已保存文件）';
    del.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!await confirmDialog('移除最近文件？', '仅移除「' + r.name + '」的本机副本，不影响硬盘原件和草稿。')) return;
      try { await D.removeRecent(r.id); await renderRecent(); }
      catch { toast('无法移除这条记录。','err'); }
    });
    row.append(name, size, del);
    row.addEventListener('click', async () => {
      box.hidden = true;
      const rec = await D.getRecent(r.id, true).catch(() => null);
      if (!rec) return toast('这条记录已失效', 'err');
      await openFiles([rec]);
    });
    box.appendChild(row);
  }
}

$('#btn-recent').addEventListener('click', async (e) => {
  e.stopPropagation();
  const box = $('#recent-drop');
  if (box.hidden) {
    await renderRecent();
    box.hidden = false;
  } else {
    box.hidden = true;
  }
});


document.addEventListener('click', (e) => {
  const box = $('#recent-drop');
  if (!box || box.hidden) return;
  if (!box.contains(e.target) && e.target.id !== 'btn-recent') box.hidden = true;
});

/* ================= 印章库 ================= */
const STAMP_KEY = 'pdfs_stamps_v1';

function loadStamps() {
  try {
    return JSON.parse(localStorage.getItem(STAMP_KEY) || '[]');
  } catch {
    return [];
  }
}

function saveStamp(name, url) {
  const list = loadStamps().filter((s) => s.url !== url);
  list.unshift({ name, url });
  try {
    localStorage.setItem(STAMP_KEY, JSON.stringify(list.slice(0, 8)));
    renderStamps();
  } catch {
    toast('印章已插入，但存入印章库失败（浏览器存储限制）', 'err');
  }
}

function renderStamps() {
  const box = $('#stamp-list');
  if (!box) return;
  const list = loadStamps();
  box.innerHTML = '';
  box.hidden = !list.length;
  list.forEach((s, i) => {
    const w = document.createElement('div');
    w.className = 'sign-thumb';
    w.title = `点击插入：${s.name}`;
    const img = document.createElement('img');
    img.src = s.url;
    w.appendChild(img);
    const x = document.createElement('button');
    x.className = 'sign-del';
    x.textContent = '✕';
    x.title = '从印章库删除';
    x.addEventListener('click', (e) => {
      e.stopPropagation();
      const l = loadStamps();
      l.splice(i, 1);
      localStorage.setItem(STAMP_KEY, JSON.stringify(l));
      renderStamps();
    });
    w.appendChild(x);
    w.addEventListener('click', () => {
      if (!needDoc()) return;
      setTool('select');
      anno.addImage(s.url);
      toast('印章已插入，可拖动缩放', 'ok');
    });
    box.appendChild(w);
  });
}

/* 缩略图大小 */
applyThumbSize();
$('#thumb-size')?.addEventListener('change', async (e) => {
  if (e.target.value === 'custom') return; // 「自定义」只是显示用，选到它就维持当前宽度
  thumbW = +e.target.value;
  applyThumbSize();
  await renderThumbs();
  await showPage(S.cur, { noSave: true });
});

/* 快捷键帮助 */
function toggleHelp(show) {
  const mask = $('#help-mask');
  mask.hidden = show === undefined ? !mask.hidden : !show;
}
$('#btn-help').addEventListener('click', () => toggleHelp());
$('#help-close').addEventListener('click', () => toggleHelp(false));
$('#help-mask').addEventListener('click', (e) => { if (e.target.id === 'help-mask') toggleHelp(false); });

/* 预览翻页：只在导出范围内的页之间走，不改变文档当前页 */
function epStep(d) {
  if (!exportPrevPages.length) return;
  exportPrevAt = (exportPrevAt + d + exportPrevPages.length) % exportPrevPages.length;
  updateExportPrev();
}
/* 点预览图直接跳过去改这一页：看完效果顺手就能修 */
var epMarkTimer = null;
/* 点这圈虚点＝直接换到外侧（等 180ms 确认不是双击，双击是放大看） */
const epFlipToOuter = () => {
  const gs = GUTTER_SIDE_NOW();
  if (gs !== 'left' && gs !== 'right') { flashControl('#gutter-side'); toast('装订边是左右交替，请逐个改页码/贝茨位置', 'warn'); return; }
  const outSide = gs === 'left' ? 'right' : 'left';
  const flipTo = (cur, side) => {
    const top = cur === 'top-left' || cur === 'top-right' || cur === 'top-center';
    return `${top ? 'top' : 'bottom'}-${side}`;
  };
  const setSel = (sel, v) => {
    const el = $(sel);
    if (!el) return;
    el.value = v;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  setSel('#pn-pos', flipTo($('#pn-pos')?.value || 'bottom-center', outSide));
  setSel('#bates-pos', flipTo($('#bates-pos')?.value || 'bottom-right', outSide));
  toast(`页码和贝茨都换到${outSide === 'left' ? '左' : '右'}侧了（避开装订边）`, 'ok');
};
$('#export-prev').addEventListener('click', (e) => {
  const pageNo = exportPrevPages[exportPrevAt];
  const cv = e.currentTarget;
  let hit = false;
  if (epMarkHit && cv) {
    const r = cv.getBoundingClientRect();
    if (r.width && r.height) {
      const x = ((e.clientX - r.left) * cv.width) / r.width;
      const y = ((e.clientY - r.top) * cv.height) / r.height;
      hit = Math.hypot(x - epMarkHit.x, y - epMarkHit.y) <= epMarkHit.r;
    }
  }
  if (hit) {
    clearTimeout(epMarkTimer);
    epMarkTimer = setTimeout(epFlipToOuter, 180);
    return;
  }
  if (pageNo) showPage(pageNo - 1);
});
/* 装订边落点：在这圈虚点上右键，一键把页码/贝茨换到外侧或换回来 */
$('#export-prev').addEventListener('contextmenu', (e) => {
  const cv = e.currentTarget;
  if (!epMarkHit || !cv) return;
  const r = cv.getBoundingClientRect();
  if (!r.width || !r.height) return;
  const x = ((e.clientX - r.left) * cv.width) / r.width;
  const y = ((e.clientY - r.top) * cv.height) / r.height;
  if (Math.hypot(x - epMarkHit.x, y - epMarkHit.y) > epMarkHit.r + 4) return;
  e.preventDefault();
  const gs = GUTTER_SIDE_NOW();
  const pnNow = $('#pn-pos')?.value || 'bottom-center';
  const btNow = $('#bates-pos')?.value || 'bottom-right';
  const outSide = gs === 'left' ? 'right' : 'left';
  const flipTo = (cur, side) => {
    const top = cur === 'top-left' || cur === 'top-right' || cur === 'top-center';
    return `${top ? 'top' : 'bottom'}-${side}`;
  };
  const pnOut = flipTo(pnNow, outSide);
  const btOut = flipTo(btNow, outSide);
  const setSel = (sel, v) => {
    const el = $(sel);
    if (!el) return;
    el.value = v;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const el = document.createElement('div');
  el.className = 'ctx-menu';
  document.querySelectorAll('.ctx-menu').forEach((mm) => { if (mm.id !== 'thumb-menu') mm.remove(); });
  document.body.appendChild(el);
  const sideTxt = outSide === 'left' ? '左' : '右';
  const items = [{ group: `装订边在${gs === 'left' ? '左' : gs === 'right' ? '右' : '左右交替'}` }];
  items.push({ text: `页码换成外侧（${sideTxt}）`, run: () => { setSel('#pn-pos', pnOut); toast('页码已换到外侧', 'ok'); } });
  items.push({ text: `贝茨换成外侧（${sideTxt}）`, run: () => { setSel('#bates-pos', btOut); toast('贝茨已换到外侧', 'ok'); } });
  items.push({ text: '两个都换到外侧', run: () => { setSel('#pn-pos', pnOut); setSel('#bates-pos', btOut); toast('页码和贝茨都换到外侧了', 'ok'); } });
  items.push({ sep: true });
  items.push({ text: '换回原来那侧', run: () => { setSel('#pn-pos', pnNow); setSel('#bates-pos', btNow); toast('已换回原来那侧'); } });
  setTimeout(() => renderCtxMenu(el, items, e.clientX, e.clientY), 0);
});
$('#ep-prev').addEventListener('click', () => epStep(-1));
$('#ep-next').addEventListener('click', () => epStep(1));
/* 导出面板里 ←/→ 翻预览、双击预览图放大 —— 手不离键盘就能核一遍 */
document.addEventListener('keydown', (e) => {
  const t = e.target;
  if (e.defaultPrevented || t?.closest?.('[role=tablist],input,textarea,select')) return;
  if (document.querySelector('.rb-tab.active')?.dataset.tab !== 'export') return;
  if (e.key === 'ArrowLeft') { e.preventDefault(); epStep(-1); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); epStep(1); }
});
$('#export-prev').addEventListener('dblclick', () => { clearTimeout(epMarkTimer); epzShow(true); });
$('#export-sum')?.addEventListener('click', async (e) => {
  if (!e.target) return;
  if (e.target.id === 'export-name-jump') {
    if (!exportNameCur) return;
    try {
      await navigator.clipboard.writeText(exportNameCur);
      toast(`已复制文件名：${exportNameCur}`, 'ok');
    } catch (err) { toast('复制失败，可手动选中'); }
    return;
  }
  if (e.target.id === 'export-dpi-jump') {
    $('#opt-dpi')?.focus();
    $('#opt-dpi')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    toast('在这里改导出分辨率：150 / 200 / 300 DPI');
    return;
  }
  if (e.target.id === 'export-pages-jump') {
    const inp = $('#wm-range');
    if (inp) { inp.focus(); inp.select(); }
    toast('在这里填导出范围，如 1-3,5；留空=全部', 'ok');
    return;
  }
  if (e.target.id === 'export-paper-jump') { gotoPageSize(); return; }
  if (e.target.classList && e.target.classList.contains('ex-go')) { goSetting(e.target.dataset.go); return; }
  if (e.target.id !== 'export-rot-jump') return;
  const first = exportRotPages[0];
  if (first == null) return;
  showPage(first);
  toast(`第 ${first + 1} 页被旋转过（共 ${exportRotPages.length} 页）`, 'ok');
});

/* 这些开关散落在不同标签页里，但都会改变「将导出什么」，改了就刷新摘要 */
const EXPORT_SUM_IDS = /^(opt-annots|opt-wm|wm-text|opt-pn|pn-format|pn-style|pn-start|pn-from|pn-halo|pn-halo-color|pn-halo-op|pn-halo-r|pn-halo-bd|pn-halo-bd-color|pn-no-first|pn-no-last|pn-no-sel|pn-halo-bd-w|pn-skip|pn-pos|pn-parity|opt-bates|opt-gutter|opt-summary|opt-shrink|opt-dpi|iwm-range|shrink-q|shrink-dpi|bates-pad|bates-size|bates-color|bates-range|bates-range-reset|bates-pos|pn-size|pn-color|pn-outline|pn-outline-color|pn-outline-w|bates-outline|bates-outline-color|pn-pair-range|pn-avoid-gutter|gutter-mm|gutter-side|wm-pos|wm-text2|wm-range2)$/;
/* 这些参数只影响预览里的示意（页码样式/水印字号/装订边等），改了就重画预览 */
const EXPORT_PREV_IDS = /^(pn-style|pn-format|pn-pos|pn-start|pn-from|pn-halo|pn-halo-color|pn-halo-op|pn-halo-r|pn-halo-bd|pn-halo-bd-color|pn-no-first|pn-no-last|pn-no-sel|pn-halo-bd-w|pn-skip|pn-parity|wm-size|wm-angle|wm-color|wm-opacity|wm-tile|wm-range|bates-prefix|bates-start|bates-pos|bates-pad|bates-size|bates-color|bates-range|bates-range-reset|pn-size|pn-color|pn-outline|pn-outline-color|pn-outline-w|bates-outline|bates-outline-color|pn-pair-range|pn-avoid-gutter|gutter-mm|gutter-side|gutter-range|gutter-parity|gutter-tint|iwm-scale|iwm-alpha|iwm-angle|iwm-repeat|opt-pn|opt-wm|opt-bates|opt-gutter|iwm-range|wm-pos|wm-text|wm-text2|wm-range2)$/;
document.addEventListener('change', (e) => {
  const t = e.target;
  if (!t || !t.id) return;
  if (EXPORT_SUM_IDS.test(t.id)) updateExportSum();
  if (EXPORT_PREV_IDS.test(t.id) && $('.rb-tab.active')?.dataset.tab === 'export') updateExportPrev();
  if (EXPORT_CFG_IDS.test(t.id)) saveExportCfg();
  if (t.id === 'pn-pos' || t.id === 'bates-pos') { const ps = $('#pn-pair'); if (ps && ps.value) ps.value = ''; }
  if (/^(pn-from|pn-skip|pn-no-first|pn-no-last|pn-no-sel|opt-pn|opt-bates|bates-range|bates-range-reset|bates-start|bates-prefix|bates-pad)$/.test(t.id)) refreshBadges();
}, true);

/* 状态栏的「未解决」点一下跳到下一条，逐条核批注不用翻面板 */
$('#anno-count')?.addEventListener('click', () => {
  saveCurrent();
  const rows = [];
  S.pages.forEach((p, pi) => (p.model || []).forEach((m, mi) => {
    if (m.type === 'field' || m.type === 'link' || m.type === 'measure') return;
    if (!m.resolved) rows.push({ pi, mi, m });
  }));
  if (!rows.length) { toast('没有未解决的批注'); return; }
  const next = rows.find((r) => r.pi > S.cur) || rows[0];
  showPage(next.pi);
  setTimeout(() => flashAnnot(anno.model[next.mi] || next.m), 120);
  toast(`第 ${next.pi + 1} 页 · 还有 ${rows.length} 条未解决`, 'ok');
});
/* 跳到「页面」标签的尺寸输入组并高亮（状态栏纸张规格、导出摘要的纸张都走这里） */
function gotoPageSize() {
  if (!S.pages.length) return;
  const tabBtn = $('.rb-tab[data-tab="page"]');
  if (tabBtn && !tabBtn.classList.contains('active')) tabBtn.click();
  setTimeout(() => {
    const grp = $('#resize-w')?.closest('.group');
    if (!grp) return;
    grp.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    grp.classList.add('rb-flash');
    setTimeout(() => grp.classList.remove('rb-flash'), 1200);
  }, 60);
  toast('在这里改页面尺寸（宽 / 高 + 应用）', 'ok');
}
$('#page-size')?.addEventListener('click', gotoPageSize);

/* 状态栏「不印页码」提示：点一下去页码设置 */
$('#page-bates')?.addEventListener('click', () => {
  flashControl('#bates-prefix');
  toast('贝茨设置：前缀 / 起始号 / 位数 / 位置 / 范围（留空就是整份编号）', 'ok');
});
$('#page-nopn')?.addEventListener('click', () => {
  const t = $('#opt-pn');
  if (t) { t.checked = true; t.dispatchEvent(new Event('change', { bubbles: true })); }
  flashControl('#pn-format');
  toast('页码设置：可以改起页、首页/末页不印，或点缩略图上的「不印」取消这一页', 'ok');
});
/* 右键：一键让这一页恢复印页码（按页设置 / 首页 / 末页 三种来源一起清掉） */
$('#page-nopn')?.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  if (!S.pages.length) return;
  const i = S.cur;
  let act = '';
  if (pnNoPageSet.has(i)) { pnNoPageSet.delete(i); act = '按页不印'; }
  if (i === 0 && $('#pn-no-first')?.checked) { $('#pn-no-first').checked = false; act = act || '首页不印'; }
  if (i === S.pages.length - 1 && $('#pn-no-last')?.checked) { $('#pn-no-last').checked = false; act = act || '末页不印'; }
  refreshBadges();
  saveExportCfg();
  toast(act ? `已取消「${act}」，第 ${i + 1} 页会正常印页码` : '这一页本来就没有被设成不印', act ? 'ok' : 'warn');
});

/* 状态栏「本页 N 条」：点一下打开批注面板，并自动切到「本页」筛选 */
$('#page-bm')?.addEventListener('click', () => {
  if (S.bookmarks.length) jumpBookmark(1);
});
$('#page-bm')?.addEventListener('contextmenu', (e) => {
  if (!S.bookmarks.length) return;
  e.preventDefault();
  jumpBookmark(-1);
});
$('#page-annots')?.addEventListener('click', () => {
  saveCurrent();
  const nCur = (anno.model || []).filter((m) => m.type !== 'field' && m.type !== 'link' && m.type !== 'measure').length;
  if (!nCur) { toast('这一页没有批注'); return; }
  annotPageOnly = true;
  const list = $('#annots-list');
  if (list.hidden) $('#btn-annots').click();
  renderAnnots();
  toast(`这一页有 ${nCur} 条批注`, 'ok');
});

$('#ep-annots').addEventListener('change', (e) => {
  localStorage.setItem('pdfs_ep_annots', e.target.checked ? '1' : '0');
  updateExportPrev();
});
if (localStorage.getItem('pdfs_ep_annots') === '0') $('#ep-annots').checked = false;

/* 放大看：导出前的最后一关，检查水印/页码/标注到底压在哪儿 */
let epzSeq = 0;
async function renderEpZoom() {
  const cv = $('#epz-canvas');
  if (!cv) return;
  const pageNo = exportPrevPages[exportPrevAt] || 1;
  const spec = S.pages[pageNo - 1];
  if (!spec) return;
  $('#epz-at').textContent = `${exportPrevAt + 1}/${exportPrevPages.length}`;
  $('#epz-cap').textContent = `第 ${pageNo} 页`;
  const seq = ++epzSeq;
  try {
    const doc = await getPdf(spec.docId);
    const page = await doc.getPage(spec.index + 1);
    const rot = normRot(page.rotate + (spec.extraRot || 0));
    const vp = page.getViewport({ scale: 1, rotation: rot });
    const scale = Math.min(430 / vp.width, (innerHeight * 0.6) / vp.height);
    if (seq !== epzSeq) return;
    cv.style.width = `${Math.round(vp.width * scale)}px`;
    cv.style.height = `${Math.round(vp.height * scale)}px`;
    $('#epz-cap').textContent = `第 ${pageNo} 页 · ${Math.round(vp.width)}×${Math.round(vp.height)} pt`;
    await V.renderPage(page, cv, scale, rot, 2);
    paintPreviewAnnots(page, spec, scale, 2, $('#epz-ov'), cv);
  } catch {
    $('#epz-cap').textContent = '预览不可用';
  }
}
const epzMask = $('#epz-mask');
function epzShow(show) {
  epzMask.hidden = !show;
  if (show) renderEpZoom();
}
$('#ep-zoom').addEventListener('click', () => epzShow(true));
$('#ep-orig')?.addEventListener('click', () => setEpOrig(!epOrig));
$('#epz-close').addEventListener('click', () => epzShow(false));
$('#epz-prev').addEventListener('click', () => { epStep(-1); renderEpZoom(); });
$('#epz-next').addEventListener('click', () => { epStep(1); renderEpZoom(); });
epzMask.addEventListener('click', (e) => { if (e.target === epzMask) epzShow(false); });

/* 记下点过的功能区按钮，供搜索框空态展示 */
$('#ribbon').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b || !b.id) return;
  if (b.closest('.export-prev')) return; // 预览翻页箭头不是功能入口
  const panel = b.closest('.rb-panel');
  if (!panel) return;
  const label = (b.querySelector('span')?.textContent || b.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 26);
  if (label.length >= 2) rbRemember(b.id, label, panel.dataset.panel);
});

/* ================= 功能区搜索（Ctrl+K） ================= */
/* 直接扫 DOM 建索引：新增按钮不用改这里，永远跟界面同步 */
/* 拼音首字母表：覆盖功能区所有标签用到的汉字，'bt' 就能搜到「贝茨编号」 */
const PY_INITIAL = {
  新: 'x', 建: 'j', 打: 'd', 开: 'k', 合: 'h', 并: 'b', 清: 'q', 草: 'c', 稿: 'g', 选: 'x', 择: 'z',
  画: 'h', 笔: 'b', 高: 'g', 亮: 'l', 矩: 'j', 形: 'x', 椭: 't', 圆: 'y', 直: 'z', 线: 'x', 箭: 'j',
  头: 't', 文: 'w', 字: 'z', 涂: 't', 白: 'b', 改: 'g', 下: 'x', 划: 'h', 删: 's', 除: 'c', 图: 't',
  片: 'p', 测: 'c', 量: 'l', 链: 'l', 接: 'j', 擦: 'c', 撤: 'c', 销: 'x', 重: 'c', 做: 'z', 解: 'j',
  锁: 's', 复: 'f', 制: 'z', 空: 'k', 本: 'b', 页: 'y', 颜: 'y', 色: 's', 粗: 'c', 细: 'x', 号: 'h',
  透: 't', 明: 'm', 标: 'b', 定: 'd', 比: 'b', 例: 'l', 插: 'c', 入: 'r', 手: 's', 写: 'x', 签: 'q',
  名: 'm', 印: 'y', 章: 'z', 转: 'z', 眉: 'm', 脚: 'j', 加: 'j', 附: 'f', 件: 'j', 导: 'd', 出: 'c',
  水: 's', 去: 'q', 证: 'z', 平: 'p', 铺: 'p', 角: 'j', 度: 'd', 码: 'm', 编: 'b', 一: 'y', 二: 'e',
  三: 's', 位: 'w', 置: 'z', 居: 'j', 中: 'z', 靠: 'k', 右: 'y', 左: 'z', 含: 'h', 旋: 'x', 全: 'q',
  部: 'b', 滚: 'g', 动: 'd', 时: 's', 自: 'z', 同: 't', 步: 'b', 当: 'd', 前: 'q', 扫: 's', 描: 'm',
  模: 'm', 式: 's', 轻: 'q', 准: 'z', 强: 'q', 力: 'l', 不: 'b', 降: 'j', 噪: 'z', 正: 'z', 顺: 's',
  针: 'z', 逆: 'n', 裁: 'c', 黑: 'h', 边: 'b', 反: 'f', 序: 'x', 剪: 'j', 底: 'd', 纠: 'j', 偏: 'p',
  面: 'm', 尺: 'c', 寸: 'c', 拼: 'p', 版: 'b', 总: 'z', 览: 'l', 小: 'x', 册: 'c', 子: 'z', 统: 't',
  缩: 's', 放: 'f', 适: 's', 应: 'y', 原: 'y', 义: 'y', 最: 'z', 常: 'c', 见: 'j', 第: 'd', 上: 's',
  范: 'f', 围: 'w', 该: 'g', 拆: 'c', 分: 'f', 每: 'm', 按: 'a', 书: 's', 交: 'j', 错: 'c', 在: 'z',
  另: 'l', 份: 'f', 组: 'z', 极: 'j', 敏: 'm', 感: 'g', 宽: 'k', 松: 's', 双: 's', 背: 'b', 倒: 'd',
  只: 'z', 奇: 'q', 数: 's', 偶: 'o', 生: 's', 成: 'c', 目: 'm', 录: 'l', 表: 'b', 单: 'd', 域: 'y',
  框: 'k', 拉: 'l', 据: 'j', 语: 'y', 言: 'y', 英: 'y', 识: 's', 别: 'b', 层: 'c', 长: 'c', 压: 'y',
  瘦: 's', 身: 's', 夹: 'j', 提: 't', 取: 'q', 档: 'd', 属: 's', 性: 'x', 篇: 'p', 朗: 'l', 读: 'd',
  夜: 'y', 间: 'j', 两: 'l', 对: 'd', 质: 'z', 均: 'j', 衡: 'h', 体: 't', 积: 'j', 设: 's', 密: 'm',
  移: 'y', 推: 't', 荐: 'j', 兼: 'j', 容: 'r', 老: 'l', 阅: 'y', 器: 'q', 允: 'y', 许: 'x', 真: 'z',
  关: 'g', 键: 'j', 词: 'c', 批: 'p', 遮: 'z', 盖: 'g', 检: 'j', 查: 'c', 与: 'y', 找: 'z', 替: 't',
  换: 'h', 处: 'c', 理: 'l', 格: 'g', 带: 'd', 首: 's', 行: 'x', 进: 'j', 灰: 'h', 值: 'z', 化: 'h',
  注: 'z', 浅: 'q', 淡: 'd', 蓝: 'l', 黄: 'h', 绿: 'l', 隔: 'g', 紧: 'j', 凑: 'c', 起: 'q', 始: 's',
  深: 's', 红: 'h', 保: 'b', 持: 'c', 样: 'y', 共: 'g', 栏: 'l', 列: 'l', 内: 'n', 增: 'z', 恢: 'h',
  默: 'm', 认: 'r', 逗: 'd', 符: 'f', 为: 'w', 预: 'y', 投: 't', 存: 'c', 看: 'k', 大: 'd', 晰: 'x',
  超: 'c', 扁: 'b', 载: 'z', 贝: 'b', 茨: 'c', 切: 'q', 记: 'j', 未: 'w', 决: 'j', 装: 'z', 订: 'd',
  侧: 'c', 方: 'f', 套: 't', 用: 'y', 纸: 'z', 张: 'z', 首: 's', 送: 's', 群: 'q', 转: 'z'
};
function pyOf(text) {
  let out = '';
  for (const ch of text) out += PY_INITIAL[ch] || '';
  return out;
}
/* 英文别名：中文界面也能用 watermark / bates / ocr 这类词搜到 */
const RB_ALIAS = [
  [/贝茨/, 'bates number'],
  [/水印/, 'watermark'],
  [/页码/, 'page number'],
  [/签名|印章/, 'signature stamp'],
  [/文字层|OCR|识别/i, 'ocr text layer'],
  [/合并/, 'merge combine'],
  [/拆分|按组拆/, 'split'],
  [/压缩|瘦身/, 'compress shrink'],
  [/加密/, 'encrypt password'],
  [/解密|密码/, 'decrypt password'],
  [/表单/, 'form field'],
  [/链接/, 'link url'],
  [/测量/, 'measure ruler'],
  [/高亮/, 'highlight'],
  [/涂白/, 'whiteout'],
  [/擦/, 'erase'],
  [/装订/, 'gutter binding'],
  [/裁切|裁黑边/, 'crop marks trim'],
  [/双面|交错/, 'duplex interleave'],
  [/小册子|拼版/, 'booklet imposition'],
  [/长图/, 'long image'],
  [/提取图片|图片转/, 'extract images'],
  [/Word|docx/i, 'word docx'],
  [/表格|CSV|xlsx/i, 'table csv excel'],
  [/目录|书签/, 'outline bookmark toc'],
  [/旋转|左旋|右旋/, 'rotate'],
  [/空白页/, 'blank page'],
  [/扫描/, 'scan deskew'],
  [/灰度|黑白|去底/, 'grayscale bw background'],
  [/页码格式|罗马/, 'page number format roman'],
  [/打印/, 'print'],
  [/注释|批注/, 'annot comment'],
  [/替换/, 'replace'],
  [/朗读/, 'read aloud tts'],
  [/夜间/, 'night dark mode']
];
function aliasOf(label) {
  return RB_ALIAS.filter(([re]) => re.test(label)).map(([, a]) => a).join(' ');
}
function rbIndex() {
  const out = [];
  $$('.rb-panel').forEach((p) => {
    const tab = p.dataset.panel;
    /* 按钮之外还把勾选框/下拉行算进来：像「贝茨编号」这种是 label 不是按钮 */
    p.querySelectorAll('button, .chk, .srow').forEach((b) => {
      /* .srow 只取开头的说明文字，否则下拉选项会全挤进结果里 */
      const raw = b.classList.contains('srow')
        ? (b.querySelector('span')?.textContent || '')
        : (b.querySelector('span')?.textContent || b.textContent || '');
      const label = raw.replace(/\s+/g, ' ').trim().slice(0, 26);
      if (!label) return;
      const title = (b.title || b.querySelector('select,input')?.title || '').replace(/\s+/g, ' ');
      if (out.some((o) => o.label === label && o.tab === tab)) return;
      out.push({ tab, btn: b, label, title, alias: aliasOf(label), pyLabel: pyOf(label), pyAll: pyOf(label + ' ' + title) });
    });
  });
  return out;
}
let rbCache = null;
const rbFindInput = $('#rb-find');
const rbFindList = $('#rb-find-list');

function rbGo(item) {
  const tab = $(`.rb-tab[data-tab="${item.tab}"]`);
  if (tab) tab.click();
  rbClose();
  setTimeout(() => {
    const reveal = new CustomEvent('ribbon-reveal', { bubbles: true, detail: { source: item.btn, target: item.btn } });
    item.btn.dispatchEvent(reveal);
    const target = reveal.detail.target;
    target.scrollIntoView({ block: 'nearest', inline: 'center' });
    document.querySelectorAll('.rb-flash').forEach(item => item.classList.remove('rb-flash'));
    void target.offsetWidth;
    target.classList.add('rb-flash');
  }, 30);
}
function rbClose() {
  if (!rbFindList) return;
  rbFindList.hidden = true;
  rbFindList.textContent = '';
  if (rbFindInput) rbFindInput.value = '';
}
/* 最近用过的功能：搜索框空着时先给这批，省得每次重新想关键词 */
const RB_RECENT_KEY = 'pdfs_rb_recent';
const RB_QUERY_KEY = 'pdfs_rb_queries';
function rbQueries() {
  try { return JSON.parse(localStorage.getItem(RB_QUERY_KEY) || '[]').slice(0, 5); } catch { return []; }
}
function rbRememberQuery(q) {
  if (!q || q.length < 1) return;
  const list = rbQueries().filter((x) => x !== q);
  list.unshift(q);
  try { localStorage.setItem(RB_QUERY_KEY, JSON.stringify(list.slice(0, 5))); } catch {}
}
function rbRecent() {
  try { return JSON.parse(localStorage.getItem(RB_RECENT_KEY) || '[]'); } catch { return []; }
}
function rbRemember(id, label, tab) {
  if (!id) return;
  const list = rbRecent().filter((x) => x.id !== id);
  list.unshift({ id, label, tab });
  localStorage.setItem(RB_RECENT_KEY, JSON.stringify(list.slice(0, 6)));
}
function rbRenderRecent() {
  if (!rbFindList) return;
  const rec = rbRecent();
  if (!rec.length && !rbQueries().length) { rbClose(); return; }
  rbCache ||= rbIndex();
  rbFindList.textContent = '';
  const head = document.createElement('div');
  head.className = 'rb-find-empty';
  const qs = rbQueries();
  head.textContent = qs.length ? '最近搜索 / 用过' : '最近用过';
  rbFindList.appendChild(head);
  for (const q of qs) {
    const row = document.createElement('div');
    row.className = 'rb-qrow';
    const qb = document.createElement('button');
    qb.className = 'rb-q';
    qb.textContent = q;
    qb.title = `重新搜索「${q}」`;
    qb.addEventListener('mousedown', (e) => { e.preventDefault(); rbFindInput.value = q; rbRender(q); });
    const del = document.createElement('button');
    del.className = 'rb-qdel';
    del.textContent = '✕';
    del.title = '从最近搜索里删掉这条';
    del.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const list = rbQueries().filter((x) => x !== q);
      try { localStorage.setItem(RB_QUERY_KEY, JSON.stringify(list)); } catch {}
      rbRenderRecent();
    });
    row.appendChild(qb);
    row.appendChild(del);
    rbFindList.appendChild(row);
  }
  rec.forEach((r) => {
    const item = rbCache.find((it) => it.btn.id === r.id);
    if (!item) return;
    const b = document.createElement('button');
    if (!rbFindList.querySelector('button')) b.className = 'on'; // 首项默认高亮，回车直接开
    const t = document.createElement('span');
    t.className = 'rf-tab';
    t.textContent = $(`.rb-tab[data-tab="${item.tab}"]`)?.textContent || '';
    b.textContent = item.label;
    b.appendChild(t);
    b.addEventListener('mousedown', (e) => { e.preventDefault(); rbGo(item); });
    rbFindList.appendChild(b);
  });
  rbFindList.hidden = false;
}
/* 打分：标签文字命中 > 标签首字母前缀 > 标签首字母包含 > 提示文字首字母；中文查询只按文字匹配 */
function rbScore(it, q, cjk) {
  const label = it.label.toLowerCase();
  if (cjk) return label.includes(q) || `${it.label} ${it.title}`.toLowerCase().includes(q) ? 3 : 0;
  if (label.includes(q)) return 4;
  if ((it.alias || '').includes(q)) return 3.5;
  if ((it.pyLabel || '').startsWith(q)) return 3;
  if ((it.pyLabel || '').includes(q)) return 2;
  if ((it.pyAll || '').includes(q)) return 1;
  return 0;
}
function rbRender(q) {
  const query = q.trim().toLowerCase();
  if (!query) { rbRenderRecent(); return; }
  rbCache ||= rbIndex();
  const cjk = /[\u4e00-\u9fff]/.test(query);
  const scored = rbCache
    .map((it, i) => ({ it, i, s: rbScore(it, query, cjk) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || a.i - b.i);
  const hits = scored.slice(0, 9).map((x) => x.it);
  rbFindList.textContent = '';
  if (!hits.length) {
    const d = document.createElement('div');
    d.className = 'rb-find-empty';
    d.textContent = `没找到「${q.trim()}」`;
    rbFindList.appendChild(d);
    rbFindList.hidden = false;
    return;
  }
  hits.forEach((it, i) => {
    const b = document.createElement('button');
    b.className = i === 0 ? 'on' : '';
    const t = document.createElement('span');
    t.className = 'rf-tab';
    t.textContent = $(`.rb-tab[data-tab="${it.tab}"]`)?.textContent || '';
    b.textContent = it.label;
    b.appendChild(t);
    b.addEventListener('mousedown', (e) => { e.preventDefault(); rbGo(it); });
    rbFindList.appendChild(b);
  });
  rbFindList.hidden = false;
}
if (rbFindInput) {
  rbFindInput.addEventListener('focus', () => { if (!rbFindInput.value.trim()) rbRenderRecent(); });
  rbFindInput.addEventListener('input', () => rbRender(rbFindInput.value));
  /* ↑↓ 在结果里挪，Enter 打开当前项 —— 全程不用碰鼠标 */
  rbFindInput.addEventListener('keydown', (e) => {
    const items = rbFindList ? [...rbFindList.querySelectorAll('button')] : [];
    const cur = items.findIndex((b) => b.classList.contains('on'));
    if (e.key === 'Escape') { rbClose(); rbFindInput.blur(); return; }
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && items.length) {
      e.preventDefault();
      const next = e.key === 'ArrowDown'
        ? (cur + 1) % items.length
        : (cur <= 0 ? items.length - 1 : cur - 1);
      items.forEach((b, i) => b.classList.toggle('on', i === next));
      items[next].scrollIntoView({ block: 'nearest' });
      return;
    }
    if (e.key === 'Enter') {
      rbRememberQuery(rbFindInput.value.trim());
      const pick = items[cur] || items[0];
      if (pick) { e.preventDefault(); pick.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); }
    }
  });
  rbFindInput.addEventListener('blur', () => setTimeout(() => { if (rbFindList && !rbFindList.hidden) rbClose(); }, 120));
}
document.addEventListener('click', (e) => {
  if (rbFindList && !rbFindList.hidden && !e.target.closest('.rb-find')) rbClose();
});

/* 初始化 */
renderSigns();
renderStamps();
renderPresets();
restoreExportCfg();
setTool('select');
updateChrome();
if (import.meta.env.DEV) window.__pdfStudio = { S, anno, showPage, addDocPages, whitePointCanvas, grayCanvas, bwCanvas };
setInterval(draftWatch, 6000);
window.addEventListener('pagehide', () => {
  if (S.docs.size && (dirty || quickSig() !== lastSig)) doSaveDraft();
});
initSidebarViews();
initDesk({
  store: D, save: flushDraft, library, toast,
  hasDocument: () => S.pages.length > 0,
  choose: (multiple, receive) => pickFiles('application/pdf,.pdf', multiple, receive),
  open: openFiles, reveal: btn => rbGo({ btn, tab: btn.closest('.rb-panel').dataset.panel })
});
void initSiteIntegration({
  openFiles, hasDocument: () => S.docs.size > 0, store: D, restoreDraft, restoreDefault: tryRestoreDraft, saveDraft: flushDraft, notify: toast,
  exportPdf: async () => {
    if (!needDoc()) throw new Error('先新建或打开一个 PDF。');
    const baked = await bakePdf({ preserveEditable: true });
    const bytes = $('#opt-gutter')?.checked ? (await gutterBytes(baked)).bytes : baked;
    return { bytes, name: currentName() };
  }
}).catch((error) => fail(error, '文档互通初始化失败'));

/* ================= 打印 ================= */
async function copyPageImage(idx = S.cur) {
  try {
    const spec = S.pages[idx];
    if (!spec) return;
    const doc = await getPdf(spec.docId);
    const page = await doc.getPage(spec.index + 1);
    const cv = document.createElement('canvas');
    await V.renderPage(page, cv, 2, normRot(page.rotate + (spec.extraRot || 0)), 1);
    const blob = await new Promise((r) => cv.toBlob(r, 'image/png'));
    if (!blob) throw new Error('\u6e32\u67d3\u5931\u8d25');
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    toast(`\u5df2\u590d\u5236\u7b2c ${idx + 1} \u9875\u4e3a\u56fe\u7247\uff08${cv.width}\u00d7${cv.height}\uff09\uff0c\u53ef\u76f4\u63a5\u7c98\u8d34`, 'ok');
  } catch (e) {
    toast(`\u590d\u5236\u5931\u8d25\uff1a${e.message}`);
  }
}

async function printDoc() {
  if (!needDoc()) return;
  let only = null;   // null = 全部页
  if (S.pages.length > 1) {
    const v = await dialog({ title: '打印范围', sub: `共 ${S.pages.length} 页。留空打印全部；也可写 1-3,5`, value: '' });
    if (v === null) return;
    if (v.trim()) {
      const idx = parseRange(v, S.pages.length);
      if (!idx.length) { toast('页码范围没解析出有效页', 'err'); return; }
      only = new Set(idx);
    }
  }
  const win = window.open('', '_blank');
  if (!win) { toast('浏览器拦住了弹出窗口，允许后重试', 'err'); return; }
  win.document.write('<p style="font:14px/1.6 sans-serif;color:#555;padding:20px">正在排版…</p>');
  try {
    const baked = await bakePdf();
    const bytes = $('#opt-gutter')?.checked ? (await gutterBytes(baked)).bytes : baked;
    const pdf = await V.openDocument(bytes);
    const imgs = [];
    for (let i = 0; i < pdf.numPages; i++) {
      if (only && !only.has(i)) continue;
      const page = await pdf.getPage(i + 1);
      const vp = page.getViewport({ scale: 2 });
      const cv = document.createElement('canvas');
      cv.width = Math.ceil(vp.width);
      cv.height = Math.ceil(vp.height);
      await page.render({ canvasContext: cv.getContext('2d'), viewport: vp }).promise;
      imgs.push({ url: cv.toDataURL('image/jpeg', 0.92), w: vp.width / 2, h: vp.height / 2 });
    }
    const f = imgs[0];
    const css = [
      `@page{size:${f.w.toFixed(2)}pt ${f.h.toFixed(2)}pt;margin:0}`
      + 'html,body{margin:0;padding:0;background:#fff}'
      + 'img{display:block;width:100%;page-break-after:always;break-after:page}'
      + 'img:last-child{page-break-after:auto;break-after:auto}'
      + '@media screen{body{background:#f2f4f7;padding:20px}img{width:auto;max-width:820px;margin:0 auto 16px;box-shadow:0 2px 10px rgba(0,0,0,.18)}}'
    ].join('');
    win.document.open();
    win.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>${escHtml(currentName())}</title><style>${css}</style></head><body>${imgs.map((i) => `<img src="${i.url}">`).join('')}</body></html>`);
    win.document.close();
    win.focus();
    setTimeout(() => { try { win.print(); } catch (e) { /* 用户可手动 Ctrl+P */ } }, 700);
    toast(`已把 ${imgs.length} 页送到打印窗口`, 'ok');
  } catch (e) {
    try { win.close(); } catch (e2) { /* ignore */ }
    fail(e, '打印准备失败');
  }
}
$('#btn-print').addEventListener('click', () => printDoc());

/* ================= 反转页序 ================= */
/* 扫描件纠偏：逐页检测倾斜角，摆正后重采样成图片页；没歪的页原样保留矢量 */
/* 从四边往里数连续「暗」的行/列，得出该裁掉多少像素的黑边（最多裁 20%，避免把整页裁没） */
/* 用文字层的字形基线算倾角（度）：有文字的页不用猜，直接读它的变换矩阵 */
function textSkew(tc) {
  const angs = [];
  for (const it of tc.items) {
    if (!it.str || !it.str.trim()) continue;
    const t = it.transform || [1, 0, 0, 1, 0, 0];
    if (Math.abs(t[0]) < 1e-6 && Math.abs(t[1]) < 1e-6) continue;
    angs.push((Math.atan2(t[1], t[0]) * 180) / Math.PI);
  }
  if (!angs.length) return 0;
  angs.sort((a, b) => a - b);
  const med = angs[(angs.length / 2) | 0];
  return Math.abs(med) < 0.3 ? 0 : Math.round(med * 10) / 10;
}

/* 扫描页纠偏：量左侧纸张/盖板边缘的倾角（扫描件的边一定是直的，比文字投影靠谱）
   量不到（没边、边太短、拟合不直）就返回 0，宁可不转也不乱转 */
function edgeSkew(cv, maxDeg = 8) {
  const w = cv.width, h = cv.height;
  if (!w || !h) return 0;
  const d = cv.getContext('2d').getImageData(0, 0, w, h).data;
  const band = Math.max(6, Math.round(w * 0.14));
  const rows = [];
  for (let y = 0; y < h; y += 2) {
    let xl = -1;
    for (let x = 0; x < band; x++) {
      const i = (y * w + x) * 4;
      if ((d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000 < 120) { xl = x; break; }
    }
    if (xl >= 0) rows.push([y, xl]);
  }
  if (rows.length < h * 0.15) return 0;
  const n = rows.length;
  let sy = 0, sx = 0, syy = 0, syx = 0;
  for (const [y, x] of rows) { sy += y; sx += x; syy += y * y; syx += y * x; }
  const den = n * syy - sy * sy;
  if (!den) return 0;
  const a = (n * syx - sy * sx) / den;          // dx/dy
  if (!isFinite(a) || Math.abs(a) > Math.tan((maxDeg * Math.PI) / 180)) return 0;
  // 残差：边缘要是一条直线，散得太开就是噪点
  let ss = 0;
  for (const [y, x] of rows) { const e = x - (a * y + (sx - a * sy) / n); ss += e * e; }
  if (Math.sqrt(ss / n) > Math.max(3, band * 0.25)) return 0;
  const deg = (Math.atan(a) * 180) / Math.PI;
  return Math.abs(deg) < 0.3 ? 0 : Math.round(deg * 10) / 10;
}

function darkBorders(cv, thr = 70) {
  const w = cv.width, h = cv.height;
  const d = cv.getContext('2d').getImageData(0, 0, w, h).data;
  const lum = (i) => (d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000;
  const rowAvg = new Float32Array(h), colAvg = new Float32Array(w);
  for (let y = 0; y < h; y++) {
    let s = 0;
    for (let x = 0; x < w; x++) s += lum((y * w + x) * 4);
    rowAvg[y] = s / w;
  }
  for (let x = 0; x < w; x++) {
    let s = 0;
    for (let y = 0; y < h; y++) s += lum((y * w + x) * 4);
    colAvg[x] = s / h;
  }
  const capY = Math.floor(h * 0.2), capX = Math.floor(w * 0.2);
  let top = 0; while (top < capY && rowAvg[top] < thr) top++;
  let bottom = 0; while (bottom < capY && rowAvg[h - 1 - bottom] < thr) bottom++;
  let left = 0; while (left < capX && colAvg[left] < thr) left++;
  let right = 0; while (right < capX && colAvg[w - 1 - right] < thr) right++;
  return { left, right, top, bottom };
}

/* 内容包围盒：找出页面上「不是纸白」的最小矩形（四周留 pad 像素），用来裁掉扫描页白边 */
function contentBounds(cv, thr = 246, pad = 6) {
  const w = cv.width, h = cv.height;
  const d = cv.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data;
  let top = -1, bottom = -1, left = w, right = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w * 4;
    let hit = false;
    for (let x = 0; x < w; x++) {
      const i = row + x * 4;
      if (d[i + 3] > 24 && (d[i] < thr || d[i + 1] < thr || d[i + 2] < thr)) {
        if (x < left) left = x;
        if (x > right) right = x;
        hit = true;
      }
    }
    if (hit) {
      if (top < 0) top = y;
      bottom = y;
    }
  }
  if (top < 0 || right < 0) return null;
  const x0 = Math.max(0, left - pad), y0 = Math.max(0, top - pad);
  const x1 = Math.min(w - 1, right + pad), y1 = Math.min(h - 1, bottom + pad);
  const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
  // 几乎整页都算内容（说明本来就是满页）就不要裁了，避免把纸边噪点当成内容
  if (bw > w * 0.98 && bh > h * 0.98) return null;
  return { x: x0, y: y0, w: bw, h: bh };
}

function cropCanvas(src, x, y, w, h) {
  const out = document.createElement('canvas');
  out.width = Math.max(1, w);
  out.height = Math.max(1, h);
  out.getContext('2d').drawImage(src, x, y, w, h, 0, 0, w, h);
  return out;
}

/* 去椒盐噪点：取十字五点中位数，只有和它差得远的孤立点才替换（不糊笔画边缘） */
function denoiseCanvas(cv, diff = 46) {
  const ctx = cv.getContext('2d');
  const im = ctx.getImageData(0, 0, cv.width, cv.height);
  const d = im.data, w = cv.width, h = cv.height;
  const src = new Uint8ClampedArray(d);
  const five = new Array(5);
  const at = (x, y, c) => src[((y * w + x) * 4) + c];
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = (y * w + x) * 4;
      for (let c = 0; c < 3; c++) {
        five[0] = at(x, y, c);
        five[1] = at(x - 1, y, c);
        five[2] = at(x + 1, y, c);
        five[3] = at(x, y - 1, c);
        five[4] = at(x, y + 1, c);
        five.sort((p, q) => p - q);
        const med = five[2];
        if (Math.abs(five[0] - med) > diff) d[i + c] = med;
      }
    }
  }
  ctx.putImageData(im, 0, 0);
}

/* 灰底扫描件拉白：按亮度直方图取 1% 分位作黑场、95% 分位作白场，逐通道按比例拉伸（彩色印章保留色相）。
   strength 把这条曲线往「原样」方向按比例收缩：0.6 轻度、1 标准、1.6 强力 */
function levelsCanvas(cv, strength = 1) {
  const ctx = cv.getContext('2d');
  const im = ctx.getImageData(0, 0, cv.width, cv.height);
  const d = im.data;
  const n = cv.width * cv.height;
  const hist = new Uint32Array(256);
  for (let i = 0; i < d.length; i += 4) hist[((d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000) | 0]++;
  let acc = 0, lo = 0, hi = 255;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc > n * 0.01) { lo = v; break; } }
  acc = 0;
  for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc > n * 0.05) { hi = v; break; } }
  const span = Math.max(8, hi - lo);
  // 强度越高，越亮的灰直接推成纯白：轻度 255（只把背景拉白）、标准 239、强力 215（顺手吃掉浅灰脏渍）
  const thr = Math.max(180, 255 - (strength - 0.6) * 40);
  const lut = new Uint8Array(256);
  for (let v = 0; v < 256; v++) {
    const raw = ((v - lo) * 255) / span;
    lut[v] = Math.max(0, Math.min(255, Math.round(v + (raw - v) * strength)));
  }
  for (let i = 0; i < d.length; i += 4) {
    const v = ((d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000) | 0;
    if (lut[v] >= thr) { d[i] = 255; d[i + 1] = 255; d[i + 2] = 255; continue; }
    const k = Math.min(1.5, Math.max(0.8, lut[v] / Math.max(1, v)));   // 限幅：别把印章、签名这类深色压死
    d[i] = Math.min(255, d[i] * k);
    d[i + 1] = Math.min(255, d[i + 1] * k);
    d[i + 2] = Math.min(255, d[i + 2] * k);
  }
  ctx.putImageData(im, 0, 0);
  return { lo, hi };
}

/* 扫描页去底色：整页渲染的图里既有纸面灰底、也有页面留白（纯白），
   所以不能按分位数取白场。这里取「除纯白以外出现最多的亮度」当纸面底色，
   把它当白场、1% 分位当黑场做一次线性拉伸：灰底推成白，墨色基本不动。 */
function bwCanvas(cv, thr = 170) {
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  const img = ctx.getImageData(0, 0, cv.width, cv.height);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const g = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    const v = g >= thr ? 255 : 0;
    d[i] = d[i + 1] = d[i + 2] = v;
  }
  ctx.putImageData(img, 0, 0);
}

function grayCanvas(cv) {
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  const img = ctx.getImageData(0, 0, cv.width, cv.height);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const g = (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) | 0;
    d[i] = g;
    d[i + 1] = g;
    d[i + 2] = g;
  }
  ctx.putImageData(img, 0, 0);
}

function whitePointCanvas(cv, strength = 'std') {
  const ctx = cv.getContext('2d');
  const im = ctx.getImageData(0, 0, cv.width, cv.height);
  const d = im.data;
  const n = cv.width * cv.height;
  const hist = new Uint32Array(256);
  for (let i = 0; i < d.length; i += 4) hist[((d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000) | 0]++;
  let bg = 0;
  let best = 0;
  for (let v = 30; v <= 250; v++) if (hist[v] > best) { best = hist[v]; bg = v; }
  if (bg >= 240 || best < n * 0.05) return null; // 本来就是白底，别动
  // 强度：轻 → 黑场抬高（对比弱、不发灰）；强 → 黑场压低并缩短跨度（纸更白、字更黑）
  const lowPct = strength === 'light' ? 0.05 : strength === 'strong' ? 0.002 : 0.01;
  const gain = strength === 'strong' ? 0.85 : strength === 'light' ? 1.15 : 1;
  let acc = 0;
  let lo = 0;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc > n * lowPct) { lo = v; break; } }
  const span = Math.max(8, (bg - lo) * gain);
  const lut = new Uint8Array(256);
  for (let v = 0; v < 256; v++) {
    lut[v] = v >= bg ? 255 : Math.max(0, Math.min(255, Math.round(((v - lo) * 255) / span)));
  }
  for (let i = 0; i < d.length; i += 4) {
    d[i] = lut[d[i]];
    d[i + 1] = lut[d[i + 1]];
    d[i + 2] = lut[d[i + 2]];
  }
  ctx.putImageData(im, 0, 0);
  return { lo, bg };
}

/* 扫描件一遍过：按需纠偏 + 去底色。有文字层的页原样拷过去，保持矢量可搜索。
   纠偏没歪的页也拷原页；只有去底色才必然重采样 */
/* 扫描页方向：比较行/列投影的起伏量。正文行水平时行投影起伏大，横躺时列投影起伏大 */
function pageOrientation(cv) {
  const k = Math.min(1, 420 / Math.max(cv.width, cv.height));
  const w = Math.max(40, Math.round(cv.width * k));
  const h = Math.max(40, Math.round(cv.height * k));
  const t = document.createElement('canvas');
  t.width = w;
  t.height = h;
  const tc = t.getContext('2d');
  tc.drawImage(cv, 0, 0, w, h);
  const d = tc.getImageData(0, 0, w, h).data;
  const rows = new Float32Array(h);
  const cols = new Float32Array(w);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      if (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114 < 140) { rows[y]++; cols[x]++; }
    }
  }
  const jump = (arr) => { let v = 0; for (let i = 1; i < arr.length; i++) v += Math.abs(arr[i] - arr[i - 1]); return v; };
  const jr = jump(rows);
  const jc = jump(cols);
  if (Math.min(jr, jc) < 1) return 0;
  return jc > jr * 1.15 ? 90 : 0;
}

/* 整页转 90/180/270（白底），90/270 时宽高互换 */
/* 任意角度旋转（纠偏用）：画布放大到能装下转后的内容，四周补白 */
function rotateBy(src, deg) {
  const rad = (deg * Math.PI) / 180;
  const cos = Math.abs(Math.cos(rad)), sin = Math.abs(Math.sin(rad));
  const w = Math.ceil(src.width * cos + src.height * sin);
  const h = Math.ceil(src.width * sin + src.height * cos);
  const out = document.createElement('canvas');
  out.width = w;
  out.height = h;
  const c = out.getContext('2d');
  c.fillStyle = '#fff';
  c.fillRect(0, 0, w, h);
  c.translate(w / 2, h / 2);
  c.rotate(rad);
  c.drawImage(src, -src.width / 2, -src.height / 2);
  return out;
}

function turnCanvas(src, deg) {
  const d = ((deg % 360) + 360) % 360;
  const swap = d === 90 || d === 270;
  const w = src.width;
  const h = src.height;
  const out = document.createElement('canvas');
  out.width = swap ? h : w;
  out.height = swap ? w : h;
  const c = out.getContext('2d');
  c.fillStyle = '#fff';
  c.fillRect(0, 0, out.width, out.height);
  c.translate(out.width / 2, out.height / 2);
  c.rotate((d * Math.PI) / 180);
  c.drawImage(src, -w / 2, -h / 2);
  return out;
}

async function scanPass({ deskew = false, clean = false, strength = 1, trim = false, denoise = 0, dpi = 200, rotate = 'auto', only = null, suffix = '' } = {}) {
  const baked = await bakePdf();
  const src = await V.openDocument(baked);
  const lib = await T.loadDoc(baked, '');   // 拷页要用 pdf-lib 自己的文档对象
  const out = await PDFDocument.create();
  const cv = document.createElement('canvas');
  const fin = document.createElement('canvas');
  const st = { skewed: 0, cleaned: 0, trimmed: 0, denoised: 0, turned: 0, skipped: 0, angles: [], turnDegs: [], total: src.numPages, onlyN: only ? only.size : 0 };
  for (let i = 0; i < src.numPages; i++) {
    const page = await src.getPage(i + 1);
    const v0 = page.getViewport({ scale: 1 });
    // 矢量页裁黑边：不重采样，直接给拷过来的页设 CropBox（文字仍可选中、可搜索）
    const copy = async (box) => {
      const [p] = await out.copyPages(lib, [i]);
      if (box) { p.setCropBox(box.x, box.y, box.w, box.h); st.trimmed++; }
      out.addPage(p);
    };
    if (only && !only.has(i)) { await copy(null); continue; }
    const tc = await page.getTextContent();
    const hasText = tc.items.length > 0;
    // 有文字层的页只在纠偏时处理（纠偏本来就会重采样成图片）；纯去底色不碰它，保住矢量文字
    const manualRot = rotate === 'auto' ? 0 : +rotate || 0;
    if (hasText && !deskew && !trim && !manualRot) { await copy(null); if (clean || denoise) st.skipped++; continue; }
    // 按目标 dpi 渲染：150/200/300dpi（上限 4 倍，防止超大页把内存吃穿）
    await V.renderPage(page, cv, Math.min(4.2, dpi / 72), 0, 1);
    let use = cv, rotated = false;
    // 自动只对没有文字层的扫描页判断方向：投影法分不出 90 和 270，转反了把下拉改成逆时针重跑
    const rotSel = rotate === 'auto' ? (hasText ? 0 : pageOrientation(cv)) : manualRot;
    if (rotSel) {
      use = turnCanvas(use, rotSel);
      rotated = true;
      st.turned++;
      st.turnDegs.push(rotSel);
    }
    // 页面尺寸按渲染比例还原：转过 90° 时宽高自然互换
    const pw0 = (v0.width * use.width) / cv.width;
    const ph0 = (v0.height * use.height) / cv.height;
    if (deskew) {
      // 手动角度优先；有文字层按字形基线算；扫描页按纸张边缘量
      const forced = +(document.querySelector('#deskew-angle')?.value || 0);
      const a = forced || (hasText ? textSkew(tc) : edgeSkew(use));
      st.angles.push(a);
      if (Math.abs(a) >= 0.3) {
        const w = use.width, h = use.height;
        const rad = (a * Math.PI) / 180;
        const cos = Math.abs(Math.cos(rad)), sin = Math.abs(Math.sin(rad));
        const nw = Math.ceil(w * cos + h * sin), nh = Math.ceil(w * sin + h * cos);
        const tmp = document.createElement('canvas');
        tmp.width = nw; tmp.height = nh;
        const tctx = tmp.getContext('2d');
        tctx.fillStyle = '#fff'; tctx.fillRect(0, 0, nw, nh);
        tctx.translate(nw / 2, nh / 2);
        tctx.rotate(rad);
        tctx.drawImage(use, -w / 2, -h / 2);
        fin.width = w; fin.height = h;
        fin.getContext('2d').drawImage(tmp, (nw - w) / 2, (nh - h) / 2, w, h, 0, 0, w, h);
        use = fin;
        rotated = true;
        st.skewed++;
      }
    }
    // 裁黑边先在渲染图上量，再把像素量按比例换回 PDF 坐标（矢量页用 CropBox，图片页直接裁像素）
    let box = null;
    if (trim) {
      const b = darkBorders(use);
      // 留白：毫米换算成渲染像素，从量到的黑边里扣回来（0 = 裁到内容边缘）
      const mm = Math.max(0, Math.min(20, +(document.querySelector('#trim-margin')?.value || 0)));
      const mpx = (mm * T.MM * use.width) / pw0;
      const left = Math.max(0, b.left - mpx), right = Math.max(0, b.right - mpx);
      const top = Math.max(0, b.top - mpx), bottom = Math.max(0, b.bottom - mpx);
      const cw = use.width - left - right, ch = use.height - top - bottom;
      if (b.left + b.right + b.top + b.bottom >= 4 && cw > 32 && ch > 32) {
        box = {
          x: (pw0 * left) / use.width,
          y: (ph0 * bottom) / use.height,
          w: (pw0 * cw) / use.width,
          h: (ph0 * ch) / use.height,
          left, top, cw, ch,
        };
      }
    }
    // 只有需要动图的操作才重采样：旋转过、或（无文字层且要净化/去噪/裁边）
    const willProcess = rotated || (!hasText && (clean || denoise || trim));
    if (!willProcess) {
      await copy(box);
      if (clean && hasText) st.skipped++;
      continue;
    }
    let pw = pw0, ph = ph0;
    if (denoise) { denoiseCanvas(use, denoise); st.denoised++; }
    if (box) {
      use = cropCanvas(use, box.left, box.top, box.cw, box.ch);
      pw = box.w;
      ph = box.h;
      st.trimmed++;
    }
    if (clean) { levelsCanvas(use, strength); st.cleaned++; }
    const png = (document.querySelector('#scan-format')?.value || 'jpeg') === 'png';
    const blob = await new Promise((r) => (png ? use.toBlob(r, 'image/png') : use.toBlob(r, 'image/jpeg', 0.9)));
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const img = png ? await out.embedPng(bytes) : await out.embedJpg(bytes);
    const pg = out.addPage([pw, ph]);
    pg.drawImage(img, { x: 0, y: 0, width: pw, height: ph });
    showBar(i + 1, src.numPages);
    await new Promise((r) => setTimeout(r, 0));
  }
  st.changed = st.skewed + st.cleaned + st.trimmed + st.turned;
  hideBar();
  if (st.changed) await setDocument(await out.save(), baseName(currentName(), suffix));
  return st;
}

const cleanStrength = () => +(document.querySelector('#clean-strength')?.value || 1);
const scanTail = (st) => {
  const bits = [];
  if (st.turned) bits.push(`转正 ${st.turned} 页`);
  if (st.trimmed) bits.push(`裁边 ${st.trimmed} 页`);
  if (st.denoised) bits.push(`去噪 ${st.denoised} 页`);
  return bits.length ? `，${bits.join('、')}` : '';
};

/* 缩略图多选时只处理选中的页；没选就整篇处理 */
const thumbOnly = () => (S.thumbSel && S.thumbSel.size ? new Set(S.thumbSel) : null);

const scanScope = (st) => (st.onlyN ? `（只处理选中 ${st.onlyN} 页）` : '');

const scanOpts = () => ({
  strength: cleanStrength(),
  trim: !!document.querySelector('#opt-trim')?.checked,
  denoise: +(document.querySelector('#denoise-level')?.value || 0),
  dpi: +(document.querySelector('#scan-dpi')?.value || 200),
  rotate: document.querySelector('#scan-rotate')?.value || 'auto',
  only: thumbOnly(),
});

$('#btn-deskew').addEventListener('click', async () => {
  if (!needDoc()) return;
  if (!(await confirmDialog('扫描件纠偏', '逐页检测倾斜角并摆正。歪了的页按所选 dpi 重采样成图片；没歪的页保持矢量不动。'))) return;
  try {
    const st = await scanPass({ deskew: true, ...scanOpts(), suffix: '-纠偏.pdf' });
    if (!st.skewed && !st.trimmed && !st.denoised) return toast('每页都挺正，没动文件', 'ok');
    toast(`已摆正 ${st.skewed} 页（检测角度：${st.angles.map((d) => d.toFixed(1)).join(' / ')}°）${scanTail(st)}${scanScope(st)}`, 'ok');
  } catch (e) { fail(e, '纠偏失败'); }
});

$('#btn-clean').addEventListener('click', async () => {
  if (!needDoc()) return;
  if (!(await confirmDialog('扫描件去底色', '把灰底、脏底拉成干净白底，按所选 dpi 重采样。只处理没有文字层的扫描页；有文字层的页保持矢量不动（勾了裁黑边就只裁切、不重采样）。'))) return;
  try {
    const st = await scanPass({ clean: true, ...scanOpts(), suffix: '-去底色.pdf' });
    if (!st.changed) return toast(`没有可处理的页（${st.skipped} 页有文字层，已跳过）`, 'ok');
    const parts = [];
    if (st.turned) parts.push(`转正 ${st.turned} 页`);
    if (st.cleaned) parts.push(`净化 ${st.cleaned} 页`);
    if (st.trimmed) parts.push(`裁边 ${st.trimmed} 页`);
    if (st.denoised) parts.push(`去噪 ${st.denoised} 页`);
    if (st.skipped) parts.push(`跳过 ${st.skipped} 页有文字的`);
    toast(`去底色完成：${parts.join('、')}${scanScope(st)}`, 'ok');
  } catch (e) { fail(e, '去底色失败'); }
});

$('#btn-scan').addEventListener('click', async () => {
  if (!needDoc()) return;
  if (!(await confirmDialog('扫描模式', '一次做完：纠偏 + 去底色。只处理没有文字层的扫描页；有文字层的页保持矢量不动。'))) return;
  try {
    const st = await scanPass({ deskew: true, clean: true, ...scanOpts(), suffix: '-扫描处理.pdf' });
    if (!st.changed) return toast(`没有可处理的扫描页（${st.skipped} 页有文字层，已跳过）`, 'ok');
    const parts = [];
    if (st.turned) parts.push(`转正 ${st.turned} 页`);
    if (st.skewed) parts.push(`摆正 ${st.skewed} 页`);
    if (st.trimmed) parts.push(`裁边 ${st.trimmed} 页`);
    if (st.denoised) parts.push(`去噪 ${st.denoised} 页`);
    if (st.cleaned) parts.push(`净化 ${st.cleaned} 页`);
    if (st.skipped) parts.push(`跳过 ${st.skipped} 页有文字的`);
    toast(`扫描模式完成：${parts.join('、')}${scanScope(st)}`, 'ok');
  } catch (e) { fail(e, '扫描模式失败'); }
});

$('#btn-reverse').addEventListener('click', async () => {
  if (!needDoc()) return;
  const n = S.pages.length;
  if (n < 2) { toast('只有一页，不用反转'); return; }
  await changePageOrder(S.pages.slice().reverse(),'已反转 ' + n + ' 页的顺序');
});

/* ================= 在指定位置插入其它 PDF 的页 ================= */
/* 用另一份 PDF 的某一页整页替换掉第 at 页（原页的标注一并丢弃） */
async function pickGutter(at) {
  const def = String(document.querySelector('#gutter-mm')?.value || 8);
  const v = await dialog({ title: '给这一页加装订边', sub: '留多少毫米？加在哪侧用导出面板的「装订边」下拉（选左右交替时按页码自动判断）', value: def });
  if (v === null) return;
  const mm = +v;
  if (!(mm > 0)) return toast('毫米要大于 0', 'err');
  let side = document.querySelector('#gutter-side')?.value || 'left';
  if (side === 'alternate') side = at % 2 === 0 ? 'left' : 'right';
  await gutterPage(at, mm, side);
}

/* 一次给多页加装订边：先烘成一册，再整册扩页，最后把页映射回去 */
async function pickGutterMulti(idxs) {
  const list = [...new Set(idxs)].sort((a, b) => a - b);
  const def = String(document.querySelector('#gutter-mm')?.value || 8);
  const v = await dialog({ title: `给选中的 ${list.length} 页加装订边`, sub: '留多少毫米？左右交替时按页码自动判断', value: def });
  if (v === null) return;
  const mm = +v;
  if (!(mm > 0)) return toast('毫米要大于 0', 'err');
  const sidePref = document.querySelector('#gutter-side')?.value || 'left';
  saveCurrent();
  try {
    const baseRots = [];
    for (const at of list) {
      const spec = S.pages[at];
      const pdf = S.pdfs.get(spec.docId);
      const pg = pdf ? await pdf.getPage(spec.index + 1) : null;
      baseRots.push(pg ? pg.rotate || 0 : 0);
    }
    const one = await bakePdf({ subset: list.map((i) => S.pages[i]) });
    const g = await T.addGutter(one, { side: sidePref === 'alternate' ? 'alternate' : sidePref, mm, only: null });
    if (!g.pages) return toast('装订边没生效', 'err');
    const id = `d${++docSeq}`;
    S.docs.set(id, { bytes: g.bytes, name: `${baseName(currentName(), '')}-装订边.pdf` });
    S.pdfs.set(id, await V.openDocument(g.bytes.slice(0)));
    list.forEach((at, k) => {
      const spec = S.pages[at];
      /* addGutter 走 embedPage，原页的 /Rotate 会丢，这里用 extraRot 补回去 */
      S.pages[at] = { id: spec.id, docId: id, index: k, extraRot: normRot(baseRots[k] + (spec.extraRot || 0)), model: [] };
    });
    await renderThumbs();
    await showPage(list[0], { noSave: true });
    markDirty();
    toast(`${list.length} 页已加 ${mm}mm 装订边`, 'ok');
  } catch (e) { fail(e, '加装订边失败'); }
}

async function gutterPage(at, mm, side) {
  const spec = S.pages[at];
  if (!spec) return;
  saveCurrent();
  try {
    const pdf0 = S.pdfs.get(spec.docId);
    const pg0 = pdf0 ? await pdf0.getPage(spec.index + 1) : null;
    const baseRot = pg0 ? pg0.rotate || 0 : 0;
    const one = await bakePdf({ subset: [spec] });
    const g = await T.addGutter(one, { side, mm, only: [0] });
    if (!g.pages) return toast('装订边没生效', 'err');
    const id = `d${++docSeq}`;
    S.docs.set(id, { bytes: g.bytes, name: `${baseName(currentName(), '')}-P${at + 1}-装订边.pdf` });
    S.pdfs.set(id, await V.openDocument(g.bytes));
    S.pages[at] = { id: spec.id, docId: id, index: 0, extraRot: normRot(baseRot + (spec.extraRot || 0)), model: [] };
    await renderThumbs();
    await showPage(at, { noSave: true });
    markDirty();
    toast(`第 ${at + 1} 页已加 ${mm}mm 装订边（${GUTTER_NAMES[side] || side}）`, 'ok');
  } catch (e) { fail(e, '加装订边失败'); }
}

async function replacePageWith(file, at) {
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const src = await V.openDocument(bytes.slice(0));
    const n = src.numPages;
    const v = await dialog({ title: '用哪一页替换', sub: `${file.name} 共 ${n} 页，要替换的是第 ${at + 1} 页`, value: '1' });
    if (v === null) return;
    const idx = parseRange(v, n);
    if (!idx.length) return toast('没解析出有效页', 'err');
    const one2 = await T.extractPagePdf(bytes, [idx[0]]);
    const id = `d${++docSeq}`;
    S.docs.set(id, { bytes: one2, name: `${baseName(file.name, '')}-P${idx[0] + 1}.pdf` });
    S.pdfs.set(id, await V.openDocument(one2));
    S.pages[at] = { id: `p${++pageSeq}`, docId: id, index: 0, extraRot: 0, model: [] };
    await renderThumbs();
    await showPage(at, { noSave: true });
    markDirty();
    toast(`第 ${at + 1} 页已换成 ${file.name} 的第 ${idx[0] + 1} 页`, 'ok');
  } catch (e) { fail(e, '替换失败'); }
}

/* 把某一页按 2 倍分辨率渲染成 PNG 下载（含标注之外的原始内容） */
/* 把多页一起导成 PNG，打包成 zip（缩略图右键，多选时用） */
/* 把选中的页整体挪到最前 / 最后：页序、书签页码、当前页与选中状态一起跟着走 */
function moveSelectedPages(idxs, where) {
  const selected = pageIds(idxs);
  if (selected.size === S.pages.length) return toast('已选全部页，不需要移动。');
  const next = movePages(S.pages,selected,where === 'first' ? 0 : S.pages.length);
  return changePageOrder(next,'已移动 ' + selected.size + ' 页');
}

function reverseSelectedPages(idxs) {
  const selected = pageIds(idxs);
  if (selected.size < 2) return toast('至少选两页才能反转顺序','err');
  return changePageOrder(reversePages(S.pages,selected),'已反转 ' + selected.size + ' 页的顺序');
}

async function clearAnnotsForPages(idxs) {
  const list = [...new Set(idxs)].filter((i) => i >= 0 && i < S.pages.length).sort((a, b) => a - b);
  if (!list.length) return;
  saveCurrent();
  const total = list.reduce((n, i) => n + ((S.pages[i].model || []).length), 0);
  if (!total) return toast('选中的页没有批注', 'warn');
  const ok = await confirmDialog('清空选中页的批注', `将删除选中 ${list.length} 页上的 ${total} 条批注（含已解决）。`);
  if (!ok) return;
  list.forEach((i) => { S.pages[i].model = []; });
  if (list.includes(S.cur)) anno.load([]);
  markDirty();
  renderAnnots();
  refreshBadges();
  showPage(S.cur, { noSave: true });
  toast(`已清空 ${list.length} 页上的 ${total} 条批注`, 'ok');
}

async function openSelectionAsNewDoc(idxs) {
  const list = [...new Set(idxs)].filter((i) => i >= 0 && i < S.pages.length).sort((a, b) => a - b);
  if (list.length < 2) return toast('至少选两页', 'err');
  saveCurrent();
  try {
    showBar(0, 1);
    const out = await bakePdf({ subset: list.map((i) => S.pages[i]) });
    hideBar();
    await setDocument(out, baseName(currentName(), `-选${list.length}页.pdf`));
    toast(`已把 ${list.length} 页提取为新文档`, 'ok');
  } catch (e) { hideBar(); fail(e, '提取为新文档失败'); }
}

async function exportPagesSplitZip(idxs) {
  const list = [...new Set(idxs)].sort((a, b) => a - b);
  if (!list.length) return;
  try {
    const JSZip = await loadZip();
    const zip = new JSZip();
    const base = baseName(currentName(), '');
    showBar(0, list.length);
    for (let i = 0; i < list.length; i++) {
      const spec = S.pages[list[i]];
      if (!spec) continue;
      const one = await bakePdf({ subset: [spec] });
      zip.file(`${base}-P${list[i] + 1}.pdf`, one);
      showBar(i + 1, list.length);
    }
    const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 6 } });
    hideBar();
    download(blob, `${base}-P${list[0] + 1}${list.length > 1 ? '-' + (list[list.length - 1] + 1) : ''}-单页PDF.zip`);
    toast(`已把 ${list.length} 页各存为单页 PDF`, 'ok');
  } catch (e) {
    hideBar();
    fail(e, '导出单页 PDF 失败');
  }
}

/* 每一页同时给 PDF 和 PNG，装进一个 zip（审稿、发图、留档一次搞定） */
async function exportPagesMixedZip(idxs, only = 'both') {
  if (!needDoc()) return;
  const list = [...new Set(idxs)].sort((a, b) => a - b);
  if (!list.length) return;
  saveCurrent();
  const JSZip = await loadZip();
  const zip = new JSZip();
  const base = baseName(currentName(), '');
  try {
    showBar(0, list.length);
    for (let i = 0; i < list.length; i++) {
      const spec = S.pages[list[i]];
      if (spec) {
        if (only !== 'img') {
          let one = await bakePdf({ subset: [spec] });
          if ($('#opt-shrink')?.checked) {
            try { const shr = await T.shrinkImages(one, { dpi: +($('#shrink-dpi')?.value || 150), quality: shrinkQ() }); if (shr && shr.bytes) one = shr.bytes; } catch (err) { console.warn('瘦身失败', err); }
          }
          zip.file(`${base}-P${list[i] + 1}.pdf`, one);
        }
        if (only === 'pdf') { showBar(i + 1, list.length); continue; }
        const pdf = await getPdf(spec.docId);
        const page = await pdf.getPage(spec.index + 1);
        const rot = normRot(page.rotate + (spec.extraRot || 0));
        const vp = page.getViewport({ scale: 1, rotation: rot });
        const cv = document.createElement('canvas');
        await V.renderPage(page, cv, Math.min(3, 1600 / vp.width), rot, 2);
        const blob = await new Promise((r) => cv.toBlob(r, 'image/png'));
        if (blob) zip.file(`${base}-P${list[i] + 1}.png`, blob);
      }
      showBar(i + 1, list.length);
    }
    const out = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 6 } });
    hideBar();
    const tail = list.length > 1 ? `-${list[list.length - 1] + 1}` : '';
    const tag = only === 'img' ? '图片' : only === 'pdf' ? 'PDF' : '图片PDF';
    download(out, `${base}-P${list[0] + 1}${tail}-${tag}.zip`);
    toast(only === 'img' ? `已导出 ${list.length} 页的图片` : only === 'pdf' ? `已导出 ${list.length} 页的 PDF` : `已导出 ${list.length} 页的图片 + PDF`, 'ok');
  } catch (e) {
    hideBar();
    fail(e, '导出图片 + PDF 混合包失败');
  }
}
async function exportPagesImgZip(idxs, fmt = 'png', maxW = 1600) {
  const list = [...new Set(idxs)].sort((a, b) => a - b);
  if (!list.length) return;
  try {
    const JSZip = await loadZip();
    const zip = new JSZip();
    const base = baseName(currentName(), '');
    showBar(0, list.length);
    let done = 0;
    for (const idx of list) {
      const spec = S.pages[idx];
      if (!spec || !S.docs.get(spec.docId)) continue;
      const pdf = await getPdf(spec.docId);
      const page = await pdf.getPage(spec.index + 1);
      const rot = normRot(page.rotate + (spec.extraRot || 0));
      const vp = page.getViewport({ scale: 1, rotation: rot });
      const cv = document.createElement('canvas');
      const cap = maxW > 2000 ? 4.5 : 3;
      await V.renderPage(page, cv, Math.min(cap, maxW / vp.width), rot, 1);
      const type = fmt === 'jpeg' ? 'image/jpeg' : 'image/png';
      const blob = await new Promise((res) => cv.toBlob((b) => res(b), type, fmt === 'jpeg' ? 0.86 : undefined));
      if (blob) zip.file(`${base}-P${idx + 1}.${fmt === 'jpeg' ? 'jpg' : 'png'}`, blob);
      done++;
      showBar(done, list.length);
    }
    hideBar();
    if (!done) { toast('没有可导出的页', 'err'); return; }
    const out = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 6 } });
    const tail = list.length > 1 ? `-${list[list.length - 1] + 1}` : '';
    const tag = fmt === 'jpeg' ? 'JPG' : 'PNG';
    download(out, `${base}-P${list[0] + 1}${tail}-${tag}.zip`);
    toast(`已导出 ${done} 页 ${tag}（${Math.round(out.size / 1024)} KB）`, 'ok');
  } catch (e) { hideBar(); fail(e, '导出 PNG 失败'); }
}

async function savePagePng(idx) {
  const spec = S.pages[idx];
  const d = spec && S.docs.get(spec.docId);
  if (!d) return;
  try {
    const pdf = await getPdf(spec.docId);
    const page = await pdf.getPage(spec.index + 1);
    const rot = normRot(page.rotate + (spec.extraRot || 0));
    const vp = page.getViewport({ scale: 1, rotation: rot });
    const cv = document.createElement('canvas');
    await V.renderPage(page, cv, Math.min(3, 1600 / vp.width), rot, 2);
    cv.toBlob((blob) => {
      if (!blob) { toast('导出图片失败', 'err'); return; }
      download(blob, `${baseName(currentName(), '')}-P${idx + 1}.png`);
      toast(`已保存第 ${idx + 1} 页为 PNG（${cv.width}×${cv.height}）`, 'ok');
    }, 'image/png');
  } catch (e) { fail(e, '保存图片失败'); }
}

function pickPdfFile() {
  return new Promise((resolve) => {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = 'application/pdf,.pdf';
    inp.id = 'send-input';
    inp.style.display = 'none';
    inp.addEventListener('change', () => {
      const f = inp.files && inp.files[0] ? inp.files[0] : null;
      inp.remove();
      resolve(f);
    });
    document.body.appendChild(inp);
    inp.click();
  });
}

async function sendPagesToPdf(idxs) {
  const list = [...new Set(idxs)].sort((a, b) => a - b);
  if (!list.length) return;
  saveCurrent();
  const file = await pickPdfFile();
  if (!file) return;
  try {
    showBar(0, 1);
    const one = await bakePdf({ subset: list.map((i) => S.pages[i]) });
    showBar(1, 1);
    const tgt = await T.loadDoc(new Uint8Array(await file.arrayBuffer()));
    const src = await T.loadDoc(one);
    const before = tgt.getPageCount();
    const pgs = await tgt.copyPages(src, src.getPageIndices());
    for (const pg of pgs) tgt.addPage(pg);
    const out = new Uint8Array(await tgt.save());
    download(out, `${baseName(file.name, '')}-+${list.length}页.pdf`);
    hideBar();
    toast(`已把 ${list.length} 页追加到「${file.name}」末尾（${before} → ${tgt.getPageCount()} 页）`, 'ok');
  } catch (e) { hideBar(); fail(e, '追加失败'); }
}


async function sendPageToPdf(idx) {
  const spec = S.pages[idx];
  const d = spec && S.docs.get(spec.docId);
  if (!d) return;
  const file = await pickPdfFile();
  if (!file) return;
  try {
    const targetBytes = new Uint8Array(await file.arrayBuffer());
    const one = await T.extractPagePdf(d.bytes, [spec.index]);
    const tgt = await T.loadDoc(targetBytes);
    const src = await T.loadDoc(one);
    const [pg] = await tgt.copyPages(src, [0]);
    tgt.addPage(pg);
    const out = new Uint8Array(await tgt.save());
    download(out, `${baseName(file.name, '')}-+P${spec.index + 1}.pdf`);
    toast(`已把第 ${spec.index + 1} 页追加到「${file.name}」末尾`, 'ok');
  } catch (e) { fail(e, '追加失败'); }
}

async function insertPdfPages(file, at) {
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const pdf = await V.openDocument(bytes);
    const n = pdf.numPages;
    await V.disposeDocument(pdf);
    const r = await dialog({ title: '插入哪些页', sub: `${file.name} 共 ${n} 页，插到第 ${at + 1} 页前`, value: `1-${n}` });
    if (r === null) return;
    const idx = parseRange(r, n);
    if (!idx.length) { toast('页范围无效', 'err'); return; }
    const out = await T.extractPagePdf(bytes, idx);
    saveCurrent();
    const insertAt = await addDocPages(out, `${baseName(file.name, '')}-节选.pdf`, at);
    await renderThumbs();
    await showPage(insertAt, { noSave: true });
    markDirty();
    toast(`已插入 ${idx.length} 页到第 ${at + 1} 页前`, 'ok');
  } catch (e) { fail(e, '插入失败'); }
}


/* ================= 对开阅读（两页并排，只读预览） ================= */
let spAt = 0;
let spOpen = false;

async function renderSpread() {
  const body = $('#sp-body');
  if (!body || !S.pages.length) return;
  spAt = Math.max(0, Math.min(spAt, S.pages.length - 1));
  spAt -= spAt % 2;
  body.innerHTML = '';
  const ids = [spAt, spAt + 1].filter((i) => i < S.pages.length);
  const boxW = Math.max(240, body.clientWidth - 28);
  const boxH = Math.max(240, body.clientHeight - 16);
  const slotW = boxW / (ids.length > 1 ? 2 : 1) - 14;
  for (const i of ids) {
    const spec = S.pages[i];
    const doc = await getPdf(spec.docId);
    const pg = await doc.getPage(spec.index + 1);
    const rot = normRot(pg.rotate + spec.extraRot);
    const base = pg.getViewport({ scale: 1, rotation: rot });
    const scale = Math.min(slotW / base.width, boxH / base.height);
    const cell = document.createElement('div');
    cell.className = 'sp-cell';
    cell.title = `第 ${i + 1} 页 · 点击回到编辑器`;
    const cv = document.createElement('canvas');
    cell.appendChild(cv);
    const tag = document.createElement('span');
    tag.className = 'sp-no';
    tag.textContent = String(i + 1);
    cell.appendChild(tag);
    cell.addEventListener('click', async () => {
      closeSpread();
      await showPage(i);
    });
    body.appendChild(cell);
    await V.renderPage(pg, cv, scale, rot);
  }
  $('#sp-info').textContent = `${spAt + 1}${ids.length > 1 ? `–${spAt + 2}` : ''} / ${S.pages.length}`;
}

async function openSpread(at = S.cur) {
  if (!S.pages.length) { toast('先打开一个 PDF', 'err'); return; }
  if (scrollCtl) await exitScroll();
  spAt = at;
  spOpen = true;
  $('#sp-mask').hidden = false;
  await renderSpread();
}

function closeSpread() {
  spOpen = false;
  $('#sp-mask').hidden = true;
}

$('#btn-spread').addEventListener('click', () => openSpread());
$('#sp-prev').addEventListener('click', () => { spAt -= 2; renderSpread(); });
$('#sp-next').addEventListener('click', () => { spAt += 2; renderSpread(); });
$('#sp-close').addEventListener('click', () => closeSpread());
$('#sp-body').addEventListener('wheel', (e) => {
  if (!e.deltaY) return;
  e.preventDefault();
  spAt += e.deltaY > 0 ? 2 : -2;
  renderSpread();
}, { passive: false });
window.addEventListener('resize', () => { if (spOpen) renderSpread(); });

initOptMemory();

$('#btn-convert-reset').addEventListener('click', () => {
  resetConvertOpts?.();
  toast('转换选项已恢复默认', 'ok');
});

/* 扫描件一键增强：扫描 PDF 转 Word 常开的那一套，一次点齐 */
$('#btn-scan-preset').addEventListener('click', () => {
  const on = ['docx-scan-clean', 'docx-scan-gray', 'docx-scan-deskew', 'docx-scan-trim', 'docx-compact'];
  for (const id of on) {
    const el = document.getElementById(id);
    if (el && !el.checked) { el.checked = true; el.dispatchEvent(new Event('change', { bubbles: true })); }
  }
  for (const [id, v] of [['docx-scan-bw', false]]) {
    const el = document.getElementById(id);
    if (el && el.checked !== v) { el.checked = v; el.dispatchEvent(new Event('change', { bubbles: true })); }
  }
  for (const [id, v] of [['docx-clean-str', 'std'], ['docx-scan-q', '2']]) {
    const el = document.getElementById(id);
    if (el && el.value !== v) { el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); }
  }
  toast('已套用扫描增强：去底色 + 灰度 + 纠偏 + 裁白边 + 紧凑表格', 'ok');
});


/* ---------- 对象属性面板：选中标注后集中调颜色/线宽/字号/透明度 ---------- */
const OBJ_ICON = {
  rect: '▭',
  whiteout: '▨',
  ellipse: '◯',
  line: '╱',
  arrow: '↗',
  text: 'T',
  ink: '✎',
  highlight: '▮',
  mark: '＿',
  image: '▣',
  field: '▤',
  link: '↗',
  measure: '↔'
};
const OBJ_KIND = {
  rect: '矩形',
  whiteout: '涂白',
  ellipse: '椭圆',
  line: '直线',
  arrow: '箭头',
  text: '文字',
  image: '图片',
  sign: '签名',
  stamp: '印章',
  field: '表单域',
  link: '链接'
};
const opPanel = $('#obj-panel');
let opObjs = [];
const opObj = () => opObjs[0] || null;
function hexColor(c) {
  if (typeof c !== 'string') return '#1a73e8';
  if (/^#[0-9a-f]{6}$/i.test(c)) return c.toLowerCase();
  const m = c.match(/rgba?\(([^)]+)\)/i);
  if (!m) return '#1a73e8';
  const p = m[1].split(',').map(Number);
  return '#' + p.slice(0, 3).map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
}
const opColorable = (k) => k === 'text' || k === 'rect' || k === 'ellipse' || k === 'line' || k === 'arrow' || k === 'whiteout';
const opWidthable = (k) => k === 'rect' || k === 'ellipse' || k === 'line' || k === 'arrow';
function opShowRow(sel, on) {
  const el = $(sel);
  if (el) el.hidden = !on;
}
/** list: 选中的 fabric 对象数组（多选时是 ActiveSelection 展开的全部对象） */
function opShow(list) {
  if (!opPanel) return;
  const objs = (list || []).filter((o) => o && OBJ_KIND[o.__kind]);
  if (!objs.length) return opHide();
  opObjs = objs;
  const first = objs[0];
  const multi = objs.length > 1;
  const canColor = multi ? objs.every((o) => opColorable(o.__kind)) : opColorable(first.__kind);
  const canWidth = multi ? objs.every((o) => opWidthable(o.__kind)) : opWidthable(first.__kind);
  const isText = !multi && first.__kind === 'text';
  opShowRow('#op-color-row', canColor);
  opShowRow('#op-width-row', canWidth);
  opShowRow('#op-size-row', isText);
  opShowRow('#op-zrow', !multi);
  opShowRow('#op-lockrow', !multi);
  opShowRow('#op-alignrow', multi);
  opShowRow('#op-alignrow2', multi);
  opShowRow('#op-duprow', true);
  opShowRow('#op-morerow', true);
  opShowRow('#op-boxrow', !multi);
  opShowRow('#op-pagerow', true);
  opShowRow('#op-info-row', multi);
  const canDist = opObjs.length >= 3;
  const dh = $('#op-dist-h');
  const dv = $('#op-dist-v');
  if (dh) dh.disabled = !canDist;
  if (dv) dv.disabled = !canDist;
  if (!multi && $('#op-lock')) $('#op-lock').textContent = first.__locked ? '解锁' : '锁定';
  if (canColor) $('#op-color').value = hexColor(first.__kind === 'text' || first.__kind === 'whiteout' ? first.fill : first.stroke);
  if (canWidth) {
    const w = Math.min(8, Math.max(1, Math.round((first.strokeWidth || 1) * 2) / 2));
    $('#op-width').value = String(w);
    $('#op-width-v').textContent = w.toFixed(1);
  }
  if (isText) $('#op-size').value = String(Math.round((first.fontSize || 12) * (first.scaleY || 1) / (anno.scale || 1)));
  const a = Math.round((first.opacity ?? 1) * 100);
  $('#op-alpha').value = String(Math.max(10, a));
  $('#op-alpha-v').textContent = String(Math.max(10, a));
  $('#op-kind').textContent = multi ? `${objs.length} 个对象` : OBJ_KIND[first.__kind];
  const icEl = $('#op-kind-ic');
  if (icEl) icEl.textContent = multi ? '▦' : (OBJ_ICON[first.__kind] || '◇');
  const s = anno.scale || 1;
  if (!multi) {
    const bx = anno.getBox(first) || { x: 0, y: 0, w: 0, h: 0 };
    $('#op-x').value = bx.x.toFixed(1);
    $('#op-y').value = bx.y.toFixed(1);
    $('#op-w').value = bx.w.toFixed(1);
    $('#op-h').value = bx.h.toFixed(1);
  }
  const infoEl = $('#op-info');
  if (infoEl) {
    infoEl.textContent = multi
      ? `合计 ${objs.length} 个 · 批量改颜色/线宽/透明度`
      : `X ${(first.left / s).toFixed(1)} Y ${(first.top / s).toFixed(1)} · ${((first.width * (first.scaleX || 1)) / s).toFixed(0)}×${((first.height * (first.scaleY || 1)) / s).toFixed(0)} pt`;
  }
  opPanel.hidden = false;
}
function opHide() {
  opObjs = [];
  if (opPanel) opPanel.hidden = true;
}
/* paint 只改画布不落快照，commit 才写进模型（滑块拖动时不会塞满撤销栈） */
function opPaint() {
  if (!opObjs.length) return;
  const c = $('#op-color').value;
  const w = +$('#op-width').value || 1;
  const fs = Math.max(6, Math.min(96, +$('#op-size').value || 12));
  const a = Math.max(10, Math.min(100, +$('#op-alpha').value || 100)) / 100;
  $('#op-width-v').textContent = w.toFixed(1);
  $('#op-alpha-v').textContent = String(Math.round(a * 100));
  for (const obj of opObjs) {
    const kind = obj.__kind;
    if (kind === 'text' || kind === 'whiteout') obj.set('fill', c);
    else if (opColorable(kind)) obj.set('stroke', c);
    if (opWidthable(kind)) obj.set('strokeWidth', w);
    if (kind === 'text') {
      obj.set('fontSize', fs * (anno.scale || 1));
      obj.set('scaleY', 1);
    }
    obj.set('opacity', a);
    obj.setCoords();
  }
  anno.canvas.requestRenderAll();
}
function opCommit() {
  if (!opObjs.length) return;
  opPaint();
  for (const obj of opObjs) anno.canvas.fire('object:modified', { target: obj });
}
/* e.selected 在多选时只给被点的那个对象，getActiveObjects() 才是全部 */
const opSel = () => anno.canvas.getActiveObjects().filter(Boolean);
if (opPanel) {
  for (const id of ['#op-color', '#op-width', '#op-size', '#op-alpha']) {
    const el = $(id);
    if (!el) continue;
    el.addEventListener('input', opPaint);
    el.addEventListener('change', opCommit);
  }
  const opBox = () => {
    if (opObjs.length !== 1) return;
    anno.setBox({
      x: +$('#op-x').value,
      y: +$('#op-y').value,
      w: +$('#op-w').value,
      h: +$('#op-h').value
    });
    opShow(opSel());
  };
  for (const id of ['#op-x', '#op-y', '#op-w', '#op-h']) {
    $(id)?.addEventListener('change', opBox);
  }
  $('#op-page-h')?.addEventListener('click', () => {
    if (anno.alignToPage('h')) toast('已水平居中到页面', 'ok');
    opShow(opSel());
  });
  $('#op-page-v')?.addEventListener('click', () => {
    if (anno.alignToPage('v')) toast('已垂直居中到页面', 'ok');
    opShow(opSel());
  });
  const zOrder = (toFront) => {
    const obj = opObj();
    if (!obj) return;
    if (toFront) anno.canvas.bringToFront(obj);
    else anno.canvas.sendToBack(obj);
    anno.canvas.requestRenderAll();
    anno.canvas.fire('object:modified', { target: obj });
    toast(toFront ? '已置顶' : '已置底', 'ok');
  };
  /* 样式刷：取一个对象的颜色/线宽/字号/透明度，贴到当前选中的其它对象 */
  let opStyleClip = null;
  $('#op-style-copy')?.addEventListener('click', () => {
    const o = opObj();
    if (!o) return;
    opStyleClip = { stroke: o.stroke, fill: o.fill, strokeWidth: o.strokeWidth, fontSize: o.fontSize, opacity: o.opacity };
    toast('已记住这个对象的样式，选中其它对象后点「贴样式」', 'ok');
  });
  $('#op-style-paste')?.addEventListener('click', () => {
    if (!opStyleClip) return toast('先点「取样式」记一个对象的样式', 'err');
    if (!opObjs.length) return;
    let n = 0;
    for (const o of opObjs) {
      const kind = o.__kind;
      if (opStyleClip.stroke && opColorable(kind)) o.set('stroke', opStyleClip.stroke);
      if (opStyleClip.fill && (kind === 'text' || kind === 'whiteout')) o.set('fill', opStyleClip.fill);
      if (opStyleClip.strokeWidth && opWidthable(kind)) o.set('strokeWidth', opStyleClip.strokeWidth);
      if (kind === 'text' && opStyleClip.fontSize) { o.set('fontSize', opStyleClip.fontSize); o.set('scaleY', 1); }
      if (typeof opStyleClip.opacity === 'number') o.set('opacity', opStyleClip.opacity);
      o.setCoords();
      n++;
    }
    anno.canvas.requestRenderAll();
    for (const o of opObjs) anno.canvas.fire('object:modified', { target: o });
    toast(`已把样式贴到 ${n} 个对象`, 'ok');
  });
  $('#op-front')?.addEventListener('click', () => zOrder(true));
  $('#op-back')?.addEventListener('click', () => zOrder(false));
  $('#op-lock')?.addEventListener('click', () => {
    if (!opObjs.length) return;
    const lock = !opObjs[0].__locked;
    for (const obj of opObjs) obj.__locked = lock;
    anno.canvas.discardActiveObject();
    anno.setTool(anno.tool);
    anno.onChange();
    opHide();
    toast(lock ? '已锁定：不可选中、不响应擦除' : '已解锁', 'ok');
  });
  /* 多选对齐：按各对象左边/右边/中线统一位置，fire 一次 object:modified 就够（serialize 读整块画布） */
  const alignObjs = (mode) => {
    if (opObjs.length < 2) return;
    const n = anno.alignSelected(mode);
    if (!n) return;
    opObjs = [];
    opHide();
    const label = { l: '左对齐', c: '水平居中', r: '右对齐', t: '上对齐', m: '垂直居中', b: '下对齐' }[mode] || '对齐';
    toast(`已${label} ${n} 个`, 'ok');
  };
  $('#op-al-l')?.addEventListener('click', () => alignObjs('l'));
  $('#op-al-c')?.addEventListener('click', () => alignObjs('c'));
  $('#op-al-r')?.addEventListener('click', () => alignObjs('r'));
  $('#op-al-t')?.addEventListener('click', () => alignObjs('t'));
  $('#op-al-m')?.addEventListener('click', () => alignObjs('m'));
  $('#op-al-b')?.addEventListener('click', () => alignObjs('b'));
  $('#op-dist-h')?.addEventListener('click', () => {
    const n = anno.distributeSelected('h');
    if (!n) return;
    opObjs = [];
    opHide();
    toast(`已横排等距 ${n} 个`, 'ok');
  });
  $('#op-dist-v')?.addEventListener('click', () => {
    const n = anno.distributeSelected('v');
    if (!n) return;
    opObjs = [];
    opHide();
    toast(`已纵排等距 ${n} 个`, 'ok');
  });
  $('#op-rot90')?.addEventListener('click', () => {
    const n = anno.rotateSelected();
    if (!n) return;
    opObjs = [];
    opHide();
    toast(`已旋转 ${n} 个对象`, 'ok');
  });
  $('#op-dup')?.addEventListener('click', () => {
    const n = anno.duplicateSelected();
    if (!n) return;
    opObjs = [];
    opHide();
    toast(`已复制 ${n} 个对象`, 'ok');
  });
  $('#btn-unlock')?.addEventListener('click', () => {
    let n = 0;
    anno.canvas.forEachObject((o) => {
      if (o.__locked) {
        o.__locked = false;
        n += 1;
      }
    });
    anno.setTool(anno.tool);
    anno.onChange();
    toast(n ? `已解锁 ${n} 个对象` : '没有锁定的对象', n ? 'ok' : 'info');
  });
  $('#op-close').addEventListener('click', () => {
    anno.canvas.discardActiveObject();
    anno.canvas.requestRenderAll();
    opHide();
  });
  $('#op-del').addEventListener('click', () => {
    if (!opObjs.length) return;
    const n = opObjs.length;
    for (const obj of opObjs) anno.canvas.remove(obj);
    anno.canvas.discardActiveObject();
    anno.canvas.requestRenderAll();
    opHide();
    anno.onChange();
    toast(n > 1 ? `已删除 ${n} 个对象` : '已删除对象', 'ok');
  });
  anno.canvas.on('selection:created', () => opShow(opSel()));
  anno.canvas.on('selection:updated', () => opShow(opSel()));
  anno.canvas.on('selection:cleared', opHide);
}

/* ============ 事故恢复重建：低清 / 纸张体检簇（第一百四十～一百五十三批） ============ */
const chr10 = PF.chr10;
var pageSizeCache = new Map();
var sizeMarkCache = new Map();
var sizeMarkTimer = 0;
var lowWarnSkip = false;
var fitMode = 'contain';
var lastSizeMix = { first: '', diff: 0, list: [], pages: [] };

const mmOfKey = PF.mmOfKey;

function sizeKeyLabel(k) {
  return PF.sizeKeyLabel(k, PAPER_SIZES);
}

function pageDpi(i) {
  const sp = S.pages[i];
  if (!sp) return 0;
  return dpiPageCache.get(`${sp.docId}:${sp.index}:${sp.extraRot || 0}`) || 0;
}

/** 状态栏显示当前页的图像 dpi（矢量页没整幅位图，显示「矢量页」） */
function updatePageDpi() {
  updatePageDiff();
  const el = $('#page-dpi');
  if (!el) return;
  if (!S.pages.length) { el.hidden = true; el.textContent = ''; return; }
  el.hidden = false;
  const d = pageDpi(S.cur);
  if (!d) {
    el.textContent = '矢量页';
    el.title = '这一页没有整幅位图，导出体积小；点一下打开导出面板';
    return;
  }
  el.textContent = d < 150 ? `低清 ${d} dpi` : `图像 ${d} dpi`;
  el.title = d < 150
    ? `这一页的图像只有 ${d} dpi（低于 150），放大打印会糊。点一下看能做什么`
    : `这一页的整幅位图约 ${d} dpi，够打印；点一下打开导出面板`;
}

/* 第一百六十四批：状态栏显示比对差异，可点着逐页看 */
function updatePageDiff() {
  const el = $('#page-diff');
  if (!el) return;
  if (!S.pages.length || !diffMarks.size) { el.hidden = true; el.textContent = ''; el.classList.remove('has'); return; }
  el.hidden = false;
  el.classList.add('has');
  const k = diffMarks.get(S.cur);
  const cnt = { worse: 0, better: 0, info: 0 };
  for (const v of diffMarks.values()) cnt[v] = (cnt[v] || 0) + 1;
  const brk = [cnt.worse ? `变差 ${cnt.worse}` : '', cnt.better ? `改善 ${cnt.better}` : '', cnt.info ? `纸型 ${cnt.info}` : ''].filter(Boolean).join('/');
  el.textContent = k ? `差异 ${diffMarks.size} 页·${brk}` : `差异 ${diffMarks.size} 页`;
  el.title = '和上次体检比对有差异；点一下跳到下一处差异';
}
$('#page-diff')?.addEventListener('mouseenter', (e) => { if (diffMarks.size) showSumTip(e.currentTarget); });
$('#page-diff')?.addEventListener('mouseleave', () => { setTimeout(() => { if (!$('#diff-tip')?.matches(':hover')) hideDiffTip(); }, 160); });

/* 差异角标的自定义浮卡（替代浏览器原生 title，能显示前后值） */
let thumbPrevTimer = 0;
let thumbPrevSeq = 0;
let thumbPrevIdx = -1;
let thumbPrevW = (() => { const v = Number(localStorage.getItem('pdfs_thumb_prev_w')); return v >= 160 && v <= 520 ? v : 220; })();
function saveThumbPrevW() { try { localStorage.setItem('pdfs_thumb_prev_w', String(thumbPrevW)); } catch {} }
const THUMB_PREV_BASE = 220;
const THUMB_PREV_BIG = 420;
function renderThumbCap(cap) {
  const main = cap.dataset.main || '';
  const detail = cap.dataset.detail || '';
  cap.innerHTML = '';
  const b1 = document.createElement('b');
  b1.textContent = main;
  const i1 = document.createElement('i');
  i1.textContent = detail;
  cap.append(b1, i1);
  cap.title = detail ? `${main} · ${detail}` : main;
}
function showThumbPreview(el, width) {
  const pv = $('#thumb-preview');
  if (!pv || !el) return;
  const src = el.querySelector('canvas');
  if (!src || !src.width) return;
  const cv = pv.querySelector('canvas');
  const w = width || thumbPrevW;
  pv.dataset.w = String(w);
  const h = Math.round((w * src.height) / src.width);
  cv.width = w * 2;
  cv.height = h * 2;
  cv.style.width = w + 'px';
  cv.style.height = h + 'px';
  const ctx = cv.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, cv.width, cv.height);
  const cap = pv.querySelector('.tp-cap');
  const pi = +el.dataset.i;
  thumbPrevIdx = pi;
  const dk = diffMarks.get(pi);
  const dTxt = dk ? ` · ${dk === 'worse' ? '变差' : dk === 'better' ? '改善' : '纸张变化'}：${diffWhy.get(pi) || '—'} · 报告第 ${[...diffMarks.keys()].sort((a, b) => a - b).indexOf(pi) + 1} 条` : '';
  if (cap) {
    cap.dataset.main = `第 ${pi + 1} 页 · ${src.width}×${src.height} px · 缩放 ${Math.round((w / 220) * 100)}%`;
    cap.dataset.detail = `${dTxt ? dTxt.replace(' · ', '') + ' · ' : ''}双击跳过去`;
    cap.style.maxWidth = w + 'px';
    renderThumbCap(cap);
  }
  if (lowPageSet.has(pi)) {
    const token = ++thumbPrevSeq;
    (async () => {
      try {
        const sp = S.pages[pi];
        const pdf = await getPdf(sp.docId);
        const page = await pdf.getPage(sp.index + 1);
        const vp = page.getViewport({ scale: 1, rotation: normRot(page.rotate + (sp.extraRot || 0)) });
        if (token !== thumbPrevSeq || !cap || pv.hidden) return;
        cap.dataset.detail = `${cap.dataset.detail} · 需 ${PF.needPx(vp.width, 150)}×${PF.needPx(vp.height, 150)} px @150dpi`;
        renderThumbCap(cap);
      } catch {}
    })();
  }
  pv.hidden = false;
  const r = el.getBoundingClientRect();
  const pr = pv.getBoundingClientRect();
  let left = r.right + 10;
  if (left + pr.width > window.innerWidth - 6) left = Math.max(6, r.left - pr.width - 10);
  const top = Math.min(window.innerHeight - pr.height - 6, Math.max(6, r.top));
  pv.style.left = left + 'px';
  pv.style.top = top + 'px';
}
function thumbFitWidth(el) {
  const src = el && el.querySelector('canvas');
  if (!src || !src.width || !src.height) return THUMB_PREV_BASE;
  const room = Math.max(200, window.innerHeight - 140);
  return Math.max(160, Math.min(520, Math.round((room * src.width) / src.height)));
}
function toggleThumbPreviewSize(el) {
  const fit = thumbFitWidth(el);
  if (thumbPrevW >= THUMB_PREV_BIG - 10) thumbPrevW = Math.abs(thumbPrevW - fit) < 24 ? THUMB_PREV_BASE : fit;
  else if (thumbPrevW <= THUMB_PREV_BASE + 10) thumbPrevW = THUMB_PREV_BIG;
  else thumbPrevW = THUMB_PREV_BASE;
  saveThumbPrevW();
  showThumbPreview(el, thumbPrevW);
}
function hideThumbPreview() {
  const pv = $('#thumb-preview');
  if (pv) pv.hidden = true;
}
function showDiffTip(badge, i) {
  const tip = $('#diff-tip');
  if (!tip || !diffMarks.has(i)) return;
  const k = diffMarks.get(i);
  const word = k === 'worse' ? '变差' : k === 'better' ? '改善' : '纸张变化';
  const why = (diffWhy.get(i) || '').replace(/</g, '&lt;');
  tip.innerHTML = `<b>第 ${i + 1} 页 · ${word}</b>${why ? `<span>${escHtml(why)}</span>` : ''}<em>${k === 'better' ? '清晰度已达标，可跳过 · 点角标跳过去' : '点角标跳过去'}</em>${k === 'better' ? '<i class="jt act ok" data-act="clear-mark">取消这个标记</i>' : ''}${k === 'worse' && (pageDpi(i) || 0) > 160 ? '<i class="jt act w" data-act="fix-dpi">压到 150 dpi</i>' : ''}${betterPageSet().size ? '<i class="jt act b" data-act="to-fixed">跳到已修好页</i>' : ''}`;
  const r = badge.getBoundingClientRect();
  tip.dataset.markPage = String(i);
  tip.classList.remove('sum');
  tip.hidden = false;
  const w = tip.offsetWidth;
  const h = tip.offsetHeight;
  tip.style.left = Math.max(6, Math.min(window.innerWidth - w - 6, r.left)) + 'px';
  tip.style.top = Math.max(6, Math.min(window.innerHeight - h - 6, r.bottom + 6)) + 'px';
}

function hideDiffTip() {
  const tip = $('#diff-tip');
  if (tip) tip.hidden = true;
}

$('#diff-tip')?.addEventListener('click', (e) => {
  if (e.target.closest('[data-act="report"]')) { hideDiffTip(); saveDiffPdf(); return; }
  if (e.target.closest('[data-act="fix-dpi"]')) {
    const i = +($('#diff-tip')?.dataset.markPage || -1);
    hideDiffTip();
    if (Number.isInteger(i) && i >= 0) compressPagesToDpi([i], 150);
    return;
  }
  if (e.target.closest('[data-act="only-worse"]')) {
    hideDiffTip();
    const sel = $('#thumb-filter');
    if (sel) { sel.value = 'diff'; sel.dispatchEvent(new Event('change', { bubbles: true })); toast('只看有比对差异的页'); }
    return;
  }
  if (e.target.closest('[data-act="clear-mark"]')) {
    const i = +($('#diff-tip')?.dataset.markPage || -1);
    hideDiffTip();
    if (Number.isInteger(i) && i >= 0) clearDiffMark(i);
    return;
  }
  if (e.target.closest('[data-act="to-fixed"]')) {
    hideDiffTip();
    const first = Math.min(...[...betterPageSet()]);
    if (Number.isInteger(first) && first >= 0) {
      showPage(first);
      toast(`已跳到第 ${first + 1} 页（清晰度已达标）`, 'ok');
    }
    return;
  }
  if (e.target.closest('[data-act="only-better"]')) {
    hideDiffTip();
    const sel = $('#thumb-filter');
    if (sel) { sel.value = 'better'; sel.dispatchEvent(new Event('change', { bubbles: true })); toast('只看改善页'); }
    return;
  }
  const it = e.target.closest('[data-jump]');
  if (!it) return;
  const i = +it.dataset.jump;
  hideDiffTip();
  if (Number.isInteger(i) && i >= 0 && i < S.pages.length) {
    showPage(i);
    toast(`已跳到第 ${i + 1} 页`);
  }
});

/* 浮卡打开时用 ←/→ 在差异页之间切换 */
var sumChip = null;
function stepDiffTip(dir, onlyWorse = false) {
  let idxs = [...diffMarks.keys()].sort((a, b) => a - b);
  if (onlyWorse) {
    const w = idxs.filter((i) => diffMarks.get(i) === 'worse');
    if (!w.length) return false;
    idxs = w;
  }
  if (!idxs.length) return false;
  let target;
  if (dir === 'first') target = idxs[0];
  else if (dir === 'last') target = idxs[idxs.length - 1];
  else {
    let pos = idxs.indexOf(S.cur);
    if (pos < 0) pos = idxs.findIndex((i) => i > S.cur);
    if (pos < 0) pos = 0;
    target = idxs[(pos + dir + idxs.length) % idxs.length];
  }
  if (target === S.cur) return false;
  showPage(target);
  requestAnimationFrame(() => {
    const c = document.querySelector(`#diff-tip .jt[data-jump="${target}"]`);
    if (c) {
      c.classList.remove('flash'); void c.offsetWidth; c.classList.add('flash');
      try { c.focus({ preventScroll: true }); } catch { c.focus(); }
    }
  });
  if (sumChip && !$('#diff-tip').hidden) showSumTip(sumChip);
  return true;
}

/* 摘要里的「差异 N 页」胶囊：悬停列出是哪几页、各是什么变化 */
function betterPageSet() {
  const set = new Set();
  for (const [i, k] of diffMarks.entries()) if (k === 'better') set.add(i);
  const rows = (lastDiagCompare && lastDiagCompare.rows) || [];
  for (const r of rows) {
    const m = /^第 (\d+) 页 dpi$/.exec(r.name || '');
    if (m && r.change === '改善') set.add(Number(m[1]) - 1);
  }
  return set;
}

function dpiDeltaOf(i) {
  const rows = (lastDiagCompare && lastDiagCompare.rows) || [];
  const row = rows.find((r) => r.name === `第 ${i + 1} 页 dpi`);
  if (!row) return '';
  return `dpi ${row.before}→${row.after}`;
}

function showSumTip(chip) {
  const tip = $('#diff-tip');
  if (!tip || !diffMarks.size) return;
  const order = [...diffMarks.keys()].sort((a, b) => a - b);
  const head = order.slice(0, 6).map((i) => {
    const k = diffMarks.get(i);
    const word = k === 'worse' ? '变差' : k === 'better' ? '改善' : '纸张变化';
    return `第 ${i + 1} 页 ${word}`;
  }).join(' · ');
  const rest = order.length > 6 ? `　…还有 ${order.length - 6} 页` : '';
  const chips = order.slice(0, 6).map((i) => {
    const k = diffMarks.get(i);
    const word = k === 'worse' ? '变差' : k === 'better' ? '改善' : '纸张变化';
    const dd = dpiDeltaOf(i);
    const cls = k === 'worse' ? 'w' : k === 'better' ? 'b' : 'i';
    return `<i class="jt ${cls}${i === S.cur ? ' cur' : ''}" data-jump="${i}" role="button" tabindex="0" title="跳到第 ${i + 1} 页${dd ? `（${dd}）` : ''}（回车确认）">${i + 1} ${word}${dd ? `<u>${dd}</u>` : ''}</i>`;
  }).join('');
  tip.classList.add('sum');
  const hasW = [...diffMarks.values()].includes('worse');
  const hasB = [...diffMarks.values()].includes('better');
  const acts = [
    `<i class="jt act" data-act="report" role="button" tabindex="0" title="回车生成比对报告">出比对报告</i>`,
    hasW ? `<i class="jt act w" data-act="only-worse" role="button" tabindex="0" title="只看变差页">只看变差</i>` : '',
    hasB ? `<i class="jt act b" data-act="only-better" role="button" tabindex="0" title="只看改善页">只看改善</i>` : ''
  ].join('');
  tip.innerHTML = `<b>差异 ${diffMarks.size} 页</b><span>${chips}${rest ? `<em>${rest}</em>` : ''}</span><em>点页码跳 · ←/→ 翻 · Shift+←/→ 只走变差 · Home/End 首末</em><span class="acts">${acts}</span>`;
  const r = chip.getBoundingClientRect();
  tip.hidden = false;
  const w = tip.offsetWidth;
  const h = tip.offsetHeight;
  const above = r.top - h - 6;
  tip.style.left = Math.max(6, Math.min(window.innerWidth - w - 6, r.left)) + 'px';
  tip.style.top = Math.max(6, Math.min(window.innerHeight - h - 6, above >= 6 ? above : r.bottom + 6)) + 'px';
}

function refreshLowFilterLabel() {
  const sel = $('#thumb-filter');
  if (!sel) return;
  const opt = sel.querySelector('option[value="low"]');
  if (!opt) return;
  opt.textContent = lowPageSet.size ? `低清页（${lowPageSet.size}）` : '低清页';
  const dopt = sel.querySelector('option[value="diff"]');
  if (dopt) dopt.textContent = diffMarks.size ? `有比对差异（${diffMarks.size}）` : '有比对差异';
  const bopt = sel.querySelector('option[value="better"]');
  if (bopt) {
    const n = betterPageSet().size;
    bopt.textContent = n ? `有改善（${n}）` : '有改善';
  }
}

const HK = { S, getPdf, normRot, pageSizeCache, lowPageSet };

/* 第一百五十七批：纸张体检的纯计算搬进 src/health.js，这里只保留同名薄包装，
 * 既有调用点（refreshLowWarn / selectSameSize / copyDiagnose / doExport / unifyPageSizes）不用改。 */
async function sizeKeyAt(i) {
  return H.sizeKeyAt(HK, i);
}

async function rangeSizeMix(rng, list) {
  return H.rangeSizeMix(HK, rng, list);
}

function lowWarnPages(rng, list) {
  return H.lowWarnPages(HK, rng, list);
}

async function refreshLowWarn(rng, list) {
  const bar = $('#export-lowwarn');
  if (!bar) return;
  const lowRow = $('#lowwarn-lowrow');
  const mixRow = $('#lowwarn-mixrow');
  const lowText = $('#lowwarn-lowtext');
  const mixText = $('#lowwarn-mixtext');
  const pages = lowWarnPages(rng, list);
  let mix = { first: '', diff: 0, list: [], pages: [] };
  try { mix = await rangeSizeMix(rng, list); } catch { /* 尺寸算不出来就不报 */ }
  lastSizeMix = mix;
  if (lowRow) lowRow.hidden = !pages.length;
  if (mixRow) mixRow.hidden = !mix.diff;
  if (pages.length && lowText) {
    const nums = pages.map((i) => i + 1);
    lowText.textContent = `${nums.length} 页分辨率不足 150 dpi（第 ${nums.slice(0, 6).join('、')}${nums.length > 6 ? ' …' : ''} 页），打印会糊。压缩帮不了这种页，需要重扫或换源`;
    lowText.title = lowText.textContent;
  }
  if (mix.diff && mixText) {
    const others = (mix.list || []).filter(([k]) => k !== mix.first).map(([k, n]) => `${mmOfKey(k) || k} ${n} 页`).join('、');
    const oddN = (mix.pages || []).filter((p) => p.k !== mix.first).map((p) => p.n);
    const oddTxt = oddN.length ? `，第 ${oddN.slice(0, 6).join('、')}${oddN.length > 6 ? ' …' : ''} 页` : '';
    mixText.textContent = `${mix.diff} 页纸张与首页（${mmOfKey(mix.first) || mix.first}）不同（${others}${oddTxt}），混排打印会错位`;
    mixText.title = mixText.textContent;
  }
  bar.hidden = !((pages.length || mix.diff) && !lowWarnSkip);
}

async function selectSameSize(i) {
  const sp = S.pages[i];
  if (!sp) return;
  const base = await sizeKeyAt(i);
  if (base === 'x') return toast('这一页尺寸还没算出来，稍后再试');
  const hits = [];
  for (let k = 0; k < S.pages.length; k++) {
    if ((await sizeKeyAt(k)) === base) hits.push(k);
  }
  S.thumbSel = new Set(hits);
  paintThumbSel();
  toast(`已选中 ${hits.length} 页（${mmOfKey(base) || base}）`, 'ok');
}

function openExportShrink() {
  $('.rb-tab[data-tab="export"]')?.click();
  const sh = $('#opt-shrink');
  if (sh && !sh.checked) { sh.checked = true; sh.dispatchEvent(new Event('change', { bubbles: true })); }
  const dpiSel = $('#shrink-dpi');
  if (dpiSel && dpiSel.value !== '150') { dpiSel.value = '150'; dpiSel.dispatchEvent(new Event('change', { bubbles: true })); }
  updateExportSum();
  toast('已打开导出面板并设成「图片瘦身 150 dpi」', 'ok');
}

/** 低清页在目标 dpi 下需要的像素尺寸（重扫给扫描仪设参数用） */
const RESCAN_PAPERS = {
  A4: [595.28, 841.89],
  Letter: [612, 792],
  A3: [841.89, 1190.55]
};

async function rescanLines(target = 150, paper = '') {
  const nums = [...lowPageSet].sort((a, b) => a - b);
  const out = [];
  for (const i of nums) {
    const sp = S.pages[i];
    if (!sp) continue;
    try {
      const doc = await getPdf(sp.docId);
      const page = await doc.getPage(sp.index + 1);
      const rot = normRot(page.rotate + (sp.extraRot || 0));
      const vp = page.getViewport({ scale: 1, rotation: rot });
      const dims = RESCAN_PAPERS[paper] || [vp.width, vp.height];
      let line = PF.rescanLine(i + 1, pageDpi(i), PF.needPx(dims[0], target), PF.needPx(dims[1], target), target);
      const a4 = RESCAN_PAPERS.A4;
      const portrait = vp.width <= vp.height;
      if (!paper && Math.abs(vp.width - a4[0]) > 2) {
        const w = PF.needPx(portrait ? a4[0] : a4[1], target);
        const h = PF.needPx(portrait ? a4[1] : a4[0], target);
        line += `（扫成 A4 需 ${w}×${h} px）`;
      }
      out.push(line);
    } catch {
      out.push(`第 ${i + 1} 页：读取失败`);
    }
  }
  return out;
}

async function copyRescanList(target = 150, paper = '') {
  if (!lowPageSet.size) return toast('没有低清页');
  const lines = await rescanLines(target, paper);
  if (!lines.length) return toast('没有低清页');
  const txt = lines.join(chr10());
  try {
    await navigator.clipboard.writeText(txt);
    toast(`已复制 ${lines.length} 条重扫尺寸（按 ${target} dpi）`, 'ok');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = txt;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); toast(`已复制 ${lines.length} 条重扫尺寸（按 ${target} dpi）`, 'ok'); } catch { toast(txt, 'ok'); }
    ta.remove();
  }
}

async function copyLowList() {
  const nums = [...lowPageSet].sort((a, b) => a - b);
  if (!nums.length) return toast('没有低清页');
  const txt = nums.map((i) => `第 ${i + 1} 页 · ${pageDpi(i)} dpi`).join(chr10());
  try {
    await navigator.clipboard.writeText(txt);
    toast(`已复制 ${nums.length} 个低清页的清单`, 'ok');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = txt;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); toast(`已复制 ${nums.length} 个低清页的清单`, 'ok'); } catch { toast(txt, 'ok'); }
    ta.remove();
  }
}

/** 把指定页重压到目标 dpi（只动位图，文字层/批注/旋转都保留） */
async function compressPagesToDpi(idxs, target = 150) {
  const list = [...new Set(idxs)].filter((i) => S.pages[i]).sort((a, b) => a - b);
  if (!list.length) return toast('先选页');
  const picked = list.filter((i) => pageDpi(i) > target + 10);
  const skipped = list.length - picked.length;
  if (!picked.length) return toast(`选中的 ${list.length} 页都在 ${target} dpi 附近或更低，再压就糊了`);
  const rows = picked.slice(0, 6).map((i) => `第 ${i + 1} 页 ${pageDpi(i)} → ${target} dpi`).join(chr10());
  const more = picked.length > 6 ? `${chr10()}…另有 ${picked.length - 6} 页` : '';
  const skipTxt = skipped ? `${chr10()}另有 ${skipped} 页跳过（已经够小）。` : '';
  const ok = await confirmDialog('压缩扫描页', `${rows}${more}${chr10()}${chr10()}只重压位图，文字层、批注、旋转都保留。${skipTxt}确定继续吗？`);
  if (!ok) return;
  const name = currentName();
  let before = 0;
  let after = 0;
  showBar(0, picked.length);
  for (let n = 0; n < picked.length; n++) {
    const at = picked[n];
    const sp = S.pages[at];
    try {
      const src = S.docs.get(sp.docId);
      const one = await T.extractPagePdf(src.bytes, [sp.index]);
      before += one.length;
      const r = await T.shrinkImages(one, { dpi: target, quality: 0.72 });
      const nb = r && r.bytes && r.bytes.length < one.length ? r.bytes : one;
      after += nb.length;
      const id = `d${++docSeq}`;
      S.docs.set(id, { bytes: nb, name: `${baseName(name, '')}-p${at + 1}.pdf` });
      S.pdfs.delete(id);
      S.pages[at] = { ...sp, docId: id, index: 0 };
      lowPageSet.delete(at);
      dpiPageCache.set(`${id}:0:${sp.extraRot || 0}`, target);
      pageSizeCache.clear();
    } catch { /* 单页失败不影响其它页 */ }
    showBar(n + 1, picked.length);
  }
  hideBar();
  lowWarnSkip = false;
  await renderThumbs();
  await showPage(S.cur, { noSave: true });
  markDirty();
  updatePageDpi();
  updateExportSum();
  if ($('.rb-tab.active')?.dataset.tab === 'export' && typeof updateExportPrev === 'function') updateExportPrev();
  const sz = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.round(b / 1024)} KB`);
  const cut = before ? Math.max(0, Math.round((1 - after / before) * 100)) : 0;
  toast(`已把 ${picked.length} 页压到 ${target} dpi（${sz(before)} → ${sz(after)}${cut ? `，省 ${cut}%` : ''}）${skipped ? `，跳过 ${skipped} 页` : ''}`, 'ok');
}

async function unifyPageSizes(target = null, mode = fitMode) {
  if (!S.pages.length) return toast('先新建或打开一个文档');
  let w = 0;
  let h = 0;
  let name = '';
  if (target) {
    w = target.width;
    h = target.height;
    name = target.name || `${Math.round((w * 25.4) / 72)}×${Math.round((h * 25.4) / 72)}mm`;
  } else {
    const k = (lastSizeMix && lastSizeMix.first) || (await sizeKeyAt(0));
    const m = /^(\d+)x(\d+)$/.exec(k || '');
    if (!m) return toast('首页尺寸还没算出来，稍后再试');
    w = +m[1];
    h = +m[2];
    name = mmOfKey(k) || `${w}×${h}pt`;
  }
  const tk = `${Math.round(w)}x${Math.round(h)}`;
  const rows = (lastSizeMix && lastSizeMix.pages) || [];
  const diff = rows.length ? rows.filter((p) => p.k !== tk).length : (lastSizeMix && lastSizeMix.diff) || 0;
  if (!diff) return toast(`${name} 已经是统一的了`);
  const how = mode === 'cover'
    ? `铺满 ${name}（超出的部分会被裁掉）`
    : `等比缩放并居中到 ${name}（内容不会裁掉，不同比例会留白边）`;
  const ok = await confirmDialog('统一纸张尺寸', `把 ${diff} 页${how}。继续？`);
  if (!ok) return;
  showBar(0, 1);
  try {
    saveCurrent();
    const baked = await bakePdf();
    const r = await T.fitPagesToSize(baked, { width: w, height: h, mode });
    showBar(1, 1);
    await setDocument(r.bytes, baseName(currentName(), '-统一尺寸.pdf'));
    toast(`已把 ${r.pages || diff} 页统一到 ${name}`, 'ok');
    updateExportSum();
  } catch (e) { toast(`统一尺寸失败：${(e && e.message) || e}`); }
  hideBar();
}

function openFitMenu(anchor) {
  const r = anchor.getBoundingClientRect();
  const el = document.createElement('div');
  el.className = 'ctx-menu';
  document.body.appendChild(el);
  const tick = (v) => (fitMode === v ? '✓ ' : '');
  const first = mmOfKey(lastSizeMix && lastSizeMix.first) || '首页';
  setTimeout(() => renderCtxMenu(el, [
    { group: '统一到哪种纸' },
    { text: `首页尺寸（${first}）`, run: () => unifyPageSizes() },
    { text: 'A4（210×297mm）', run: () => unifyPageSizes({ width: 595.28, height: 841.89, name: 'A4' }) },
    { text: 'Letter（216×279mm）', run: () => unifyPageSizes({ width: 612, height: 792, name: 'Letter' }) },
    { group: '缩放方式' },
    { text: `${tick('contain')}留白（等比缩到能放下）`, run: () => { fitMode = 'contain'; toast('已改成「留白」：内容不裁切，比例不同会留白边'); openFitMenu(anchor); } },
    { text: `${tick('cover')}裁切（铺满整页）`, run: () => { fitMode = 'cover'; toast('已改成「裁切」：铺满整页，超出的边会被裁掉'); openFitMenu(anchor); } }
  ], r.left, r.bottom + 4), 0);
}

function openLowMenu(anchor) {
  const r = anchor.getBoundingClientRect();
  const el = document.createElement('div');
  el.className = 'ctx-menu';
  document.body.appendChild(el);
  const n = lowPageSet.size;
  setTimeout(() => renderCtxMenu(el, [
    { group: `低清页（${n}）` },
    { text: '只看低清页', run: () => { thumbFilter = 'low'; try { localStorage.setItem('pdfs_thumb_filter', 'low'); } catch {} applyThumbFilter(); } },
    { text: '复制低清页清单', run: () => copyLowList() },
    { text: '重扫尺寸…', run: () => openRescanMenu(anchor) },
    { text: '打开导出面板压到 150 dpi', run: () => openExportShrink() }
  ], r.left, r.top - 8), 0);
}

function openRescanMenu(anchor) {
  if (!anchor) return;
  document.querySelectorAll('.ctx-menu').forEach((m) => { if (m.id !== 'thumb-menu') m.remove(); });
  const r = anchor.getBoundingClientRect();
  const el = document.createElement('div');
  el.className = 'ctx-menu';
  document.body.appendChild(el);
  const items = [
    { group: '按原纸张' },
    { text: '150 dpi（打印够用）', run: () => copyRescanList(150, '') },
    { text: '300 dpi（精细打印）', run: () => copyRescanList(300, '') },
    { group: '统一扫成目标纸型' },
    { text: 'A4 · 150 dpi（1240×1754）', run: () => copyRescanList(150, 'A4') },
    { text: 'A4 · 300 dpi（2480×3508）', run: () => copyRescanList(300, 'A4') },
    { text: 'Letter · 150 dpi（1275×1650）', run: () => copyRescanList(150, 'Letter') },
    { text: 'A3 · 150 dpi（1754×2480）', run: () => copyRescanList(150, 'A3') }
  ];
  setTimeout(() => renderCtxMenu(el, items, r.left, r.bottom + 4), 0);
}

async function markSizeDiffs() {
  if (!S.pages.length) { sizeMarkCache.clear(); return; }
  const base = await sizeKeyAt(0);
  const generation = thumbGeneration;
  const els = $$('#thumb-list .thumb');
  for (let i = 0; i < S.pages.length; i++) {
    if (generation !== thumbGeneration) return;
    const el = els[i];
    if (!el) continue;
    const k = await sizeKeyAt(i);
    const diff = k !== 'x' && base !== 'x' && k !== base;
    if (diff) sizeMarkCache.set(i, k); else sizeMarkCache.delete(i);
    el.classList.toggle('size-diff', diff);
    const box = el.querySelector('.tbadges');
    if (!box) continue;
    let b = box.querySelector('.tb.size');
    if (diff) {
      if (!b) { b = document.createElement('i'); b.className = 'tb size'; box.appendChild(b); }
      b.textContent = sizeKeyLabel(k);
      b.title = `这一页是 ${mmOfKey(k) || k}，和首页（${mmOfKey(base) || base}）不同`;
    } else if (b) b.remove();
  }
}

function scheduleSizeMarks() {
  clearTimeout(sizeMarkTimer);
  sizeMarkTimer = setTimeout(() => { markSizeDiffs().catch(() => {}); }, 700);
}

function showExportDone(info) {
  const bar = $('#export-done');
  const txt = $('#done-text');
  if (!bar || !txt) return;
  lastDoneInfo = info;
  const sz = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.round(b / 1024)} KB`);
  const bits = [`已导出 ${info.pages} 页`];
  if (info.actual) bits.push(sz(info.actual));
  if (info.est && info.actual) {
    const dp = Math.round((info.actual / info.est - 1) * 100);
    bits.push(`预计 ${sz(info.est)}（${dp >= 0 ? '+' : ''}${dp}%）`);
  }
  if (info.marked && info.marked !== info.pages) bits.push(`打标 ${info.marked} 页`);
  if (info.skipped > 0) bits.push(`跳过 ${info.skipped} 页（不在范围内）`);
  if (info.low) bits.push(`低清 ${info.low} 页`);
  if (info.mix) bits.push(`纸张混排 ${info.mix} 页`);
  if (info.annots) bits.push(`批注 ${info.annots} 条`);
  try {
    const prev = JSON.parse(localStorage.getItem('pdfs_last_export') || 'null');
    if (prev && prev.pages && prev.bytes && info.actual) {
      const dp = Math.round((info.actual / prev.bytes - 1) * 100);
      bits.push(`上次 ${prev.pages} 页 ${sz(prev.bytes)}（${dp >= 0 ? '+' : ''}${dp}%）`);
    }
    lastPrevExport = prev;
    const pbtn = $('#done-prev');
    if (pbtn) pbtn.hidden = !(prev && prev.pages);
    const rec = { pages: info.pages, marked: info.marked || 0, bytes: info.actual || 0, est: info.est || 0, at: Date.now(), low: info.low || 0, mix: info.mix || 0, annots: info.annots || 0, name: currentName() };
    localStorage.setItem('pdfs_last_export', JSON.stringify(rec));
    const hist = JSON.parse(localStorage.getItem('pdfs_export_hist') || '[]');
    hist.unshift(rec);
    localStorage.setItem('pdfs_export_hist', JSON.stringify(hist.slice(0, 5)));
  } catch { /* 隐私模式下存不了就算了 */ }
  txt.textContent = bits.join(' · ');
  lastDoneMarked = Array.isArray(info.markedPages) && info.markedPages.length ? info.markedPages.slice().sort((a, b) => a - b) : null;
  const mb = $('#done-mark');
  if (mb) {
    const on = !!(lastDoneMarked && lastDoneMarked.length && info.marked && info.marked !== info.pages);
    mb.hidden = !on;
    if (on) mb.textContent = `看打标 ${lastDoneMarked.length} 页`;
  }
  bar.hidden = false;
}

/** 打印预览：和打印用同一套排版，但不自动调起打印对话框 */
async function printPreview() {
  if (!S.pages.length) return toast('先新建或打开一个文档');
  saveCurrent();
  const win = window.open('', '_blank');
  if (!win) return toast('浏览器拦住了弹出窗口，允许后重试');
  try {
    showBar(0, 1);
    const rng = parseRange($('#wm-range')?.value || '', S.pages.length);
    const subset = rng.length && rng.length < S.pages.length ? rng : null;
    let baked = await bakePdf({ subset });
    baked = (await gutterBytes(baked)).bytes;
    const doc = await V.openDocument(baked.slice(0));
    const imgs = [];
    const f = await doc.getPage(1);
    const fv = f.getViewport({ scale: 1 });
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const vp = page.getViewport({ scale: 1.6 });
      const cv = document.createElement('canvas');
      await V.renderPage(page, cv, 1.6, 0, 1);
      const srcIdx = subset ? rng[p - 1] : p - 1;
      const lowDpi = lowPageSet.has(srcIdx) ? pageDpi(srcIdx) : 0;
      const sizeKey = sizeMarkCache && sizeMarkCache.has(srcIdx) ? sizeMarkCache.get(srcIdx) : '';
      imgs.push({ url: cv.toDataURL('image/jpeg', 0.88), w: vp.width / 1.6 * 1.1, h: vp.height / 1.6 * 1.1, n: p, low: lowDpi, size: sizeKey });
      showBar(p, doc.numPages);
    }
    hideBar();
    const pw = Math.round(fv.width);
    const ph = Math.round(fv.height);
    win.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>预览 · ${currentName()}</title>
<style>
body{margin:0;background:#e9edf3;font:13px/1.5 system-ui,sans-serif;color:#1f2937}
header{position:sticky;top:0;display:flex;align-items:center;gap:12px;padding:10px 16px;background:#fff;border-bottom:1px solid #d8dee9;z-index:2}
header b{font-size:13px}
header .meta{color:#6b7280;font-size:12px}
header button{margin-left:auto;padding:6px 14px;border:0;border-radius:6px;background:#2563eb;color:#fff;font-size:13px;cursor:pointer}
main{padding:18px 0 40px;display:flex;flex-direction:column;align-items:center;gap:18px}
.pg{position:relative;background:#fff;box-shadow:0 1px 6px rgba(15,23,42,.16)}
.pg img{display:block;width:100%;height:auto}
header .modes{margin-left:auto;display:flex;gap:6px}
header .modes button{margin-left:0;padding:5px 12px;border:1px solid #d8dee9;background:#f5f7fa;color:#1f2937;border-radius:6px}
header .modes button.on{background:#2563eb;border-color:#2563eb;color:#fff}
.pg{width:var(--w)}
body[data-mode="fit"] .pg{width:min(820px,92vw)}
body[data-mode="two"] main{flex-direction:row;flex-wrap:wrap;justify-content:center;gap:14px}
body[data-mode="two"] .pg{width:min(calc((820px - 14px)/2),44vw)}
.pg.low{outline:2px dashed #dc2626;outline-offset:2px}
.pg .lowflag{position:absolute;left:8px;top:6px;font-size:11px;font-weight:600;color:#b91c1c;background:#fee2e2;border:1px solid #fecaca;padding:0 6px;border-radius:8px}
.pg i{position:absolute;right:8px;bottom:6px;font-style:normal;font-size:11px;color:#9ca3af;background:rgba(255,255,255,.86);padding:0 6px;border-radius:8px}
@media print{
  body{background:#fff}
  header{display:none}
  main{padding:0;gap:0}
  .pg{box-shadow:none;width:100% !important;page-break-after:always;break-after:page}
  .pg i{display:none}
  .pg .lowflag{display:none}
  .pg.low{outline:0}
  @page{size:${pw}pt ${ph}pt;margin:0}
}
</style></head><body data-mode="fit">
<header><b>${currentName()}</b><span class="meta">${imgs.length} 页 · ${pw}×${ph} pt</span><span class="modes"><button class="on" onclick="setMode('fit')">适宽</button><button onclick="setMode('two')">双栏</button><button onclick="setMode('one')">100%</button></span><span class="meta">（预览不落盘，关掉即可）</span><button onclick="print()">打印</button></header>
<main>${imgs.map((i) => `<div class="pg${i.low ? ' low' : ''}" style="--w:${Math.min(820, i.w)}px">` + (i.low ? `<b class="lowflag">低清 ${i.low} dpi</b>` : '') + `<img src="${i.url}"><i>${i.n} / ${imgs.length}${i.size ? ` · ${sizeKeyLabel(i.size)}` : ''}</i></div>`).join('')}</main>
<script>function setMode(m){document.body.dataset.mode=m;[...document.querySelectorAll('header .modes button')].forEach(b=>b.classList.toggle('on',b.textContent.trim()===({fit:'适宽',two:'双栏',one:'100%'})[m]))}</script>
</body></html>`);
    win.document.close();
    toast(`预览已生成（${imgs.length} 页）`, 'ok');
  } catch (e) {
    hideBar();
    try { win.close(); } catch {}
    toast(`预览失败：${(e && e.message) || e}`);
  }
}

/* 控件接线（重建） */
$('#page-dpi')?.addEventListener('click', (e) => {
  if (!S.pages.length) return;
  if (pageDpi(S.cur)) openLowMenu(e.currentTarget);
  else openExportShrink();
});
$('#btn-range-low')?.addEventListener('click', () => {
  thumbFilter = 'low';
  try { localStorage.setItem('pdfs_thumb_filter', 'low'); } catch {}
  applyThumbFilter();
  toast(`已只显示低清页（${lowPageSet.size} 页）`, 'ok');
});
$('#btn-preview')?.addEventListener('click', () => printPreview());
$('#lowwarn-fix')?.addEventListener('click', () => {
  thumbFilter = 'low';
  try { localStorage.setItem('pdfs_thumb_filter', 'low'); } catch {}
  applyThumbFilter();
  toast('左侧已只显示低清页，可以逐页重扫或换源文件', 'ok');
});
$('#lowwarn-mix')?.addEventListener('click', () => {
  const odd = ((lastSizeMix && lastSizeMix.pages) || []).filter((p) => p.k !== lastSizeMix.first).map((p) => p.n - 1);
  if (!odd.length) return toast('没有混排页');
  S.thumbSel = new Set(odd);
  paintThumbSel();
  showPage(odd[0]);
  toast(`已选中 ${odd.length} 页（第 ${odd.map((i) => i + 1).join('、')} 页），可右键批量处理`, 'ok');
});
$('#lowwarn-fit')?.addEventListener('click', (e) => openFitMenu(e.currentTarget));
$('#lowwarn-close')?.addEventListener('click', () => {
  lowWarnSkip = true;
  const bar = $('#export-lowwarn');
  if (bar) bar.hidden = true;
});
$('#done-close')?.addEventListener('click', () => {
  const bar = $('#export-done');
  if (bar) bar.hidden = true;
});
$('#done-copy')?.addEventListener('click', async () => {
  const bar = $('#export-done');
  const txt = $('#done-text')?.textContent || '';
  if (!txt || !bar) return;
  try { await navigator.clipboard.writeText(txt); toast('已复制导出结果', 'ok'); } catch { toast(txt, 'ok'); }
});
$('#done-mark')?.addEventListener('click', (e) => {
  e.stopPropagation();
  if (!lastDoneMarked || !lastDoneMarked.length) return;
  S.thumbSel = new Set(lastDoneMarked);
  paintThumbSel();
  const first = $('#thumb-list')?.querySelectorAll('.thumb')[lastDoneMarked[0]];
  if (first) first.scrollIntoView({ block: 'nearest' });
  toast(`已在左侧选中打标的那 ${lastDoneMarked.length} 页（右键可导出或另存）`, 'ok');
});
$('#export-done')?.addEventListener('click', (e) => {
  if (e.target.closest('#done-close') || e.target.closest('#done-copy') || e.target.closest('#done-mark')) return;
  const bar = $('#export-done');
  if (bar) bar.hidden = true;
});


/* ---------- 第一百五十五批：上次对比 / 角标右键 / 诊断报告 ---------- */
var lastPrevExport = null;
var lastDoneInfo = null;
var lastDoneMarked = null;

const szTxt = PF.szTxt;

const fmtWhen = PF.fmtWhen;

const arrow = PF.arrow;

function exportHist() {
  try {
    return JSON.parse(localStorage.getItem('pdfs_export_hist') || '[]');
  } catch {
    return [];
  }
}

function clearExportHist() {
  try { localStorage.removeItem('pdfs_export_hist'); } catch { /* 隐私模式忽略 */ }
  try { localStorage.removeItem('pdfs_last_export'); } catch { /* 同上 */ }
  lastPrevExport = null;
  const btn = $('#done-prev');
  if (btn) btn.hidden = true;
  toast('导出历史已清空', 'ok');
}

async function showExportDiff(idx = -1) {
  const hist = exportHist();
  const prev = idx >= 0 ? hist[idx] : lastPrevExport;
  const cur = lastDoneInfo || {};
  if (!prev || !prev.pages) {
    toast('还没有上一次导出记录', 'warn');
    return;
  }
  const lines = [];
  lines.push('上次：' + fmtWhen(prev.at) + '（' + (prev.name || '未命名') + '）');
  lines.push('页数　' + arrow(prev.pages, cur.pages || 0, ' 页'));
  lines.push('体积　' + arrow(szTxt(prev.bytes || 0), szTxt(cur.actual || 0), ''));
  lines.push('低清　' + arrow(prev.low || 0, cur.low || 0, ' 页'));
  lines.push('纸张混排　' + arrow(prev.mix || 0, cur.mix || 0, ' 页'));
  lines.push('批注　' + arrow(prev.annots || 0, cur.annots || 0, ' 条'));
  const others = hist.slice(0, 5);
  if (others.length > 1) {
    lines.push('');
    lines.push('最近导出：');
    others.forEach((h, i) => {
      lines.push('  ' + (i + 1) + '. ' + fmtWhen(h.at) + '　' + h.pages + ' 页　' + szTxt(h.bytes || 0)
        + (h.low ? '　低清 ' + h.low : '') + (h.mix ? '　混排 ' + h.mix : ''));
    });
  }
  const okBtn = $('#dialog-ok');
  const cancelBtn = $('#dialog-cancel');
  const oldOk = okBtn ? okBtn.textContent : '';
  const oldCancel = cancelBtn ? cancelBtn.textContent : '';
  if (okBtn) okBtn.textContent = '知道了';
  if (cancelBtn) cancelBtn.textContent = '关闭';
  try {
    await confirmDialog('和上一次导出对比', lines.join(chr10()));
  } finally {
    if (okBtn) okBtn.textContent = oldOk;
    if (cancelBtn) cancelBtn.textContent = oldCancel;
  }
}

function openDoneMenu(anchor) {
  document.querySelectorAll('.ctx-menu').forEach((m) => { if (m.id !== 'thumb-menu') m.remove(); });
  if (!anchor) return;
  const hist = exportHist();
  const el = document.createElement('div');
  el.className = 'ctx-menu';
  document.body.appendChild(el);
  const items = [{ group: '导出对比' }];
  items.push({ text: '和上一次导出对比', run: () => showExportDiff() });
  hist.slice(0, 5).forEach((h, i) => {
    items.push({
      text: fmtWhen(h.at) + ' · ' + h.pages + ' 页 · ' + szTxt(h.bytes || 0),
      run: () => showExportDiff(i)
    });
  });
  if (hist.length) {
    items.push({ group: '历史' });
    items.push({ text: '清空导出历史', run: () => clearExportHist() });
  }
  const r = anchor.getBoundingClientRect();
  setTimeout(() => renderCtxMenu(el, items, r.left, r.bottom + 4), 0);
}

function openBadgeMenu(anchor, kind, i) {
  document.querySelectorAll('.ctx-menu').forEach((m) => { if (m.id !== 'thumb-menu') m.remove(); });
  const el = document.createElement('div');
  el.className = 'ctx-menu';
  document.body.appendChild(el);
  const items = [];
  if (kind === 'pn') {
    items.push({ group: '页码：从这里开始' });
    items.push({ text: '从第 ' + (i + 1) + ' 页开始编号', run: () => {
      const inp = $('#pn-from');
      if (inp) { inp.value = String(i + 1); inp.dispatchEvent(new Event('change', { bubbles: true })); }
      refreshBadges();
      toast('页码从第 ' + (i + 1) + ' 页开始编号', 'ok');
    } });
    items.push({ text: '恢复从第 1 页起', run: () => {
      const inp = $('#pn-from');
      if (inp) { inp.value = '1'; inp.dispatchEvent(new Event('change', { bubbles: true })); }
      refreshBadges();
      toast('页码已恢复从第 1 页起', 'ok');
    } });
  } else if (kind === 'nb') {
    const total = S.pages.length;
    const cur = parseRange(($('#bates-range')?.value || '').trim(), total);
    const base = cur.length && cur.length < total ? cur : [...Array(total).keys()];
    const setRng = (idxs, msg) => {
      const inp = $('#bates-range');
      if (inp) { inp.value = rangeToText(idxs); inp.dispatchEvent(new Event('change', { bubbles: true })); }
      refreshBadges();
      toast(msg, 'ok');
    };
    items.push({ group: '贝茨范围：第 ' + (i + 1) + ' 页不编号' });
    items.push({ text: '把第 ' + (i + 1) + ' 页补进编号', run: () => setRng([...base, i], '第 ' + (i + 1) + ' 页已补进贝茨编号范围') });
    items.push({ text: '整份文档都编号（清空范围）', run: () => {
      const inp = $('#bates-range');
      if (inp) { inp.value = ''; inp.dispatchEvent(new Event('change', { bubbles: true })); }
      refreshBadges();
      toast('贝茨改成整份文档编号', 'ok');
    } });
    items.push({ text: '只看范围外的页', run: () => {
      thumbFilter = 'nobates';
      localStorage.setItem('pdfs_thumb_filter', 'nobates');
      const sel = $('#thumb-filter');
      if (sel) sel.value = 'nobates';
      applyThumbFilter();
      toast('左侧已只显示贝茨范围外的页', 'ok');
    } });
  } else if (kind === 'low') {
    items.push({ group: '低清页（' + (pageDpi(i) || '—') + ' dpi）' });
    items.push({ text: '只看低清页', run: () => { thumbFilter = 'low'; localStorage.setItem('pdfs_thumb_filter', 'low'); const sel = $('#thumb-filter'); if (sel) sel.value = 'low'; applyThumbFilter(); toast('左侧已只显示低清页', 'ok'); } });
    items.push({ text: '复制低清页清单', run: () => copyLowList() });
    items.push({ text: '打开导出面板压到 150 dpi', run: () => openExportShrink() });
  } else {
    const dims = sizeKeyDims(sizeMarkCache && sizeMarkCache.get(i));
    const label = sizeKeyLabel(sizeMarkCache && sizeMarkCache.get(i));
    items.push({ group: '纸张：' + (label || '—') });
    items.push({ text: '选中所有这一纸型的页', run: () => selectSameSize(i) });
    if (dims) items.push({ text: '把其它页统一到 ' + label + '…', run: () => unifyPageSizes({ width: dims.width, height: dims.height, name: label }, fitMode) });
  }
  const r = anchor.getBoundingClientRect();
  setTimeout(() => renderCtxMenu(el, items, r.left, r.bottom + 4), 0);
}

async function buildDiagnose() {
  const list = S.pages;
  if (!list.length) {
    toast('先打开一份 PDF', 'err');
    return '';
  }
  const rng = parseRange($('#wm-range')?.value || '', list.length);
  const range = rng.length ? rng : list.map((_, i) => i);
  const mix = await rangeSizeMix(range, list);
  const low = lowWarnPages(range, list);
  const rows = collectAnnotRows(false);
  const openN = rows.filter((r) => !r.resolved).length;
  const parts = [];
  parts.push('【' + (currentName() || '未命名') + '】');
  parts.push('页数：' + list.length + '（导出范围 ' + range.length + ' 页）');
  parts.push('首页纸张：' + (mmOfKey(mix.first) || mix.first || '—'));
  const kinds = (mix.list || []).map(([k, n]) => (sizeKeyLabel(k) || mmOfKey(k) || k) + ' ' + n + ' 页').join('、');
  parts.push('纸张构成：' + (kinds || '单一'));
  parts.push('纸张混排：' + (mix.diff ? mix.diff + ' 页（第 ' + (mix.pages || []).filter((p) => p.k !== mix.first).map((p) => p.n).join('、') + ' 页）' : '无'));
  parts.push('低于 150 dpi：' + (low.length ? low.length + ' 页（第 ' + low.map((i) => i + 1).join('、') + ' 页）' : '无'));
  /* 逐页清晰度：最多列 8 页，读不到就写矢量页 */
  parts.push('每页清晰度（前 8 页）：');
  for (const i of range.slice(0, 8)) {
    const sp = list[i];
    try {
      const doc = await getPdf(sp.docId);
      const page = await doc.getPage(sp.index + 1);
      const rot = normRot(page.rotate + (sp.extraRot || 0));
      const info = await V.imageDpi(page, rot);
      parts.push('  第 ' + (i + 1) + ' 页：' + (info && info.dpi ? info.dpi + ' dpi（' + info.pxW + '×' + info.pxH + ' px）' : '无位图（矢量页）'));
    } catch {
      parts.push('  第 ' + (i + 1) + ' 页：读取失败');
    }
  }
  if (range.length > 8) parts.push('  …另有 ' + (range.length - 8) + ' 页未列出');
  parts.push('批注：' + rows.length + ' 条，其中未解决 ' + openN + ' 条');
  const est = $('#export-sum')?.textContent || '';
  if (est && est !== '—') parts.push('导出设置：' + est);
  const tips = [];
  if (low.length) tips.push('· 低清 ' + low.length + ' 页：重扫这些页或换更高分辨率的源文件（压缩帮不了低于 150 dpi 的页）');
  if (mix.diff) tips.push('· 纸张混排 ' + mix.diff + ' 页：用「统一成首页尺寸」把纸型拉齐，避免打印错位');
  if (openN) tips.push('· 未解决批注 ' + openN + ' 条：先标「已解决」，或关掉「导出前检查」');
  const curDpi = exportImgDpi && exportImgDpi.dpi;
  if (curDpi && curDpi > 180) {
    const save = Math.round((1 - Math.pow(150 / curDpi, 2)) * 100);
    tips.push('· 第 ' + (exportPrevPages[exportPrevAt] || 1) + ' 页图像 ' + curDpi + ' dpi：压到 150 dpi 可省约 ' + save + '% 像素，打印看不出差别');
  }
  if (low.length) {
    const ds = low.map((i) => pageDpi(i)).filter((d) => d > 0);
    if (ds.length) {
      const need = Math.max(...ds);
      tips.push('· 低清页最高只有 ' + need + ' dpi：要打 150 dpi 得重扫（放大 ' + Math.ceil((150 / need) * 10) / 10 + ' 倍）');
    }
  }
  if (!tips.length) tips.push('· 没有发现需要处理的问题，可以直接导出');
  parts.push('建议动作：');
  for (const t of tips) parts.push(t);
  const hist = exportHist().slice(0, 3);
  if (hist.length) {
    parts.push('');
    parts.push('最近导出：');
    hist.forEach((h, i) => {
      parts.push('  ' + (i + 1) + '. ' + fmtWhen(h.at) + '　' + h.pages + ' 页　' + szTxt(h.bytes || 0)
        + (h.low ? '　低清 ' + h.low : '') + (h.mix ? '　混排 ' + h.mix : ''));
    });
  }
  parts.push('');
  parts.push('生成时间：' + fmtWhen(Date.now()));
  return parts.join(chr10());
}

async function copyDiagnose() {
  const txt = await buildDiagnose();
  if (!txt) return;
  let ok = false;
  try { await navigator.clipboard.writeText(txt); ok = true; } catch (e1) {
    const ta = document.createElement('textarea');
    ta.value = txt;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { ok = document.execCommand('copy'); } catch (e2) { ok = false; }
    ta.remove();
  }
  toast(ok ? '诊断结论已复制（' + txt.length + ' 字）' : '复制失败，可用「导出 .txt」另存', ok ? 'ok' : 'err');
}

async function saveDiagnoseTxt() {
  const txt = await buildDiagnose();
  if (!txt) return;
  download(new Blob([txt], { type: 'text/plain;charset=utf-8' }), baseName(currentName(), '-体检.txt'));
  toast('体检报告已保存（' + txt.length + ' 字）', 'ok');
}

/** 结构化体检结果：给批量比对 / 脚本用，比 txt 好解析 */
async function buildDiagnoseJson() {
  const list = S.pages;
  if (!list.length) {
    toast('先打开一份 PDF', 'err');
    return null;
  }
  const rng = parseRange($('#wm-range')?.value || '', list.length);
  const range = rng.length ? rng : list.map((_, i) => i);
  const mix = await rangeSizeMix(range, list);
  const low = lowWarnPages(range, list);
  const rows = collectAnnotRows(false);
  const perPage = [];
  for (const i of range.slice(0, 40)) {
    const sp = list[i];
    try {
      const doc = await getPdf(sp.docId);
      const page = await doc.getPage(sp.index + 1);
      const rot = normRot(page.rotate + (sp.extraRot || 0));
      const info = await V.imageDpi(page, rot);
      perPage.push({
        page: i + 1,
        dpi: (info && info.dpi) || 0,
        pxW: (info && info.pxW) || 0,
        pxH: (info && info.pxH) || 0,
        size: await sizeKeyAt(i),
        doc: (S.docs.get(sp.docId) || {}).name || '',
        sourceBytes: ((S.docs.get(sp.docId) || {}).bytes || []).length || 0,
        diff: diffMarks.has(i) ? { kind: diffMarks.get(i), why: diffWhy.get(i) || '' } : null
      });
    } catch {
      perPage.push({ page: i + 1, dpi: 0, pxW: 0, pxH: 0, size: 'x', doc: '', sourceBytes: 0, diff: null });
    }
  }
  return {
    name: currentName() || '未命名',
    pages: list.length,
    range: range.map((i) => i + 1),
    mix: { first: mix.first, diff: mix.diff, kinds: mix.list },
    low: low.map((i) => i + 1),
    diff: {
      total: diffMarks.size,
      worse: [...diffMarks.values()].filter((k) => k === 'worse').length,
      better: [...diffMarks.values()].filter((k) => k === 'better').length,
      pages: [...diffMarks.keys()].map((i) => i + 1)
    },
    perPage,
    annots: { total: rows.length, open: rows.filter((r) => !r.resolved).length },
    exportSum: $('#export-sum')?.textContent || '',
    hist: exportHist(),
    at: Date.now()
  };
}

async function saveDiagnoseJson() {
  const data = await buildDiagnoseJson();
  if (!data) return;
  download(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8' }), baseName(currentName(), '-体检.json'));
  toast('体检数据已保存（' + data.perPage.length + ' 页明细）', 'ok');
}

var lastDiagCompare = null;

const compareDiagnose = (old, cur) => PF.compareDiag(old, cur);

/* 第一百六十二批：把比对结果摊成「哪一页变差 / 哪一页改善」 */
function applyDiffMarks(rows) {
  if (diffMarks.size) diffPrev = { name: currentName(), marks: [...diffMarks.entries()].map(([i, k]) => [i, k, diffWhy.get(i) || '']) };
  diffMarks.clear();
  diffWhy.clear();
  for (const [i, kind, why] of H.diffMarksOf(rows, S.pages.length)) {
    diffMarks.set(i, kind);
    if (why) diffWhy.set(i, why);
  }
  saveDiffMarks();
  refreshBadges();
  updatePageDiff();
  markDirty();
  if (diffMarks.size) {
    const worse = [...diffMarks.values()].filter((k) => k === 'worse').length;
    toast(`已标出 ${diffMarks.size} 页差异（变差 ${worse} 页）`, worse ? 'err' : 'ok');
  }
}

async function importDiagnoseJson() {
  const inp = document.createElement('input');
  inp.type = 'file';
  inp.accept = '.json,application/json';
  inp.addEventListener('change', async () => {
    const file = inp.files && inp.files[0];
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      if (!data || !Array.isArray(data.perPage) || !Number.isFinite(data.pages)) throw new Error('缺少 pages / perPage 字段');
      const cur = await buildDiagnoseJson();
      if (!cur) return;
      const rows = compareDiagnose(data, cur);
      lastDiagCompare = { file: file.name, at: Date.now(), rows };
      applyDiffMarks(rows);
      const lines = ['文件：' + data.name + ' → ' + cur.name];
      lines.push('之前：' + data.pages + ' 页；现在：' + cur.pages + ' 页');
      lines.push('低清页：' + ((data.low || []).join('、') || '无') + ' → ' + ((cur.low || []).join('、') || '无'));
      lines.push(rows.length ? '' : '所有指标一致，没有变化。');
      for (const r of rows.slice(0, 60)) lines.push(r.name + '：' + r.before + ' → ' + r.after + '（' + r.change + '）');
      if (rows.length > 60) lines.push('…另有 ' + (rows.length - 60) + ' 项变化');
      await confirmDialog('体检 JSON 比对', lines.join(chr10()));
    } catch (e) {
      toast('JSON 读取失败：' + ((e && e.message) || e), 'err');
    }
  });
  inp.click();
}

async function saveDiagCompareCsv() {
  if (!lastDiagCompare || !lastDiagCompare.rows.length) return toast('没有比对结果');
  const q = (v) => '"' + String(v).replace(/"/g, '""') + '"';
  const lines = ['项目,之前,现在,变化'];
  for (const r of lastDiagCompare.rows) lines.push([r.name, r.before, r.after, r.change].map(q).join(','));
  download(new Blob([String.fromCharCode(239, 187, 191) + lines.join(chr10())], { type: 'text/csv;charset=utf-8' }), baseName(currentName(), '-体检比对.csv'));
  toast('比对结果已导出（' + lastDiagCompare.rows.length + ' 项变化）', 'ok');
}

function openDiagMenu(anchor) {
  document.querySelectorAll('.ctx-menu').forEach((m) => { if (m.id !== 'thumb-menu') m.remove(); });
  if (!anchor) return;
  const el = document.createElement('div');
  el.className = 'ctx-menu';
  document.body.appendChild(el);
  const items = [
    { group: '导出体检' },
    { text: '复制诊断文本', run: () => copyDiagnose() },
    { text: '另存为 .txt…', run: () => saveDiagnoseTxt() },
    { text: '另存为 .json…', run: () => saveDiagnoseJson() },
    { text: '导入 .json 比对…', run: () => importDiagnoseJson() }
  ];
  if (lastDiagCompare && lastDiagCompare.rows.length) {
    items.push({ text: '比对结果导出 CSV…', run: () => saveDiagCompareCsv() });
  }
  if (diffMarks.size) {
    items.push({ text: '比对标记导出 CSV…', run: () => saveDiffCsv() });
    items.push({ text: '比对报告（PDF）…', run: () => saveDiffPdf() });
    items.push({ text: '差异清单导出 Markdown…', run: () => saveDiffMd() });
    items.push({ text: '差异包（Markdown + 缩略图 zip）…', run: () => saveDiffZip() });
    items.push({ text: `清除比对标记（${diffMarks.size} 页）`, run: () => clearDiffMarks() });
  }
  if (diffPrev && diffPrev.name === currentName()) {
    items.push({ text: `恢复上一版标记（${diffPrev.marks.length} 页）`, run: () => restorePrevDiffMarks() });
  }
  if (exportHist().length) {
    items.push({ group: '历史' });
    items.push({ text: '清空导出历史', run: () => clearExportHist() });
  }
  const r = anchor.getBoundingClientRect();
  setTimeout(() => renderCtxMenu(el, items, r.left, r.bottom + 4), 0);
}

$('#done-prev')?.addEventListener('click', (e) => { e.stopPropagation(); openDoneMenu($('#done-prev')); });
$('#btn-diagnose')?.addEventListener('click', () => openDiagMenu($('#btn-diagnose')));
$('#thumb-list')?.addEventListener('contextmenu', (e) => {
  const badge = e.target.closest('.tb.size, .tb.low, .tb.pn, .tb.nb');
  if (!badge) return;
  const th = badge.closest('.thumb');
  const i = th ? +th.dataset.i : -1;
  if (!(i >= 0)) return;
  e.preventDefault();
  e.stopPropagation();
  openBadgeMenu(badge, badge.classList.contains('nb') ? 'nb' : badge.classList.contains('pn') ? 'pn' : badge.classList.contains('low') ? 'low' : 'size', i);
}, true);
