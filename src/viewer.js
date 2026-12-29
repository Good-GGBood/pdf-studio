import * as pdfjs from 'pdfjs-dist';
import { canvasPixelRatio } from './reader-geometry.js';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { pdfAssetOptions } from './pdf-assets.js';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

export { pdfjs };

export async function openDocument(bytes, password) {
  // pdf.js 会 detach 传入的 buffer，必须传副本，原始字节要留给导出用
  const opt = { data: bytes.slice(0), isEvalSupported: false, ...pdfAssetOptions(import.meta.env.BASE_URL, __PDFJS_ASSET_VERSION__) };
  if (password) opt.password = password;
  const task = pdfjs.getDocument(opt);
  try { return await task.promise; }
  catch (error) { await task.destroy().catch(() => undefined); throw error; }
}

export async function disposeDocument(document) {
  try {
    if (document?.loadingTask) await document.loadingTask.destroy();
    else if (typeof document?.destroy === 'function') await document.destroy();
  } catch { /* Already cancelled render / closed worker. */ }
}

/**
 * 把某一页渲染到 canvas。
 * @returns {Promise<{viewport:any, cssWidth:number, cssHeight:number}>} viewport 为 scale 空间的视口（CSS px）
 */
export async function renderPage(page, canvas, scale, rotation = 0, dpr = window.devicePixelRatio || 1) {
  const viewport = page.getViewport({ scale, rotation });
  const ratio = canvasPixelRatio(viewport.width, viewport.height, dpr, 16 * 1024 * 1024);
  const hi = page.getViewport({ scale: scale * ratio, rotation });

  canvas.width = Math.max(1, Math.floor(hi.width));
  canvas.height = Math.max(1, Math.floor(hi.height));
  canvas.style.width = `${viewport.width}px`;
  canvas.style.height = `${viewport.height}px`;

  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.save();
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.restore();

  await page.render({ canvasContext: ctx, viewport: hi }).promise;

  return { viewport, cssWidth: viewport.width, cssHeight: viewport.height };
}

/** 提取文本块（用于文本层 / 改字命中 / 搜索） */
export async function textItems(page, viewport) {
  const content = await page.getTextContent();
  const styles = content.styles || {};
  const items = [];
  for (const it of content.items) {
    if (!it.str || !it.str.trim()) continue;
    const tx = pdfjs.Util.transform(viewport.transform, it.transform);
    const h = Math.hypot(tx[2], tx[3]);
    if (!isFinite(h) || h <= 0) continue;
    items.push({
      str: it.str,
      angle: Math.atan2(tx[1],tx[0]),
      sourceX: it.transform[4], sourceY: it.transform[5], hasEOL: it.hasEOL,
      left: tx[4],
      top: tx[5] - h,
      width: Math.max(1, it.width * viewport.scale),
      height: h,
      font: (styles[it.fontName] && styles[it.fontName].fontFamily) || it.fontName || ''
    });
  }
  return items;
}

export async function renderThumb(page, width = 150, rotation = 0, dpr = 2) {
  const base = page.getViewport({ scale: 1, rotation });
  const scale = width / base.width;
  const viewport = page.getViewport({ scale, rotation });
  // 按 dpr 放大画布再交给 CSS 缩小：低分辨率下细笔画会被抗锯齿冲成接近白色，缩略图看起来就是空白的
  const ratio = canvasPixelRatio(viewport.width, viewport.height, dpr, 2 * 1024 * 1024, 4096);
  const hi = page.getViewport({ scale: scale * ratio, rotation });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.floor(hi.width));
  canvas.height = Math.max(1, Math.floor(hi.height));
  canvas.style.width = `${Math.round(viewport.width)}px`;
  canvas.style.height = `${Math.round(viewport.height)}px`;
  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport: hi }).promise;
  // 缩略图只有 150px 宽，正文细笔画经抗锯齿后几乎淡成白色。做法：先按页面自身的非白像素
  // 统计出「黑场」（2% 分位），把黑场拉到 0、白场保持 255，再适度加强对比；
  // 纯图片页不做强拉伸，避免把照片压成黑白块。
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const px = img.data;
  const hist = new Uint32Array(256);
  let nonWhite = 0;
  for (let i = 0; i < px.length; i += 4) {
    const v = ((px[i] + px[i + 1] + px[i + 2]) / 3) | 0;
    if (v < 244) { hist[v]++; nonWhite++; }
  }
  let blackPoint = 0;
  if (nonWhite) {
    let acc = 0;
    for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= nonWhite * 0.02) { blackPoint = v; break; } }
  }
  const photo = nonWhite > (px.length / 4) * 0.6;
  const k = photo ? 1.3 : 2.2;
  const span = 255 - blackPoint || 255;
  for (let i = 0; i < px.length; i += 4) {
    if (px[i] > 244 && px[i + 1] > 244 && px[i + 2] > 244) continue;
    for (let c = 0; c < 3; c++) {
      let v = Math.max(0, (px[i + c] - blackPoint) / span);
      v = Math.max(0, 1 - (1 - v) * k);
      px[i + c] = Math.min(255, v * 255);
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

export const OPS = pdfjs.OPS;

/** pdf.js 的图片对象 → canvas（兼容 ImageBitmap / 灰度 / RGB / RGBA） */
function imageToCanvas(img) {
  if (!img) return null;
  if (img instanceof HTMLCanvasElement) return img;
  const bmp = typeof ImageBitmap !== 'undefined' && img instanceof ImageBitmap ? img : img.bitmap;
  if (bmp) {
    const cv = document.createElement('canvas');
    cv.width = bmp.width; cv.height = bmp.height;
    cv.getContext('2d').drawImage(bmp, 0, 0);
    return cv;
  }
  const { width, height, kind, data } = img;
  if (!width || !height || !data) return null;
  const cv = document.createElement('canvas');
  cv.width = width; cv.height = height;
  const ctx = cv.getContext('2d');
  const out = ctx.createImageData(width, height);
  const px = out.data;
  if (kind === 3 || data.length === width * height * 4) {
    px.set(data);
    for (let i = 3; i < px.length; i += 4) if (!px[i]) px[i] = 255;
  } else if (kind === 2 || data.length === width * height * 3) {
    for (let i = 0, j = 0; i < data.length; i += 3, j += 4) {
      px[j] = data[i]; px[j + 1] = data[i + 1]; px[j + 2] = data[i + 2]; px[j + 3] = 255;
    }
  } else if (kind === 1 || data.length === width * height) {
    for (let i = 0, j = 0; i < data.length; i++, j += 4) {
      px[j] = px[j + 1] = px[j + 2] = data[i]; px[j + 3] = 255;
    }
  } else {
    return null;
  }
  ctx.putImageData(out, 0, 0);
  return cv;
}

/** pdf.js 的位图对象是延迟解码的：渲染一次才会填进 page.objs */
function pdfObject(page, name) {
  return new Promise((resolve) => {
    try { resolve(page.objs.get(name)); return; } catch (e) { /* 还没解码 */ }
    const timer = setTimeout(() => resolve(null), 2000);
    try {
      page.objs.get(name, (val) => { clearTimeout(timer); resolve(val); });
    } catch (e) { clearTimeout(timer); resolve(null); }
  });
}

/** 抽取一页里画出来的所有位图，返回 [{ width, height, canvas }] */
export async function extractImages(page) {
  const ops = await page.getOperatorList();
  const names = [];
  const seen = new Set();
  for (let k = 0; k < ops.fnArray.length; k++) {
    const fn = ops.fnArray[k];
    if (fn !== OPS.paintImageXObject && fn !== OPS.paintJpegXObject) continue;
    const arg = ops.argsArray[k][0];
    if (typeof arg === 'string' && !seen.has(arg)) { seen.add(arg); names.push(arg); }
  }
  const out = [];
  const push = (cv) => { if (cv && cv.width && cv.height) out.push({ width: cv.width, height: cv.height, canvas: cv }); };

  // 内联位图的数据就在操作数里，直接可用
  for (let k = 0; k < ops.fnArray.length; k++) {
    if (ops.fnArray[k] === OPS.paintInlineImageXObject) push(imageToCanvas(ops.argsArray[k][0]));
  }
  if (!names.length) return out;

  // 有名字的位图要等解码：先小尺寸渲染一次，把 page.objs 填好
  let pending = 0;
  for (const n of names) { try { page.objs.get(n); } catch (e) { pending++; } }
  if (pending) {
    try {
      const v0 = page.getViewport({ scale: 1 });
      const vp = page.getViewport({ scale: Math.min(1, 480 / Math.max(1, v0.width)) });
      const cv = document.createElement('canvas');
      cv.width = Math.max(1, Math.ceil(vp.width));
      cv.height = Math.max(1, Math.ceil(vp.height));
      await page.render({ canvasContext: cv.getContext('2d'), viewport: vp }).promise;
    } catch (e) { console.warn('预渲染失败，位图可能取不到', e); }
  }
  for (const n of names) push(imageToCanvas(await pdfObject(page, n)));
  return out;
}

/**
 * 抽取一页里画出来的位图，并给出它在页面上的位置（点，坐标系与 textItems 的 viewport 一致）。
 * 做法：跑一遍 operator list，跟踪 CTM（save/restore/transform），把图片的「单位正方形」
 * 映射到用户空间，再过 base.transform 换到视口坐标。
 * @returns {Promise<Array<{canvas:HTMLCanvasElement,left:number,top:number,width:number,height:number}>>}
 */
/**
 * 一页里位图「盖住的面积」占整页的比例（0~1）。只看操作数与变换矩阵，不解码像素，
 * 所以扫描件、超大图也能秒回。用来判断这一页导出时是「图像为主」还是「矢量为主」。
 */
export async function imageAreaRatio(page, rotation = 0) {
  const ops = await page.getOperatorList();
  const base = page.getViewport({ scale: 1, rotation });
  const pageArea = Math.max(1, base.width * base.height);
  const mul = (a, b) => [
    a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5]
  ];
  const at = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
  let ctm = [1, 0, 0, 1, 0, 0];
  const stack = [];
  let area = 0;
  for (let k = 0; k < ops.fnArray.length; k++) {
    const fn = ops.fnArray[k];
    if (fn === OPS.save) { stack.push(ctm.slice()); continue; }
    if (fn === OPS.restore) { ctm = stack.pop() || [1, 0, 0, 1, 0, 0]; continue; }
    if (fn === OPS.transform) { ctm = mul(ctm, ops.argsArray[k]); continue; }
    if (fn !== OPS.paintInlineImageXObject && fn !== OPS.paintImageXObject && fn !== OPS.paintJpegXObject && fn !== OPS.paintImageMaskXObject) continue;
    const p1 = at(ctm, 0, 0);
    const p2 = at(ctm, 1, 1);
    const v1 = at(base.transform, p1[0], p1[1]);
    const v2 = at(base.transform, p2[0], p2[1]);
    const w = Math.abs(v2[0] - v1[0]);
    const h = Math.abs(v2[1] - v1[1]);
    if (w < 4 || h < 4) continue;
    area += w * h;
  }
  return Math.min(1, area / pageArea);
}

/* 本页最大那张图的原始像素与等效 DPI——判断扫描件到底清不清楚 */
export async function imageDpi(page, rotation = 0) {
  const ops = await page.getOperatorList();
  const base = page.getViewport({ scale: 1, rotation });
  const mul = (a, b) => [
    a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5]
  ];
  const at = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
  const pxOf = (fn, args) => {
    if (fn === OPS.paintInlineImageXObject) {
      const im = args && args[0];
      return im && im.width && im.height ? [im.width, im.height] : null;
    }
    if (fn === OPS.paintJpegXObject) return args && args.length >= 3 ? [args[1], args[2]] : null;
    if (fn === OPS.paintImageXObject) {
      try {
        const im = page.objs && page.objs.get ? page.objs.get(args[0]) : null;
        if (im && im.width && im.height) return [im.width, im.height];
      } catch { /* 图还没解码，跳过这张 */ }
      return null;
    }
    return null;
  };
  let ctm = [1, 0, 0, 1, 0, 0];
  const stack = [];
  let count = 0;
  let best = null;
  const all = [];
  for (let k = 0; k < ops.fnArray.length; k++) {
    const fn = ops.fnArray[k];
    const args = ops.argsArray[k];
    if (fn === OPS.save) { stack.push(ctm.slice()); continue; }
    if (fn === OPS.restore) { ctm = stack.pop() || [1, 0, 0, 1, 0, 0]; continue; }
    if (fn === OPS.transform) { ctm = mul(ctm, args); continue; }
    if (fn !== OPS.paintInlineImageXObject && fn !== OPS.paintImageXObject && fn !== OPS.paintJpegXObject) continue;
    const p1 = at(ctm, 0, 0);
    const p2 = at(ctm, 1, 1);
    const v1 = at(base.transform, p1[0], p1[1]);
    const v2 = at(base.transform, p2[0], p2[1]);
    const w = Math.abs(v2[0] - v1[0]);
    const h = Math.abs(v2[1] - v1[1]);
    if (w < 4 || h < 4) continue;
    count += 1;
    const px = pxOf(fn, args);
    if (!px) continue;
    const area = w * h;
    all.push({ area, px, pt: [w, h] });
    if (!best || area > best.area) best = { area, px, pt: [w, h] };
  }
  if (!best) return null;
  return {
    count,
    pxW: best.px[0],
    pxH: best.px[1],
    ptW: Math.round(best.pt[0]),
    ptH: Math.round(best.pt[1]),
    dpi: Math.round(best.px[0] / (best.pt[0] / 72)),
    images: all
      .sort((a, b) => b.area - a.area)
      .slice(0, 8)
      .map((x) => ({
        pxW: x.px[0],
        pxH: x.px[1],
        ptW: Math.round(x.pt[0]),
        ptH: Math.round(x.pt[1]),
        dpi: Math.round(x.px[0] / (x.pt[0] / 72))
      }))
  };
}

export async function imagePlacements(page, rotation = 0) {
  const ops = await page.getOperatorList();
  const base = page.getViewport({ scale: 1, rotation });
  const mul = (a, b) => [
    a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5]
  ];
  const at = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
  let ctm = [1, 0, 0, 1, 0, 0];
  const stack = [];
  const hits = [];
  for (let k = 0; k < ops.fnArray.length; k++) {
    const fn = ops.fnArray[k];
    const args = ops.argsArray[k];
    if (fn === OPS.save) { stack.push(ctm.slice()); continue; }
    if (fn === OPS.restore) { ctm = stack.pop() || [1, 0, 0, 1, 0, 0]; continue; }
    if (fn === OPS.transform) { ctm = mul(ctm, args); continue; }
    const isInline = fn === OPS.paintInlineImageXObject;
    if (!isInline && fn !== OPS.paintImageXObject && fn !== OPS.paintJpegXObject) continue;
    const p1 = at(ctm, 0, 0);
    const p2 = at(ctm, 1, 1);
    const v1 = at(base.transform, p1[0], p1[1]);
    const v2 = at(base.transform, p2[0], p2[1]);
    hits.push({
      inline: isInline ? args[0] : null,
      ref: isInline ? null : args[0],
      left: Math.min(v1[0], v2[0]),
      top: Math.min(v1[1], v2[1]),
      width: Math.abs(v2[0] - v1[0]),
      height: Math.abs(v2[1] - v1[1])
    });
  }
  if (!hits.length) return [];

  // 有名字的位图要等解码：先小尺寸渲染一次，把 page.objs 填好（同 extractImages）
  const named = hits.filter((h) => !h.inline && typeof h.ref === 'string');
  if (named.length) {
    let pending = 0;
    for (const h of named) { try { page.objs.get(h.ref); } catch (e) { pending++; } }
    if (pending) {
      try {
        const v0 = page.getViewport({ scale: 1 });
        const vp = page.getViewport({ scale: Math.min(1, 480 / Math.max(1, v0.width)) });
        const cv = document.createElement('canvas');
        cv.width = Math.max(1, Math.ceil(vp.width));
        cv.height = Math.max(1, Math.ceil(vp.height));
        await page.render({ canvasContext: cv.getContext('2d'), viewport: vp }).promise;
      } catch (e) { console.warn('预渲染失败，位图可能取不到', e); }
    }
  }

  const out = [];
  for (const h of hits) {
    if (h.width < 4 || h.height < 4) continue; // 4pt 以下的小图标/噪点不要
    const cv = imageToCanvas(h.inline || (await pdfObject(page, h.ref)));
    if (!cv || !cv.width || !cv.height) continue;
    out.push({ canvas: cv, left: h.left, top: h.top, width: h.width, height: h.height });
  }
  return out;
}
