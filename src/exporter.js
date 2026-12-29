import {
  PDFDocument, PDFName, PDFString, PDFArray, PDFHexString, StandardFonts, rgb, degrees,
  PDFTextField, PDFCheckBox, PDFDropdown, PDFRadioGroup, PDFOptionList,
} from '@cantoo/pdf-lib';
import * as fontkitNs from '@cantoo/fontkit';
import { restoreCopiedForms } from './copied-forms.js';

const fontkit = fontkitNs.default || fontkitNs;
const MM_PT = 2.8346456693;

/* ---------- 字体 ---------- */
let fontBufPromise = null;
let fontLabel = 'Noto Sans SC（内置）';
export function setFontBuffer(buf, label) {
  fontBufPromise = Promise.resolve(buf);
  fontLabel = label || '自定义字体';
}
export function getFontLabel() {
  return fontLabel;
}
export function fontBytes() {
  if (!fontBufPromise) {
    const url = `${(import.meta.env && import.meta.env.BASE_URL) || '/'}fonts/NotoSansSC-Regular.ttf`;
    fontBufPromise = fetch(url).then((r) => {
      if (!r.ok) throw new Error(`字体加载失败 ${r.status}`);
      return r.arrayBuffer();
    }).catch((error) => { fontBufPromise = null; throw error; });
  }
  return fontBufPromise;
}

/* ---------- 颜色 ---------- */
export function hexToRgb(hex) {
  let h = String(hex || '#000000').replace('#', '').trim();
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  const n = parseInt(h, 16) || 0;
  return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

/* ---------- 视图坐标 -> PDF 坐标 ---------- */
export function makeMap(viewport) {
  const [ox, oy] = viewport.convertToPdfPoint(0, 0);
  const [ax, ay] = viewport.convertToPdfPoint(1, 0);
  const [bx, by] = viewport.convertToPdfPoint(0, 1);
  return { a: ax - ox, b: ay - oy, c: bx - ox, d: by - oy, e: ox, f: oy };
}

function mapper(map) {
  const cv = (vx, vy) => ({ x: map.a * vx + map.c * vy + map.e, y: map.b * vx + map.d * vy + map.f });
  cv.angle = (Math.atan2(map.b, map.a) * 180) / Math.PI;
  return cv;
}

/* ---------- 标注模型旋转（页面加转时同步） ---------- */
export function rotateModel(model, deg, w, h) {
  const d = ((deg % 360) + 360) % 360;
  if (!d) return model;
  if (d === 90) {
    return model.map((m) => rotItem(m, (x, y) => ({ x: h - y, y: x }), (nw, nh) => [nh, nw], w, h));
  }
  if (d === 180) {
    return model.map((m) => rotItem(m, (x, y) => ({ x: w - x, y: h - y }), (nw, nh) => [nw, nh], w, h));
  }
  if (d === 270) {
    return model.map((m) => rotItem(m, (x, y) => ({ x: y, y: w - x }), (nw, nh) => [nh, nw], w, h));
  }
  return model;
}

function rotItem(m, f, dims, w, h) {
  const [nw, nh] = dims(w, h);
  const o = { ...m };
  if (m.points) o.points = m.points.map((p) => f(p.x, p.y));
  if (m.type === 'rect' || m.type === 'ellipse' || m.type === 'whiteout' || m.type === 'image' || m.type === 'retext' || m.type === 'field' || m.type === 'link' || m.type === 'mark') {
    const a = f(m.x, m.y);
    const b = f(m.x + m.w, m.y + m.h);
    o.x = Math.min(a.x, b.x); o.y = Math.min(a.y, b.y);
    o.w = Math.abs(b.x - a.x); o.h = Math.abs(b.y - a.y);
    if (m.type === 'retext' && nw !== w) { o.w = Math.min(o.w, nw); }
  }
  if (m.type === 'text') {
    const a = f(m.x, m.y);
    o.x = a.x; o.y = a.y;
  }
  return o;
}

/* ---------- 画一页上的标注 ---------- */
async function drawModel(out, page, model, map, font) {
  const cv = mapper(map);
  const col = (c, a = 1) => hexToRgb(c);

  for (const m of model) {
    try {
      if (m.type === 'field' || m.type === 'link' || m.type === 'measure') continue; // 表单域在 buildPdf 里建成真 AcroForm 字段
      if (m.type === 'mark') {
        const yy = m.y + (m.kind === 'strike' ? m.h * 0.55 : m.h * 0.92);
        page.drawLine({
          start: cv(m.x, yy), end: cv(m.x + m.w, yy),
          thickness: Math.max(m.width || 1.2, 0.6),
          color: col(m.color || '#e02424'),
          opacity: m.opacity ?? 1
        });
        continue;
      }
      if (m.type === 'pen' || m.type === 'highlight' || m.type === 'line' || m.type === 'arrow') {
        const pts = m.points || [];
        for (let i = 1; i < pts.length; i++) {
          const p1 = cv(pts[i - 1].x, pts[i - 1].y);
          const p2 = cv(pts[i].x, pts[i].y);
          page.drawLine({
            start: p1, end: p2,
            thickness: m.width,
            color: col(m.color),
            opacity: m.type === 'highlight' ? (m.opacity ?? 0.35) : (m.opacity ?? 1)
          });
        }
        if (m.type === 'arrow' && pts.length > 1) {
          const a = pts[pts.length - 2], b = pts[pts.length - 1];
          const ang = Math.atan2(b.y - a.y, b.x - a.x);
          const len = Math.max(m.width * 3.4, 9);
          const h1 = { x: b.x - len * Math.cos(ang - 0.42), y: b.y - len * Math.sin(ang - 0.42) };
          const h2 = { x: b.x - len * Math.cos(ang + 0.42), y: b.y - len * Math.sin(ang + 0.42) };
          const P = [b, h1, h2].map((p) => cv(p.x, p.y));
          page.drawLine({ start: P[0], end: P[1], thickness: m.width, color: col(m.color), opacity: m.opacity ?? 1 });
          page.drawLine({ start: P[0], end: P[2], thickness: m.width, color: col(m.color), opacity: m.opacity ?? 1 });
        }
      } else if (m.type === 'rect' || m.type === 'whiteout') {
        const p1 = cv(m.x, m.y), p2 = cv(m.x + m.w, m.y + m.h);
        const x = Math.min(p1.x, p2.x), y = Math.min(p1.y, p2.y);
        const w = Math.abs(p2.x - p1.x), h = Math.abs(p2.y - p1.y);
        page.drawRectangle({
          x, y, width: w, height: h,
          color: m.type === 'whiteout' ? col(m.color) : (m.fill ? col(m.color) : undefined),
          opacity: m.type === 'whiteout' ? 1 : (m.fill ? m.opacity ?? 1 : undefined),
          borderColor: m.type === 'whiteout' ? undefined : col(m.color),
          borderWidth: m.type === 'whiteout' ? 0 : m.width,
          borderOpacity: m.opacity ?? 1
        });
      } else if (m.type === 'ellipse') {
        const c = cv(m.x + m.w / 2, m.y + m.h / 2);
        page.drawEllipse({
          x: c.x, y: c.y,
          xScale: Math.abs(m.w / 2), yScale: Math.abs(m.h / 2),
          color: m.fill ? col(m.color) : undefined,
          opacity: m.fill ? m.opacity ?? 1 : undefined,
          borderColor: col(m.color),
          borderWidth: m.width,
          borderOpacity: m.opacity ?? 1
        });
      } else if (m.type === 'text') {
        drawLines(page, font, m.text, m.x, m.y, m.w, m.size, col(m.color), cv, m.opacity ?? 1);
      } else if (m.type === 'retext') {
        const p1 = cv(m.x, m.y), p2 = cv(m.x + m.w, m.y + m.h);
        page.drawRectangle({
          x: Math.min(p1.x, p2.x), y: Math.min(p1.y, p2.y),
          width: Math.abs(p2.x - p1.x), height: Math.abs(p2.y - p1.y),
          color: hexToRgb(m.mask || '#ffffff')
        });
        drawLines(page, font, m.text, m.x, m.y, m.w, m.size, col(m.color), cv, 1);
      } else if (m.type === 'image' && m.src) {
        const png = /^data:image\/jpe?g[;,]/i.test(m.src) ? await out.embedJpg(m.src) : await out.embedPng(m.src);
        const anchor = cv(m.x, m.y + m.h);
        page.drawImage(png, {
          x: anchor.x, y: anchor.y,
          width: Math.abs(m.w), height: Math.abs(m.h),
          rotate: degrees(cv.angle)
        });
      }
    } catch (e) {
      console.warn('标注绘制失败', m.type, e);
    }
  }
}

function drawLines(page, font, text, x, y, w, size, color, cv, opacity) {
  const lines = wrapByFont(text || '', w, (t) => font.widthOfTextAtSize(t, size));
  lines.forEach((line, i) => {
    if (!line) return;
    const p = cv(x, y + size * 0.82 + i * size * 1.28);
    page.drawText(line, {
      x: p.x, y: p.y, size, font, color, opacity,
      rotate: degrees(cv.angle)
    });
  });
}

export function wrapByFont(text, maxWidth, measure) {
  const out = [];
  for (const para of String(text).split('\n')) {
    let line = '';
    for (const ch of para) {
      const t = line + ch;
      if (line && measure(t) > maxWidth) { out.push(line); line = ch; }
      else line = t;
    }
    out.push(line);
  }
  return out;
}

/* ---------- 水印 / 页码 ---------- */
function drawWatermark(page, map, font, wm) {
  const cv = mapper(map);
  const vw = wm.viewW, vh = wm.viewH;
  const ang = cv.angle + (wm.angle || 0);
  const th = (ang * Math.PI) / 180;
  const tw = font.widthOfTextAtSize(wm.text, wm.size);
  const put = (vx, vy) => {
    const p = cv(vx, vy);
    page.drawText(wm.text, {
      x: p.x - (tw / 2) * Math.cos(th),
      y: p.y - (tw / 2) * Math.sin(th),
      size: wm.size, font, color: hexToRgb(wm.color),
      opacity: wm.opacity, rotate: degrees(ang)
    });
  };
  if (wm.tile) {
    // 平铺：横向步长按字宽、纵向按字号，隔行错开半格，斜着铺满整页
    const stepX = Math.max(56, tw * 1.35);
    const stepY = Math.max(56, wm.size * 3.2);
    let row = 0;
    for (let y = stepY * 0.35; y < vh + stepY; y += stepY) {
      const shift = (row++ % 2) * stepX * 0.5;
      for (let x = stepX * 0.2 + shift; x < vw + stepX; x += stepX) put(x, y);
    }
    return;
  }
  if (wm.pos === 'corners') {
    const mx = vw * 0.24;
    const my = vh * 0.18;
    put(mx, my); put(vw - mx, my); put(mx, vh - my); put(vw - mx, vh - my);
    return;
  }
  if (wm.pos === 'diag') {
    put(vw * 0.3, vh * 0.7);
    put(vw * 0.7, vh * 0.3);
    return;
  }
  put(vw / 2, vh / 2);
}

/** 印刷裁切标记：四角各两条短线，标出成品裁切线（默认内缩 3mm） */
function drawCropMarks(page, map, o) {
  const { width: W, height: H } = page.getSize();
  const off = (o.offsetMm ?? 3) * MM_PT;
  const len = (o.lenMm ?? 5) * MM_PT;
  const color = hexToRgb(o.color || '#111111');
  const line = (x1, y1, x2, y2) =>
    page.drawLine({ start: { x: x1, y: y1 }, end: { x: x2, y: y2 }, thickness: 0.25, color, opacity: 1 });
  line(off, 0, off, len);
  line(off, H - len, off, H);
  line(W - off, 0, W - off, len);
  line(W - off, H - len, W - off, H);
  line(0, off, len, off);
  line(W - len, off, W, off);
  line(0, H - off, len, H - off);
  line(W - len, H - off, W, H - off);
}

function drawImageWatermark(page, map, img, wm) {
  const cv = mapper(map);
  const vw = wm.viewW, vh = wm.viewH;
  const w = Math.max(8, vw * (wm.scale || 0.25));
  const h = w * (img.height / img.width || 1);
  const ang = cv.angle + (wm.angle ?? -30);
  const put = (vx, vy) => {
    const p = cv(vx, vy);
    page.drawImage(img, {
      x: p.x, y: p.y, width: w, height: h,
      opacity: wm.opacity ?? 0.12, rotate: degrees(ang)
    });
  };
  if (wm.repeat) {
    const stepX = w * 1.6;
    const stepY = h * 2.2;
    for (let vy = -h; vy < vh + h; vy += stepY) {
      for (let vx = -w; vx < vw + w; vx += stepX) put(vx, vy);
    }
  } else {
    put(vw / 2 - w / 2, vh / 2 - h / 2);
  }
}

const CN_DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
function cnNum(n) {
  if (!(n > 0)) return String(n);
  if (n < 10) return CN_DIGITS[n];
  if (n < 20) return '十' + (n % 10 ? CN_DIGITS[n % 10] : '');
  if (n < 100) return CN_DIGITS[Math.floor(n / 10)] + '十' + (n % 10 ? CN_DIGITS[n % 10] : '');
  if (n < 1000) {
    const h = Math.floor(n / 100), r = n % 100;
    let s = CN_DIGITS[h] + '百';
    if (!r) return s;
    if (r < 10) return s + '零' + CN_DIGITS[r];
    return s + (r < 20 ? '一' : '') + cnNum(r);
  }
  return String(n);
}
function romanNum(n) {
  if (!(n > 0)) return String(n);
  const map = [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];
  let s = '', v = n;
  for (const [k, sym] of map) { while (v >= k) { s += sym; v -= k; } }
  return s;
}
function alphaNum(n) {
  if (!(n > 0)) return String(n);
  let s = '', v = n;
  while (v > 0) { const r = (v - 1) % 26; s = String.fromCharCode(97 + r) + s; v = Math.floor((v - 1) / 26); }
  return s;
}
export function fmtPageNo(n, style) {
  if (style === 'cn') return cnNum(n);
  if (style === 'roman') return romanNum(n);
  if (style === 'roman-lower') return romanNum(n).toLowerCase();
  if (style === 'alpha') return alphaNum(n);
  return String(n);
}
function drawPageNo(page, map, font, pn, index, total, ord) {
  const cv = mapper(map);
  const start = pn.start ?? 1;
  const o = ord == null ? index : ord;
  // 页码从第 N 页起：前面几页不打，且这一页重新计为起始页码
  const from = Math.max(0, Math.min(pn.from || 0, Math.max(0, total - 1)));
  if (index < from) return;
  // 首/末页不印：只影响「印不印」，不影响编号连续性
  if (pn.noFirst && index === 0) return;
  if (pn.noLast && index === total - 1) return;
  // 按页不印：pn.noPages 存原始页序（0 基），与 ord 同一套编号
  if (pn.noPages && pn.noPages.length && pn.noPages.indexOf(ord == null ? index : ord) >= 0) return;
  // 只在奇数页 / 偶数页编号：双面打印装订时用来错开
  if (pn.parity === 'odd' && o % 2 !== 0) return;
  if (pn.parity === 'even' && o % 2 === 0) return;
  // skip：前面的页不印页码，但编号照常从第 1 页算起（封面/目录不印码，正文页码仍连续）
  const n = pn.skip ? index + start : index - from + start;
  const totalN = pn.skip ? Math.max(start, total + start - 1) : Math.max(start, start + (total - from) - 1);
  const text = String(pn.format || '{n} / {total}')
    .replace(/\{n\}/g, fmtPageNo(n, pn.style))
    .replace(/\{total\}/g, fmtPageNo(totalN, pn.style))
    .replace(/\{page\}/g, String(index + 1))
    .replace(/\{label\}/g, pn.label != null && pn.label !== '' ? String(pn.label) : fmtPageNo(n, pn.style));
  const tw = font.widthOfTextAtSize(text, pn.size);
  let vx = pn.viewW / 2 - tw / 2;
  let vy = pn.viewH - 18;
  // 页眉四档：页眉居中 / 页眉靠右 / 页眉靠左（对齐贝茨的左上、右上）
  if (pn.pos === 'top-center' || pn.pos === 'top-right' || pn.pos === 'top-left') vy = 22;
  if (pn.pos === 'bottom-right' || pn.pos === 'top-right') vx = pn.viewW - tw - 28;
  else if (pn.pos === 'bottom-left' || pn.pos === 'top-left') vx = 28;
  else if (pn.pos === 'mirror') vx = o % 2 === 0 ? pn.viewW - tw - 28 : 28;
  // 上下交错：像书页那样，奇数面页码在下、偶数面在上，装订后两页都在外侧
  else if (pn.pos === 'book') vy = o % 2 === 0 ? pn.viewH - 18 : 22;
  // 装订边联动：靠装订侧的那一角会被折进去，自动翻到外侧
  if (pn.avoidGutter && pn.gutterGap > 0) {
    let side = pn.pos === 'bottom-left' || pn.pos === 'top-left' ? 'left'
      : pn.pos === 'bottom-right' || pn.pos === 'top-right' ? 'right'
      : pn.pos === 'mirror' ? (o % 2 === 0 ? 'right' : 'left') : '';
    if (side) {
      const gs = pn.gutterSide === 'alternate' ? (o % 2 === 0 ? 'left' : 'right') : pn.gutterSide;
      if (gs === side) side = gs === 'left' ? 'right' : 'left';
      vx = side === 'left' ? 28 : pn.viewW - tw - 28;
    }
  }
  const p = cv(vx, vy);
  // 白底衬：扫描件底色花，浅灰页码直接印上去看不清
  if (pn.halo) {
    const rr = Math.max(0, Math.min(14, pn.haloR || 0));
    page.drawRectangle({
      x: p.x - 3, y: p.y - 2.5, width: tw + 6, height: pn.size + 5,
      rx: rr, ry: rr,
      color: hexToRgb(pn.haloColor || '#ffffff'), opacity: pn.haloOpacity ?? 0.85,
      borderWidth: pn.haloBorder ? Math.max(0.1, Math.min(3, +pn.haloBdW || 0.6)) : 0,
      borderColor: hexToRgb(pn.haloBdColor || '#c9ced6'), borderOpacity: Math.min(1, (pn.haloOpacity ?? 0.85) + 0.1),
      rotate: degrees(cv.angle)
    });
  }
  /* 描边字：fillAndOutline 先描边再填字，深底扫描件上也清楚 */
  const pnStroke = pn.outline
    ? {
        strokeWidth: Math.max(0.1, Math.min(3, +pn.outlineW || 0.5)),
        strokeColor: hexToRgb(pn.outlineColor || '#ffffff'),
        renderMode: 2,
      }
    : {};
  page.drawText(text, { x: p.x, y: p.y, size: pn.size, font, color: hexToRgb(pn.color), opacity: pn.opacity ?? 1, rotate: degrees(cv.angle), ...pnStroke });
}

function drawBates(page, map, font, bt, index, ord) {
  const cv = mapper(map);
  const oo = ord == null ? index : ord;
  const num = String((bt.start || 1) + index).padStart(bt.pad || 6, '0');
  const text = String(bt.prefix || '') + num;
  const size = bt.size || 9;
  const tw = font.widthOfTextAtSize(text, size);
  let vx = bt.pos === 'bottom-left' || bt.pos === 'top-left' ? 28 : bt.pos === 'bottom-center' ? (bt.viewW - tw) / 2 : bt.viewW - tw - 28;
  /* book：奇下偶上，双面装订后两个编号都落在切口一侧 */
  const vy = bt.pos === 'book' ? (oo % 2 === 0 ? bt.viewH - 18 : 22)
    : bt.pos === 'top-right' || bt.pos === 'top-left' ? 22 : 18;
  if (bt.avoidGutter && bt.gutterGap > 0) {
    let side = bt.pos === 'bottom-left' || bt.pos === 'top-left' ? 'left'
      : bt.pos === 'bottom-right' || bt.pos === 'top-right' ? 'right'
      : bt.pos === 'book' ? (oo % 2 === 0 ? 'right' : 'left') : '';
    if (side) {
      const gs = bt.gutterSide === 'alternate' ? (oo % 2 === 0 ? 'left' : 'right') : bt.gutterSide;
      if (gs === side) side = gs === 'left' ? 'right' : 'left';
      if (side !== 'right' && side !== 'left') side = 'right';
      vx = side === 'left' ? 28 : bt.viewW - tw - 28;
    }
  }
  const p = cv(vx, vy);
  const btStroke = bt.outline
    ? {
        strokeWidth: Math.max(0.1, Math.min(3, +bt.outlineW || 0.5)),
        strokeColor: hexToRgb(bt.outlineColor || '#ffffff'),
        renderMode: 2,
      }
    : {};
  page.drawText(text, { x: p.x, y: p.y, size, font, color: hexToRgb(bt.color || '#111827'), rotate: degrees(cv.angle), ...btStroke });
}

/** 把 model 里的 field 项建成真的 AcroForm 字段 */
/* 链接注释：/Annots 里写 /Subtype /Link，支持外链 URI 与文档内跳页 */
function addLinks(doc, page, model, map, pageRefs) {
  const links = (model || []).filter((m) => m.type === 'link' && (m.url || m.page));
  if (!links.length) return 0;
  const ctx = doc.context;
  const cv = mapper(map);
  let arr = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
  if (!arr) {
    arr = ctx.obj([]);
    page.node.set(PDFName.of('Annots'), arr);
  }
  let made = 0;
  for (const m of links) {
    const a = cv(m.x, m.y + m.h);
    const b = cv(m.x + m.w, m.y);
    const rect = [
      Math.min(a.x, b.x), Math.min(a.y, b.y),
      Math.max(a.x, b.x), Math.max(a.y, b.y)
    ].map((v) => Math.round(v * 100) / 100);
    if (rect[2] - rect[0] < 4 || rect[3] - rect[1] < 4) continue;
    const dict = {
      Type: 'Annot',
      Subtype: 'Link',
      Rect: rect,
      Border: [0, 0, 0],
      F: 4,
      P: page.ref
    };
    if (m.url) {
      dict.A = { Type: 'Action', S: 'URI', URI: PDFString.of(String(m.url)) };
    } else {
      const target = pageRefs[(m.page || 1) - 1];
      if (!target) continue;
      dict.Dest = ctx.obj([target, PDFName.of('Fit')]);
    }
    try {
      arr.push(ctx.register(ctx.obj(dict)));
      made++;
    } catch (e) { console.warn('写链接失败', e); }
  }
  return made;
}

function addFormField(form, page, m, map, font) {
  const cv = mapper(map);
  const a = cv(m.x, m.y + m.h);
  const b = cv(m.x + m.w, m.y);
  const rect = {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(b.x - a.x),
    height: Math.abs(b.y - a.y)
  };
  if (rect.width < 6 || rect.height < 6) return false;
  const name = m.name;
  if (!name || form.getFields().some((f) => f.getName() === name)) return false;
  const size = Math.max(8, Math.min(12, rect.height * 0.55));
  if (m.kind === 'check') {
    const f = form.createCheckBox(name);
    f.addToPage(page, rect);
    if (m.value) f.check();
  } else if (m.kind === 'select') {
    const f = form.createDropdown(name);
    const opts = (m.options || []).filter(Boolean);
    f.setOptions(opts.length ? opts : ['选项一', '选项二']);
    if (m.value && opts.includes(m.value)) f.select(m.value);
    f.addToPage(page, rect, { font, size });
  } else {
    const f = form.createTextField(name);
    if (m.value) f.setText(String(m.value));
    f.addToPage(page, rect, { font, size });
  }
  return true;
}

/* ---------- 主入口 ---------- */
/**
 * @param {Object} o
 * @param {Map<string, Uint8Array>} o.sources  docId -> 原始字节
 * @param {Array} o.pages [{docId, index, extraRot, model, inkPng, map, viewW, viewH}]
 * @param {Object} o.opts { watermark, pageNumber, flattenForm }
 */
export async function buildPdf({ sources, pages, opts = {} }) {
  const out = await PDFDocument.create();
  out.registerFontkit(fontkit);
  let font;
  try {
    const buf = await fontBytes();
    font = await out.embedFont(buf, { subset: true });
  } catch (e) {
    throw new Error(`导出字体不可用，请重试或重新选择字体：${e.message}`);
  }

  const loaded = new Map();
  for (const [id, bytes] of sources) {
    const d = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
    loaded.set(id, d);
  }
  const copiedPageSources = [];

  // 只在水印/页码/贝茨作用于指定页时用：range 是 0 基页序号数组
  const range = Array.isArray(opts.range) && opts.range.length ? new Set(opts.range) : null;
  const seq = (i) => (range ? opts.range.indexOf(i) : i);
  let wmImg = null;
  if (opts.imageWatermark && opts.imageWatermark.bytes) {
    try {
      const iw = opts.imageWatermark;
      wmImg = iw.mime === 'image/jpeg' ? await out.embedJpg(iw.bytes) : await out.embedPng(iw.bytes);
    } catch (e) { console.warn('水印图片嵌入失败', e); }
  }
  const iwSet = opts.imageWatermark && Array.isArray(opts.imageWatermark.range) && opts.imageWatermark.range.length
    ? new Set(opts.imageWatermark.range)
    : null;   // 图水印自己的页码范围，空=全部页（不复用 waterMark 的 range）
  const total = pages.length;
  // 贝茨有自己的页码范围：与文字水印的 range 互不影响
  // 成对排版的生效范围：范围外的页不印页码、也不印贝茨（排版只作用于指定页）
  const pairSet = opts.pageNumber && Array.isArray(opts.pageNumber.pairRange) && opts.pageNumber.pairRange.length
    ? new Set(opts.pageNumber.pairRange)
    : null;
  const batesRange = Array.isArray(opts.batesRange) && opts.batesRange.length ? opts.batesRange : null;
  // 第二套水印文字：这些页不用主文字，改用 text2（封面「原件」/ 正文「副本」这类）
  const wm2Set = opts.watermark && opts.watermark.text2 && Array.isArray(opts.watermark.range2) && opts.watermark.range2.length
    ? new Set(opts.watermark.range2)
    : null;
  const batesSet = batesRange ? new Set(batesRange) : null;
  let madeFields = false;
  const pendingLinks = [];
  for (let i = 0; i < total; i++) {
    const spec = pages[i];
    const src = loaded.get(spec.docId);
    if (!src) continue;
    const [pg] = await out.copyPages(src, [spec.index]);
    out.addPage(pg);
    copiedPageSources.push({ page: pg, source: spec.docId });

    const baseRot = pg.getRotation().angle || 0;
    const finalRot = (((baseRot + (spec.extraRot || 0)) % 360) + 360) % 360;
    if (finalRot !== baseRot) pg.setRotation(degrees(finalRot));

    const map = spec.map;
    if (spec.inkPng) {
      try {
        const png = await out.embedPng(spec.inkPng);
        const anchor = mapper(map)(0, spec.viewH);
        pg.drawImage(png, { x: anchor.x, y: anchor.y, width: spec.viewW, height: spec.viewH, rotate: degrees(mapper(map).angle) });
      } catch (e) { console.warn('墨迹叠加失败', e); }
    }

    if (spec.model && spec.model.length) {
      await drawModel(out, pg, spec.model, map, font);
    }
    if (opts.cropMarks) drawCropMarks(pg, map, opts.cropMarks);
    const inRange = !range || range.has(i);
    const wmAlt = !!(wm2Set && wm2Set.has(i) && opts.watermark.text2);
    if ((inRange && opts.watermark && opts.watermark.text) || wmAlt) {
      drawWatermark(pg, map, font, {
        ...opts.watermark,
        text: wmAlt ? opts.watermark.text2 : opts.watermark.text,
        viewW: spec.viewW, viewH: spec.viewH
      });
    }
    if (wmImg && (iwSet ? iwSet.has(i) : true)) {
      drawImageWatermark(pg, map, wmImg, { ...opts.imageWatermark, viewW: spec.viewW, viewH: spec.viewH });
    }
    if (inRange && (!pairSet || pairSet.has(i)) && opts.pageNumber && opts.pageNumber.enabled) {
      drawPageNo(pg, map, font, { ...opts.pageNumber, viewW: spec.viewW, viewH: spec.viewH, label: spec.label }, seq(i), range ? opts.range.length : total, i);
    }
    const batesIn = (!batesSet || batesSet.has(i)) && (!pairSet || pairSet.has(i));
    if (batesIn && opts.bates && opts.bates.enabled) {
      // 重新起号：只给正文编号时 3-10 页从 0001 开始，而不是 0003
      const batesNum = batesSet && opts.bates.resetInRange ? Math.max(0, batesRange.indexOf(i)) : seq(i);
      drawBates(pg, map, font, { ...opts.bates, viewW: spec.viewW, viewH: spec.viewH }, batesNum, i);
    }
    if ((spec.model || []).some((m) => m.type === 'link')) pendingLinks.push({ pg, model: spec.model, map });
    const fields = (spec.model || []).filter((m) => m.type === 'field');
    if (fields.length) {
      const form = out.getForm();
      for (const m of fields) {
        try {
          if (addFormField(form, pg, m, map, font)) madeFields = true;
        } catch (e) { console.warn('建表单字段失败', m.name, e); }
      }
    }
    if (opts.onProgress) opts.onProgress(i + 1, total);
    // 让出主线程：几百页的文档导出时界面不会整段卡死
    await new Promise((r) => setTimeout(r, 0));
  }

  if (pendingLinks.length) {
    const pageRefs = out.getPages().map((p) => p.ref);
    let n = 0;
    for (const it of pendingLinks) {
      try { n += addLinks(out, it.pg, it.model, it.map, pageRefs); } catch (e) { console.warn('链接写入失败', e); }
    }
    if (n) console.log(`写入 ${n} 个链接注释`);
  }

  const importedFields = restoreCopiedForms(out, copiedPageSources, loaded);
  if (madeFields || importedFields) {
    try { out.getForm().updateFieldAppearances(font); } catch (e) { console.warn('字段外观刷新失败', e); }
  }

  if (opts.bookmarks && opts.bookmarks.length) {
    try { writeOutline(out, opts.bookmarks); } catch (e) { console.warn('写书签失败', e); }
  }

  if (opts.meta) {
    try {
      out.setTitle(opts.meta.title || '');
      if (opts.meta.author) out.setAuthor(String(opts.meta.author));
      if (opts.meta.subject) out.setSubject(String(opts.meta.subject));
      if (opts.meta.keywords) {
        out.setKeywords(String(opts.meta.keywords).split(/[,，;；\s]+/).filter(Boolean));
      }
      const dt = (v) => {
        if (!v) return null;
        const d = v instanceof Date ? v : new Date(v);
        return Number.isNaN(d.getTime()) ? null : d;
      };
      const created = dt(opts.meta.created);
      const modified = dt(opts.meta.modified);
      if (created) out.setCreationDate(created);
      if (modified) out.setModificationDate(modified);
      out.setProducer('PDF Studio');
      out.setCreator('PDF Studio (纯前端)');
    } catch { /* ignore */ }
  }
  return out.save({ useObjectStreams: true });
}

/* ---------- 书签目录（Outline） ---------- */
/** pdf-lib 没有写大纲的 API，只能自己拼 Outline 字典 */
const u16hex = (t) =>
  'FEFF' + [...String(t)].map((c) => c.codePointAt(0).toString(16).padStart(4, '0')).join('').toUpperCase();

function writeOutline(doc, items) {
  const count = doc.getPageCount();
  const list = (items || []).filter((it) => it && it.title && it.page >= 0 && it.page < count);
  if (!list.length) return;
  const ctx = doc.context;
  const pages = doc.getPages();
  const rootRef = ctx.nextRef();
  const refs = list.map(() => ctx.nextRef());

  const dicts = list.map((it, i) => {
    const d = ctx.obj({
      Title: PDFHexString.of(u16hex(it.title)),
      Dest: ctx.obj([pages[it.page].ref, PDFName.of('Fit')])
    });
    ctx.assign(refs[i], d);
    return d;
  });

  // depth 合法化：首项为 0，每项最多比上一项深一级，最深 4 级
  const depths = [];
  let prev = -1;
  for (const it of list) {
    const d = Math.max(0, Math.min(Math.round(it.depth || 0), prev + 1, 4));
    depths.push(d);
    prev = d;
  }
  const parentOf = new Array(list.length).fill(-1);
  const children = list.map(() => []);
  const stack = [];
  for (let i = 0; i < list.length; i++) {
    const d = depths[i];
    stack.length = d;
    if (d > 0) {
      parentOf[i] = stack[d - 1];
      children[parentOf[i]].push(i);
    }
    stack[d] = i;
  }
  const roots = list.map((_, i) => i).filter((i) => parentOf[i] < 0);

  const linkSiblings = (sibs, parentRef) => {
    sibs.forEach((idx, k) => {
      const d = dicts[idx];
      d.set(PDFName.of('Parent'), parentRef);
      if (k > 0) d.set(PDFName.of('Prev'), refs[sibs[k - 1]]);
      if (k < sibs.length - 1) d.set(PDFName.of('Next'), refs[sibs[k + 1]]);
      const ch = children[idx];
      if (ch.length) {
        d.set(PDFName.of('First'), refs[ch[0]]);
        d.set(PDFName.of('Last'), refs[ch[ch.length - 1]]);
        d.set(PDFName.of('Count'), ctx.obj(ch.length));
        linkSiblings(ch, refs[idx]);
      }
    });
  };
  linkSiblings(roots, rootRef);

  const root = ctx.obj({
    Type: PDFName.of('Outlines'),
    First: refs[roots[0]],
    Last: refs[roots[roots.length - 1]],
    Count: ctx.obj(list.length)
  });
  ctx.assign(rootRef, root);
  doc.catalog.set(PDFName.of('Outlines'), rootRef);
  doc.catalog.set(PDFName.of('PageMode'), PDFName.of('UseOutlines'));
}

/* ---------- 表单 ---------- */
/**
 * 字段类型。构建产物会把类名压成短名，`constructor.name` 在 dist 里认不出来，
 * 所以一律先走 instanceof，只有都不匹配时才退回类名（兼容将来新增类型）。
 */
function fieldType(f) {
  if (f instanceof PDFTextField) return 'PDFTextField';
  if (f instanceof PDFCheckBox) return 'PDFCheckBox';
  if (f instanceof PDFDropdown) return 'PDFDropdown';
  if (f instanceof PDFRadioGroup) return 'PDFRadioGroup';
  if (f instanceof PDFOptionList) return 'PDFOptionList';
  const n = f.constructor && f.constructor.name;
  return typeof n === 'string' && n.indexOf('PDF') === 0 ? n : 'PDFTextField';
}
export async function readForm(bytes) {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  const form = doc.getForm();
  return form.getFields().map((f) => {
    const name = f.getName();
    const type = fieldType(f);
    let value = '';
    try {
      if (type === 'PDFTextField') value = f.getText() || '';
      else if (type === 'PDFCheckBox') value = f.isChecked();
      else if (type === 'PDFDropdown') value = (f.getSelected() || []).join(',');
      else if (type === 'PDFRadioGroup') value = f.getSelected() || '';
      else if (type === 'PDFOptionList') value = (f.getSelected() || []).join(',');
    } catch { /* ignore */ }
    let options = [];
    try {
      if (type === 'PDFDropdown' || type === 'PDFOptionList' || type === 'PDFRadioGroup') {
        options = f.getOptions().map(String);
      }
    } catch { /* ignore */ }
    let required = false;
    let readOnly = false;
    try { required = !!f.isRequired(); } catch { /* 旧版本没有这个 API */ }
    try { readOnly = !!f.isReadOnly(); } catch { /* 同上 */ }
    return { name, type, value, options, required, readOnly };
  });
}

export async function applyForm(bytes, values, flatten) {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  const form = doc.getForm();
  for (const f of form.getFields()) {
    if (f.isReadOnly() || !Object.hasOwn(values, f.getName())) continue;
    const v = values[f.getName()];
    if (v === undefined || v === null) continue;
    const type = fieldType(f);
    try {
      if (type === 'PDFTextField') f.setText(String(v));
      else if (type === 'PDFCheckBox') (v ? f.check() : f.uncheck());
      else if (v === '' && ['PDFDropdown', 'PDFOptionList', 'PDFRadioGroup'].includes(type)) f.clear();
      else if (type === 'PDFDropdown') f.select(String(v));
      else if (type === 'PDFRadioGroup') f.select(String(v));
      else if (type === 'PDFOptionList') f.select(Array.isArray(v) ? v.map(String) : [String(v)]);
    } catch (e) { throw new Error(`字段 ${f.getName()} 写入失败：${e.message}`); }
  }
  // 重设自身值：强制所有字段重排外观（否则未改动的字段仍沿用旧 Helvetica 外观）
  for (const f of form.getFields()) {
    const type = fieldType(f);
    try {
      if (type === 'PDFTextField') f.setText(f.getText() ?? '');
      else if (type === 'PDFDropdown' || type === 'PDFOptionList') {
        const sel = f.getSelected();
        if (sel.length) f.select(type === 'PDFDropdown' ? sel[0] : sel);
      }
    } catch { /* ignore */ }
  }
  // 表单外观字体：默认 Helvetica 画不出中文，改用内置中文字体重排外观
  doc.registerFontkit(fontkit);
  const appFont = await doc.embedFont(await fontBytes(), { subset: true });
  form.updateFieldAppearances(appFont);
  if (flatten) form.flatten();
  return doc.save({ useObjectStreams: true });
}

/* ---------- 工具 ---------- */
export async function getPageCount(bytes) {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  return doc.getPageCount();
}

export async function pageSizes(bytes) {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  return doc.getPages().map((p) => ({ w: p.getWidth(), h: p.getHeight(), rot: p.getRotation().angle || 0 }));
}
