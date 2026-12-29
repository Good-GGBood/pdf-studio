import { PDFDocument, PDFName, PDFDict, PDFArray, PDFNumber, PDFHexString, rgb, pushGraphicsState, popGraphicsState, rectangle, clip, endPath } from '@cantoo/pdf-lib';
import * as fontkitNs from '@cantoo/fontkit';
import { fontBytes, hexToRgb } from './exporter.js';
import { saveEncrypted } from './encrypted-save.js';

const fontkit = fontkitNs.default || fontkitNs;

export const MM = 2.8346456693;
export const SIZES = {
  A3: [841.89, 1190.55],
  A4: [595.28, 841.89],
  A5: [419.53, 595.28],
  B5: [498.9, 708.66],
  Letter: [612, 792],
  Legal: [612, 1008]
};

export function loadDoc(bytes, password) {
  const opt = { updateMetadata: false };
  if (password) opt.password = password;
  else opt.ignoreEncryption = true;
  return PDFDocument.load(bytes, opt);
}

async function withFont(doc) {
  doc.registerFontkit(fontkit);
  return doc.embedFont(await fontBytes(), { subset: true });
}

/* ================= 文档体检：字体 / 图片 / 页面尺寸 ================= */
const asDict = (o) => (o && typeof o.get === 'function' ? o : null);
const deref = (ctx, o) => asDict(ctx.lookup(o));
const asName = (v) => { try { return v && v.asString ? v.asString().replace(/^\//, '') : ''; } catch { return ''; } };

export async function auditPdf(bytes, password) {
  const doc = await loadDoc(bytes, password);
  const ctx = doc.context;
  const fonts = new Map();
  const sizes = new Map();
  let images = 0;

  // 复合字体：Type0 只是外壳，真正的字库在 DescendantFonts 里，统计时合并成一条
  const descRefs = new Set();
  const descType = new Map();
  const fontRefs = new Map();   // 字体对象 ref -> 字体条目（用于统计使用页）
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    const d = obj && obj.dict && typeof obj.dict.get === 'function' ? obj.dict : asDict(obj);
    if (!d) continue;
    if (asName(d.get(PDFName.of('Type'))) !== 'Font') continue;
    if (asName(d.get(PDFName.of('Subtype'))) !== 'Type0') continue;
    const df = d.get(PDFName.of('DescendantFonts'));
    if (!df || typeof df.size !== 'function') continue;
    for (let i = 0; i < df.size(); i++) {
      const r = df.get(i);
      const dd = deref(ctx, r);
      descRefs.add(String(r));
      if (dd) descType.set(String(r), asName(dd.get(PDFName.of('Subtype'))) || 'CID');
    }
  }

  const addFont = (dict, ref) => {
    const base = asName(dict.get(PDFName.of('BaseFont'))) || '(未命名)';
    let type = asName(dict.get(PDFName.of('Subtype'))) || '-';
    let desc = deref(ctx, dict.get(PDFName.of('FontDescriptor')));
    if (!desc) {
      const df = dict.get(PDFName.of('DescendantFonts'));
      if (df && typeof df.size === 'function' && df.size() > 0) {
        const raw = df.get(0);
        const d0 = deref(ctx, raw);
        if (d0) {
          desc = deref(ctx, d0.get(PDFName.of('FontDescriptor')));
          const st = descType.get(String(raw));
          if (st) type = `${type}/${st}`;
        }
      }
    }
    const embedded = !!(desc && (desc.get(PDFName.of('FontFile')) || desc.get(PDFName.of('FontFile2')) || desc.get(PDFName.of('FontFile3'))));
    // 子集标记：Adobe 惯例 ABCDEF+Name；pdf-lib 子集化用 Name-1234 后缀
    const subset = /^[A-Z]{6}\+/.test(base) || /-\d{3,6}$/.test(base);
    const key = `${base}|${type}|${embedded}`;
    const cur = fonts.get(key) || { name: base, type, embedded, subset, count: 0, pages: [] };
    cur.count++;
    fonts.set(key, cur);
    if (ref) fontRefs.set(String(ref), cur);
  };

  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    // 字体是普通字典；图片是 stream，字典挂在 .dict 上
    const d = obj && obj.dict && typeof obj.dict.get === 'function' ? obj.dict : asDict(obj);
    if (!d) continue;
    const t = asName(d.get(PDFName.of('Type')));
    if (t === 'Font') {
      if (!descRefs.has(String(ref))) addFont(d, ref);
    } else if (t === 'XObject' && asName(d.get(PDFName.of('Subtype'))) === 'Image') images++;
  }

  // 每页 Resources/Font 里引用了哪些字体 → 该字体的使用页（1 基，连续页合并成区间）
  doc.getPages().forEach((pg, i) => {
    const res = pg.node.Resources();
    const fd = res ? deref(ctx, res.get(PDFName.of('Font'))) : null;
    if (!fd || typeof fd.entries !== 'function') return;
    for (const [, v] of fd.entries()) {
      const e = fontRefs.get(String(v));
      if (!e) continue;
      if (!e.pages.length || e.pages[e.pages.length - 1] !== i + 1) e.pages.push(i + 1);
    }
  });

  for (const pg of doc.getPages()) {
    const { width, height } = pg.getSize();
    const label = `${Math.round(width)} × ${Math.round(height)} pt`;
    sizes.set(label, (sizes.get(label) || 0) + 1);
  }

  return {
    pages: doc.getPageCount(),
    bytes: bytes.length,
    encrypted: !!doc.isEncrypted,
    images,
    sizes: [...sizes].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count),
    fonts: [...fonts.values()].sort((a, b) => b.count - a.count)
  };
}

/* ================= 图片 → PDF ================= */
function toPng(u8, mime) {
  return new Promise((res, rej) => {
    const url = URL.createObjectURL(new Blob([u8], { type: mime || 'image/*' }));
    const img = new Image();
    img.onload = () => {
      const cv = document.createElement('canvas');
      cv.width = img.naturalWidth;
      cv.height = img.naturalHeight;
      const cx = cv.getContext('2d');
      cx.fillStyle = '#fff';
      cx.fillRect(0, 0, cv.width, cv.height);
      cx.drawImage(img, 0, 0);
      URL.revokeObjectURL(url);
      cv.toBlob(async (b) => res(new Uint8Array(await b.arrayBuffer())), 'image/png');
    };
    img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('图片解码失败')); };
    img.src = url;
  });
}

export async function embedImage(doc, u8, mime) {
  if (/png/i.test(mime)) { try { return await doc.embedPng(u8); } catch { /* 落到转换 */ } }
  if (/jpe?g/i.test(mime)) { try { return await doc.embedJpg(u8); } catch { /* 落到转换 */ } }
  return doc.embedPng(await toPng(u8, mime));
}

/** items: [{ bytes, type }] → 每张图一页 */
export async function imagesToPdf(items, { size = 'A4', mode = 'fit' } = {}) {
  const out = await PDFDocument.create();
  const [W, H] = SIZES[size] || SIZES.A4;
  for (const it of items) {
    const img = await embedImage(out, it.bytes, it.type);
    if (mode === 'auto') {
      const p = out.addPage([img.width, img.height]);
      p.drawImage(img, { x: 0, y: 0, width: img.width, height: img.height });
    } else {
      const p = out.addPage([W, H]);
      const s = Math.min(W / img.width, H / img.height);
      const w = img.width * s;
      const h = img.height * s;
      p.drawImage(img, { x: (W - w) / 2, y: (H - h) / 2, width: w, height: h });
    }
  }
  return out.save({ useObjectStreams: true });
}

/* ================= 页面裁剪 ================= */
/** mm: {top,right,bottom,left}；indices 为空 = 全部页 */
export async function cropPdf(bytes, mm, indices = null) {
  const doc = await loadDoc(bytes);
  doc.getPages().forEach((p, i) => {
    if (indices && !indices.includes(i)) return;
    const { width: w, height: h } = p.getSize();
    const l = Math.max(0, mm.left * MM);
    const r = Math.max(0, mm.right * MM);
    const t = Math.max(0, mm.top * MM);
    const b = Math.max(0, mm.bottom * MM);
    const cw = Math.max(20, w - l - r);
    const ch = Math.max(20, h - t - b);
    p.setCropBox(l, b, cw, ch);
  });
  return doc.save({ useObjectStreams: true });
}

/* ================= 页面尺寸 / 加白边 ================= */
/** mode: fit（缩放适应）/ center（原尺寸居中，等于加白边） */
export async function resizePdf(bytes, { width, height, mode = 'fit' }) {
  const src = await loadDoc(bytes);
  const out = await PDFDocument.create();
  for (const sp of src.getPages()) {
    const pw = sp.getWidth();
    const ph = sp.getHeight();
    const np = out.addPage([width, height]);
    // 空白页没有 Contents 流，embedPage 会抛 MissingPageContentsEmbeddingError → 保留空白页
    if (!sp.node.Contents()) continue;
    const emb = await out.embedPage(sp);
    if (mode === 'center') {
      np.drawPage(emb, { x: (width - pw) / 2, y: (height - ph) / 2, width: pw, height: ph });
    } else {
      const s = Math.min(width / pw, height / ph);
      const dw = pw * s;
      const dh = ph * s;
      np.drawPage(emb, { x: (width - dw) / 2, y: (height - dh) / 2, width: dw, height: dh });
    }
  }
  return out.save({ useObjectStreams: true });
}

/* ================= 统一页面尺寸 ================= */
/** mode: mode=最常见尺寸 / first=第一页尺寸；fit: fit=缩放适应 / center=原尺寸居中加白边 */
export async function unifySizes(bytes, { mode = 'mode', fit = 'fit' } = {}) {
  const doc = await loadDoc(bytes);
  const dims = doc.getPages().map((p) => [Math.round(p.getWidth() * 10) / 10, Math.round(p.getHeight() * 10) / 10]);
  if (!dims.length) throw new Error('文档没有页面');
  let target;
  if (mode === 'first') target = dims[0];
  else {
    const counts = new Map();
    dims.forEach((d, i) => {
      const k = d.join('x');
      const cur = counts.get(k) || { d, n: 0, at: i };
      cur.n += 1;
      counts.set(k, cur);
    });
    target = [...counts.values()].sort((a, b) => b.n - a.n || a.at - b.at)[0].d;
  }
  const off = dims.filter((d) => d[0] !== target[0] || d[1] !== target[1]).length;
  if (!off) return { bytes, changed: 0, width: target[0], height: target[1], total: dims.length };
  const out = await resizePdf(bytes, { width: target[0], height: target[1], mode: fit });
  return { bytes: out, changed: off, width: target[0], height: target[1], total: dims.length };
}

/* ================= 栅格化重建（压缩） ================= */
/** items: [{ bytes(jpeg), w, h }] */
export async function pdfFromJpegs(items) {
  const out = await PDFDocument.create();
  for (const it of items) {
    const img = await out.embedJpg(it.bytes);
    const p = out.addPage([it.w, it.h]);
    p.drawImage(img, { x: 0, y: 0, width: it.w, height: it.h });
  }
  return out.save({ useObjectStreams: true });
}

/* ================= 图片瘦身（保留文字层） ================= */
/** 把页面里过大的 JPEG 图按目标 DPI 重采样，文字/矢量/书签/链接全部保留 */
/** Extend the visible box in place. Embedding a page in a new PDF loses
 * its rotation, form fields, internal destinations, outline and attachments.
 * Coordinates of existing content and annotation rectangles stay unchanged. */
export async function addGutter(bytes, { side = 'left', mm = 0, only = null, password = '' } = {}) {
  const gap = mm * MM;
  if (!(gap > 0) || !Number.isFinite(gap) || only?.length === 0) return { bytes, pages:0 };
  const doc = await loadDoc(bytes, password);
  const want = only ? new Set(only) : null;
  const edges = ['left', 'bottom', 'right', 'top'];
  let pages = 0;
  for (const [i, page] of doc.getPages().entries()) {
    if (want && !want.has(i)) continue;
    const requested = side === 'alternate' ? (i % 2 ? 'right' : 'left') : side;
    const turn = Math.round(page.getRotation().angle / 90);
    const edge = edges[((edges.indexOf(requested) + turn) % 4 + 4) % 4];
    const media = page.getMediaBox(), crop = page.getCropBox();
    const x = Math.max(media.x, crop.x), y = Math.max(media.y, crop.y);
    const w = Math.min(media.x + media.width, crop.x + crop.width) - x;
    const h = Math.min(media.y + media.height, crop.y + crop.height) - y;
    if (w <= 0 || h <= 0) throw new Error('第 ' + (i+1) + ' 页的裁切框无效。');

    // The new strip must not reveal marks previously outside the CropBox.
    if (page.node.Contents()) {
      page.node.normalize();
      const ref = ops => doc.context.register(doc.context.contentStream(ops));
      const ok = page.node.wrapContentStreams(
        ref([pushGraphicsState(), rectangle(x,y,w,h), clip(), endPath()]),
        ref([popGraphicsState()])
      );
      if (!ok) throw new Error('第 ' + (i+1) + ' 页无法安全扩边。');
    }
    const box = [
      edge === 'left' ? x-gap : x, edge === 'bottom' ? y-gap : y,
      w + (edge === 'left' || edge === 'right' ? gap : 0),
      h + (edge === 'top' || edge === 'bottom' ? gap : 0)
    ];
    page.setMediaBox(...box);
    page.setCropBox(...box);
    pages++;
  }
  return { bytes:pages ? await doc.save({ updateFieldAppearances:false }) : bytes, pages };
}

/* 把尺寸不一致的页缩放并居中到目标纸张（只动尺寸不同的页，其它页原样拷贝） */
export async function fitPagesToSize(bytes, { width, height, pages = null, password = '', mode = 'contain' } = {}) {
  if (!(width > 0) || !(height > 0)) return { bytes, pages: 0 };
  const src = await loadDoc(bytes, password);
  const out = await PDFDocument.create();
  const total = src.getPageCount();
  const want = pages ? new Set(pages.filter((i) => i >= 0 && i < total)) : null;
  let done = 0;
  for (let i = 0; i < total; i++) {
    const page = src.getPage(i);
    const w = page.getWidth();
    const h = page.getHeight();
    const same = Math.abs(w - width) <= 3 && Math.abs(h - height) <= 3;
    if (same || (want && !want.has(i))) {
      const [c] = await out.copyPages(src, [i]);
      out.addPage(c);
      continue;
    }
    const emb = await out.embedPage(page);
    const k = mode === 'cover' ? Math.max(width / w, height / h) : Math.min(width / w, height / h);
    const np = out.addPage([width, height]);
    np.drawPage(emb, {
      x: (width - w * k) / 2,
      y: (height - h * k) / 2,
      xScale: k,
      yScale: k
    });
    done++;
  }
  return { bytes: await out.save(), pages: done };
}

export async function shrinkImages(bytes, { dpi = 150, quality = 0.72, password = '' } = {}) {
  const doc = await loadDoc(bytes, password);
  const xobjs = (page) => {
    const res = page.node.Resources();
    return res ? res.lookup(PDFName.of('XObject'), PDFDict) : null;
  };
  const cand = new Map();
  const tried = new Set();
  let skipped = 0;
  for (const page of doc.getPages()) {
    const xo = xobjs(page);
    if (!xo) continue;
    const targetW = Math.max(64, Math.round((dpi / 72) * page.getWidth()));
    for (const [, ref] of xo.entries()) {
      const key = String(ref);
      if (tried.has(key)) continue;
      tried.add(key);
      let stream = null;
      try { stream = doc.context.lookup(ref); } catch { continue; }
      if (!stream || !stream.dict) continue;
      const sub = stream.dict.get(PDFName.of('Subtype'));
      if (!sub || String(sub) !== '/Image') continue;
      const filt = stream.dict.get(PDFName.of('Filter'));
      if (!filt || String(filt) !== '/DCTDecode') continue;
      if (stream.dict.get(PDFName.of('SMask'))) continue;
      const wv = stream.dict.get(PDFName.of('Width'));
      const iw = wv && wv.asNumber ? wv.asNumber() : 0;
      if (!iw || iw <= targetW) continue;
      const raw = stream.contents;
      if (!raw || !raw.length) continue;
      try {
        const bmp = await createImageBitmap(new Blob([raw], { type: 'image/jpeg' }));
        const cw = targetW;
        const ch = Math.max(1, Math.round((bmp.height * targetW) / bmp.width));
        const cv = document.createElement('canvas');
        cv.width = cw; cv.height = ch;
        const g = cv.getContext('2d');
        g.imageSmoothingEnabled = true;
        g.imageSmoothingQuality = 'high';
        g.drawImage(bmp, 0, 0, cw, ch);
        if (bmp.close) bmp.close();
        const blob = await new Promise((r) => cv.toBlob(r, 'image/jpeg', quality));
        const nb = new Uint8Array(await blob.arrayBuffer());
        if (nb.length >= raw.length) { skipped++; continue; }
        const img = await doc.embedJpg(nb);
        cand.set(key, { ref, newRef: img.ref, saved: raw.length - nb.length });
      } catch (e) { skipped++; }
    }
  }
  if (!cand.size) return { bytes, touched: 0, skipped, savedBytes: 0 };
  for (const page of doc.getPages()) {
    const xo = xobjs(page);
    if (!xo) continue;
    for (const [name, ref] of xo.entries()) {
      const hit = cand.get(String(ref));
      if (hit) xo.set(name, hit.newRef);
    }
  }
  let savedBytes = 0;
  for (const hit of cand.values()) {
    savedBytes += hit.saved;
    try { doc.context.delete(hit.ref); } catch (e) { /* 引用还在就留着 */ }
  }
  return { bytes: await doc.save({ useObjectStreams: true }), touched: cand.size, skipped, savedBytes };
}

/* ================= 文档属性 ================= */
export async function setMeta(bytes, meta = {}) {
  const doc = await loadDoc(bytes, meta.password);
  if (meta.title != null) doc.setTitle(String(meta.title));
  // 创建/修改时间：面板里显式给了就写回去（save 不会覆盖已设置的 CreationDate）
  if (meta.created) {
    const d = meta.created instanceof Date ? meta.created : new Date(meta.created);
    if (!Number.isNaN(d.getTime())) doc.setCreationDate(d);
  }
  if (meta.modified) {
    const d = meta.modified instanceof Date ? meta.modified : new Date(meta.modified);
    if (!Number.isNaN(d.getTime())) doc.setModificationDate(d);
  }
  if (meta.author != null) doc.setAuthor(String(meta.author));
  if (meta.subject != null) doc.setSubject(String(meta.subject));
  if (meta.keywords != null) {
    const list = String(meta.keywords).split(/[,，;；\s]+/).filter(Boolean);
    doc.setKeywords(list);
  }
  if (meta.creator != null) doc.setCreator(String(meta.creator));
  return doc.save({ useObjectStreams: true });
}

export async function getMeta(bytes) {
  const doc = await loadDoc(bytes);
  return {
    title: doc.getTitle() || '',
    author: doc.getAuthor() || '',
    subject: doc.getSubject() || '',
    keywords: (doc.getKeywords() || '').toString(),
    creator: doc.getCreator() || '',
    producer: doc.getProducer() || '',
    created: (() => { try { return doc.getCreationDate() ? doc.getCreationDate().toISOString() : ''; } catch { return ''; } })(),
    modified: (() => { try { return doc.getModificationDate() ? doc.getModificationDate().toISOString() : ''; } catch { return ''; } })(),
    pages: doc.getPageCount()
  };
}

/* ================= 加密 / 解密 ================= */
export async function encryptPdf(bytes, { userPassword, ownerPassword, permissions = {}, algorithm = 'AES-256' } = {}) {
  if (!userPassword) throw new Error('打开密码不能为空');
  const doc = await loadDoc(bytes);
  doc.encrypt({
    userPassword,
    ownerPassword: ownerPassword || `${crypto.randomUUID()}${crypto.randomUUID()}`,
    algorithm,
    allowWeakCryptography: algorithm === 'RC4-128' || algorithm === 'RC4-40',
    permissions: {
      printing: permissions.printing === false ? false : 'highResolution',
      copying: permissions.copying !== false,
      annotating: permissions.annotating !== false,
      modifying: permissions.modifying === true,
      fillingForms: true,
      contentAccessibility: true,
      documentAssembly: false
    }
  });
  return saveEncrypted(doc);
}

export async function decryptPdf(bytes, password) {
  const doc = await loadDoc(bytes, password);
  return doc.save({ useObjectStreams: true });
}

export function isEncrypted(bytes) {
  try {
    const s = new TextDecoder('latin1').decode(bytes.subarray(0, Math.min(bytes.length, 4096)));
    return /\/Encrypt\b/.test(s);
  } catch {
    return false;
  }
}

/* ================= 页眉页脚 ================= */
export async function headerFooter(bytes, { header = '', footer = '', size = 10, color = '#6b7280', margin = 26, align = 'center', parity = 'all', range = null } = {}) {
  if (!header && !footer) throw new Error('页眉和页脚都为空');
  const doc = await loadDoc(bytes);
  const font = await withFont(doc);
  const c = hexToRgb(color);
  const total = doc.getPageCount();
  const inSet = Array.isArray(range) && range.length ? new Set(range) : null;
  doc.getPages().forEach((p, i) => {
    if (inSet && !inSet.has(i)) return;
    // parity 按文档第 i+1 页的奇偶算（和页码的奇偶设置同一口径）
    if (parity === 'odd' && i % 2 !== 0) return;
    if (parity === 'even' && i % 2 === 0) return;
    const { width: w, height: h } = p.getSize();
    // 支持 {n} / {total} 占位符（对话框里承诺过）
    const sub = (t) => t.replace(/\{n\}/g, i + 1).replace(/\{total\}/g, total);
    const draw = (txt, y) => {
      if (!txt) return;
      const txt2 = sub(txt);
      const tw = font.widthOfTextAtSize(txt2, size);
      const x = align === 'left' ? Math.max(6, margin)
        : align === 'right' ? Math.max(6, w - tw - margin)
        : Math.max(6, (w - tw) / 2);
      p.drawText(txt2, { x, y, size, font, color: c });
    };
    draw(header, h - margin - size);
    draw(footer, margin);
  });
  return doc.save({ useObjectStreams: true });
}

/* ================= 去掉页眉页脚（白色条带遮盖） ================= */
/** 在顶部/底部各盖一条白色矩形；只处理 indices 里的页（0 基）。
 *  说明：原文字仍在内容流里，只是被白色盖住看不见——任意 PDF 无法安全删掉别人的绘制指令。 */
export async function stripBands(bytes, { indices = null, topMm = 15, bottomMm = 15, color = '#ffffff', password = '' } = {}) {
  const doc = await loadDoc(bytes, password);
  const c = hexToRgb(color);
  const t = Math.max(0, topMm * MM);
  const b = Math.max(0, bottomMm * MM);
  if (!t && !b) throw new Error('顶部和底部的毫米数都为 0');
  doc.getPages().forEach((p, i) => {
    if (indices && !indices.includes(i)) return;
    const { width: w, height: h } = p.getSize();
    if (t > 0) p.drawRectangle({ x: 0, y: h - t, width: w, height: Math.min(t, h), color: c, opacity: 1 });
    if (b > 0) p.drawRectangle({ x: 0, y: 0, width: w, height: Math.min(b, h), color: c, opacity: 1 });
  });
  return doc.save({ useObjectStreams: true });
}

/* ================= 拼版 N-up ================= */
/** cols×rows 网格拼版，页序按行排布 */
export async function nupPdf(bytes, { cols = 2, rows = 1, size = 'A4', gap = 8, margin = 16 } = {}) {
  const src = await loadDoc(bytes);
  const out = await PDFDocument.create();
  const [W, H] = SIZES[size] || SIZES.A4;
  const srcs = src.getPages();
  const per = cols * rows;
  const cw = (W - margin * 2 - gap * (cols - 1)) / cols;
  const ch = (H - margin * 2 - gap * (rows - 1)) / rows;
  for (let i = 0; i < srcs.length; i += per) {
    const np = out.addPage([W, H]);
    for (let k = 0; k < per; k++) {
      const sp = srcs[i + k];
      if (!sp) break;
      const sw = sp.getWidth(), sh = sp.getHeight();
      const s = Math.min(cw / sw, ch / sh);
      const dw = sw * s, dh = sh * s;
      const col = k % cols, row = Math.floor(k / cols);
      const x = margin + col * (cw + gap) + (cw - dw) / 2;
      const y = H - margin - row * (ch + gap) - (ch + dh) / 2;
      np.drawPage(await out.embedPage(sp), { x, y, width: dw, height: dh });
    }
  }
  return out.save({ useObjectStreams: true });
}

/* ================= 抽页 / 拆分 ================= */
export async function extractPagePdf(bytes, indices) {
  const src = await loadDoc(bytes);
  const out = await PDFDocument.create();
  const pages = await out.copyPages(src, indices);
  pages.forEach((p) => out.addPage(p));
  return out.save({ useObjectStreams: true });
}

/* ================= 交错合并 =================
 * 双面扫描件场景：A 是正面批次、B 是背面批次，交错后成为 A1 B1 A2 B2…
 * aFirst=false 则 B 在前（B1 A1 B2 A2…），页数不等时多出的页直接追加在尾部
 */
export async function interleavePdf(aBytes, bBytes, { passwordA = '', passwordB = '', aFirst = true } = {}) {
  const A = await loadDoc(aBytes, passwordA);
  const B = await loadDoc(bBytes, passwordB);
  const na = A.getPageCount();
  const nb = B.getPageCount();
  const out = await PDFDocument.create();
  const ca = await out.copyPages(A, [...Array(na).keys()]);
  const cb = await out.copyPages(B, [...Array(nb).keys()]);
  const n = Math.max(na, nb);
  for (let i = 0; i < n; i++) {
    const first = aFirst ? ca[i] : cb[i];
    const second = aFirst ? cb[i] : ca[i];
    if (first) out.addPage(first);
    if (second) out.addPage(second);
  }
  return out.save({ useObjectStreams: true });
}

/* ---------- 单面扫描仪扫双面文档 ----------
 * 一次扫描得到的 PDF 前半是各页正面、后半是各页背面
 * （翻面扫时背面顺序会倒过来，所以默认 reverseBack）
 */
export async function duplexInterleave(bytes, { reverseBack = true, password = '' } = {}) {
  const src = await loadDoc(bytes, password);
  const n = src.getPageCount();
  if (n < 2 || n % 2) return { bytes: null, pages: n };
  const half = n / 2;
  const out = await PDFDocument.create();
  const front = await out.copyPages(src, [...Array(half).keys()]);
  const backIdx = [...Array(half).keys()].map((i) => half + i);
  if (reverseBack) backIdx.reverse();
  const back = await out.copyPages(src, backIdx);
  for (let i = 0; i < half; i++) {
    out.addPage(front[i]);
    out.addPage(back[i]);
  }
  return { bytes: await out.save({ useObjectStreams: true }), pages: n };
}

/* ================= 密文（真删除） =================
 * redact: 需要栅格化的页码集合（0 基）；raster: Map<index,{bytes,w,h}> PNG
 * 这些页整页转图 → 原文文本被彻底移除，不可再复制/检索
 */
export async function redactPages(bytes, redact, raster) {
  const src = await loadDoc(bytes);
  const out = await PDFDocument.create();
  const pages = src.getPages();
  for (const i of redact) {
    const r = raster.get(i);
    if (!Number.isInteger(i) || !pages[i] || !r?.bytes?.length ||
        !Number.isFinite(r.w) || !Number.isFinite(r.h) || r.w <= 0 || r.h <= 0) {
      throw new Error('缺少有效的遮盖页图像，已取消导出。');
    }
  }
  for (let i = 0; i < pages.length; i++) {
    const r = redact.has(i) ? raster.get(i) : null;
    if (r) {
      const img = await out.embedPng(r.bytes);
      out.addPage([r.w, r.h]).drawImage(img, { x: 0, y: 0, width: r.w, height: r.h });
    } else {
      const [cp] = await out.copyPages(src, [i]);
      out.addPage(cp);
    }
  }
  return out.save({ useObjectStreams: true });
}

/* ================= 不可见文字层（OCR 后使 PDF 可搜索/可复制） ================= */
/** layers: [{index, words:[{text,x,y,size}]}]，坐标已是 PDF 用户空间 */
export async function addTextLayer(bytes, layers) {
  const doc = await loadDoc(bytes);
  const font = await withFont(doc);
  const pages = doc.getPages();
  let n = 0;
  for (const L of layers) {
    const p = pages[L.index];
    if (!p) continue;
    for (const w of L.words) {
      if (!w.text) continue;
      p.drawText(w.text, { x: w.x, y: w.y, rotate:p.getRotation(), size: Math.max(3, w.size), font, color: rgb(0, 0, 0), opacity: 0 });
      n++;
    }
  }
  return { bytes: await doc.save({ useObjectStreams: true }), count: n };
}

/** 证件复印：按 1:1 原始比例排到一页（不放大），默认上下两格 */
export async function idCopyPdf(items, { size = 'A4', gap = 18, margin = 36 } = {}) {
  const doc = await PDFDocument.create();
  const [W, H] = SIZES[size] || SIZES.A4;
  const page = doc.addPage([W, H]);
  const n = Math.min(items.length, 4) || 1;
  const cols = n <= 2 ? 1 : 2;
  const rows = Math.ceil(n / cols);
  const cw = (W - margin * 2 - gap * (cols - 1)) / cols;
  const ch = (H - margin * 2 - gap * (rows - 1)) / rows;
  for (let i = 0; i < n; i++) {
    const img = await embedImage(doc, items[i].bytes, items[i].mime);
    const s = Math.min(cw / img.width, ch / img.height, 1);
    const dw = img.width * s, dh = img.height * s;
    const c = i % cols, r = Math.floor(i / cols);
    const x = margin + c * (cw + gap) + (cw - dw) / 2;
    const y = H - margin - r * (ch + gap) - ch + (ch - dh) / 2;
    page.drawImage(img, { x, y, width: dw, height: dh });
  }
  return doc.save({ useObjectStreams: true });
}

/* ---------------- 第四批 ---------------- */

/** 骑马钉小册子：把页面按 2-up 折页顺序排到横向纸上（4 的倍数，不足补空白） */
export async function bookletPdf(bytes, { size = 'A4' } = {}) {
  const src = await loadDoc(bytes);
  const n = src.getPageCount();
  const [W, H] = SIZES[size] || SIZES.A4;
  const PW = Math.max(W, H), PH = Math.min(W, H);
  const out = await PDFDocument.create();
  const total = Math.max(4, Math.ceil(n / 4) * 4);
  const embedded = await out.embedPages(src.getPages());
  for (let k = 0; k < total / 2; k++) {
    const nums = k % 2 === 0 ? [total - k, k + 1] : [k + 1, total - k];
    const pg = out.addPage([PW, PH]);
    nums.forEach((num, slot) => {
      if (num < 1 || num > n) return;
      const ep = embedded[num - 1];
      const sc = Math.min(PW / 2 / ep.width, PH / ep.height);
      const w = ep.width * sc, h = ep.height * sc;
      pg.drawPage(ep, {
        x: slot * (PW / 2) + (PW / 2 - w) / 2,
        y: (PH - h) / 2,
        width: w,
        height: h
      });
    });
  }
  return out.save({ useObjectStreams: true });
}

/** 读页标签（PageLabels），没设过返回空数组。每项 { from, style, start, prefix }，from 是 0 基页序号。 */
export async function getPageLabels(bytes, password) {
  const doc = await loadDoc(bytes, password);
  const pl = doc.catalog.lookupMaybe(PDFName.of('PageLabels'), PDFDict);
  if (!pl) return [];
  const nums = pl.lookupMaybe(PDFName.of('Nums'), PDFArray);
  if (!nums) return [];
  const out = [];
  for (let i = 0; i + 1 < nums.size(); i += 2) {
    const dict = nums.lookupMaybe(i + 1, PDFDict);
    if (!dict) continue;
    const rawFrom = nums.lookupMaybe(i, PDFNumber);
    const from = rawFrom && typeof rawFrom.asNumber === 'function' ? rawFrom.asNumber() : Number(rawFrom);
    const st = dict.lookupMaybe(PDFName.of('S'), PDFName);
    const rawStart = dict.lookupMaybe(PDFName.of('St'), PDFNumber);
    let prefix = '';
    try {
      const pf = dict.lookupMaybe(PDFName.of('P'), PDFHexString, PDFName);
      if (pf) prefix = pf.decodeText ? pf.decodeText() : (pf.asString ? pf.asString() : '');
    } catch { prefix = ''; }
    out.push({
      from: Number.isFinite(from) && from >= 0 ? from : 0,
      style: st && st.asString ? st.asString().replace(/^\//, '') : 'D',
      start: rawStart && typeof rawStart.asNumber === 'function' ? rawStart.asNumber() : 1,
      prefix
    });
  }
  out.sort((a, b) => a.from - b.from);
  return out;
}

/** 写页标签。spec 传数组（多段）或 { style, start, prefix }（整篇一段）；传 null 清除。 */
export async function setPageLabels(bytes, spec, password) {
  const doc = await loadDoc(bytes, password);
  if (!spec) {
    doc.catalog.delete(PDFName.of('PageLabels'));
    return doc.save({ useObjectStreams: true });
  }
  const list = Array.isArray(spec) ? spec : [{ from: 0, ...spec }];
  const ctx = doc.context;
  const nums = PDFArray.withContext(ctx);
  for (const r of list) {
    nums.push(PDFNumber.of(Math.max(0, Math.floor(Number(r.from) || 0))));
    const d = PDFDict.withContext(ctx);
    d.set(PDFName.of('S'), PDFName.of(r.style || 'D'));
    const st = Math.max(1, Math.floor(Number(r.start) || 1));
    if (st !== 1) d.set(PDFName.of('St'), PDFNumber.of(st));
    if (r.prefix) d.set(PDFName.of('P'), PDFHexString.fromText(String(r.prefix)));
    nums.push(d);
  }
  const pl = PDFDict.withContext(ctx);
  pl.set(PDFName.of('Nums'), nums);
  doc.catalog.set(PDFName.of('PageLabels'), pl);
  return doc.save({ useObjectStreams: true });
}

/** 从文档里删掉指定名字的附件，返回新字节与剩下的附件名 */
export async function removeAttachment(bytes, name) {
  const doc = await loadDoc(bytes);
  const ctx = doc.context;
  const names = doc.catalog.lookupMaybe(PDFName.of('Names'), PDFDict);
  const ef = names ? names.lookupMaybe(PDFName.of('EmbeddedFiles'), PDFDict) : null;
  const arr = ef ? ef.lookupMaybe(PDFName.of('Names'), PDFArray) : null;
  if (!arr) return { bytes: await doc.save({ useObjectStreams: true }), left: [], removed: false };
  const keep = [];
  let removed = false;
  for (let i = 0; i + 1 < arr.size(); i += 2) {
    const key = arr.lookup(i);
    let kTxt = '';
    try { kTxt = key && key.decodeText ? key.decodeText() : (key && key.asString ? key.asString() : ''); } catch { kTxt = ''; }
    if (kTxt === name) { removed = true; continue; }
    keep.push({ i });
  }
  if (!removed) return { bytes: await doc.save({ useObjectStreams: true }), left: [], removed: false };
  const out = PDFArray.withContext(ctx);
  for (const { i } of keep) {
    out.push(arr.lookup(i));
    out.push(arr.lookup(i + 1));
  }
  if (out.size()) ef.set(PDFName.of('Names'), out);
  else {
    ef.delete(PDFName.of('Names'));
    names.delete(PDFName.of('EmbeddedFiles'));
    if (!names.keys().length) doc.catalog.delete(PDFName.of('Names'));
  }
  /* 关联文件表（/AF）里也要摘掉，否则某些阅读器仍会列出来 */
  const af = doc.catalog.lookupMaybe(PDFName.of('AF'), PDFArray);
  if (af) {
    const keepAf = PDFArray.withContext(ctx);
    for (let i = 0; i < af.size(); i++) {
      const item = af.lookupMaybe(i, PDFDict);
      let fname = '';
      try {
        const f = item && item.lookup(PDFName.of('F'));
        fname = f && f.decodeText ? f.decodeText() : (f && f.asString ? f.asString() : '');
      } catch { fname = ''; }
      if (fname !== name) keepAf.push(af.lookup(i));
    }
    if (keepAf.size()) doc.catalog.set(PDFName.of('AF'), keepAf);
    else doc.catalog.delete(PDFName.of('AF'));
  }
  const saved = await doc.save({ useObjectStreams: true });
  const back = await PDFDocument.load(saved, { updateMetadata: false, ignoreEncryption: true });
  return { bytes: saved, left: back.getAttachments().map((a) => a.name), removed: true };
}

/** 把文件作为附件嵌进 PDF */
export async function attachFiles(bytes, files) {
  const doc = await loadDoc(bytes);
  for (const f of files) {
    await doc.attach(f.bytes, f.name, { mimeType: f.mime || 'application/octet-stream' });
  }
  return doc.save({ useObjectStreams: true });
}

/** 把若干来源文档里的附件搬到新文档上（导出会重建文档，附件要重挂一遍） */
export async function copyAttachments(bytes, fromList) {
  const doc = await loadDoc(bytes);
  const have = new Set(doc.getAttachments().map((a) => a.name));
  let n = 0;
  for (const src of fromList || []) {
    if (!src) continue;
    let list = [];
    try { list = (await loadDoc(src)).getAttachments(); } catch { list = []; }
    for (const a of list) {
      if (!a || !a.name || have.has(a.name)) continue;
      try {
        await doc.attach(a.data, a.name, { mimeType: a.mimeType || 'application/octet-stream' });
        have.add(a.name);
        n += 1;
      } catch { /* 单个装不上就跳过，别拦导出 */ }
    }
  }
  return n ? doc.save({ useObjectStreams: true }) : bytes;
}

/** 列出已有附件 */
export async function listAttachments(bytes) {
  const doc = await loadDoc(bytes);
  return doc.getAttachments().map((a) => ({
    name: a.name,
    size: a.data ? a.data.length : 0,
    mimeType: a.mimeType || ''
  }));
}

/** 取出某个附件的原始字节 */
export async function getAttachment(bytes, name) {
  const doc = await loadDoc(bytes);
  const a = doc.getAttachments().find((x) => x.name === name);
  return a ? a.data : null;
}

/** 转 PDF/A 归档格式（2B / 3B） */
export async function toPdfA(bytes, conformance = '2B') {
  const doc = await loadDoc(bytes);
  doc.convertToPDFA({ conformance });
  return doc.save({ useObjectStreams: false });
}

/** SVG 矢量转一页 PDF */
export async function svgToPdf(svg, { size = 'A4', margin = 36 } = {}) {
  const [PW, PH] = SIZES[size] || SIZES.A4;

  // 1) 取 SVG 自身尺寸（width/height 优先，其次 viewBox）
  const wm = /<svg[^>]*\swidth="([\d.]+)/i.exec(svg);
  const hm = /<svg[^>]*\sheight="([\d.]+)/i.exec(svg);
  const vb = /viewBox="([-\d.\s,]+)"/i.exec(svg);
  let sw = wm ? +wm[1] : 0;
  let sh = hm ? +hm[1] : 0;
  if (vb) {
    const p = vb[1].trim().split(/[\s,]+/).map(Number);
    if (!sw) sw = p[2];
    if (!sh) sh = p[3];
  }
  if (!sw || !sh) {
    sw = PW - margin * 2;
    sh = PH - margin * 2;
  }

  // 2) 页面按 SVG 比例开，缩放系数 k 只算一次，图形与文字用同一套坐标
  const k = Math.min((PW - margin * 2) / sw, (PH - margin * 2) / sh);
  const W = margin * 2 + sw * k;
  const H = margin * 2 + sh * k;

  const doc = await PDFDocument.create();
  const page = doc.addPage([W, H]);
  const font = await withFont(doc);

  // 3) drawSvg 画文字的位置不可靠（只认 transform，不认 x/y），所以文字自己画
  const texts = [];
  const shapes = svg.replace(/<text\b([^>]*)>([\s\S]*?)<\/text>/gi, (m, attrs, body) => {
    const attr = (name, def) => {
      const r = new RegExp('\\s' + name + '="([^"]*)"', 'i').exec(attrs);
      return r ? r[1] : def;
    };
    const txt = body.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
    if (txt) {
      texts.push({
        x: +attr('x', 0) || 0,
        y: +attr('y', 0) || 0,
        fs: +attr('font-size', 16) || 16,
        fill: attr('fill', '#000000'),
        anchor: attr('text-anchor', 'start'),
        txt
      });
    }
    return '';
  });

  const fonts = {};
  for (const fam of ['sans-serif', 'serif', 'monospace', 'sans', 'Arial', 'Helvetica', 'SimSun', 'Microsoft YaHei', 'Noto Sans SC']) {
    fonts[fam] = font;
  }
  page.drawSvg(shapes, { x: margin, y: margin, width: sw * k, height: sh * k, fonts });

  for (const t of texts) {
    const sizePt = t.fs * k;
    const tw = font.widthOfTextAtSize(t.txt, sizePt);
    let x = margin + t.x * k;
    if (t.anchor === 'middle') x -= tw / 2;
    else if (t.anchor === 'end') x -= tw;
    page.drawText(t.txt, {
      x,
      y: H - margin - t.y * k,
      size: sizePt,
      font,
      color: hexToRgb(t.fill)
    });
  }

  return doc.save({ useObjectStreams: true });
}

/* ================= 批注汇总页：把标注清单排成文末一页 ================= */
export const hexColor = (h) => {
  const m = String(h || '').replace('#', '');
  const n = parseInt(m.length === 3 ? m.replace(/./g, (c) => c + c) : m, 16) || 0;
  return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
};

// Use the same deterministic line breaks for the UI page count and the PDF.
// The painter also measures each line with the actual embedded font.
function wrapReportText(value, width) {
  const limit = Math.max(1, Math.floor(width / 9));
  const lines = [];
  for (const paragraph of String(value ?? '').split(/\r\n?|\n/)) {
    let line = '', used = 0;
    for (const ch of paragraph.replace(/\t/g,'    ')) {
      const units = /[ilI1,.:;!| ']/.test(ch) ? .4 : /[a-zA-Z0-9]/.test(ch) && !/[WMwm]/.test(ch) ? .65 : 1;
      if (used + units > limit) { lines.push(line); line = ''; used = 0; }
      line += ch;
      used += units;
    }
    lines.push(line);
  }
  return lines;
}

function reportLayout(rows, {size = 'A4', notes = []} = {}) {
  const [width,height] = SIZES[size] || SIZES.A4;
  const margin = 38, lineHeight = 17;
  const bodyWidth = width - 2*margin;
  const textWidth = bodyWidth - 36 - 61 - 76 - 10;
  const capacity = Math.floor((height - 132 - 60) / lineHeight) + 1;
  const sheets = [[]];
  function place(item, lines) {
    let start = 0;
    while (start < lines.length) {
      let sheet = sheets[sheets.length-1];
      let space = capacity - sheet.reduce((n,entry) => n + entry.lines.length,0);
      if (space === 0 || (start === 0 && lines.length <= capacity && lines.length > space)) {
        sheets.push(sheet = []);
        space = capacity;
      }
      sheet.push({...item, continued:start > 0, lines:lines.slice(start, start+space)});
      start += space;
    }
  }
  for (const row of rows) place({row}, wrapReportText(row.text, textWidth));
  for (const note of notes) {
    const info = typeof note === 'string' ? {text:note} : note;
    place({note:info},wrapReportText(info.text,bodyWidth-62));
  }
  return {width,height,margin,bodyWidth,textWidth,lineHeight,sheets};
}

export function summaryPageCount(rows, options) {
  return rows.length || options?.notes?.length ? reportLayout(rows,options).sheets.length : 0;
}

async function drawSummaryPage(doc, rows, options = {}) {
  const {title = '批注清单', links = false, rowColors, footer = '', footerTotal, badge} = options;
  if (!rows.length && !options.notes?.length) return;
  const font = await withFont(doc);
  const {width:W,height:H,margin:m,bodyWidth,textWidth,lineHeight,sheets} = reportLayout(rows,options);
  const gray = hexColor('#53647c'), dark = hexColor('#15243a'), blue = hexColor('#2456cf');
  const originalCount = doc.getPageCount();
  const total = footerTotal || originalCount + sheets.length;
  const tally = new Map();
  for (const r of rows) tally.set(r.type,(tally.get(r.type) || 0)+1);
  const subtotal = [...tally].map(([key,n]) => key + ' ' + n).join('   ·   ');
  const generated = new Date().toLocaleString('zh-CN');
  for (const [index,entries] of sheets.entries()) {
    const page = doc.addPage([W,H]);
    function write(value, x, y, width, size = 9, color = dark) {
      const text = String(value ?? '').replace(/[\r\n\t]/g,' ');
      if (!text) return;
      const measured = font.widthOfTextAtSize(text,size);
      page.drawText(text,{x,y,size:measured > width ? size*width/measured : size,font,color});
    }
    const annotations = doc.context.obj([]);
    function link(target, x, y, width, height) {
      if (!links || !Number.isInteger(target) || target < 0 || target >= originalCount) return;
      annotations.push(doc.context.obj({
        Type:'Annot', Subtype:'Link', Rect:[x,y,x+width,y+height], Border:[0,0,0], F:4,
        Dest:[doc.getPage(target).ref,PDFName.of('Fit')]
      }));
    }
    const label = badge?.text || '清单 ' + (index+1) + ' / ' + sheets.length;
    const badgeW = Math.min(bodyWidth*.45,font.widthOfTextAtSize(label,9)+20);
    page.drawRectangle({x:W-m-badgeW,y:H-54,width:badgeW,height:20,color:badge?.color ? hexColor(badge.color) : blue});
    write(label,W-m-badgeW+10,H-47,badgeW-20,9,rgb(1,1,1));
    write(title,m,H-49,bodyWidth-badgeW-14,16);
    write('共 ' + rows.length + ' 条 · ' + generated,m,H-68,bodyWidth,9,gray);
    write(subtotal,m,H-83,bodyWidth,8,gray);
    page.drawRectangle({x:m,y:H-116,width:bodyWidth,height:22,color:hexColor('#eaf0fe')});
    const x = m+5, contentX = x+97, xyX = W-m-76;
    const notesOnly = !!entries[0]?.note;
    if (notesOnly) write('建议动作',x,H-108,bodyWidth-10,9,blue);
    else {
      write('页',x,H-108,30,9,blue);
      write('类型',x+36,H-108,55,9,blue);
      write('内容',contentX,H-108,textWidth,9,blue);
      write('坐标',xyX,H-108,70,9,blue);
    }
    let y = H-132;
    for (const {row,note,lines,continued} of entries) {
      const top = y+11, bottom = top-lines.length*lineHeight;
      if (row) {
        const color = rowColors?.[row.type] ? hexColor(rowColors[row.type]) : dark;
        write(row.page,x,y,30,9,links ? blue : dark);
        write(row.type + (continued ? '（续）' : ''),x+36,y,55,9,color);
        write(row.xy,xyX,y,70,8,gray);
        for (const [i,line] of lines.entries()) write(line,contentX,y-i*lineHeight,textWidth,9,color);
        link(+row.page-1,m,bottom,95,top-bottom);
      } else {
        write(continued ? '续' : '建议',x,y,45,9,blue);
        for (const [i,line] of lines.entries()) write(line,x+48,y-i*lineHeight,bodyWidth-62,9,note.color ? hexColor(note.color) : gray);
        link(note.page,m,bottom,bodyWidth,top-bottom);
      }
      page.drawLine({start:{x:m,y:bottom},end:{x:W-m,y:bottom},thickness:.45,color:hexColor('#dce3ef')});
      y -= lines.length*lineHeight;
    }
    if (annotations.size()) page.node.set(PDFName.of('Annots'),annotations);
    write(footer || (links ? '点击页码返回对应正文页' : ''),m,19,bodyWidth-116,8,gray);
    write('第 ' + (originalCount+index+1) + ' 页 / 共 ' + total + ' 页',W-m-106,19,106,8,gray);
  }
}

/* 把每页缩略图排成网格，作为附录页接到文档末尾 */
export async function appendThumbIndex(bytes, imgs, { cols = 4, rows = 5, labels = true, title = '页面总览', sub = '', marks = null, footer = '', footerTotal = 0, password = '', linkTo = null, linkText = '回报告' } = {}) {
  const doc = await loadDoc(bytes, password);
  const total = imgs.length;
  if (!total) return { bytes, pages: 0 };
  const PW = 595.28;
  const PH = 841.89;
  const margin = 30;
  const gapX = 10;
  const gapY = 18;
  const labelH = 11;
  const headH = 34;
  const cellW = (PW - margin * 2 - gapX * (cols - 1)) / cols;
  const perPage = cols * rows;
  const font = await withFont(doc);
  const pages = Math.ceil(total / perPage);
  for (let p = 0; p < pages; p++) {
    const page = doc.addPage([PW, PH]);
    const first = p * perPage;
    const last = Math.min(total, first + perPage);
    page.drawText(`${title}（${p + 1}/${pages}）`, {
      x: margin, y: PH - margin - 14, size: 13, font, color: rgb(0.15, 0.18, 0.22)
    });
    page.drawText(sub || (labels ? `共 ${total} 页 · 每格下标为原页码` : `共 ${total} 页`), {
      x: margin, y: PH - margin - 26, size: 8, font, color: rgb(0.45, 0.5, 0.56)
    });
    for (let k = first; k < last; k++) {
      const slot = k - first;
      const cx = slot % cols;
      const cy = Math.floor(slot / cols);
      const x = margin + cx * (cellW + gapX);
      const top = PH - margin - headH - cy * ((cellW * 1.414) + gapY);
      const img = imgs[k];
      let emb = null;
      try {
        emb = await doc.embedJpg(img.jpeg);
      } catch { emb = null; }
      if (!emb) continue;
      const boxH = cellW * 1.414;
      const scale = Math.min(cellW / emb.width, boxH / emb.height);
      const w = emb.width * scale;
      const h = emb.height * scale;
      page.drawImage(emb, { x: x + (cellW - w) / 2, y: top - h, width: w, height: h });
      const raw = marks && marks[k];
      const mks = raw ? (Array.isArray(raw) ? raw : [raw]) : [];
      page.drawRectangle({
        x, y: top - boxH, width: cellW, height: boxH,
        borderColor: mks.length ? hexColor((mks.find((m) => m.edge) || mks[0]).color) : rgb(0.82, 0.85, 0.89),
        borderWidth: mks.length ? 1.2 : 0.5
      });
      let tagX = x + cellW - 2;
      for (const mk of mks) {
        const tagW = font.widthOfTextAtSize(mk.text, 7) + 8;
        tagX -= tagW;
        page.drawRectangle({
          x: tagX, y: top - 12, width: tagW, height: 11,
          color: hexColor(mk.color), borderWidth: 0
        });
        page.drawText(mk.text, {
          x: tagX + 4, y: top - 9.5, size: 7, font, color: rgb(1, 1, 1)
        });
        tagX -= 3;
      }
      if (labels) {
        page.drawText(String(img.page || k + 1), {
          x: x + cellW / 2 - 3, y: top - boxH - labelH, size: 8, font, color: rgb(0.3, 0.35, 0.42)
        });
      }
    }
    if (footer) {
      page.drawText(`${footer} · 附图 ${p + 1}/${footerTotal || pages} · 共 ${total} 张缩略图`, {
        x: margin, y: margin - 12, size: 8, font, color: rgb(0.45, 0.5, 0.56)
      });
    }
    if (linkTo != null && linkTo >= 0) {
      const lw = font.widthOfTextAtSize(linkText, 8);
      const lx = PW - margin - lw;
      const ly = margin - 13;
      page.drawText(linkText, { x: lx, y: ly, size: 8, font, color: rgb(0.1, 0.43, 1) });
      const safeTo = Math.max(0, Math.min(linkTo, doc.getPageCount() - 1));
      const dest = [doc.getPage(safeTo).ref, PDFName.of('XYZ'), PDFNumber.of(0), PDFNumber.of(PH), PDFNumber.of(0)];
      let arr = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
      if (!arr) { arr = doc.context.obj([]); page.node.set(PDFName.of('Annots'), arr); }
      arr.push(doc.context.obj({
        Type: 'Annot', Subtype: 'Link',
        Rect: [lx - 2, ly - 3, lx + lw + 2, ly + 10],
        Border: [0, 0, 0],
        C: [0.1, 0.43, 1],
        Dest: dest
      }));
    }
  }
  return { bytes: await doc.save(), pages };
}

/* 在两页之间加一个可点的文字链接（from/to 都是 0 基页序） */
export async function addPageLink(bytes, { from, to, text = '跳转', size = 8, color = '#1a6dff', x = 44, y = 34, password = '' } = {}) {
  const doc = await loadDoc(bytes, password);
  const font = await withFont(doc);
  const total = doc.getPageCount();
  const page = doc.getPage(Math.max(0, Math.min(from, total - 1)));
  const toIdx = Math.max(0, Math.min(to, total - 1));
  const { width, height } = page.getSize();
  const c = hexColor(color);
  const tx = x;
  const ty = y;
  const tw = font.widthOfTextAtSize(text, size);
  page.drawText(text, { x: tx, y: ty, size, font, color: c });
  page.drawLine({ start: { x: tx, y: ty - 1.2 }, end: { x: tx + tw, y: ty - 1.2 }, thickness: 0.5, color: c });
  let arr = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
  if (!arr) { arr = doc.context.obj([]); page.node.set(PDFName.of('Annots'), arr); }
  arr.push(doc.context.obj({
    Type: 'Annot', Subtype: 'Link',
    Rect: [tx - 2, ty - 3, tx + tw + 2, ty + size + 2],
    Border: [0, 0, 0], C: [0.1, 0.43, 1],
    Dest: [doc.getPage(toIdx).ref, PDFName.of('XYZ'), PDFNumber.of(0), PDFNumber.of(height), PDFNumber.of(0)]
  }));
  return doc.save({ useObjectStreams: false });
}

export async function annotsSummaryPage(bytes, rows, opt = {}) {
  const doc = await loadDoc(bytes, opt.password || '');
  await drawSummaryPage(doc, rows, opt);
  return doc.save({ useObjectStreams: false });
}

/* 导出流程最后一步：清单页追加进输出文件，链接指向同一文件的页，长期有效 */
export async function appendSummaryPage(bytes, rows, opt = {}) {
  const doc = await loadDoc(bytes, opt.password || '');
  await drawSummaryPage(doc, rows, { ...opt, links: true });
  return doc.save({ useObjectStreams: false });
}

/* ---------- 扫描件倾斜角检测 ----------
 * 把暗像素投影到一组候选角度上，行对齐时投影最"尖"（方差最大）。
 * 返回让文字行变水平需要旋转的角度（度，正值=内容需顺时针摆正）。
 */
export function detectSkew(canvas, maxDeg = 6, step = 0.5) {
  const w = canvas.width, h = canvas.height;
  if (!w || !h) return 0;
  const d = canvas.getContext('2d').getImageData(0, 0, w, h).data;
  const xs = [], ys = [];
  const total = w * h;
  const stride = Math.max(1, Math.round(total / 240000));
  for (let p = 0; p < total; p += stride) {
    const i = p * 4;
    const g = (d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000;
    if (g < 140) { xs.push((p % w) - w / 2); ys.push(((p / w) | 0) - h / 2); }
  }
  if (xs.length < 300) return 0;
  const BINS = 1200;
  const bins = new Int32Array(BINS);
  let best = 0, bestScore = -1;
  for (let deg = -maxDeg; deg <= maxDeg + 1e-9; deg += step) {
    bins.fill(0);
    const rad = (deg * Math.PI) / 180, c = Math.cos(rad), sn = Math.sin(rad);
    for (let i = 0; i < xs.length; i++) {
      let b = Math.round(xs[i] * sn + ys[i] * c + BINS / 2);
      if (b < 0) b = 0; else if (b >= BINS) b = BINS - 1;
      bins[b]++;
    }
    let score = 0;
    for (let i = 0; i < BINS; i++) score += bins[i] * bins[i];
    if (score > bestScore) { bestScore = score; best = deg; }
  }
  return best;
}

