/* 体检计算：纸张尺寸分布与低清页筛选。
 * 这里只放不碰 DOM 的纯逻辑，页面状态与 pdf.js 访问通过 ctx 注入，
 * 免得和 main.js 形成循环依赖。ctx 需要：{ S, getPdf, normRot, pageSizeCache, lowPageSet }。 */

export function pageSizeKey(sp) {
  return sp ? `${sp.docId}:${sp.index}:${sp.extraRot || 0}` : '';
}

export function rangeIdxs(rng, list) {
  return rng && rng.length ? rng : (list || []).map((_, i) => i);
}

/** 单页纸张尺寸键，形如 `595x842`；算不出来返回 'x'（不写缓存，下次还会重试） */
export async function sizeKeyAt(ctx, i) {
  const sp = ctx.S.pages[i];
  if (!sp) return 'x';
  const ck = pageSizeKey(sp);
  if (ctx.pageSizeCache.has(ck)) return ctx.pageSizeCache.get(ck);
  try {
    const doc = await ctx.getPdf(sp.docId);
    const page = await doc.getPage(sp.index + 1);
    const vp = page.getViewport({ scale: 1, rotation: ctx.normRot(page.rotate + (sp.extraRot || 0)) });
    const k = `${Math.round(vp.width)}x${Math.round(vp.height)}`;
    ctx.pageSizeCache.set(ck, k);
    return k;
  } catch {
    return 'x';
  }
}

/** 导出范围内的纸张构成。最多扫 60 页，返回第一页纸型、混排页数、各纸型计数与逐页记录 */
export async function rangeSizeMix(ctx, rng, list) {
  const idxs = rangeIdxs(rng, list);
  const cap = idxs.slice(0, 60);
  const rows = [];
  const keys = new Map();
  for (const i of cap) {
    const k = await sizeKeyAt(ctx, i);
    if (k === 'x') continue;
    keys.set(k, (keys.get(k) || 0) + 1);
    rows.push({ n: i + 1, k });
  }
  const sorted = [...keys.entries()].sort((a, b) => b[1] - a[1]);
  const first = sorted.length ? sorted[0][0] : '';
  return {
    first,
    diff: first ? rows.filter((r) => r.k !== first).length : 0,
    kinds: keys.size,
    list: sorted,
    pages: rows,
    scanned: cap.length,
    total: idxs.length
  };
}

/** 导出范围里低于 150 dpi 的页（0 基索引） */
export function lowWarnPages(ctx, rng, list) {
  return rangeIdxs(rng, list).filter((i) => ctx.lowPageSet.has(i));
}

/** 第一百六十二批：把比对结果摊成缩略图标记 [[页索引, 'worse'|'better'|'info', 原因]] */
export function diffMarksOf(rows, pageCount) {
  const seen = new Map();
  const bump = (i, kind, why) => {
    if (!Number.isInteger(i) || i < 0 || i >= pageCount) return;
    const cur = seen.get(i) || { kind: 'better', why: [] };
    const rank = { worse: 3, info: 2, better: 1 };
    if ((rank[kind] || 0) > (rank[cur.kind] || 0)) cur.kind = kind;
    if (why && !cur.why.includes(why)) cur.why.push(why);
    seen.set(i, cur);
  };
  const pagesOf = (text) => String(text || '')
    .split(/[、,，\s]+/)
    .map((x) => +x)
    .filter((x) => Number.isInteger(x) && x > 0)
    .map((x) => x - 1);
  for (const r of rows || []) {
    const name = r.name || '';
    if (name === '新增低清页') {
      for (const i of pagesOf(r.after)) bump(i, 'worse', '低清');
      continue;
    }
    if (name === '已不是低清') {
      for (const i of pagesOf(r.before)) bump(i, 'better', '低清');
      continue;
    }
    const m = /^第 (\d+) 页(.*)$/.exec(name);
    if (!m) continue;
    const i = +m[1] - 1;
    const kind = r.change === '变差' ? 'worse' : r.change === '改善' ? 'better' : 'info';
    const field = (m[2] || '').trim() || '变化';
    bump(i, kind, field + ' ' + r.before + '→' + r.after);
  }
  const out = [];
  for (const [i, v] of seen) out.push([i, v.kind, v.why.join('；')]);
  return out;
}
