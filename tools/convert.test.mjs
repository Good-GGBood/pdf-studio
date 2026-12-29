/* 转 Word / 提取表格的回归测试：不依赖浏览器 */
import assert from 'node:assert/strict';
import { groupLines, buildDocx, pageBlocks, stripMargins } from '../src/docx.js';
import { detectTables, tablesToCsv, tablesToCsvFiles } from '../src/tables.js';
import { tablesToXlsx } from '../src/xlsx.js';

let pass = 0;
const ok = (cond, msg) => {
  assert.ok(cond, msg);
  pass++;
  console.log('  ok -', msg);
};

/* ---------- 行归并 ---------- */
{
  const items = [
    { str: 'Hello', left: 10, top: 100, width: 30, height: 12 },
    { str: 'world', left: 45, top: 100.4, width: 32, height: 12 },
    { str: 'Second', left: 10, top: 130, width: 40, height: 12 },
    { str: 'line', left: 52, top: 130, width: 20, height: 12 }
  ];
  const lines = groupLines(items);
  ok(lines.length === 2, '两行文本归并成两段');
  ok(lines[0].text === 'Hello world', '同一行按字距补空格');
  ok(lines[1].text === 'Second line', '第二行正确');
  ok(Math.round(lines[0].size) === 12, '字号取行高中位数');
}

/* ---------- 表格识别 ---------- */
{
  const rows = [
    ['Region', 'Units', 'Revenue'],
    ['North', '1200', '48000'],
    ['South', '980', '39200'],
    ['East', '1540', '61600']
  ];
  const xs = [60, 220, 380];
  const items = [];
  rows.forEach((r, ri) => {
    r.forEach((cell, ci) => {
      items.push({ str: cell, left: xs[ci], top: 100 + ri * 22, width: cell.length * 6, height: 11 });
    });
  });
  items.push({ str: 'normal paragraph text that is long enough to span the page width', left: 60, top: 400, width: 400, height: 11 });

  const tables = detectTables(items);
  ok(tables.length === 1, '识别出 1 张表（段落不误判）');
  ok(tables[0].rows.length === 4, '表格 4 行');
  ok(tables[0].rows[0].length === 3, '表格 3 列');
  ok(tables[0].rows[2][2] === '39200', '单元格内容对位正确');

  const csv = tablesToCsv([tables]);
  ok(csv.includes('North,1200,48000'), 'CSV 行内容正确');
  ok(csv.includes('# 第 1 页 · 表格 1（4 行 × 3 列）'), 'CSV 带表头注释');
}

/* ---------- 两行不算表格 ---------- */
{
  const items = [];
  ['a', 'b'].forEach((t, ri) => {
    [60, 220].forEach((x, ci) => items.push({ str: t + ci, left: x, top: 100 + ri * 20, width: 12, height: 11 }));
  });
  ok(detectTables(items).length === 0, '只有 2 行时不算表格');
}

/* ---------- docx 打包 ---------- */
{
  const blob = await buildDocx([[{ text: 'Hello & <World>', size: 12 }], [{ text: '第二页', size: 10 }]]);
  ok(blob && blob.size > 500, 'docx 非空');
  const JSZip = (await import('jszip')).default;
  const zip = await JSZip.loadAsync(await blob.arrayBuffer());
  const names = Object.keys(zip.files).sort();
  ok(names.includes('[Content_Types].xml') && names.includes('word/document.xml'), 'docx 结构齐全');
  const xml = await zip.file('word/document.xml').async('string');
  ok(xml.includes('Hello &amp; &lt;World&gt;'), 'XML 特殊字符已转义');
  ok(xml.includes('w:br w:type="page"'), '页与页之间有分页符');
  ok(xml.includes('第二页'), '第二页文字在文档里');
}

/* ---------- 粗体/斜体按字体名识别 ---------- */
{
  const mk = (str, font) => [{ str, left: 60, top: 100, width: 30, height: 11, font }];
  ok(groupLines(mk('粗', 'Helvetica-Bold'))[0].bold === true, 'Bold 字体识别为粗体');
  ok(groupLines(mk('粗', 'TimesNewRomanPS-BoldItalicMT'))[0].italic === true, 'BoldItalic 也识别出斜体');
  ok(groupLines(mk('常', 'Helvetica'))[0].bold === false, '普通字体不是粗体');
}

/* ---------- 转 Word 时表格是真表格 ---------- */
{
  const blocks = [
    { type: 'p', text: '表格前', size: 11 },
    { type: 'table', rows: [['Region', 'Units'], ['North', '1200']] },
    { type: 'p', text: '表格后', size: 11 }
  ];
  const blob = await buildDocx([blocks]);
  const JSZip = (await import('jszip')).default;
  const zip = await JSZip.loadAsync(await blob.arrayBuffer());
  const xml = await zip.file('word/document.xml').async('string');
  ok(xml.includes('<w:tbl>') && xml.includes('<w:tc>'), 'docx 里有真表格');
  ok(xml.includes('w:tblBorders'), '表格带边框');
  ok(xml.indexOf('表格前') < xml.indexOf('Region') && xml.indexOf('Region') < xml.indexOf('表格后'), '表格按位置插在段落之间');
  ok(xml.includes('<w:b/>'), '表头行加粗');
}

/* ---------- pageBlocks 顺序：表格插回原位 ---------- */
{
  const lines = [
    { text: '上', size: 11, top: 100, bottom: 111, bold: false, italic: false },
    { text: '表内', size: 10, top: 200, bottom: 211, bold: false, italic: false },
    { text: '下', size: 11, top: 300, bottom: 311, bold: false, italic: false }
  ];
  const tables = [{ rows: [['a', 'b'], ['1', '2'], ['3', '4']], top: 198, bottom: 245 }];
  const blocks = pageBlocks(lines, tables);
  ok(blocks.length === 3, '三块：段落/表格/段落');
  ok(blocks[0].type === 'p' && blocks[0].text === '上', '第一块是上面的段落');
  ok(blocks[1].type === 'table', '中间是表格');
  ok(blocks[2].type === 'p' && blocks[2].text === '下', '表格里的行没有重复成段落');
}

/* ---------- CSV 页码可按真实页序标 ---------- */
{
  const one = [{ rows: [['a', 'b'], ['1', '2'], ['3', '4']] }];
  const csv = tablesToCsv([[], one], [1, 3]);
  ok(csv.includes('# 第 3 页 · 表格 1'), 'CSV 注释用真实页码');
}

/* ---------- 段落对齐按页面横向位置判断 ---------- */
{
  const pageW = 595;
  const items = [
    { str: 'Centered title', left: 240, top: 60, width: 115, height: 14 },
    { str: 'Right note', left: 500, top: 100, width: 75, height: 12 },
    { str: 'Left body', left: 56, top: 140, width: 90, height: 12 }
  ];
  const lines = groupLines(items, 842, pageW);
  ok(lines[0].align === 'center', '居中行识别为 center');
  ok(lines[1].align === 'right', '右对齐行识别为 right');
  ok(lines[2].align === 'left', '正文行保持 left');
}

/* ---------- docx 写出对齐与页面尺寸 ---------- */
{
  const pages = [
    [
      { type: 'p', text: 'Title', size: 18, align: 'center' },
      { type: 'p', text: 'Body', size: 11, align: 'left' }
    ]
  ];
  const blob = await buildDocx(pages, { pageSize: { width: 612, height: 792 } });
  const buf = Buffer.from(await blob.arrayBuffer());
  const JSZip = (await import('jszip')).default;
  const zip = await JSZip.loadAsync(buf);
  const xml = await zip.file('word/document.xml').async('string');
  ok(xml.includes('<w:jc w:val="center"/>'), 'docx 写出居中对齐');
  ok(!xml.includes('<w:jc w:val="left"/>'), '左对齐不写多余标签');
  ok(xml.includes('w:pgSz w:w="12240" w:h="15840"'), '页面尺寸按原 PDF（612x792pt → 12240x15840）');
}

/* ---------- 每张表一个 CSV ---------- */
{
  const a = [{ rows: [['x', 'y'], ['1', '2'], ['3', '4']] }];
  const b = [{ rows: [['m', 'n'], ['5', '6'], ['7', '8']] }, { rows: [['p', 'q'], ['9', '0'], ['1', '2']] }];
  const files = tablesToCsvFiles([a, b], [1, 4]);
  ok(files.length === 3, '三张表拆成三个文件');
  ok(files[0].name === 'P1-表1.csv', '文件名带真实页码');
  ok(files[2].name === 'P4-表2.csv', '同页第二张表编号递增');
  ok(files[0].csv.includes('# 第 1 页 · 表格 1'), '每个文件都带表头注释');
}

/* ---------- 跨列合并 + 列宽 ---------- */
{
  const xs = [60, 200, 320];
  const items = [];
  items.push({ str: 'SALES 2026', left: 60, top: 100, width: 160, height: 14 });
  items.push({ str: 'Total', left: 320, top: 100, width: 30, height: 14 });
  ['Region', 'Units', 'Revenue'].forEach((t, ci) => items.push({ str: t, left: xs[ci], top: 124, width: 40, height: 11 }));
  [['North', '1200', '48000'], ['South', '980', '39200']].forEach((r, ri) =>
    r.forEach((t, ci) => items.push({ str: t, left: xs[ci], top: 146 + ri * 22, width: 40, height: 11 }))
  );
  const t = detectTables(items);
  ok(t.length === 1, '带跨列表头的表被识别');
  ok(t[0].spans[0].includes(2), '大标题识别为跨 2 列');
  ok(t[0].spans[0].includes(0), '被跨列覆盖的列标记为 0');
  ok(t[0].spans[1].every((v) => v === 1), '普通行每列各一格');
  ok(t[0].widths.length === 3 && t[0].widths[0] > t[0].widths[2], '列宽按列间距分配（第一列比末列宽）');
}

/* ---------- docx：gridSpan / tblGrid / 段落缩进 ---------- */
{
  const blocks = [
    { type: 'p', text: '顶格行', size: 11, left: 60, align: 'left' },
    { type: 'table', rows: [['标题', '', 'Total'], ['Region', 'Units', 'Revenue']], spans: [[2, 0, 1], [1, 1, 1]], widths: [140, 120, 40] },
    { type: 'p', text: '缩进行', size: 11, left: 110, align: 'left' }
  ];
  const blob = await buildDocx([blocks]);
  const JSZip = (await import('jszip')).default;
  const zip = await JSZip.loadAsync(await blob.arrayBuffer());
  const xml = await zip.file('word/document.xml').async('string');
  ok(xml.indexOf('gridSpan w:val="2"') > 0, '跨列表头写成 gridSpan');
  ok((xml.match(/<w:gridCol w:w="\d+"\/>/g) || []).length === 3, '写出 tblGrid 三列');
  ok(xml.indexOf('w:ind w:left="1000"') > 0, '段落缩进按 x 差值（50pt = 1000 缇）');
  ok((xml.match(/<w:tc>/g) || []).length === 5, '被覆盖的格子不重复出单元格（2 行共 5 格）');
}

/* ---------- docx：跨行合并 vMerge ---------- */
{
  const blocks = [
    {
      type: 'table',
      rows: [['类目', '值'], ['A', '1'], ['A', '2'], ['B', '3']],
      spans: [[1, 1], [1, 1], [1, 1], [1, 1]],
      widths: [1, 1]
    }
  ];
  const blob = await buildDocx([blocks]);
  const JSZip = (await import('jszip')).default;
  const zip = await JSZip.loadAsync(await blob.arrayBuffer());
  const xml = await zip.file('word/document.xml').async('string');
  ok((xml.match(/<w:vMerge w:val="restart"\/>/g) || []).length === 1, '同列连续重复值只在第一格标 restart');
  ok((xml.match(/<w:vMerge\/>/g) || []).length === 1, '后续重复格标 continuation');
  ok(xml.indexOf('>A<') > 0 && (xml.match(/>A</g) || []).length === 1, '合并后重复文字只出现一次');
}

/* ---------- docx：图片嵌入 ---------- */
{
  const fake = { toBlob: (cb) => cb(new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: 'image/jpeg' })) };
  const blocks = [
    { type: 'p', text: '上图下文', size: 11, left: 60 },
    { type: 'img', canvas: fake, width: 200, height: 100 }
  ];
  const blob = await buildDocx([blocks]);
  const JSZip = (await import('jszip')).default;
  const zip = await JSZip.loadAsync(await blob.arrayBuffer());
  const xml = await zip.file('word/document.xml').async('string');
  ok(xml.indexOf('<w:drawing>') > 0, '图片写成 w:drawing');
  ok(xml.indexOf('r:embed="rIdImg1"') > 0, '图片引用 rIdImg1');
  ok(xml.indexOf(`cx="${200 * 12700}"`) > 0, '图片宽度按 pt 转 EMU（200pt = 2540000）');
  ok(!!zip.file('word/media/image1.jpeg'), 'media 目录里写入 image1.jpeg');
  ok(!!zip.file('word/_rels/document.xml.rels'), '写出 word/_rels/document.xml.rels');
  const ct = await zip.file('[Content_Types].xml').async('string');
  ok(ct.indexOf('Extension="jpeg"') > 0, 'Content_Types 声明 jpeg');
}

/* ---------- CSV：自定义分隔符 ---------- */
{
  const pages = [[{ rows: [['a,b', 'c'], ['d', 'e;f']], top: 0, bottom: 10 }]];
  const semi = tablesToCsv(pages, null, ';');
  ok(semi.indexOf('a,b;c') > 0, '分号分隔时含逗号字段不加引号');
  ok(semi.indexOf('d;"e;f"') > 0, '字段含分隔符时加引号');
  const tabs = tablesToCsvFiles(pages, null, '\t');
  ok(tabs[0].csv.indexOf('a,b\tc') > 0, '制表符分隔');
  const def = tablesToCsv(pages);
  ok(def.indexOf('"a,b",c') > 0, '默认仍是逗号分隔且含逗号字段加引号');
}

/* tableXml 不对外导出，跑一遍 buildDocx 拿 document.xml */
async function tblXml(rows, meta = {}) {
  const blob = await buildDocx([[{ type: 'table', rows, spans: rows.map((r) => r.map(() => 1)), widths: new Array(rows[0].length).fill(10), ...meta }]]);
  const JSZip = (await import('jszip')).default;
  const zip = await JSZip.loadAsync(await blob.arrayBuffer());
  return zip.file('word/document.xml').async('string');
}

/* ---------- 转 Word：页眉页脚剔除 ---------- */
{
  // 三页都一样：顶部「XX 公司内部资料」、底部「第 N 页」，正文各不相同
  const mk = (n, body) => [
    { text: 'XX 公司内部资料', top: 20, bottom: 32, size: 9, left: 60, right: 200, align: 'left' },
    { text: body, top: 200, bottom: 214, size: 11, left: 60, right: 400, align: 'left' },
    { text: `第 ${n} 页`, top: 800, bottom: 812, size: 9, left: 280, right: 320, align: 'left' }
  ];
  const r = stripMargins([mk(1, '第一章'), mk(2, '第二章'), mk(3, '第三章')], [842, 842, 842]);
  ok(r.dropped === 6, '三页的页眉 + 页码共剔掉 6 行');
  ok(r.pages.every((ls) => ls.length === 1), '每页只剩正文一行');
  ok(r.pages.map((ls) => ls[0].text).join('|') === '第一章|第二章|第三章', '正文顺序不变');
  const one = stripMargins([mk(7, '只有一页')], [842]);
  ok(one.dropped === 1 && one.pages[0].length === 2, '单页只清页码，页眉保留');
  const mid = [[{ text: '第 5 页', top: 400, bottom: 412, size: 9, left: 60, right: 200, align: 'left' }]];
  ok(stripMargins(mid, [842]).dropped === 0, '页面中间的同名文字不当页眉页脚');
}

/* ---------- 转 Word：表头跨页重复 ---------- */
{
  const xml = await tblXml([['A', 'B'], ['1', '2'], ['3', '4']]);
  ok(xml.indexOf('<w:trPr><w:tblHeader/></w:trPr>') > 0, '首行写成标题行（跨页重复）');
  ok(xml.indexOf('<w:trPr>') === xml.indexOf('<w:tr>') + '<w:tr>'.length, 'trPr 紧跟在首个 w:tr 之后');
  ok(xml.split('<w:tblHeader/>').length - 1 === 1, '只有首行带 tblHeader');
  const off = await tblXml([['A', 'B'], ['1', '2']], { header: false });
  ok(off.indexOf('<w:tblHeader/>') < 0, 'meta.header=false 时不写标题行');
}

/* ---------- 转 Word：页眉页脚写成 Word 页眉 + 页码域 ---------- */
{
  const mk = (n, body) => [
    { text: 'ACME Internal - Confidential', top: 20, bottom: 32, size: 9, left: 60, right: 260, align: 'left' },
    { text: body, top: 300, bottom: 314, size: 11, left: 60, right: 400, align: 'left' },
    { text: `Page ${n} of 3`, top: 800, bottom: 812, size: 9, left: 280, right: 340, align: 'left' }
  ];
  const r = stripMargins([mk(1, 'A'), mk(2, 'B'), mk(3, 'C')], [842, 842, 842]);
  ok(r.header.length === 1 && r.header[0].indexOf('ACME') === 0, '被剔掉的页眉文本被带出来');
  ok(r.footer.length === 1 && r.footer[0] === 'Page 1 of 3', '页脚文本按第一页原样带出来');

  const blob = await buildDocx([[{ type: 'p', text: '正文', size: 11 }]], { header: r.header, footer: r.footer });
  const JSZip = (await import('jszip')).default;
  const zip = await JSZip.loadAsync(await blob.arrayBuffer());
  const doc = await zip.file('word/document.xml').async('string');
  ok(doc.indexOf('<w:headerReference w:type="default" r:id="rIdHdr1"/>') > 0, 'sectPr 里引用页眉');
  ok(doc.indexOf('<w:footerReference w:type="default" r:id="rIdFtr1"/>') > 0, 'sectPr 里引用页脚');
  const hdr = await zip.file('word/header1.xml').async('string');
  const ftr = await zip.file('word/footer1.xml').async('string');
  ok(hdr.indexOf('ACME Internal - Confidential') > 0, 'header1.xml 里有页眉文字');
  ok(ftr.indexOf('w:instr=" PAGE "') > 0, '页码换成 PAGE 域');
  ok(ftr.indexOf('w:instr=" NUMPAGES "') > 0, '总页数换成 NUMPAGES 域');
  ok(ftr.indexOf('Page ') > 0 && ftr.indexOf(' of ') > 0, 'Page X of Y 的前后缀保留');
  const rels = await zip.file('word/_rels/document.xml.rels').async('string');
  ok(rels.indexOf('relationships/header') > 0 && rels.indexOf('Target="header1.xml"') > 0, 'rels 声明 header1.xml');
  const ct = await zip.file('[Content_Types].xml').async('string');
  ok(ct.indexOf('/word/header1.xml') > 0 && ct.indexOf('wordprocessingml.header+xml') > 0, 'Content_Types 声明页眉部件');
  const none = await buildDocx([[{ type: 'p', text: 'x', size: 11 }]]);
  const z2 = await JSZip.loadAsync(await none.arrayBuffer());
  ok(!z2.file('word/header1.xml'), '没有页眉时不写 header1.xml');
}

/* ---------- 页码识别：罗马数字与各种写法 ---------- */
{
  const ln = (text, top) => ({ text, top, bottom: top + 12, size: 9, left: 60, right: 120, align: 'left' });
  const pages = [[ln('iii', 800)], [ln('iv', 800)], [ln('v', 800)]];
  ok(stripMargins(pages, [842, 842, 842]).dropped === 3, '罗马数字页码被识别');
  const one = [[ln('- 7 -', 800)]];
  ok(stripMargins(one, [842]).dropped === 1, '- 7 - 这种页码被识别');
  const slash = [[ln('7 / 12', 800)]];
  ok(stripMargins(slash, [842]).dropped === 1, '7 / 12 这种页码被识别');
  const body = [[ln('Chapter 3 covers revenue', 400)]];
  ok(stripMargins(body, [842]).dropped === 0, '正文里带数字的行不会被当页码');
}

/* ---------- 表头重复开关 ---------- */
{
  const blocks = pageBlocks(
    [],
    [{ rows: [['A', 'B'], ['1', '2']], top: 0, bottom: 20, spans: [[1, 1], [1, 1]], widths: [10, 10] }],
    [],
    { thead: false }
  );
  const blob = await buildDocx([blocks]);
  const JSZip = (await import('jszip')).default;
  const zip = await JSZip.loadAsync(await blob.arrayBuffer());
  const xml = await zip.file('word/document.xml').async('string');
  ok(xml.indexOf('<w:tblHeader/>') < 0, 'thead=false 时表格不写表头重复');
}

/* ---------- 页眉左右分栏 + 页码域编号方式 ---------- */
{
  const JSZip = (await import('jszip')).default;
  const page = (n, extra) => [
    { text: 'ACME Internal', top: 20, bottom: 32, size: 9, left: 60, right: 150, align: 'left' },
    { text: 'Confidential', top: 21, bottom: 33, size: 9, left: 430, right: 540, align: 'left' },
    { text: `Body ${n}`, top: 300, bottom: 314, size: 11, left: 60, right: 400, align: 'left' },
    ...extra
  ];
  const lines = [page(1, []), page(2, []), page(3, [])];
  const r = stripMargins(lines, [842, 842, 842]);
  ok(r.header.length === 1, '同一行左右两段页眉只留一条');
  ok(r.header[0] === 'ACME Internal\tConfidential', '左右两段用制表符合并成一条');

  const mk = async (opts) => {
    const blob = await buildDocx([[{ type: 'p', text: '正文', size: 11 }]], { header: r.header, footer: ['Page 1 of 3'], ...opts });
    const zip = await JSZip.loadAsync(await blob.arrayBuffer());
    return {
      hx: await zip.file('word/header1.xml').async('string'),
      fx: await zip.file('word/footer1.xml').async('string')
    };
  };
  const { hx } = await mk({});
  ok(hx.indexOf('<w:tabs><w:tab w:val="right" w:pos="8300"/></w:tabs>') > 0, '页眉段落带右对齐制表位');
  ok(hx.indexOf('<w:tab/>') > 0, '左右之间插入制表符');
  ok(hx.indexOf('w:jc w:val="center"') < 0, '左右分栏的页眉不居中');
  ok(hx.indexOf('ACME Internal') > 0 && hx.indexOf('Confidential') > 0, '左右两段文字都在');

  const { fx: roman } = await mk({ pnStyle: 'roman' });
  ok(roman.indexOf('w:instr=" PAGE \\* roman "') > 0, '罗马数字页码开关写进 PAGE 域');
  const { fx: alpha } = await mk({ pnStyle: 'alpha' });
  ok(alpha.indexOf('ALPHABETIC') > 0, '字母页码开关写进 PAGE 域');
  ok(alpha.indexOf('roman') < 0, '字母模式不带罗马开关');
}

/* ---------- 页码域默认保持阿拉伯数字 ---------- */
{
  const JSZip = (await import('jszip')).default;
  const blob = await buildDocx([[{ type: 'p', text: '正文', size: 11 }]], { footer: ['第 1 页 共 3 页'] });
  const zip = await JSZip.loadAsync(await blob.arrayBuffer());
  const ftr = await zip.file('word/footer1.xml').async('string');
  ok(ftr.indexOf('w:instr=" PAGE "') > 0, '默认页码域不带开关');
  ok(ftr.indexOf('ALPHABETIC') < 0 && ftr.indexOf('roman') < 0, '默认不含罗马/字母开关');
}

/* ---------- 同一行左右隔得远的两段：parts 拆分 ---------- */
{
  const items = [
    { str: 'ACME Confidential', left: 60, width: 100, top: 20, height: 9, font: 'Helvetica' },
    { str: 'Internal Use Only', left: 430, width: 90, top: 20, height: 9, font: 'Helvetica' },
    { str: 'Body text', left: 60, width: 46, top: 300, height: 11, font: 'Helvetica' }
  ];
  const lines = groupLines(items, 842, 595);
  ok(lines[0].parts && lines[0].parts.length === 2, '隔得远的两段被拆成 parts');
  ok(lines[0].parts[0].text === 'ACME Confidential' && lines[0].parts[1].text === 'Internal Use Only', 'parts 各自保留文字');
  ok(lines[0].text === 'ACME Confidential Internal Use Only', '整行文字仍然是拼起来的一句');
  ok(!lines[1].parts, '普通正文行没有 parts');

  const hdr = lines.filter((l) => l.top < 84);
  const r2 = stripMargins([hdr, hdr], [842, 842]);
  ok(r2.header.length === 1 && r2.header[0] === 'ACME Confidential\tInternal Use Only', '页眉左右两段用制表符隔开带出');
}

/* ---------- 页眉字号/颜色、页码起始、批注类型小计 ---------- */
{
  const xml = async (opts) => {
    const JSZip = (await import('jszip')).default;
    const blob = await buildDocx([[{ type: 'p', text: 'Body', size: 11, left: 60, align: 'left' }]], opts);
    const zip = await JSZip.loadAsync(await blob.arrayBuffer());
    return {
      hdr: await zip.file('word/header1.xml').async('string'),
      doc: await zip.file('word/document.xml').async('string')
    };
  };
  const big = await xml({ header: ['ACME Internal'], hfSize: 12, hfColor: '000000', pnStart: 5 });
  ok(big.hdr.includes('<w:sz w:val="24"/>'), '页眉字号 12pt 写成 24 半磅');
  ok(big.hdr.includes('<w:color w:val="000000"/>'), '页眉颜色可配');
  ok(big.doc.includes('<w:pgNumType w:start="5"/>'), '页码起始 5 写进 sectPr');

  const half = await xml({ header: ['X'], hfSize: 10.5 });
  ok(half.hdr.includes('<w:sz w:val="21"/>'), '10.5pt 四舍五入成 21 半磅');
  ok(half.hdr.includes('<w:color w:val="666666"/>'), '不传颜色时仍是灰色默认');

  const plain = await xml({ header: ['X'] });
  ok(!plain.doc.includes('pgNumType'), '起始为 1 时不写 pgNumType');

  const deeper = await xml({ header: ['ACME'], footer: ['Page 1 of 3'], hfSize: 8, hfColor: 'c00000' });
  ok(deeper.hdr.includes('<w:sz w:val="16"/>'), '页眉 8pt 生效');
  ok(deeper.doc.includes('<w:headerReference') && deeper.doc.includes('<w:footerReference'), '页眉页脚引用都在');
}

/* ---------- 双栏重排 ---------- */
{
  const line = (text, left, top, right) => ({ text, left, top, bottom: top + 10, right });
  // 左右两栏在 y 上交错
  const lines = [
    line('L1', 60, 100, 200),
    line('R1', 330, 104, 470),
    line('L2', 60, 122, 200),
    line('R2', 330, 126, 470),
    line('L3', 60, 144, 200),
    line('R3', 330, 148, 470)
  ];
  const two = pageBlocks(lines, [], [], { cols: '2' }).map((b) => b.text);
  ok(two.join(',') === 'L1,L2,L3,R1,R2,R3', '双栏模式按左栏整列再右栏整列');

  const one = pageBlocks(lines, [], [], { cols: '1' }).map((b) => b.text);
  ok(one.join(',') === 'L1,R1,L2,R2,L3,R3', '单栏模式仍按 y 顺序');

  const auto = pageBlocks(lines, [], [], { cols: 'auto' }).map((b) => b.text);
  ok(auto.join(',') === 'L1,L2,L3,R1,R2,R3', '自动识别也能认出双栏');

  const single = [
    line('A', 60, 100, 420),
    line('B', 60, 122, 430),
    line('C', 60, 144, 415),
    line('D', 60, 166, 440)
  ];
  const keepOne = pageBlocks(single, [], [], { cols: 'auto' }).map((b) => b.text);
  ok(keepOne.join(',') === 'A,B,C,D', '单栏页面自动识别后顺序不变');

  // 左栏有一行贯穿到右栏 → 不是真双栏，不能重排
  const crossing = [line('L1', 60, 100, 200), line('WIDE', 60, 122, 470), line('L2', 60, 144, 200), line('R1', 330, 166, 470)];
  const noReorder = pageBlocks(crossing, [], [], { cols: '2' }).map((b) => b.text);
  ok(noReorder.join(',') === 'L1,WIDE,L2,R1', '有跨栏整行时不重排');
}

/* ---------- 页码格式重写 / 页眉分隔线 ---------- */
{
  const xml = async (opts) => {
    const JSZip = (await import('jszip')).default;
    const blob = await buildDocx([[{ type: 'p', text: 'body' }]], opts);
    const zip = await JSZip.loadAsync(await blob.arrayBuffer());
    const rd = async (n) => (zip.file(n) ? zip.file(n).async('string') : '');
    return { doc: await rd('word/document.xml'), hdr: await rd('word/header1.xml'), ftr: await rd('word/footer1.xml') };
  };

  const zh = await xml({ footer: ['Page 1 of 3'], pnFmt: 'zh' });
  ok(zh.ftr.includes('第') && zh.ftr.includes('页 共'), '页码改成「第 N 页 共 M 页」');
  ok(zh.ftr.includes('w:instr=" PAGE "') && zh.ftr.includes('w:instr=" NUMPAGES "'), '中文页码里仍是 PAGE / NUMPAGES 域');

  const slash = await xml({ footer: ['第 1 页 共 3 页'], pnFmt: 'slash' });
  ok(slash.ftr.includes('/ '), '页码改成「1 / 3」');

  const en = await xml({ footer: ['- 7 -'], pnFmt: 'en' });
  ok(en.ftr.includes('Page '), '页码改成「Page N of M」（只有一个数字时不写 of）');
  ok(!en.ftr.includes(' of '), '单数字页码不补总页数');

  const keep = await xml({ footer: ['Page 1 of 3'], pnFmt: 'keep' });
  ok(keep.ftr.includes('Page ') && !keep.ftr.includes('第'), '保持原样时不重写');

  const ruled = await xml({ header: ['ACME'], footer: ['Page 1 of 3'], hfRule: true });
  ok(ruled.hdr.includes('<w:pBdr><w:bottom'), '页眉下加分隔线');
  ok(ruled.ftr.includes('<w:pBdr><w:top'), '页脚上加分隔线');
  ok(ruled.hdr.indexOf('<w:pBdr>') < ruled.hdr.indexOf('<w:spacing'), 'pBdr 排在 spacing 之前');

  const noRule = await xml({ header: ['ACME'] });
  ok(!noRule.hdr.includes('pBdr'), '不开开关时不写分隔线');
}

/* ---------- 双栏：同一行左右两段拆成两条 ---------- */
{
  const items = [
    { str: 'Left one', left: 60, top: 100, width: 90, height: 10 },
    { str: 'Right one', left: 330, top: 101, width: 90, height: 10 },
    { str: 'Left two', left: 60, top: 122, width: 90, height: 10 },
    { str: 'Right two', left: 330, top: 123, width: 90, height: 10 }
  ];
  const joined = groupLines(items, 842, 595);
  ok(joined.length === 2, '不开双栏时仍是一行一条');
  ok(joined[0].parts && joined[0].parts.length === 2, '左右两段记在 parts 里');

  const split = groupLines(items, 842, 595, { splitColumns: true });
  ok(split.length === 4, '开双栏后一行拆成两条');
  ok(split.map((l) => l.text).join(',') === 'Left one,Right one,Left two,Right two', '拆开后各自保留文字');
  ok(split[0].left === 60 && split[1].left === 330, '拆开后左边界各自正确');
}

/* ---------- 段前间距 / 行距还原 ---------- */
{
  const JSZip = (await import('jszip')).default;
  const zipText = async (blob, path) => (await JSZip.loadAsync(await blob.arrayBuffer())).file(path).async('string');
  const gapDoc = await buildDocx([
    [
      { type: 'p', text: '第一段', size: 10, top: 100, bottom: 110, left: 60, align: 'left' },
      { type: 'p', text: '第二段', size: 10, top: 130, bottom: 140, left: 60, align: 'left' }
    ]
  ]);
  const gx = await zipText(gapDoc, 'word/document.xml');
  ok(/w:before="400"/.test(gx), '段间空 20pt 写成段前 400 缇');
  ok(/w:line="240"/.test(gx), '段前间距存在时行距仍是单倍');

  const denseDoc = await buildDocx([
    [
      { type: 'p', text: '行一', size: 10, top: 100, bottom: 110, left: 60, align: 'left' },
      { type: 'p', text: '行二', size: 10, top: 114, bottom: 124, left: 60, align: 'left' }
    ]
  ]);
  const dx = await zipText(denseDoc, 'word/document.xml');
  ok(/w:line="336"/.test(dx), '行距 14pt / 字号 10pt 写成 336');
  ok(/w:before="0"/.test(dx), '紧凑行不写段前间距');

  const ruled2 = await buildDocx([[{ type: 'p', text: 'x', size: 10, top: 100, bottom: 110, left: 60 }]], {
    header: ['第一行页眉', '第二行页眉'],
    footer: ['页脚一', '页脚二'],
    hfRule: true
  });
  const rh = await zipText(ruled2, 'word/header1.xml');
  const rf = await zipText(ruled2, 'word/footer1.xml');
  ok((rh.match(/<w:pBdr>/g) || []).length === 1, '多行页眉只画一条分隔线');
  ok(rh.indexOf('第一行页眉') < rh.indexOf('<w:pBdr>'), '分隔线在页眉最后一行');
  ok(rf.indexOf('<w:pBdr>') < rf.indexOf('页脚一'), '分隔线在页脚第一行之前');
}

/* ---------- 文字颜色 / 首行缩进 / CSV 指定列 ---------- */
{
  const JSZip = (await import('jszip')).default;
  const zipText = async (blob, path) => (await JSZip.loadAsync(await blob.arrayBuffer())).file(path).async('string');

  const colDoc = await buildDocx([
    [
      { type: 'p', text: '红色标题', size: 12, top: 100, bottom: 112, left: 60, align: 'left', color: 'dc1c1c' },
      { type: 'p', text: '普通正文', size: 10, top: 130, bottom: 140, left: 60, align: 'left' }
    ]
  ]);
  const cx = await zipText(colDoc, 'word/document.xml');
  ok(/<w:color w:val="dc1c1c"\/>/.test(cx), '文字颜色写成 w:color');
  ok((cx.match(/<w:color /g) || []).length === 1, '默认黑色的段落不写 w:color');
  ok(cx.indexOf('<w:color ') < cx.indexOf('<w:sz '), 'w:color 排在 w:sz 之前');

  const indDoc = await buildDocx([[{ type: 'p', text: '首行缩进', size: 10, top: 100, bottom: 110, left: 60, align: 'left' }]], {
    firstIndent: true
  });
  const ix = await zipText(indDoc, 'word/document.xml');
  ok(/w:firstLine="420"/.test(ix), '首行缩进写成 420 缇');

  const noInd = await buildDocx([[{ type: 'p', text: '不缩进', size: 10, top: 100, bottom: 110, left: 60, align: 'left' }]]);
  const nx = await zipText(noInd, 'word/document.xml');
  ok(!/w:firstLine/.test(nx), '没开首行缩进时不写 firstLine');

  const tbl = [{ rows: [['A', 'B', 'C'], ['1', '2', '3']] }];
  const picked = tablesToCsv([tbl], null, ',', [1, 3]);
  ok(picked.includes('A,C') && picked.includes('1,3'), 'CSV 只导出指定列');
  ok(!picked.includes('B'), '未选中的列不出现');
  const all = tablesToCsv([tbl], null, ',', null);
  ok(all.includes('A,B,C'), '不指定列时导出全部');
}

/* ---------- 表格 Excel / 行区间 / 单元格图片 ---------- */
{
  const JSZip = (await import('jszip')).default;
  const { tablesToXlsx } = await import('../src/xlsx.js');

  const pages = [[{ rows: [['Item', 'Qty', 'Price'], ['Pen', '1200', '3.5'], ['Desk', '007', 'n/a']] }]];
  const blob = await tablesToXlsx(pages, [3]);
  const zip = await JSZip.loadAsync(await blob.arrayBuffer());
  const wb = await zip.file('xl/workbook.xml').async('string');
  ok(/name="P3-表1"/.test(wb), 'xlsx 工作表名用真实页码');
  const sh = await zip.file('xl/worksheets/sheet1.xml').async('string');
  ok(/<v>1200<\/v>/.test(sh), '数字保持数字（可直接求和）');
  ok(/t="inlineStr"><is><t xml:space="preserve">007</.test(sh), '前导 0 保留成文本');
  ok(/<v>3.5<\/v>/.test(sh), '小数保持数字');
  ok(/<col min="1" max="1"/.test(sh), '写了列宽');
  ok(zip.file('[Content_Types].xml') && zip.file('xl/_rels/workbook.xml.rels'), 'xlsx 包结构完整');

  const tbl = [{ rows: [['h1', 'h2'], ['a', 'b'], ['c', 'd'], ['e', 'f']] }];
  const r2 = tablesToCsv([tbl], null, ',', null, [2, 3]);
  ok(r2.includes('a,b') && r2.includes('c,d') && !r2.includes('h1') && !r2.includes('e,f'), 'CSV 行区间只导指定行');
  const r1 = tablesToCsv([tbl], null, ',', null, [3, 3]);
  ok(r1.includes('c,d') && !r1.includes('a,b'), 'CSV 单行区间');

  // 单元格里放图：cellImgs 必须能引用到 media，否则 Word 打不开
  const cv = { width: 10, height: 10, toBlob: (cb) => cb(new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' })) };
  const withPic = await buildDocx([
    [
      {
        type: 'table',
        rows: [['缩略图', '页'], ['', '1']],
        spans: [[1, 1], [1, 1]],
        widths: [10, 10],
        cellImgs: [{ ri: 1, ci: 0, canvas: cv, w: 20, h: 28 }]
      }
    ]
  ]);
  const zp = await JSZip.loadAsync(await withPic.arrayBuffer());
  const dx = await zp.file('word/document.xml').async('string');
  ok(/r:embed="rIdImg1"/.test(dx), '表格单元格里引用了图片');
  ok(!!zp.file('word/media/image1.jpeg'), '单元格图片写进了 media');
}

/* ---------- 表头灰底 ---------- */
{
  const JSZip = (await import('jszip')).default;
  const rows = [['A', 'B'], ['1', '2']];
  const on = await buildDocx([[{ type: 'table', rows, spans: [[1, 1], [1, 1]], widths: [10, 10] }]], { theadFill: true });
  const zo = await JSZip.loadAsync(await on.arrayBuffer());
  const xo = await zo.file('word/document.xml').async('string');
  ok((xo.match(/w:fill="F2F4F7"/g) || []).length === 2, '表头两个单元格都加了灰底');
  ok(!/w:fill="F2F4F7"[\s\S]*w:fill="F2F4F7"[\s\S]*w:fill="F2F4F7"/.test(xo), '只有第一行有底色');
  const off = await buildDocx([[{ type: 'table', rows, spans: [[1, 1], [1, 1]], widths: [10, 10] }]], {});
  const zf = await JSZip.loadAsync(await off.arrayBuffer());
  const xf = await zf.file('word/document.xml').async('string');
  ok(!/w:fill="F2F4F7"/.test(xf), '不开表头灰底就不写 shd');
  const iW = xo.indexOf('<w:tcW');
  const iS = xo.indexOf('<w:shd');
  ok(iW >= 0 && iS > iW, 'shd 排在 tcW 之后');
}

/* ---------- 列宽自适应内容 ---------- */
{
  const JSZip = (await import('jszip')).default;
  const rows = [['很长的第一列标题文字', 'A', 'B'], ['x', 'y', 'z']];
  const spans = [[1, 1, 1], [1, 1, 1]];
  const auto = await buildDocx([[{ type: 'table', rows, spans, widths: [40, 40, 40] }]], { colMode: 'auto' });
  const za = await JSZip.loadAsync(await auto.arrayBuffer());
  const xa = await za.file('word/document.xml').async('string');
  const cols = (xa.match(/<w:gridCol w:w="(\d+)"\/>/g) || []).map((m) => +m.replace(/\D/g, ''));
  ok(cols.length === 3, '自适应列宽仍写 3 列');
  ok(cols[0] > cols[1] * 1.5, '内容长的第一列明显更宽');
  const pitch = await buildDocx([[{ type: 'table', rows, spans, widths: [40, 40, 40] }]], {});
  const zp = await JSZip.loadAsync(await pitch.arrayBuffer());
  const xp = await zp.file('word/document.xml').async('string');
  const cp = (xp.match(/<w:gridCol w:w="(\d+)"\/>/g) || []).map((m) => +m.replace(/\D/g, ''));
  ok(Math.abs(cp[0] - cp[1]) <= 2, '原稿模式下列间距相等就三等分');
}

/* ---------- 表格隔行底色 ---------- */
{
  const JSZip = (await import('jszip')).default;
  const rows = [['H1', 'H2'], ['a', 'b'], ['c', 'd'], ['e', 'f']];
  const spans = rows.map(() => [1, 1]);
  const z = await buildDocx([[{ type: 'table', rows, spans, widths: [10, 10] }]], { zebra: true });
  const zp = await JSZip.loadAsync(await z.arrayBuffer());
  const xz = await zp.file('word/document.xml').async('string');
  ok((xz.match(/w:fill="F8FAFC"/g) || []).length === 2, '隔行底色只落在第 2、4 行');
  const plain = await buildDocx([[{ type: 'table', rows, spans, widths: [10, 10] }]], {});
  const zq = await JSZip.loadAsync(await plain.arrayBuffer());
  const xq = await zq.file('word/document.xml').async('string');
  ok(!/w:fill="F8FAFC"/.test(xq), '不开隔行底色就不写 shd');
  const both = await buildDocx([[{ type: 'table', rows, spans, widths: [10, 10] }]], { zebra: true, theadFill: true });
  const zb = await JSZip.loadAsync(await both.arrayBuffer());
  const xb = await zb.file('word/document.xml').async('string');
  ok(/w:fill="F2F4F7"/.test(xb) && /w:fill="F8FAFC"/.test(xb), '表头灰底与隔行底色可以同时生效');
}

/* ---------- 表头/隔行配色 + 数字列右对齐 ---------- */
{
  const JSZip = (await import('jszip')).default;
  const rows = [['名称', '金额'], ['甲', '1,200'], ['乙', '35']];
  const spans = rows.map(() => [1, 1]);
  const b = await buildDocx([[{ type: 'table', rows, spans, widths: [10, 10] }]], { theadFill: true, zebra: true, theadColor: 'E8F2FF', zebraColor: 'FFFBF0' });
  const z = await JSZip.loadAsync(await b.arrayBuffer());
  const x = await z.file('word/document.xml').async('string');
  ok(/w:fill="E8F2FF"/.test(x) && !/w:fill="F2F4F7"/.test(x), '表头底色可用自定义色');
  ok(/w:fill="FFFBF0"/.test(x), '隔行底色可用自定义色');
  ok((x.match(/<w:jc w:val="right"\/>/g) || []).length === 2, '两行数字单元格右对齐');
  ok(!/<w:jc w:val="right"\/><\/w:pPr><w:r><w:rPr>[\s\S]{0,80}名称/.test(x), '文字表头不右对齐');
}

/* ---------- xlsx 冻结表头 + 表头加粗 ---------- */
{
  const JSZip = (await import('jszip')).default;
  const blob = await tablesToXlsx([[{ rows: [['Region', 'Units'], ['North', '1200']] }]], null);
  const z = await JSZip.loadAsync(await blob.arrayBuffer());
  ok(!!z.file('xl/styles.xml'), 'xlsx 里有样式表');
  const ct = await z.file('[Content_Types].xml').async('string');
  ok(ct.includes('spreadsheetml.styles+xml'), '样式表登记了 content type');
  const rels = await z.file('xl/_rels/workbook.xml.rels').async('string');
  ok(rels.includes('Target="styles.xml"'), 'workbook 关联了样式表');
  const sh = await z.file('xl/worksheets/sheet1.xml').async('string');
  ok(sh.includes('state="frozen"') && sh.includes('topLeftCell="A2"'), '冻结首行');
  ok(/<c r="A1" s="1"/.test(sh), '表头单元格用加粗样式');
  ok(!/<c r="A2" s=/.test(sh), '数据单元格不用加粗样式');
}

/* ---------- Word 表格紧凑模式（单元格内边距压缩） ---------- */
{
  const JSZip = (await import('jszip')).default;
  const rows = [['Region', 'Units'], ['North', '1200']];
  const read = async (blob) => {
    const z = await JSZip.loadAsync(await blob.arrayBuffer());
    return z.file('word/document.xml').async('string');
  };
  const on = await read(await buildDocx([[{ type: 'table', rows, spans: rows.map(() => [1, 1]), widths: [10, 10] }]], { compact: true }));
  ok(on.includes('<w:tblCellMar>'), '紧凑模式写单元格内边距');
  ok(on.includes('w:w="14"'), '上下内边距 14 缇');
  ok(on.indexOf('<w:tblLayout') < on.indexOf('<w:tblCellMar>'), '内边距在 tblLayout 之后');
  const off = await read(await buildDocx([[{ type: 'table', rows, spans: rows.map(() => [1, 1]), widths: [10, 10] }]]));
  ok(!off.includes('<w:tblCellMar>'), '默认不写单元格内边距');
}

/* ---------- xlsx 浮动图片（批注清单缩略图） ---------- */
{
  const JSZip = (await import('jszip')).default;
  const fakeCv = { toBlob: (cb) => cb({ arrayBuffer: async () => new Uint8Array([0xff, 0xd8, 0xff, 0xd9]).buffer }) };
  const rows = [['缩略图', '页', '类型'], ['', '1', '高亮'], ['', '1', '文字']];
  const blob = await tablesToXlsx([[{ rows }]], null, { imgs: [{ sheet: 0, row: 1, col: 0, w: 34, h: 44, canvas: fakeCv }] });
  const z = await JSZip.loadAsync(await blob.arrayBuffer());
  ok(!!z.file('xl/media/image1.jpeg'), '图片进了 media');
  const dr = await z.file('xl/drawings/drawing1.xml').async('string');
  ok(dr.includes('<xdr:oneCellAnchor>'), '用 oneCellAnchor 钉住图片');
  ok(dr.includes('r:embed="rIdImg1"'), '图片引用关系 id 正确');
  ok(dr.includes('cx="431800"'), '34 磅 = 431800 EMU');
  ok(dr.includes('<xdr:row>1</xdr:row>'), '图片钉在第 2 行');
  const sh = await z.file('xl/worksheets/sheet1.xml').async('string');
  ok(sh.includes('<drawing r:id="rIdDrw1"/>'), '工作表挂了 drawing');
  ok(sh.includes('ht="46" customHeight="1"'), '有图的行按图高撑开');
  const srel = await z.file('xl/worksheets/_rels/sheet1.xml.rels').async('string');
  ok(srel.includes('Target="../drawings/drawing1.xml"'), '工作表关系指向 drawing');
  const drel = await z.file('xl/drawings/_rels/drawing1.xml.rels').async('string');
  ok(drel.includes('Target="../media/image1.jpeg"'), 'drawing 关系指向图片');
  const ct = await z.file('[Content_Types].xml').async('string');
  ok(ct.includes('Extension="jpeg"'), '登记 jpeg 默认类型');
  ok(ct.includes('drawing+xml'), '登记 drawing content type');
  // 不带图时不该出现 drawing 部件
  const plain = await JSZip.loadAsync(await (await tablesToXlsx([[{ rows }]], null)).arrayBuffer());
  ok(!plain.file('xl/drawings/drawing1.xml'), '没有图就不写 drawing');
  ok(!(await plain.file('[Content_Types].xml').async('string')).includes('Extension="jpeg"'), '没有图就不登记 jpeg');
}

/* ---------- 表格行高档位 ---------- */
{
  const JSZip = (await import('jszip')).default;
  const rows = [['A', 'B'], ['1', '2']];
  const read = async (blob) => {
    const z = await JSZip.loadAsync(await blob.arrayBuffer());
    return z.file('word/document.xml').async('string');
  };
  const tight = await read(await buildDocx([[{ type: 'table', rows, spans: rows.map(() => [1, 1]), widths: [10, 10] }]], { rowH: 400 }));
  ok(tight.includes('<w:trHeight w:val="400" w:hRule="atLeast"/>'), '紧凑行高 400 缇');
  ok((tight.match(/<w:trHeight/g) || []).length === 2, '每一行都写行高');
  // 表头重复 + 行高必须落在同一个 trPr 里（写两个 trPr Word 会判结构错）
  ok(tight.includes('<w:trPr><w:tblHeader/><w:trHeight w:val="400" w:hRule="atLeast"/></w:trPr>'), '表头与行高同处一个 trPr');
  ok((tight.match(/<w:trPr>/g) || []).length === 2, '每行只有一个 trPr');
  const loose = await read(await buildDocx([[{ type: 'table', rows, spans: rows.map(() => [1, 1]), widths: [10, 10] }]], { rowH: 560 }));
  ok(loose.includes('w:val="560"'), '宽松行高 560 缇');
  const auto = await read(await buildDocx([[{ type: 'table', rows, spans: rows.map(() => [1, 1]), widths: [10, 10] }]]));
  ok(!auto.includes('<w:trHeight'), '自动档不写行高');
}

/* ---------- docx：扫描图图注 ---------- */
{
  const fake = { toBlob: (cb) => cb(new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: 'image/jpeg' })) };
  const withCap = await buildDocx([[{ type: 'img', canvas: fake, width: 200, height: 100, caption: '第 3 页扫描图 · 已纠偏 2.8°' }]]);
  const JSZip = (await import('jszip')).default;
  const z1 = await JSZip.loadAsync(await withCap.arrayBuffer());
  const x1 = await z1.file('word/document.xml').async('string');
  ok(x1.indexOf('第 3 页扫描图 · 已纠偏 2.8°') > 0, '图注文字写进 Word');
  ok(x1.indexOf('w:val="808080"') > 0, '图注用灰色小字');
  ok(x1.indexOf('<w:jc w:val="center"/>') > 0, '图注居中');

  const noCap = await buildDocx([[{ type: 'img', canvas: fake, width: 200, height: 100 }]]);
  const z2 = await JSZip.loadAsync(await noCap.arrayBuffer());
  const x2 = await z2.file('word/document.xml').async('string');
  ok(x2.indexOf('808080') < 0, '没有图注时不写灰字');
}

/* ---------- xlsx：筛选与冻结 ---------- */
{
  const { tablesToXlsx } = await import('../src/xlsx.js');
  const JSZip = (await import('jszip')).default;
  const blob = await tablesToXlsx([[{ rows: [['a', 'b', 'c'], ['1', '2', '3'], ['4', '5', '6'], ['7', '8', '9'], ['10', '11', '12']] }]]);
  const zip = await JSZip.loadAsync(await blob.arrayBuffer());
  const sheet = await zip.file('xl/worksheets/sheet1.xml').async('string');
  ok(sheet.indexOf('<autoFilter ref="A1:C5"/>') > 0, '表头挂自动筛选，范围覆盖全部数据行');
  ok(sheet.indexOf('state="frozen"') > 0, '首行仍冻结');
  ok(sheet.indexOf('<autoFilter') > sheet.indexOf('</sheetData>'), 'autoFilter 排在 sheetData 之后（schema 顺序）');

  const one = await tablesToXlsx([[{ rows: [['只有表头', 'b']] }]]);
  const z2 = await JSZip.loadAsync(await one.arrayBuffer());
  const s2 = await z2.file('xl/worksheets/sheet1.xml').async('string');
  ok(s2.indexOf('<autoFilter') < 0, '只有表头一行时不写筛选');
}

/* ---------- 批注表 Excel：已解决行浅灰底（rowStyle） ---------- */
{
  const JSZip = (await import('jszip')).default;
  const rows = [
    ['缩略图', '页', '类型', '内容', '坐标', '状态'],
    ['', '1', '文字', '第一条', '60,90', '已解决'],
    ['', '1', '文字', '第二条', '60,200', '待办']
  ];
  const blob = await tablesToXlsx([[{ rows }]], null, { rowStyle: { '0:1': '2' } });
  const zip = await JSZip.loadAsync(await blob.arrayBuffer());
  const sheet = await zip.file('xl/worksheets/sheet1.xml').async('string');
  const styles = await zip.file('xl/styles.xml').async('string');
  const styled = [...sheet.matchAll(/<c r="([A-Z]+)(\d+)"(?: s="(\d)")?/g)].map((m) => [m[1] + m[2], m[3] || '']);
  const row2 = styled.filter(([ref]) => ref.endsWith('2')).map(([, st]) => st);
  const row3 = styled.filter(([ref]) => ref.endsWith('3')).map(([, st]) => st);

  ok(row2.filter((v) => v === '2').length === 5, '已解决行 5 格套用样式 2');
  ok(row3.filter((v) => v === '2').length === 0, '未解决行不套用灰底');
  ok(styled.filter(([ref]) => ref.endsWith('1')).map(([, st]) => st).filter((v) => v === '1').length === 6, '表头仍是样式 1');
  ok(/<fills count="4"/.test(styles), '样式表有 4 个填充（多出的一个给待办琥珀底）');
  ok(styles.includes('FFF1F3F5'), '灰底颜色 FFF1F3F5');
  ok(/<cellXfs count="5"/.test(styles), '样式表有 5 个单元格格式（第 4 个单元格级覆盖、第 5 个待办）');
  ok(styles.includes('<xf numFmtId="0" fontId="0" fillId="2"'), '样式 2 指向灰底填充');

  const plain = await tablesToXlsx([[{ rows }]], null);
  const pz = await JSZip.loadAsync(await plain.arrayBuffer());
  const ps = await pz.file('xl/worksheets/sheet1.xml').async('string');
  ok([...ps.matchAll(/ s="2"/g)].length === 0, '不传 rowStyle 不写灰底');
}


/* ---------- 批注表 Excel：状态列下拉验证 ---------- */
{
  // 只有传了 validations 才写 dataValidations，且必须排在 autoFilter 之后（schema 顺序）
  const { default: JSZip67 } = await import('jszip');
  const zipText = async (blob, path) => (await JSZip67.loadAsync(await blob.arrayBuffer())).file(path).async('string');
  const rowsV = [['页', '类型', '内容', '坐标', '状态'], ['1', '高亮', 'x', '1,2', '待办']];
  const b1 = await tablesToXlsx([[{ rows: rowsV }]], null, {
    validations: [{ sheet: 0, col: 5, from: 2, to: rowsV.length, list: '待办,已解决' }],
  });
  const s1 = await zipText(b1, 'xl/worksheets/sheet1.xml');
  ok(/<dataValidations count="1">/.test(s1), '写入 dataValidations');
  ok(s1.includes('<dataValidation type="list"') && s1.includes('sqref="F2:F2"'), '验证范围落在第 5 列（F）数据行');
  ok(s1.indexOf('</sheetData>') < s1.indexOf('<dataValidations'), 'dataValidations 排在 sheetData 之后');
  const b2 = await tablesToXlsx([[{ rows: rowsV }]], null, {});
  const s2 = await zipText(b2, 'xl/worksheets/sheet1.xml');
  ok(!s2.includes('<dataValidations'), '不传就不写 dataValidations');
}

/* ---------- 单元格样式覆盖（已解决状态绿字 + 灰底） ---------- */
{
  const { default: JSZip68 } = await import('jszip');
  const zipText = async (blob, path) => (await JSZip68.loadAsync(await blob.arrayBuffer())).file(path).async('string');
  const rowsC = [['页', '类型', '内容', '坐标', '状态'], ['1', '高亮', 'x', '1,2', '已解决'], ['2', '矩形', 'y', '3,4', '待办']];
  const bc = await tablesToXlsx([[{ rows: rowsC }]], null, {
    rowStyle: { '0:1': '2' },
    cellStyle: { '0:1:4': '3' },
  });
  const sc = await zipText(bc, 'xl/worksheets/sheet1.xml');
  const stc = await zipText(bc, 'xl/styles.xml');
  ok(/<c r="E2" s="3"/.test(sc), 'cellStyle 覆盖状态格样式（E2 s="3"）');
  ok(/<c r="F2"[^>]*s="2"/.test(sc) === false, 'cellStyle 不影响其它列（F2 仍走 rowStyle）');
  ok(/<c r="B2" s="2"/.test(sc), 'rowStyle 仍在未覆盖的单元格生效');
  ok(/<c r="E3"/.test(sc) && !/<c r="E3" s=/.test(sc), '未覆盖的行不加样式');
  ok(/<fonts count="4"/.test(stc) && /<cellXfs count="5"/.test(stc), 'styles 有第 4 个字体与第 5 个 cellXfs');
  ok(stc.includes('FF1F7A3D') && /<xf numFmtId="0" fontId="2" fillId="2"/.test(stc), '第 4 个 cellXfs 是绿字+灰底');
}

/* ---------- 待办状态格标琥珀（样式 4） ---------- */
{
  const { default: JSZip69 } = await import('jszip');
  const zipText = async (blob, path) => (await JSZip69.loadAsync(await blob.arrayBuffer())).file(path).async('string');
  const rowsU = [['页', '类型', '内容', '坐标', '状态'], ['1', '高亮', 'x', '1,2', '待办']];
  const bu = await tablesToXlsx([[{ rows: rowsU }]], null, { cellStyle: { '0:1:4': '4' } });
  const su = await zipText(bu, 'xl/worksheets/sheet1.xml');
  const stu = await zipText(bu, 'xl/styles.xml');
  ok(/<c r="E2" s="4"/.test(su), '待办状态格用样式 4');
  ok(/<xf numFmtId="0" fontId="3" fillId="3"/.test(stu), '第 5 个 cellXfs 是琥珀字 + 琥珀底');
  ok(stu.includes('FF92400E') && stu.includes('FFFEF3C7'), '琥珀字色与底色都写进 styles');
}

/* ---------- 条件格式：状态列按文字着色 ---------- */
{
  const { default: JSZip70 } = await import('jszip');
  const zipText = async (blob, path) => (await JSZip70.loadAsync(await blob.arrayBuffer())).file(path).async('string');
  const rowsC = [['页', '状态'], ['1', '待办'], ['1', '已解决']];
  const bc = await tablesToXlsx([[{ rows: rowsC }]], null, {
    cf: [{ sheet: 0, col: 1, from: 2, to: 3, rules: [{ text: '已解决', dxfId: 0 }, { text: '待办', dxfId: 1 }] }]
  });
  const sc = await zipText(bc, 'xl/worksheets/sheet1.xml');
  const stc = await zipText(bc, 'xl/styles.xml');
  ok(/<conditionalFormatting sqref="B2:B3">/.test(sc), '写出 conditionalFormatting 区域');
  ok((sc.match(/<cfRule /g) || []).length === 2, '两条 cfRule');
  ok(/<cfRule type="containsText" dxfId="0" priority="1"/.test(sc), '第一条规则指向 dxf 0');
  ok(sc.indexOf('<conditionalFormatting') > sc.indexOf('<sheetData'), '条件格式排在 sheetData 之后');
  ok(/<dxfs count="2">/.test(stc), 'styles 里有两个 dxf');
  ok(stc.includes('FF1F7A3D') && stc.includes('FF92400E'), '两个 dxf 颜色都在');
}

/* ---------- 行颜色：hex 转 pdf-lib 颜色 ---------- */
{
  const { hexColor } = await import('../src/tools.js');
  const near = (c, v) => Math.abs(c.red - v[0]) < 0.01 && Math.abs(c.green - v[1]) < 0.01 && Math.abs(c.blue - v[2]) < 0.01;
  ok(near(hexColor('#b81e26'), [0.7216, 0.1176, 0.149]), 'hex 转红');
  ok(near(hexColor('#0d733d'), [0.051, 0.451, 0.2392]), 'hex 转绿');
  ok(near(hexColor('#abc'), [0.6667, 0.7333, 0.8]), '三位简写展开');
  ok(near(hexColor('zzz'), [0, 0, 0]), '非法值回黑');
}

console.log(`\nconvert tests passed: ${pass}/${pass}`);
