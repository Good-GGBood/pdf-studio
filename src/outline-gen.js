/**
 * 从文本块里按字号识别标题，生成书签目录。
 * 纯函数，不碰 DOM / pdf.js，便于 Node 单测。
 *
 * pages: [{ page: 0 基页码, items: [{ str, size }] }]
 * 返回: [{ title, page, size, level }]，level 从 1 开始
 */
export function headingsFromPages(pages, { ratio = 1.25, max = 200, levels = 3 } = {}) {
  const all = [];
  for (const p of pages || []) {
    for (const it of p.items || []) {
      const t = String(it.str || '').trim();
      if (!t) continue;
      const size = +it.size;
      if (!(size > 0)) continue;
      all.push(size);
    }
  }
  if (!all.length) return [];

  const collect = (cut) => {
    const out = [];
    for (const p of pages) {
      for (const it of p.items || []) {
        const title = String(it.str || '').replace(/\s+/g, ' ').trim();
        const size = +it.size;
        if (!title || !(size >= cut)) continue;
        const last = out[out.length - 1];
        if (last && last.page === p.page && last.title === title) continue;
        out.push({ title, page: p.page, size: Math.round(size * 10) / 10 });
        if (out.length >= max) return out;
      }
    }
    return out;
  };

  // 正文基准取「出现最多的字号」（众数）：正文总比标题多，比中位数抗干扰
  const freq = new Map();
  for (const v of all) {
    const k = Math.round(v * 2) / 2;
    freq.set(k, (freq.get(k) || 0) + 1);
  }
  let body = 0;
  let best = -1;
  for (const [k, c] of freq) {
    if (c > best || (c === best && k < body)) { best = c; body = k; }
  }

  // 门槛：明显大于正文（默认 1.25 倍），至少多 1pt，避免正文因四舍五入被判成标题
  let heads = collect(Math.max(body * ratio, body + 1));

  // 兜底一：整页都是标题（没有正文字号）时，改用中位数作基准
  if (!heads.length) {
    const sorted = all.slice().sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)] || sorted[0];
    heads = collect(Math.max(median * ratio, median + 1));
  }
  if (!heads.length) return [];

  // 字号从大到小映射成 1..levels 级
  const uniq = [...new Set(heads.map((h) => h.size))].sort((a, b) => b - a).slice(0, levels);
  for (const h of heads) {
    const idx = uniq.indexOf(h.size);
    h.level = idx >= 0 ? idx + 1 : uniq.length;
  }
  return heads;
}
