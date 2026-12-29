/* 从文字层里猜表格：靠「行」和「列」的位置对齐，不需要线框。
   思路：先把 text items 聚成视觉行；行内按字距切开成单元格；
   连续 3 行以上都切出 2 个及以上单元格，且列位置对得上，就当成一张表。 */

function clusterRows(items) {
  const list = items
    .filter((it) => it.str && it.str.trim())
    .sort((a, b) => a.top - b.top || a.left - b.left);
  const rows = [];
  for (const it of list) {
    // 同一行判据改成「垂直范围重叠」：大号标题和小号数字基线不同，但视觉上在同一行
    const row = rows[rows.length - 1];
    if (row) {
      const itBottom = it.top + it.height;
      const overlap = Math.min(row.bottom, itBottom) - Math.max(row.top, it.top);
      const minH = Math.min(row.bottom - row.top, it.height);
      if (overlap > 0 && overlap >= minH * 0.5) {
        row.items.push(it);
        row.top = Math.min(row.top, it.top);
        row.bottom = Math.max(row.bottom, itBottom);
        continue;
      }
    }
    rows.push({ top: it.top, bottom: it.top + it.height, items: [it] });
  }
  return rows;
}

/* 行内按间距切单元格：间距超过 0.8 个字高才断开，避免把「第 1 行」拆成三格 */
function splitCells(row) {
  const items = row.items.slice().sort((a, b) => a.left - b.left);
  const cells = [];
  let cur = null;
  for (const it of items) {
    const gap = cur ? it.left - (cur.right) : Infinity;
    if (!cur || gap > Math.max(6, it.height * 0.8)) {
      cur = { left: it.left, right: it.left + it.width, text: it.str.trim() };
      cells.push(cur);
    } else {
      cur.text += (gap > Math.max(0.6, it.height * 0.12) ? ' ' : '') + it.str.trim();
      cur.right = Math.max(cur.right, it.left + it.width);
    }
  }
  return cells.filter((c) => c.text);
}

/* 把若干行的单元格按左边界聚成列，返回列数（允许 ±tol 抖动） */
function columnCenters(rows, tol = 10) {
  const xs = [];
  rows.forEach((r) => r.cells.forEach((c) => xs.push(c.left)));
  xs.sort((a, b) => a - b);
  const centers = [];
  for (const x of xs) {
    const last = centers[centers.length - 1];
    if (!last || x - last.sum / last.n > tol) centers.push({ sum: x, n: 1 });
    else {
      last.sum += x;
      last.n++;
    }
  }
  return centers.map((c) => c.sum / c.n);
}

/* 返回 [{ rows: [[...], ...] }]，rows 已是补齐后的二维字符串网格 */
/* 把一张表按行拆成纯文本行，列之间用 | 隔开：提取文字 / 复制时保留表格结构 */
export function tableToText(t) {
  const all = (t && t.spans) || [];
  return ((t && t.rows) || []).map((row, ri) => {
    const sp = all[ri] || [];
    const cells = [];
    row.forEach((c, i) => {
      if (sp[i] === 0) return; // 被左边那格跨列盖住，不重复输出
      cells.push(String(c == null ? '' : c).replace(/\s+/g, ' ').trim());
    });
    return cells.join(' | ');
  });
}

export function detectTables(items) {
  const raw = clusterRows(items).map((row) => ({
    top: row.top,
    bottom: Math.max(...row.items.map((it) => it.top + it.height)),
    cells: splitCells(row)
  }));
  const runs = [];
  let cur = [];
  const flush = () => {
    if (cur.length >= 3) runs.push(cur);
    cur = [];
  };
  for (const row of raw) {
    // A wide band of whitespace also separates tables when no text
    // appears between them (e.g. two independent grids on one page).
    const prev = cur.at(-1);
    if (prev && row.top - prev.bottom > Math.max(40,3*(prev.bottom-prev.top),3*(row.bottom-row.top))) flush();
    if (row.cells.length >= 2) cur.push(row);
    else flush();
  }
  flush();

  const tables = [];
  for (const run of runs) {
    const centers = columnCenters(run);
    if (centers.length < 2) continue;
    const tol = 8;
    const nCol = centers.length;
    const grid = [];
    const spans = [];
    const wByCol = new Array(nCol).fill(0);
    for (const row of run) {
      const cells = new Array(nCol).fill('');
      const sp = new Array(nCol).fill(1);
      for (const c of row.cells) {
        // 一个格子的横向范围盖住几列 = 跨几列（表头「合并单元格」就是这么来的）
        const covered = [];
        centers.forEach((cx, i) => {
          if (cx >= c.left - tol && cx <= c.right + tol) covered.push(i);
        });
        if (!covered.length) {
          let best = 0;
          let bestD = Infinity;
          centers.forEach((cx, i) => {
            const d = Math.abs(c.left - cx);
            if (d < bestD) {
              bestD = d;
              best = i;
            }
          });
          covered.push(best);
        }
        const i0 = covered[0];
        cells[i0] = cells[i0] ? `${cells[i0]} ${c.text}` : c.text;
        if (covered.length > 1) {
          sp[i0] = covered.length;
          for (const j of covered.slice(1)) sp[j] = 0; // 0 = 被左边那格跨列覆盖
        }
        wByCol[i0] = Math.max(wByCol[i0], c.right - centers[i0]);
      }
      grid.push(cells);
      spans.push(sp);
    }
    // 全空列（对齐抖动造成的空列）去掉，否则 CSV 里一堆空列
    const keep = [];
    for (let i = 0; i < centers.length; i++) if (grid.some((r) => r[i])) keep.push(i);
    if (keep.length < 2) continue;
    // 记下表格在页面上的垂直范围，转 Word 时要按位置把表格插回段落之间
    const top = Math.min(...run.map((r) => r.top));
    const bottom = Math.max(...run.map((r) => r.bottom));
    tables.push({
      rows: grid.map((r) => keep.map((i) => r[i])),
      spans: spans.map((sp) => keep.map((i) => (sp[i] === 0 ? 0 : Math.min(sp[i], keep.length)))),
      // 列宽按列间距（下一列中心 - 本列中心）比例，最后一列用内容宽度
      widths: keep.map((i) => {
        const nxt = keep.find((k) => k > i);
        return nxt == null ? Math.max(20, wByCol[i]) : Math.max(20, centers[nxt] - centers[i]);
      }),
      top,
      bottom
    });
  }
  return tables;
}

/* 分隔符可以是逗号/分号/制表符：字段里出现分隔符、引号或换行就加引号转义 */
const q = (s, sep = ',') => {
  const raw = String(s ?? '');
  // CSV quoting alone does not make a leading formula literal. Keep
  // signed decimal data usable for calculations.
  const v = /^\s*[=+@-]/.test(raw) && !/^[+-]?\d+(?:\.\d+)?$/.test(raw.trim()) ? "'" + raw : raw;
  return v.includes('"') || /[\r\n]/.test(v) || v.includes(sep) ? `"${v.replace(/"/g, '""')}"` : v;
};

/* pages: 每页的表格数组；pageNos: 与 pages 对应的真实页码（不传就按 1..n 标） */
/* cols：要保留的列（1 开始），null / 空数组表示全要 */
const pickCols = (row, cols) => (cols && cols.length ? cols.map((i) => row[i - 1] ?? '') : row);

/* range：要保留的行区间 [from, to]（1 开始，含两端），null 表示全要 */
const pickRows = (rows, range) => (range ? rows.slice(Math.max(0, range[0] - 1), Math.max(0, range[1])) : rows);

export function tablesToCsv(pages, pageNos = null, sep = ',', cols = null, range = null) {
  const out = [];
  pages.forEach((tables, pi) => {
    const pno = pageNos ? pageNos[pi] : pi + 1;
    tables.forEach((t, ti) => {
      const rows = pickRows(t.rows.map((r) => pickCols(r, cols)), range);
      out.push(`# 第 ${pno} 页 · 表格 ${ti + 1}（${rows.length} 行 × ${(rows[0] || []).length} 列）`);
      rows.forEach((r) => out.push(r.map((c) => q(c, sep)).join(sep)));
      out.push('');
    });
  });
  return out.join('\r\n');
}

/* 每张表单独一个 CSV，返回 [{ name, csv }]，用于打包 ZIP */
export function tablesToCsvFiles(pages, pageNos = null, sep = ',', cols = null, range = null, source = true) {
  const files = [];
  pages.forEach((tables, pi) => {
    const pno = pageNos ? pageNos[pi] : pi + 1;
    tables.forEach((t, ti) => {
      const rows = pickRows(t.rows.map((r) => pickCols(r, cols)), range);
      const lines = source ? [`# 第 ${pno} 页 · 表格 ${t.number ?? ti + 1}（${rows.length} 行 × ${(rows[0] || []).length} 列）`] : [];
      rows.forEach((r) => lines.push(r.map((c) => q(c, sep)).join(sep)));
      files.push({ name: `P${pno}-表${t.number ?? ti + 1}.csv`, csv: lines.join('\r\n') + '\r\n' });
    });
  });
  return files;
}
