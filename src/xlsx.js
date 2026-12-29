/* 把「每页的表格数组」写成真正的 .xlsx（每张表格一个工作表）。
   不引第三方库：xlsx 本质就是几个固定 XML 打进一个 zip，用 jszip 打即可。 */

const XESC = (s) =>
  String(s)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g,'')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/* 列号 → Excel 列名：0→A, 25→Z, 26→AA */
const colName = (i) => {
  let s = '';
  let n = i;
  for (;;) {
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26) - 1;
    if (n < 0) break;
  }
  return s;
};

/* 能当数字就当数字，Excel 里才能直接求和；前导 0（如 007）保留成文本 */
const numLike = (v) => {
  const t = String(v).trim();
  if (!/^-?\d+(\.\d+)?$/.test(t)) return null;
  if (/^-?0\d/.test(t)) return null;
  // Spreadsheet numeric cells cannot retain more than 15 significant digits.
  if (t.replace(/[-.]/g,'').replace(/^0+/,'').length > 15 || t.length > 300) return null;
  return t;
};

const cellXml = (ref, v, style = '', text = false) => {
  const st = style ? ` s="${style}"` : '';
  if (String(v).length > 32767) throw new Error('单元格 ' + ref + ' 内容过长，无法完整写入 Excel，请改用 CSV。');
  const num = text ? null : numLike(v);
  if (num !== null) return `<c r="${ref}"${st}><v>${num}</v></c>`;
  if (!String(v).length) return '';
  return `<c r="${ref}"${st} t="inlineStr"><is><t xml:space="preserve">${XESC(v)}</t></is></c>`;
};

/* opt: { rowH: { 行序号(0基): 行高磅 }, drawing: 是否有浮动图片, rowStyle: { 行序号(0基): 样式号 } } */
const sheetXml = (rows, opt = {}) => {
  const header = opt.header !== false;
  const rowH = opt.rowH || {};
  const rowStyle = opt.rowStyle || {};
  const cellStyle = opt.cellStyle || {};
  const nCol = rows.reduce((m, r) => Math.max(m, r.length), 0);
  if (rows.length > 1048576 || nCol + (opt.note ? 2 : 0) > 16384) throw new Error('行列数超出 Excel 工作表限制，请缩小范围或使用 CSV。');
  const body = rows
    .map((r, ri) => {
      const rs = header && ri === 0 ? '1' : rowStyle[ri] || '';
      const cells = r.map((v, ci) => cellXml(colName(ci) + (ri + 1), v, cellStyle[`${ri}:${ci}`] || rs,opt.text)).join('');
      // 表头右侧留一格写「这份表是按什么条件导的」，不占行、不影响冻结与筛选范围
      const noteCell = ri === 0 && opt.note ? cellXml(colName(nCol + 1) + '1', opt.note) : '';
      const ht = rowH[ri] ? ` ht="${rowH[ri]}" customHeight="1"` : '';
      if (!cells && !ht) return '';
      return `<row r="${ri + 1}"${ht}>${cells}${noteCell}</row>`;
    })
    .join('');
  // 列宽按每列最长内容粗估，避免全挤成默认宽度
  const widths = [];
  for (let ci = 0; ci < nCol; ci++) {
    const w = rows.reduce((m, r) => Math.max(m, String(r[ci] ?? '').length), 0);
    widths.push(`<col min="${ci + 1}" max="${ci + 1}" width="${Math.min(60, Math.max(8, w * 1.6 + 2))}" customWidth="1"/>`);
  }
  // 下拉校验（schema 顺序：autoFilter → dataValidations → drawing）
  const valList = (opt.validations || []).filter((v) => v && v.list && v.to >= v.from);
  // 说明格加内部超链接：点它跳到第一条批注（Excel 里 Ctrl+单击）
  const linkXml = opt.noteLink
    ? `<hyperlinks><hyperlink ref="${colName(nCol + 1)}1" location="A2" display="跳到第一条批注"/></hyperlinks>`
    : '';
  const valXml = valList.length
    ? `<dataValidations count="${valList.length}">` +
      valList
        .map(
          (v) =>
            `<dataValidation type="list" allowBlank="1" showInputMessage="1" sqref="${colName(v.col)}${v.from}:${colName(v.col)}${v.to}">` +
            `<formula1>"${XESC(v.list)}"</formula1></dataValidation>`
        )
        .join('') +
      '</dataValidations>'
    : '';
  // 条件格式：按文字内容自动上色（Excel 里改了值颜色会跟着变，不依赖写死的样式）
  const cfXml = (opt.cf || [])
    .filter((cf) => cf && cf.to >= cf.from && (cf.rules || []).length)
    .map((cf) => {
      const col = colName(cf.col);
      const sq = `${col}${cf.from}:${col}${cf.to}`;
      const rules = cf.rules
        .map(
          (r, k) =>
            `<cfRule type="containsText" dxfId="${r.dxfId}" priority="${k + 1}" operator="containsText" text="${XESC(r.text)}">` +
            `<formula>NOT(ISERROR(SEARCH("${XESC(r.text)}",${col}${cf.from})))</formula></cfRule>`
        )
        .join('');
      return `<conditionalFormatting sqref="${sq}">${rules}</conditionalFormatting>`;
    })
    .join('');
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    '<sheetViews><sheetView workbookViewId="0">' +
    (header ? '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>' +
    '<selection pane="bottomLeft" activeCell="A2" sqref="A2"/>' : '') +
    '</sheetView></sheetViews>' +
    (widths.length ? `<cols>${widths.join('')}</cols>` : '') +
    `<sheetData>${body}</sheetData>` +
    (header && nCol && rows.length > 1 ? `<autoFilter ref="A1:${colName(nCol - 1)}${rows.length}"/>` : '') +
    cfXml +
    valXml +
    linkXml +
    (opt.drawing ? '<drawing r:id="rIdDrw1"/>' : '') +
    '</worksheet>'
  );
};

/* 只用一个加粗样式给表头，Excel 里一眼能看出标题行 */
const STYLES_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
  '<fonts count="4">' +
  '<font><sz val="11"/><color theme="1"/><name val="Calibri"/></font>' +
  '<font><b/><sz val="11"/><color theme="1"/><name val="Calibri"/></font>' +
  '<font><sz val="11"/><color rgb="FF1F7A3D"/><name val="Calibri"/></font>' +
  '<font><sz val="11"/><color rgb="FF92400E"/><name val="Calibri"/></font>' +
  '</fonts>' +
  '<fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>' +
  '<fill><patternFill patternType="solid"><fgColor rgb="FFF1F3F5"/><bgColor indexed="64"/></patternFill></fill>' +
  '<fill><patternFill patternType="solid"><fgColor rgb="FFFEF3C7"/><bgColor indexed="64"/></patternFill></fill></fills>' +
  '<borders count="1"><border/></borders>' +
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
  '<cellXfs count="5">' +
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
  '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
  '<xf numFmtId="0" fontId="0" fillId="2" borderId="0" xfId="0" applyFill="1"/>' +
  '<xf numFmtId="0" fontId="2" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>' +
  '<xf numFmtId="0" fontId="3" fillId="3" borderId="0" xfId="0" applyFont="1" applyFill="1"/>' +
  '</cellXfs>' +
  '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
  '<dxfs count="2">' +
  '<dxf><font><color rgb="FF1F7A3D"/></font><fill><patternFill><bgColor rgb="FFF1F3F5"/></patternFill></fill></dxf>' +
  '<dxf><font><color rgb="FF92400E"/></font><fill><patternFill><bgColor rgb="FFFEF3C7"/></patternFill></fill></dxf>' +
  '</dxfs>' +
  '</styleSheet>';

const safeName = (s) => String(s).replace(/[[\]:*?/\\]/g, '_').slice(0, 31) || 'Sheet';

/* canvas → JPEG 字节 */
const canvasJpeg = (cv) =>
  new Promise((res, rej) =>
    cv.toBlob(async (b) => (b ? res(new Uint8Array(await b.arrayBuffer())) : rej(new Error('画布转换失败'))), 'image/jpeg', 0.85)
  );

/* 一张浮动图片：左上角钉在某个单元格（oneCellAnchor），尺寸固定磅值 */
const picXml = (id, rId, col, row, wPt, hPt) => {
  const cx = Math.round(wPt * 12700);
  const cy = Math.round(hPt * 12700);
  return (
    '<xdr:oneCellAnchor>' +
    `<xdr:from><xdr:col>${col}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${row}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>` +
    `<xdr:ext cx="${cx}" cy="${cy}"/>` +
    `<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="${id}" name="Picture ${id}"/>` +
    '<xdr:cNvPicPr><a:picLocks noChangeAspect="1"/></xdr:cNvPicPr></xdr:nvPicPr>' +
    `<xdr:blipFill><a:blip r:embed="${rId}"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill>` +
    `<xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
    '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr>' +
    '</xdr:pic><xdr:clientData/></xdr:oneCellAnchor>'
  );
};

/* pages: 每页的表格数组；pageNos: 与 pages 对应的真实页码
   opts.imgs: [{ sheet(0基工作表序号), row(0基行号), col(0基列号), w, h(磅), canvas }] */
export async function tablesToXlsx(pages, pageNos = null, opts = {}) {
  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();
  const sheets = [];
  pages.forEach((tables, pi) => {
    const pno = pageNos ? pageNos[pi] : pi + 1;
    tables.forEach((t, ti) => sheets.push({ name: safeName(t.name || `P${pno}-表${t.number ?? ti + 1}`), rows: t.rows }));
  });
  if (!sheets.length) sheets.push({ name: 'Sheet1', rows: [['没有找到表格']] });
  // 额外工作表（如“体检”），排在页面表格之后，不影响 sheet 0 的图片/样式下标
  for (const es of opts.extraSheets || []) {
    if (!es || !Array.isArray(es.rows)) continue;
    sheets.push({ name: safeName(es.name || 'Sheet'), rows: es.rows });
  }

  // 浮动图片：转 media，并按工作表归组
  const media = [];
  const bySheet = new Map();
  for (const im of opts.imgs || []) {
    if (!im || !im.canvas || !(im.sheet >= 0) || !(im.sheet < sheets.length)) continue;
    const bytes = await canvasJpeg(im.canvas);
    const n = media.length + 1;
    media.push({ name: `image${n}.jpeg`, bytes });
    if (!bySheet.has(im.sheet)) bySheet.set(im.sheet, []);
    bySheet.get(im.sheet).push({ ...im, rId: `rIdImg${n}`, id: n + 1 });
  }

  const ct =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    (media.length ? '<Default Extension="jpeg" ContentType="image/jpeg"/>' : '') +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    sheets
      .map(
        (_, i) =>
          `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
      )
      .join('') +
    [...bySheet.keys()]
      .map(
        (i) =>
          `<Override PartName="/xl/drawings/drawing${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>`
      )
      .join('') +
    '</Types>';
  const rootRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '</Relationships>';
  const workbook =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' +
    sheets
      .map((sh, i) => `<sheet name="${XESC(sh.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`)
      .join('') +
    '</sheets></workbook>';
  const wbRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    sheets
      .map(
        (_, i) =>
          `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`
      )
      .join('') +
    '<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
    '</Relationships>';

  zip.file('[Content_Types].xml', ct);
  zip.file('_rels/.rels', rootRels);
  zip.file('xl/workbook.xml', workbook);
  zip.file('xl/_rels/workbook.xml.rels', wbRels);
  zip.file('xl/styles.xml', STYLES_XML);
  media.forEach((m) => zip.file(`xl/media/${m.name}`, m.bytes));

  sheets.forEach((sh, i) => {
    const list = bySheet.get(i);
    const rowH = {};
    if (list) for (const im of list) rowH[im.row] = Math.max(15, Math.round((im.h || 34) + 2));
    const rs = {};
    if (opts.rowStyle) for (const k of Object.keys(opts.rowStyle)) {
      const [si, ri] = String(k).split(':').map(Number);
      if (si === i) rs[ri] = opts.rowStyle[k];
    }
    const cs = {};
    if (opts.cellStyle) for (const k of Object.keys(opts.cellStyle)) {
      const [si, ri2, ci2] = String(k).split(':').map(Number);
      if (si === i) cs[`${ri2}:${ci2}`] = opts.cellStyle[k];
    }
    const vs = (opts.validations || []).filter((v) => v && v.sheet === i);
    const cfs = (opts.cf || []).filter((cf) => cf && cf.sheet === i);
    zip.file(`xl/worksheets/sheet${i + 1}.xml`, sheetXml(sh.rows, { text:opts.text, header:opts.header, rowH, drawing: !!list, rowStyle: rs, cellStyle: cs, validations: vs, cf: cfs, note: opts.note || '', noteLink: !!opts.note }));
    if (!list) return;
    zip.file(
      `xl/worksheets/_rels/sheet${i + 1}.xml.rels`,
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        `<Relationship Id="rIdDrw1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing${i + 1}.xml"/>` +
        '</Relationships>'
    );
    zip.file(
      `xl/drawings/drawing${i + 1}.xml`,
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" ' +
        'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        list.map((im) => picXml(im.id, im.rId, im.col || 0, im.row, im.w || 34, im.h || 44)).join('') +
        '</xdr:wsDr>'
    );
    zip.file(
      `xl/drawings/_rels/drawing${i + 1}.xml.rels`,
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        list
          .map(
            (im) =>
              `<Relationship Id="${im.rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image${im.id - 1}.jpeg"/>`
          )
          .join('') +
        '</Relationships>'
    );
  });

  return zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
}
