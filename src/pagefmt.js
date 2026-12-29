// 纯格式化助手：不依赖 DOM、不依赖应用状态，便于单独测试与复用。
// 从 main.js 抽出的第一刀（第一百五十六批），目的是降低 main.js 的单文件体积。

export const chr10 = () => String.fromCharCode(10);

/** 阿拉伯数字 → 小写罗马数字（1 → i，4 → iv，1990 → mcmxc）。越界返回十进制。 */
export function romanOf(n) {
  const v = Math.floor(Number(n) || 0);
  if (v < 1 || v > 3999) return String(v);
  const t = [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'],
    [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];
  let out = '';
  let rest = v;
  for (const [k, sym] of t) {
    while (rest >= k) { out += sym; rest -= k; }
  }
  return out;
}

/** 阿拉伯数字 → 字母序号（1 → a，26 → z，27 → aa）。 */
export function alphaOf(n) {
  let v = Math.floor(Number(n) || 0);
  if (v < 1) return String(v);
  let out = '';
  while (v > 0) {
    v -= 1;
    out = String.fromCharCode(97 + (v % 26)) + out;
    v = Math.floor(v / 26);
  }
  return out;
}

/** 按样式把序号转成标签文本。style: D 十进制 / R 大写罗马 / r 小写罗马 / A 大写字母 / a 小写字母 / none 只留前缀。 */
export function labelNum(n, style) {
  const st = style || 'D';
  if (st === 'none') return '';
  if (st === 'R') return romanOf(n).toUpperCase();
  if (st === 'r') return romanOf(n);
  if (st === 'A') return alphaOf(n).toUpperCase();
  if (st === 'a') return alphaOf(n);
  return String(n);
}

/** 取某一页的标签：ranges 形如 [{ from: 0, style: 'r', start: 1, prefix: '' }, …]（from 是 0 基页序号）。 */
export function labelAt(ranges, index) {
  const list = Array.isArray(ranges) ? ranges : [];
  if (!list.length) return String(index + 1);
  let hit = null;
  for (const r of list) {
    if (Number(r.from) <= index) hit = r;
    else break;
  }
  if (!hit) return String(index + 1);
  const base = Number(hit.start) > 0 ? Number(hit.start) : 1;
  const n = base + (index - Number(hit.from));
  return (hit.prefix || '') + labelNum(n, hit.style);
}

/** 整篇每页的标签数组，页码输入框的提示、导出清单都用它。 */
export function labelList(ranges, total) {
  const out = [];
  for (let i = 0; i < (total || 0); i++) out.push(labelAt(ranges, i));
  return out;
}


/** PDF 点尺寸键 `595x842` → `210×297mm`；非法输入返回空串。 */
export function mmOfKey(k) {
  const m = /^(\d+)x(\d+)$/.exec(String(k || ''));
  if (!m) return '';
  return `${Math.round((+m[1] * 25.4) / 72)}×${Math.round((+m[2] * 25.4) / 72)}mm`;
}

/** 把尺寸键认成纸名（容差 3pt），认不出就退回毫米尺寸。sizes 形如 [[595.28, 841.89, 'A4'], …]。 */
export function sizeKeyLabel(k, sizes = []) {
  const m = /^(\d+)x(\d+)$/.exec(String(k || ''));
  if (!m) return '';
  const w = +m[1];
  const h = +m[2];
  const hit = (sizes || []).find((p) => Math.abs(p[0] - w) <= 3 && Math.abs(p[1] - h) <= 3);
  return hit ? hit[2] : `${Math.round((w * 25.4) / 72)}×${Math.round((h * 25.4) / 72)}`;
}

/** 字节数 → `3 KB` / `1.2 MB`。 */
export function szTxt(b) {
  return b >= 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.round(b / 1024) + ' KB';
}

/** 时间戳 → `YYYY/MM/DD HH:mm`。 */
export function fmtWhen(t) {
  if (!t) return '—';
  const d = new Date(t);
  const p2 = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '/' + p2(d.getMonth() + 1) + '/' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes());
}

/** 对比用的 `旧 → 新（单位）`，相同时补一句「（不变）」。 */
export function arrow(a, b, unit) {
  const same = String(a) === String(b);
  return a + unit + ' → ' + b + unit + (same ? '（不变）' : '');
}

/** 尺寸键 → `{ width, height }`，非法输入返回 null。 */
export function sizeKeyDims(k) {
  const m = /^(\d+)x(\d+)$/.exec(String(k || ''));
  return m ? { width: +m[1], height: +m[2] } : null;
}

/** 在三档体积里选「质量最高且不超过上限」的一档；都不满足时返回需要的渲染比例。 */
/* 两份体检数据的差异：只返回变化的行 */
export function compareDiag(old, cur) {
  const rows = [];
  const push = (name, before, after, change) => {
    if (String(before) !== String(after)) rows.push({ name, before: String(before), after: String(after), change: change || '变化' });
  };
  push('总页数', old.pages, cur.pages);
  push('纸张混排页数', (old.mix && old.mix.diff) || 0, (cur.mix && cur.mix.diff) || 0);
  const ol = old.low || [];
  const cl = cur.low || [];
  push('低清页数', ol.length, cl.length);
  const added = cl.filter((p) => !ol.includes(p));
  const gone = ol.filter((p) => !cl.includes(p));
  if (added.length) rows.push({ name: '新增低清页', before: '—', after: added.join('、'), change: '变差' });
  if (gone.length) rows.push({ name: '已不是低清', before: gone.join('、'), after: '—', change: '改善' });
  const a = new Map((old.perPage || []).map((p) => [p.page, p]));
  const b = new Map((cur.perPage || []).map((p) => [p.page, p]));
  const pages = [...new Set([...a.keys(), ...b.keys()])].sort((x, y) => x - y);
  for (const p of pages) {
    const x = a.get(p) || {};
    const y = b.get(p) || {};
    if ((x.dpi || 0) !== (y.dpi || 0)) {
      const xd = x.dpi || 0;
      const yd = y.dpi || 0;
      push('第 ' + p + ' 页 dpi', xd, yd, yd > xd ? '改善' : '变差');
    }
    if ((x.size || '') !== (y.size || '')) push('第 ' + p + ' 页纸张', x.size || '—', y.size || '—');
  }
  return rows;
}

/* 某个尺寸在给定 dpi 下需要多少像素 */
export function needPx(pt, dpi) {
  const v = Math.round(((+pt || 0) / 72) * (+dpi || 0));
  return v > 0 ? v : 0;
}

/* 重扫建议的一行文案 */
export function rescanLine(no, curDpi, pxW, pxH, target = 150) {
  const now = curDpi ? `${curDpi} dpi` : '没有位图';
  return `第 ${no} 页：现在 ${now}，按 ${target} dpi 打印需 ${pxW}×${pxH} px`;
}

/* 在可选渲染倍数里挑不超过上限的最大一档；都不满足取最小档 */
export function pickScaleAtMost(options, limit) {
  const all = options.map((v) => +v).filter((v) => Number.isFinite(v) && v > 0);
  if (!all.length) return 0;
  const fit = all.filter((v) => v <= limit + 0.001).sort((a, b) => b - a)[0];
  return fit || Math.min(...all);
}

export function pickQualityByTarget(rows, limit) {
  const hit = rows.filter((r) => r.bytes <= limit).sort((a, b) => b.bytes - a.bytes)[0];
  if (hit) return { q: hit.q, name: hit.name, bytes: hit.bytes };
  const smallest = rows[rows.length - 1];
  if (!smallest) return null;
  return { needScale: Math.sqrt(limit / smallest.bytes) };
}


