/* 把抽取出来的文本行打包成 .docx（Word 能直接打开）。
   放文字 + 字号 + 粗斜体 + 表格 + 图片：纯前端、零额外依赖（JSZip 已随项目打包）。 */

const XESC = (s) =>
  String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const BOLD_RE = /bold|black|heavy|semibold|demi|medium|w[6-9]\b/i;
const ITAL_RE = /italic|oblique|kursiv/i;

/* 把 pdf.js 的 text items 按视觉行归并：先按 top 聚成行，行内按 left 排序，
   同一行里字距很小的碎片拼回一个词，间距大的补一个空格。
   顺带按字体名猜粗体/斜体（PDF 里没有语义，只能看字体族名）。 */
export function groupLines(items, viewportH = 0, pageW = 0, opts = {}) {
  const list = items
    .filter((it) => it.str && it.str.trim())
    .map((it) => ({ ...it, top: it.top, bottom: it.top + it.height }))
    .sort((a, b) => a.top - b.top || a.left - b.left);
  const rows = [];
  for (const it of list) {
    const tol = Math.max(2, it.height * 0.55);
    let row = rows[rows.length - 1];
    if (!row || Math.abs(it.top - row.top) > tol) {
      row = { top: it.top, items: [] };
      rows.push(row);
    }
    row.items.push(it);
  }
  return rows.flatMap((row) => {
    row.items.sort((a, b) => a.left - b.left);
    let text = '';
    let prev = null;
    for (const it of row.items) {
      if (prev) {
        const gap = it.left - (prev.left + prev.width);
        if (gap > Math.max(0.6, prev.height * 0.12)) text += ' ';
      }
      text += it.str;
      prev = it;
    }
    // 一行里左右隔得很远的两段（页眉左边公司名、右边密级）要分开记，
    // 转成 Word 页眉时才能写成「左 + 右对齐制表位 + 右」
    const segs = [];
    for (const it of row.items) {
      const last = segs[segs.length - 1];
      if (last && it.left - last.right <= Math.max(24, (it.height || 10) * 2)) {
        last.text += (it.left - last.right > Math.max(0.6, it.height * 0.12) ? ' ' : '') + it.str;
        last.right = Math.max(last.right, it.left + it.width);
      } else {
        segs.push({ text: it.str, left: it.left, right: it.left + it.width });
      }
    }
    const sizes = row.items.map((it) => it.height).sort((a, b) => a - b);
    const size = sizes[Math.floor(sizes.length / 2)] || 10;
    const fonts = row.items.map((it) => it.font || '').filter(Boolean);
    const share = (re) => (fonts.length ? fonts.filter((f) => re.test(f)).length / fonts.length : 0);
    const bottom = Math.max(...row.items.map((it) => it.top + it.height));
    const left = Math.min(...row.items.map((it) => it.left));
    const right = Math.max(...row.items.map((it) => it.left + it.width));
    // 对齐方式 PDF 里没有语义，只能看这一行在页面上的横向位置
    let align = 'left';
    if (pageW > 0) {
      const tolC = Math.max(6, pageW * 0.03); // 居中：行中心离页面中线多近算居中
      const tolR = Math.max(40, pageW * 0.12); // 右对齐：行尾离右边多近算右对齐（覆盖 1 英寸页边距）
      if (Math.abs((left + right) / 2 - pageW / 2) < tolC && left > tolC && pageW - right > tolC) align = 'center';
      else if (pageW - right < tolR && left > pageW * 0.45) align = 'right';
    }
    const common = { size, top: row.top, bottom, align, bold: share(BOLD_RE) > 0.5, italic: share(ITAL_RE) > 0.5 };
    // 双栏页：同一水平行上左右两栏各算一段，后面才能按「左栏整列 → 右栏整列」重排
    if (opts.splitColumns && segs.length > 1) {
      return segs.map((g) => ({ ...common, text: g.text.trim(), left: g.left, right: g.right }));
    }
    return [{
      ...common,
      text: text.replace(/\s+/g, ' ').trim(),
      left,
      right,
      ...(segs.length > 1 ? { parts: segs.map((g) => ({ text: g.text.trim(), left: g.left, right: g.right })) } : {})
    }];
  }).filter((l) => l.text);
}

function run(text, line, extra = '') {
  const hp = Math.max(8, Math.round(line.size * 2)); // 半磅
  const b = line.bold ? '<w:b/><w:bCs/>' : '';
  const i = line.italic ? '<w:i/><w:iCs/>' : '';
  // 颜色按 rPr 里的 schema 顺序排在 sz 之前
  const c = line.color && /^[0-9a-f]{6}$/i.test(line.color) ? `<w:color w:val="${line.color}"/>` : '';
  return (
    `<w:r><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="SimSun"/>${b}${i}${c}<w:sz w:val="${hp}"/><w:szCs w:val="${hp}"/>${extra}</w:rPr>` +
    `<w:t xml:space="preserve">${XESC(text)}</w:t></w:r>`
  );
}

function para(line, ind = 0, sp = null, firstIndent = 0) {
  const attrs = [];
  if (ind > 2) attrs.push(`w:left="${Math.round(ind * 20)}"`); // 缩进按原 x 位置，缇
  if (firstIndent > 0) attrs.push(`w:firstLine="${Math.round(firstIndent)}"`); // 首行缩进（缇）
  const indXml = attrs.length ? `<w:ind ${attrs.join(' ')}/>` : '';
  // 段前间距 / 行距按 PDF 里两段的实际纵向距离还原（缇 = 点 * 20；行距 240 = 单倍）
  const before = sp && sp.before > 0 ? Math.min(800, Math.round(sp.before)) : 0;
  const lineRule = sp && sp.line > 240 ? Math.min(480, Math.round(sp.line)) : 240;
  return (
    `<w:p><w:pPr><w:spacing w:before="${before}" w:after="60" w:line="${lineRule}" w:lineRule="auto"/>` +
    (line.align && line.align !== 'left' ? `<w:jc w:val="${line.align}"/>` : '') +
    indXml +
    '</w:pPr>' +
    run(line.text, line) +
    '</w:p>'
  );
}

const BORDER = (n) => `<w:${n} w:val="single" w:sz="4" w:space="0" w:color="808080"/>`;

/* 页眉页脚识别：跨页重复、又落在页面上下边带里的行，视为页眉页脚（页码单行也算）。
   转 Word 时这些行不该在正文里每页灌一遍。返回剔除后的每页行数组与剔除行数。 */
export function stripMargins(pages, heights, opts = {}) {
  const band = opts.band || 0.1;
  const need = opts.minPages || 2;
  const norm = (t) => String(t).replace(/\s+/g, '').replace(/[0-9]+/g, '#').toLowerCase();
  const counts = new Map();
  for (const lines of pages) {
    const seen = new Set();
    for (const ln of lines) {
      const k = norm(ln.text);
      if (!k || seen.has(k)) continue;
      seen.add(k);
      counts.set(k, (counts.get(k) || 0) + 1);
    }
  }
  // 页码行：1 / -3- / · 5 · / 3 / 12 / Page 3 of 12 / 第 3 页 / 第 3 页 共 12 页 / 罗马数字 iii
  const PAGE_NO = /^(?:[-–—_.·|:\s]*#[-–—_.·|:\s]*|page#(?:of#)?|#of#|#\/#|第#页(?:共#页)?)$/;
  const ROMAN = /^[ivxlcdm]{1,7}$/;
  let dropped = 0;
  const hits = [];
  const out = pages.map((lines, i) => {
    const H = heights[i] || 0;
    if (!H) return lines;
    return lines.filter((ln) => {
      const k = norm(ln.text);
      const inBand = ln.top < H * band || ln.bottom > H * (1 - band);
      if (!inBand || !k || ln.text.length > 90) return true;
      const pageNo = PAGE_NO.test(k) || (ROMAN.test(k) && String(ln.text).trim().length <= 8);
      if ((counts.get(k) || 0) >= need || pageNo) {
        dropped++;
        const text = ln.parts ? ln.parts.map((g) => g.text).join('\t') : ln.text;
        hits.push({ page: i, top: ln.top < H * band, row: Math.round(ln.top / 4), left: ln.left || 0, text });
        return false;
      }
      return true;
    });
  });
  // 同一行里左右两段（如左边公司名、右边页码）合并成一条，用制表符隔开：
  // 生成 Word 页眉时写成「左 + 右对齐制表位 + 右」，比拆成两行好看
  const rowsOf = (isTop) => {
    const groups = new Map();
    for (const h of hits) {
      if (h.top !== isTop) continue;
      const key = `${h.page}|${h.row}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(h);
    }
    const seen = new Set();
    const bag = [];
    for (const list of groups.values()) {
      list.sort((a, b) => a.left - b.left);
      const text = list.map((h) => h.text).join('\t');
      const k = norm(text);
      if (seen.has(k)) continue;
      seen.add(k);
      bag.push(text);
    }
    return bag;
  };
  return { pages: out, dropped, header: rowsOf(true), footer: rowsOf(false) };
}

function tableXml(rows, size = 10, meta = {}) {
  const n = Math.max(1, rows[0] ? rows[0].length : 1);
  // 列宽按原表格里各列的文字宽度比例分配（正文宽度约 8300 缇）
  let rawW = meta.widths && meta.widths.length === n ? meta.widths : new Array(n).fill(1);
  // 列宽模式 auto：内容长度与原稿列间距各占一半权重，长文本列不至于被压成一条缝
  if (meta.colMode === 'auto') {
    const spansAll = meta.spans && meta.spans.length === rows.length ? meta.spans : rows.map(() => new Array(n).fill(1));
    const owns = new Array(n).fill(0);
    spansAll.forEach((r) => { for (let i = 0; i < n; i++) if ((r[i] || 0) === 1) owns[i] = 1; });
    const lens = new Array(n).fill(1);
    rows.forEach((r, ri) => {
      const sp = spansAll[ri] || new Array(n).fill(1);
      for (let i = 0; i < n; i++) {
        if ((sp[i] || 0) !== 1) continue;
        lens[i] = Math.max(lens[i], String(r[i] || '').trim().length);
      }
    });
    for (let i = 0; i < n; i++) if (!owns[i]) lens[i] = 1;
    const sumC = lens.reduce((a, b) => a + b, 0) || n;
    const sumP = rawW.reduce((a, b) => a + b, 0) || n;
    rawW = rawW.map((w, i) => (lens[i] / sumC + w / sumP) / 2);
  }
  const sumW = rawW.reduce((a, b) => a + b, 0) || n;
  const colW = rawW.map((w) => Math.max(400, Math.round((8300 * w) / sumW)));
  const gridXml = `<w:tblGrid>${colW.map((w) => `<w:gridCol w:w="${w}"/>`).join('')}</w:tblGrid>`;
  const cellW = Math.floor(8300 / n);
  // 紧凑模式：单元格上下内边距压到 14 缇（0.7pt），左右 72 缇，长表格一页能多塞几行
  const cellMar = meta.compact
    ? '<w:tblCellMar><w:top w:w="14" w:type="dxa"/><w:left w:w="72" w:type="dxa"/><w:bottom w:w="14" w:type="dxa"/><w:right w:w="72" w:type="dxa"/></w:tblCellMar>'
    : '';
  const head = `<w:tblPr><w:tblW w:w="0" w:type="auto"/><w:tblBorders>${['top', 'left', 'bottom', 'right', 'insideH', 'insideV']
    .map(BORDER)
    .join('')}</w:tblBorders><w:tblLayout w:type="fixed"/>${cellMar}</w:tblPr>`;
  // 跨行合并：同一列上下相邻、文字完全一样（且非空）就连成一格，写成 w:vMerge
  const vKind = rows.map(() => new Array(n).fill(''));
  if (meta.vmerge !== false) {
    for (let ci = 0; ci < n; ci++) {
      for (let ri = 1; ri < rows.length; ri++) {
        const cur = String(rows[ri][ci] || '').trim();
        const prev = String(rows[ri - 1][ci] || '').trim();
        if (!cur || cur !== prev) continue;
        if (!vKind[ri - 1][ci]) vKind[ri - 1][ci] = 'restart';
        vKind[ri][ci] = 'cont';
      }
    }
  }
  const body = rows
    .map((r, ri) => {
      const sp = (meta.spans && meta.spans[ri]) || new Array(n).fill(1);
      const cells = r
        .map((c, ci) => {
          const span = sp[ci] || 0;
          if (span === 0) return ''; // 被左边那格的 gridSpan 覆盖，不单独出单元格
          const w = colW.slice(ci, ci + span).reduce((a, b) => a + b, 0) || cellW;
          const spanXml = span > 1 ? `<w:gridSpan w:val="${span}"/>` : '';
          const vk = vKind[ri][ci];
          const vXml = vk === 'restart' ? '<w:vMerge w:val="restart"/>' : vk === 'cont' ? '<w:vMerge/>' : '';
          const text = vk === 'cont' ? '' : String(c || '');
          const pic = meta.cellImgs && meta.cellImgs[`${ri}:${ci}`];
          const inner = pic
            ? imagePara(pic.rId, pic.id, pic.w, pic.h)
            : `<w:p><w:pPr><w:spacing w:before="20" w:after="20"/>${ri > 0 && /^-?[\d,]+\.?\d*%?$/.test(text.trim()) ? '<w:jc w:val="right"/>' : ''}</w:pPr>${text ? run(text, { size, bold: ri === 0 }) : ''}</w:p>`;
          const shd = meta.theadFill && ri === 0
      ? `<w:shd w:val="clear" w:color="auto" w:fill="${meta.theadColor || 'F2F4F7'}"/>`
      : meta.zebra && ri > 0 && ri % 2 === 0
        ? `<w:shd w:val="clear" w:color="auto" w:fill="${meta.zebraColor || 'F8FAFC'}"/>`
        : '';
          return `<w:tc><w:tcPr><w:tcW w:w="${w}" w:type="dxa"/>${spanXml}${vXml}${shd}</w:tcPr>${inner}</w:tc>`;
        })
        .join('');
      // trPr 里可能同时要写表头重复标记和行高，拼起来一次输出（不能写两个 <w:trPr>）
      const trBits = [];
      if (ri === 0 && rows.length > 1 && meta.header !== false) trBits.push('<w:tblHeader/>');
      if (meta.rowH > 0) trBits.push(`<w:trHeight w:val="${Math.round(meta.rowH)}" w:hRule="atLeast"/>`);
      const head = trBits.length ? `<w:trPr>${trBits.join('')}</w:trPr>` : '';
      return `<w:tr>${head}${cells}</w:tr>`;
    })
    .join('');
  return `<w:tbl>${head}${gridXml}${body}</w:tbl><w:p><w:pPr><w:spacing w:before="0" w:after="60"/></w:pPr></w:p>`;
}

const PAGE_BREAK = '<w:p><w:r><w:br w:type="page"/></w:r></w:p>';

/* 图片按 pt 给尺寸，docx 里用 EMU（1pt = 12700 EMU） */
function imagePara(rId, id, wPt, hPt) {
  const cx = Math.round(wPt * 12700);
  const cy = Math.round(hPt * 12700);
  return (
    '<w:p><w:pPr><w:spacing w:before="0" w:after="120"/><w:jc w:val="center"/></w:pPr><w:r><w:drawing>' +
    `<wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/>` +
    `<wp:docPr id="${id}" name="Picture ${id}"/><wp:cNvGraphicFramePr/>` +
    '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
    `<pic:pic><pic:nvPicPr><pic:cNvPr id="${id}" name="image${id}.jpeg"/><pic:cNvPicPr/></pic:nvPicPr>` +
    `<pic:blipFill><a:blip r:embed="${rId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
    `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
    '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic>' +
    '</a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>'
  );
}

async function canvasJpeg(cv) {
  const blob = await new Promise((r) => cv.toBlob(r, 'image/jpeg', 0.86));
  if (!blob) return null;
  return new Uint8Array(await blob.arrayBuffer());
}

/* blocks 里每项：{type:'p', text, size, bold, italic} 或 {type:'table', rows}；
   为兼容旧调用，没有 type 的项按段落处理。 */
/* Word 页眉/页脚部件：页码数字换成 PAGE / NUMPAGES 域，翻页自动变 */
/* 页眉页脚的字号（pt，写成半磅）与颜色可配 */
const hfRpr = (o = {}) =>
  `<w:rPr><w:sz w:val="${Math.max(12, Math.round((o.size || 9) * 2))}"/><w:color w:val="${o.color || '666666'}"/></w:rPr>`;
const hfText = (t, o) => `<w:r>${hfRpr(o)}<w:t xml:space="preserve">${XESC(t)}</w:t></w:r>`;
const hfField = (instr, v, o) => `<w:fldSimple w:instr=" ${instr} "><w:r>${hfRpr(o)}<w:t>${XESC(String(v))}</w:t></w:r></w:fldSimple>`;

// 页码域可以带开关：阿拉伯数字 / 罗马数字 / 字母
const PN_SWITCH = { roman: ' \\* roman', alpha: ' \\* ALPHABETIC' };

// 一行文字按数字切开：第一个数字是当前页码（PAGE 域），第二个是总页数（NUMPAGES 域）
function hfRuns(t, pnStyle, o = {}) {
  const pageInstr = 'PAGE' + (PN_SWITCH[pnStyle] || '');
  const parts = t.split(/(\d{1,4})/);
  if (parts.length === 1) return hfText(t, o);
  let runs = '';
  parts.forEach((p, i) => {
    if (i % 2 === 1) runs += hfField(i === 1 ? pageInstr : 'NUMPAGES', p, o);
    else if (p) runs += hfText(p, o);
  });
  return runs;
}

/* 页码格式重写：把页脚里的「1」「1 / 3」「Page 1 of 3」「第 1 页 共 3 页」统一成用户选的写法 */
function rewritePn(t, fmt) {
  const nums = String(t).match(/\d{1,4}/g);
  if (!nums || !nums.length) return t;
  const a = nums[0];
  const b = nums[1];
  if (fmt === 'zh') return b ? `第 ${a} 页 共 ${b} 页` : `第 ${a} 页`;
  if (fmt === 'slash') return b ? `${a} / ${b}` : `${a}`;
  return b ? `Page ${a} of ${b}` : `Page ${a}`;
}

function hfXml(kind, lines, opts = {}) {
  const pnStyle = opts.pnStyle || 'arabic';
  // 页眉下方 / 页脚上方那条细分隔线（OOXML 里 pBdr 必须排在 spacing、jc 之前）
  const pBdr = opts.hfRule
    ? `<w:pBdr><w:${kind === 'hdr' ? 'bottom' : 'top'} w:val="single" w:sz="4" w:space="1" w:color="999999"/></w:pBdr>`
    : '';
  const rp = { size: opts.hfSize, color: opts.hfColor };
  const paras = lines
    .map((raw, li) => {
      const t = String(raw).trim();
      const edge = kind === 'hdr' ? li === lines.length - 1 : li === 0;
      const pBdrLine = edge ? pBdr : '';
      // 左右两段：左对齐 + 右对齐制表位
      if (t.indexOf('\t') >= 0) {
        const at = t.indexOf('\t');
        const l = t.slice(0, at).trim();
        const r = t.slice(at + 1).trim();
        const runs = (l ? hfRuns(l, pnStyle, rp) : '') + `<w:r>${hfRpr(rp)}<w:tab/></w:r>` + (r ? hfRuns(r, pnStyle, rp) : '');
        return `<w:p><w:pPr>${pBdrLine}<w:tabs><w:tab w:val="right" w:pos="8300"/></w:tabs><w:spacing w:before="0" w:after="0"/></w:pPr>${runs}</w:p>`;
      }
      return `<w:p><w:pPr>${pBdrLine}<w:spacing w:before="0" w:after="0"/><w:jc w:val="center"/></w:pPr>${hfRuns(t, pnStyle, rp)}</w:p>`;
    })
    .join('');
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:' + kind + ' xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"' +
    ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    paras +
    '</w:' + kind + '>'
  );
}

/* 按原 PDF 的行距还原 Word 段前间距：gap 明显大于一个字高算新段落，否则按行距比例放大 */
function spacingFor(b, prev) {
  if (!prev || !Number.isFinite(prev.bottom) || !Number.isFinite(b.top)) return null;
  const size = b.size || 10;
  const pitch = Math.max(4, b.top - prev.top);
  const ratio = pitch / Math.max(6, prev.size || size);
  const gap = b.top - prev.bottom;
  if (gap > size * 0.8) return { before: Math.round(gap * 20), line: 240 };
  if (ratio > 1.05) return { before: 0, line: 240 * ratio };
  return null;
}

export async function buildDocx(pages, opts = {}) {
  const JSZip = (await import('jszip')).default;
  // 页面尺寸按原 PDF（点 * 20 = 缇）；没给就按 A4
  const ps = opts.pageSize;
  const pg = {
    w: Math.round((ps && ps.width ? ps.width : 595.28) * 20),
    h: Math.round((ps && ps.height ? ps.height : 841.89) * 20),
    m: Math.round((opts.margin || 56.7) * 20)
  };
  const body = [];
  const media = [];
  let picId = 0;
  const pnFmt = opts.pnFmt && opts.pnFmt !== 'keep' ? opts.pnFmt : '';
  const hdrLines = Array.isArray(opts.header) ? opts.header.filter((t) => String(t).trim()) : [];
  const ftrLines = Array.isArray(opts.footer)
    ? opts.footer.filter((t) => String(t).trim()).map((t) => (pnFmt ? rewritePn(t, pnFmt) : t))
    : [];
  const contentW = (pg.w - 2 * pg.m) / 20; // 正文可用宽度（点）
  for (let pi = 0; pi < pages.length; pi++) {
    const blocks = pages[pi];
    if (pi) body.push(PAGE_BREAK);
    if (!blocks.length) body.push(para({ text: `（第 ${pi + 1} 页没有可提取的文字，可能是扫描件）`, size: 10 }));
    // 段落缩进：以本页最靠左的正文行为基准，其余行按 x 差值缩进
    const baseLeft = blocks.reduce(
      (m, b) => (b.type === 'table' || (b.align && b.align !== 'left') || !Number.isFinite(b.left) ? m : Math.min(m, b.left)),
      Infinity
    );
    let prevText = null;
    // 中文公文习惯：首行缩进两字（10.5pt 字号约 420 缇）
    const firstInd = opts.firstIndent ? 420 : 0;
    for (const b of blocks) {
      if (b.type === 'table') {
        // 表格里的小图（批注清单的页面缩略图）也要先登记成 media，单元格里才引用得到
        let cellImgs = null;
        if (Array.isArray(b.cellImgs) && b.cellImgs.length) {
          cellImgs = {};
          for (const it of b.cellImgs) {
            const id = ++picId;
            const bytes = await canvasJpeg(it.canvas);
            if (!bytes) continue;
            const rid = `rIdImg${id}`;
            media.push({ name: `image${id}.jpeg`, bytes, rid });
            cellImgs[`${it.ri}:${it.ci}`] = { rId: rid, id, w: it.w, h: it.h };
          }
        }
        body.push(tableXml(b.rows, 10, { spans: b.spans, widths: b.widths, header: b.header, cellImgs, theadFill: opts.theadFill, colMode: opts.colMode, zebra: opts.zebra, theadColor: opts.theadColor, zebraColor: opts.zebraColor, compact: opts.compact, rowH: opts.rowH }));
        prevText = null;
        continue;
      }
      if (b.type === 'img') {
        prevText = null;
        const w = Math.min(contentW, b.width || contentW);
        const h = b.width && b.height ? (b.height * w) / b.width : w * 0.75;
        const id = ++picId;
        const bytes = await canvasJpeg(b.canvas);
        if (!bytes) continue;
        media.push({ name: `image${id}.jpeg`, bytes, rid: `rIdImg${id}` });
        body.push(imagePara(`rIdImg${id}`, id, w, h));
        // 图注：整页扫描图下面一行小字，说明这是第几页、有没有纠偏
        if (b.caption) body.push(para({ text: b.caption, size: 8, align: 'center', color: '808080' }, 0, { before: 40, line: 240 }));
        continue;
      }
      body.push(
        para(
          b,
          Number.isFinite(baseLeft) && Number.isFinite(b.left) ? Math.max(0, b.left - baseLeft) : 0,
          spacingFor(b, prevText),
          b.align === 'left' ? firstInd : 0
        )
      );
      prevText = b;
    }
  }

  const doc =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"' +
    ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"' +
    ' xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"' +
    ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"' +
    ' xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body>' +
    body.join('') +
    `<w:sectPr>${hdrLines.length ? '<w:headerReference w:type="default" r:id="rIdHdr1"/>' : ''}${ftrLines.length ? '<w:footerReference w:type="default" r:id="rIdFtr1"/>' : ''}<w:pgSz w:w="${pg.w}" w:h="${pg.h}"/><w:pgMar w:top="${pg.m}" w:right="${pg.m}" w:bottom="${pg.m}" w:left="${pg.m}" w:header="851" w:footer="992"/>${opts.pnStart > 1 ? `<w:pgNumType w:start="${Math.round(opts.pnStart)}"/>` : ''}</w:sectPr>` +
    '</w:body></w:document>';

  const types =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Default Extension="jpeg" ContentType="image/jpeg"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    (hdrLines.length
      ? '<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>'
      : '') +
    (ftrLines.length
      ? '<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>'
      : '') +
    '</Types>';

  const rels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
    '</Relationships>';

  const zip = new JSZip();
  zip.file('[Content_Types].xml', types);
  zip.file('_rels/.rels', rels);
  zip.file('word/document.xml', doc);
  const relEntries = [
    ...media.map(
      (m) =>
        `<Relationship Id="${m.rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${m.name}"/>`
    ),
    ...(hdrLines.length
      ? ['<Relationship Id="rIdHdr1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>']
      : []),
    ...(ftrLines.length
      ? ['<Relationship Id="rIdFtr1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>']
      : [])
  ];
  if (relEntries.length) {
    zip.file(
      'word/_rels/document.xml.rels',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        relEntries.join('') +
        '</Relationships>'
    );
    for (const m of media) zip.file(`word/media/${m.name}`, m.bytes);
  }
  const hfOpts = { pnStyle: opts.pnStyle, hfSize: opts.hfSize, hfColor: opts.hfColor, hfRule: opts.hfRule };
  if (hdrLines.length) zip.file('word/header1.xml', hfXml('hdr', hdrLines, hfOpts));
  if (ftrLines.length) zip.file('word/footer1.xml', hfXml('ftr', ftrLines, hfOpts));
  return zip.generateAsync({
    type: 'blob',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    compression: 'DEFLATE'
  });
}

/* 双栏页：把段落块按「左栏整列 → 右栏整列」重排，读起来顺序才对。
   判据：段落左边界里有明显断层（> 页宽 1/4 且 > 40pt），且左栏没有一行跨过断层。 */
function orderColumns(blocks) {
  const slots = [];
  blocks.forEach((b, i) => {
    if (b.block && b.block.type === 'p') slots.push(i);
  });
  if (slots.length < 4) return blocks;
  const ps = slots.map((i) => blocks[i].block);
  const lefts = [...new Set(ps.map((x) => Math.round(x.left || 0)))].sort((a, b) => a - b);
  if (lefts.length < 2) return blocks;
  let gap = 0;
  let at = -1;
  for (let i = 1; i < lefts.length; i++) {
    if (lefts[i] - lefts[i - 1] > gap) { gap = lefts[i] - lefts[i - 1]; at = i; }
  }
  const span = Math.max(...ps.map((x) => x.right || 0)) - lefts[0];
  if (at < 1 || gap < Math.max(40, span * 0.25)) return blocks;
  const split = lefts[at];
  const a = ps.filter((x) => (x.left || 0) < split);
  const b = ps.filter((x) => (x.left || 0) >= split);
  if (a.length < 2 || b.length < 2) return blocks;
  if (a.some((x) => (x.right || 0) > split + 2)) return blocks;
  const ordered = [...a, ...b];
  slots.forEach((slot, k) => { blocks[slot].block = ordered[k]; });
  return blocks;
}

/* 把一页的「段落」和「表格」按垂直位置拼成顺序块：表格占用的行从段落里剔掉。 */
export function pageBlocks(lines, tables, images, opts = {}) {
  const blocks = [];
  const used = new Set();
  const sorted = (tables || []).slice().sort((a, b) => a.top - b.top);
  for (const t of sorted) {
    const inTable = [];
    lines.forEach((l, i) => {
      if (l.top >= t.top - 1.5 && l.bottom <= t.bottom + 1.5) {
        inTable.push({ l, i });
        used.add(i);
      }
    });
    blocks.push({
      at: t.top,
      block: { type: 'table', rows: t.rows, spans: t.spans, widths: t.widths, header: opts.thead === false ? false : undefined },
      lines: inTable
    });
  }
  lines.forEach((l, i) => {
    if (!used.has(i)) blocks.push({ at: l.top, block: { type: 'p', ...l } });
  });
  // 图片按它在页面上的上沿插到同一股流里，图与文字的相对顺序就不会乱
  for (const im of images || []) {
    if (!im || !im.canvas) continue;
    blocks.push({ at: im.top, block: { type: 'img', canvas: im.canvas, width: im.width, height: im.height, caption: im.caption || '' } });
  }
  blocks.sort((a, b) => a.at - b.at);
  if (opts.cols === '2' || opts.cols === 'auto') orderColumns(blocks);
  return blocks.map((b) => b.block);
}
