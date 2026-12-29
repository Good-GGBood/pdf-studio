/** PDF points → CSS pixels. 100% is 96 CSS px / 72 PDF pt. */
export const PDF_CSS_SCALE = 96 / 72;
export const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
export function readerScale({ width, height, availableWidth, availableHeight, mode = 'page', zoom = 1 }) {
  if (!(width > 0 && height > 0)) return PDF_CSS_SCALE;
  const widthScale = Math.max(1, availableWidth) / width;
  const heightScale = Math.max(1, availableHeight) / height;
  const scale = mode === 'width' ? widthScale : mode === 'legacy' ? widthScale * zoom
    : mode === 'custom' ? PDF_CSS_SCALE * clamp(zoom, .2, 6) : Math.min(widthScale, heightScale);
  return clamp(scale, .01, 8);
}
export function canvasPixelRatio(width, height, requested = 1, maxPixels = 8 * 1024 * 1024, maxEdge = 8192) {
  const w = Math.max(1, width), h = Math.max(1, height);
  return Math.max(.0001, Math.min(Math.max(1, requested), 3, Math.sqrt(maxPixels / (w * h)), maxEdge / w, maxEdge / h));
}
export function pageAnchor(rect, clientX, clientY) {
  if (!(rect.width > 0 && rect.height > 0)) return null;
  return { u: clamp((clientX - rect.left) / rect.width, 0, 1), v: clamp((clientY - rect.top) / rect.height, 0, 1), x: clientX, y: clientY };
}
export function anchorDelta(anchor, rect) {
  return { x: rect.left + anchor.u * rect.width - anchor.x, y: rect.top + anchor.v * rect.height - anchor.y };
}
