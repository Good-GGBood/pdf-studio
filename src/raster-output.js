// Text items are anchored on their baseline. Account for descenders and
// the text direction (including pages rotated by the user).
export function keywordMask(item, unit = 1) {
  const {left, top, height:h, angle = 0} = item;
  const c = Math.cos(angle), s = Math.sin(angle);
  const base = top + h;
  const xs = [], ys = [];
  for (const u of [-2, item.width * unit + 2]) {
    for (const v of [-h - 1, h * 0.3 + 1]) {
      xs.push(left + u*c - v*s);
      ys.push(base + u*s + v*c);
    }
  }
  const x = Math.min(...xs), y = Math.min(...ys);
  return { type:'whiteout', color:'#111827', opacity:1, x, y,
    w:Math.max(...xs)-x, h:Math.max(...ys)-y };
}

// Redaction is independent of the normal annotation export preference.
// Paint last, in actual bitmap pixels, rounding outwards at both edges.
export function burnMasks(canvas, viewport, masks) {
  const sx = canvas.width / viewport.width, sy = canvas.height / viewport.height;
  const ctx = canvas.getContext('2d');
  if (!ctx || !masks.length) throw new Error('未能生成遮盖图层。');
  ctx.save();
  try {
    ctx.resetTransform();
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    for (const {x,y,w,h,color} of masks) {
      const left = Math.max(0, Math.floor(x*sx)), top = Math.max(0, Math.floor(y*sy));
      const right = Math.min(canvas.width, Math.ceil((x+w)*sx));
      const bottom = Math.min(canvas.height, Math.ceil((y+h)*sy));
      if (![x,y,w,h,sx,sy].every(Number.isFinite) || w <= 0 || h <= 0 || right <= left || bottom <= top) {
        throw new Error('遮盖框无效或位于页外，请检查后重试。');
      }
      ctx.fillStyle = /^#[0-9a-f]{6}$/i.test(color) ? color : '#111827';
      ctx.fillRect(left, top, right-left, bottom-top);
    }
    if (ctx.isContextLost?.()) throw new Error('画布不可用，请减少页数后重试。');
  } finally {
    ctx.restore();
  }
}

// Keep the complete long image within the canvas limits, not just each page.
export function stripLayout(sizes) {
  const width = Math.max(...sizes.map(p => p.width));
  const height = sizes.reduce((n,p) => n+p.height,0);
  const gap = Math.min(12, Math.floor(1600 / sizes.length));
  const spaces = gap * (sizes.length-1);
  // Solve (width * s) * (height * s + spaces) <= 16 MP for s.
  const maxHeight = (Math.sqrt(spaces*spaces + 4 * height * 16e6 / width) - spaces) / 2;
  const scale = Math.min(2, 8192 / width, (16380-spaces) / height, maxHeight / height);
  const pixels = n => Math.floor(n * scale);
  const pages = sizes.map(p => ({width:pixels(p.width),height:pixels(p.height)}));
  if (!pages.length || pages.some(p => !(p.width >= 1 && p.height >= 1))) {
    throw new Error('文档过长或纸张尺寸异常，请改用分张导出图片。');
  }
  return { scale, gap, pages, width:pixels(width), height:spaces + pages.reduce((n,p) => n+p.height,0) };
}
