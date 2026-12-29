/* 导出回归测试：直接跑 src/exporter.js 的 buildPdf，用 pdfjs 读回校验
   不依赖浏览器（不传 inkPng 就不会碰 canvas） */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { PDFDocument, StandardFonts, rgb } from '@cantoo/pdf-lib';
import { buildPdf, setFontBuffer, rotateModel, readForm } from '../src/exporter.js';
import { addGutter, duplexInterleave, appendSummaryPage, headerFooter, stripBands } from '../src/tools.js';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';

const W = 595.28;
const H = 841.89;

/* 与 pdf.js viewport(rotation=0) 等价的映射：a=1 b=0 c=0 d=-1 e=0 f=H */
const MAP0 = { a: 1, b: 0, c: 0, d: -1, e: 0, f: H };
/* 1x1 透明 PNG，验证 embedPng 通路 */
const PNG1 =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

let pass = 0;
const ok = (cond, msg) => {
  assert.ok(cond, msg);
  pass++;
  console.log('  ok -', msg);
};

/* ---------- 造一份两页源文档 ---------- */
async function makeSource() {
  const d = await PDFDocument.create();
  const f = await d.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < 2; i++) {
    const p = d.addPage([W, H]);
    p.drawText(`Source page ${i + 1}`, { x: 60, y: H - 80, size: 18, font: f, color: rgb(0, 0, 0) });
  }
  return d.save();
}

const model = [
  { type: 'pen', points: [{ x: 60, y: 700 }, { x: 120, y: 720 }, { x: 200, y: 690 }], color: '#e11d48', width: 2, opacity: 1 },
  { type: 'rect', x: 60, y: 500, w: 200, h: 80, color: '#1a73e8', width: 2, fill: false, opacity: 1 },
  { type: 'ellipse', x: 300, y: 500, w: 120, h: 60, color: '#16a34a', width: 2, fill: false, opacity: 1 },
  { type: 'whiteout', x: 60, y: 400, w: 180, h: 30, color: '#ffffff' },
  { type: 'retext', x: 60, y: 400, w: 180, h: 30, text: '改写字样 ABC', size: 14, color: '#111827', maskColor: '#ffffff' },
  { type: 'text', x: 60, y: 300, w: 260, h: 40, text: '自由文字层 123', size: 16, color: '#0f172a' },
  { type: 'image', x: 300, y: 250, w: 40, h: 40, src: PNG1, angle: 0 },
  { type: 'field', x: 60, y: 200, w: 200, h: 24, name: 'buyer_name', kind: 'text' },
  { type: 'field', x: 300, y: 200, w: 24, h: 24, name: 'agree', kind: 'check' }
];

console.log('\n[export] buildPdf');
setFontBuffer(fs.readFileSync('public/fonts/NotoSansSC-Regular.ttf'), 'Noto Sans SC（test）');

const src = await makeSource();
const sources = new Map([['d1', src]]);
const pages = [
  { docId: 'd1', index: 0, extraRot: 0, map: MAP0, viewW: W, viewH: H, model },
  { docId: 'd1', index: 1, extraRot: 90, map: MAP0, viewW: W, viewH: H, model: rotateModel(model, 90, W, H) }
];

const progress = [];
const out = await buildPdf({
  sources,
  pages,
  opts: {
    onProgress: (n, total) => progress.push([n, total]),
    watermark: { text: '内部资料', size: 40, opacity: 0.12, angle: 30 },
    pageNumber: { enabled: true, pos: 'bottom-center', format: '{n} / {total}', size: 10 },
    bates: { enabled: true, prefix: 'T-', start: 7, pad: 4, pos: 'bottom-left' },
    bookmarks: [{ title: '第一章 起点', page: 0 }, { title: '第二章 附件', page: 1 }],
    meta: { title: '回归测试' }
  }
});

ok(out.byteLength > 5000, `输出非空（${out.byteLength} B）`);
ok(JSON.stringify(progress) === JSON.stringify([[1, 2], [2, 2]]), `逐页进度回调 ${JSON.stringify(progress)}`);
ok(out.byteLength < 200_000, '中文字体已子集化（没有把 11MB 字体整包塞进 PDF）');

/* ---------- 结构校验（pdf-lib 读回） ---------- */
const back = await PDFDocument.load(out);
ok(back.getPageCount() === 2, '页数 = 2');
ok(Math.abs(back.getPage(0).getWidth() - W) < 0.6, '第 1 页宽 595.28');
ok(back.getPage(1).getRotation().angle === 90, '第 2 页旋转 90°');

const latin1 = Buffer.from(out).toString('latin1');
ok(latin1.includes('/Outlines'), '写了 /Outlines（书签大纲）');
ok((latin1.match(/\/Subtype\s*\/Image/g) || []).length >= 2, '墨迹/图片对象存在（每页 1 个）');

const form = back.getForm();
const fields = form.getFields().map((f) => f.getName());
ok(fields.includes('buyer_name') && fields.includes('agree'), `表单域 ${JSON.stringify(fields)}`);

for (const f of form.getFields()) {
  ok(f.acroField.getWidgets().length === 2, f.getName() + ' 同名域在两页均有可填区域');
}

/* ---------- 内容校验（pdfjs 抽文字） ---------- */
const doc = await pdfjs.getDocument({
  data: new Uint8Array(out),
  useSystemFonts: true,
  disableFontFace: true
}).promise;
const textOf = async (i) => {
  const tc = await (await doc.getPage(i)).getTextContent();
  return tc.items.map((it) => it.str).join('');
};
const t1 = await textOf(1);
const t2 = await textOf(2);
const outline = await doc.getOutline();
ok(outline && outline.length === 2 && outline[0].title === '第一章 起点', `书签中文标题读回：${JSON.stringify(outline?.map((o) => o.title))}`);

ok(t1.includes('Source page 1'), '原有正文保留');
ok(t1.includes('改写字样 ABC'), '改写文字（retext）可提取');
ok(t1.includes('自由文字层 123'), '文字标注可提取');
ok(t1.includes('内部资料'), '水印写了');
ok(t1.includes('1 / 2') && t2.includes('2 / 2'), '页码写了（1/2、2/2）');
ok(t1.includes('T-0007') && t2.includes('T-0008'), `Bates 编号 ${t1.includes('T-0007') && t2.includes('T-0008') ? 'T-0007/T-0008' : '缺失'}`);

/* ---------- 页码起始值/自定义格式 + 下拉框默认值 ---------- */
const out3 = await buildPdf({
  sources,
  pages: [{
    docId: 'd1', index: 0, extraRot: 0, map: MAP0, viewW: W, viewH: H,
    model: [{ type: 'field', kind: 'select', name: 'city', x: 60, y: 300, w: 180, h: 24, options: ['北京', '上海'], value: '上海' }]
  }],
  opts: { pageNumber: { enabled: true, pos: 'bottom-center', format: '{n}·{total}', start: 5, size: 10 } }
});
const doc3 = await pdfjs.getDocument({ data: new Uint8Array(out3), useSystemFonts: true, disableFontFace: true }).promise;
const t3 = (await (await doc3.getPage(1)).getTextContent()).items.map((it) => it.str).join('');
ok(t3.includes('5·5'), `页码起始 5 + 格式 {n}·{total} → ${(/[0-9]+·[0-9]+/.exec(t3) || ['缺失'])[0]}`);
const out4 = await buildPdf({
  sources,
  pages: [{ docId: 'd1', index: 0, extraRot: 0, map: MAP0, viewW: W, viewH: H, model: [] }],
  opts: { pageNumber: { enabled: true, pos: 'bottom-center', format: '{n}/{total}', start: 3, size: 10, style: 'cn' } }
});
const doc4 = await pdfjs.getDocument({ data: new Uint8Array(out4), useSystemFonts: true, disableFontFace: true }).promise;
const t4 = (await (await doc4.getPage(1)).getTextContent()).items.map((it) => it.str).join('');
ok(t4.includes('三/三'), `页码编号样式 cn（起始 3）→ ${(/[一二三四五六七八九十]+[\/·][一二三四五六七八九十]+/.exec(t4) || ['缺失'])[0]}`);
/* ---------- 页码 {label} 占位符：用页标签代替页码 ---------- */
const outLb = await buildPdf({
  sources,
  pages: [
    { docId: 'd1', index: 0, extraRot: 0, map: MAP0, viewW: W, viewH: H, model: [], label: 'P-1' },
    { docId: 'd1', index: 1, extraRot: 0, map: MAP0, viewW: W, viewH: H, model: [], label: '' }
  ],
  opts: { pageNumber: { enabled: true, pos: 'bottom-center', format: '第{label}页', size: 10 } }
});
const docLb = await pdfjs.getDocument({ data: new Uint8Array(outLb), useSystemFonts: true, disableFontFace: true }).promise;
const lbTxt = [];
for (let i = 1; i <= docLb.numPages; i++) {
  lbTxt.push((await (await docLb.getPage(i)).getTextContent()).items.map((it) => it.str).join(''));
}
ok(lbTxt[0].includes('第P-1页'), `{label} 用页标签 → ${(/第[^第]{1,8}页/.exec(lbTxt[0]) || ['缺失'])[0]}`);
ok(lbTxt[1].includes('第2页'), `没有标签时 {label} 退回页码 → ${(/第[^第]{1,8}页/.exec(lbTxt[1]) || ['缺失'])[0]}`);
const outNo = await buildPdf({
  sources,
  pages: [{ docId: 'd1', index: 0, extraRot: 0, map: MAP0, viewW: W, viewH: H, model: [], label: 'P-1' }],
  opts: { pageNumber: { enabled: true, pos: 'bottom-center', format: '{n}/{total}', size: 10 } }
});
const docNo = await pdfjs.getDocument({ data: new Uint8Array(outNo), useSystemFonts: true, disableFontFace: true }).promise;
const noTxt = (await (await docNo.getPage(1)).getTextContent()).items.map((it) => it.str).join('');
ok(noTxt.includes('1/1') && !noTxt.includes('P-1'), `不写 {label} 时页码不受标签影响 → ${(/[0-9]+\/[0-9]+/.exec(noTxt) || ['缺失'])[0]}`);

const f3 = (await PDFDocument.load(out3)).getForm().getFields();
const sel = f3.find((f) => f.getName() === 'city');
ok(sel && String(sel.getSelected?.() || '').includes('上海'), `下拉框默认值 ${JSON.stringify(sel?.getSelected?.())}`);

/* ---------- 页码范围：水印/页码只作用在指定页 ---------- */
const outR = await buildPdf({
  sources,
  pages: [
    { docId: 'd1', index: 0, extraRot: 0, map: MAP0, viewW: W, viewH: H, model: [] },
    { docId: 'd1', index: 1, extraRot: 0, map: MAP0, viewW: W, viewH: H, model: [] }
  ],
  opts: {
    watermark: { text: '只第二页', size: 40, color: '#9ca3af', opacity: 0.1, angle: 45 },
    pageNumber: { enabled: true, pos: 'bottom-center', format: '{n}/{total}', size: 10 },
    range: [1]
  }
});
const docR = await pdfjs.getDocument({ data: new Uint8Array(outR), useSystemFonts: true, disableFontFace: true }).promise;
const r1 = (await (await docR.getPage(1)).getTextContent()).items.map((it) => it.str).join('');
const r2 = (await (await docR.getPage(2)).getTextContent()).items.map((it) => it.str).join('');
ok(!r1.includes('只第二页') && r2.includes('只第二页'), '页码范围：水印只在第 2 页');
ok(!/1\/1/.test(r1) && r2.includes('1/1'), `页码范围：页码只第 2 页且从 1 起（${(/[0-9]+\/[0-9]+/.exec(r2) || ['缺失'])[0]}）`);

/* ---------- 空模型页面不应崩 ---------- */
const out2 = await buildPdf({ sources, pages: [{ docId: 'd1', index: 0, extraRot: 0, map: MAP0, viewW: W, viewH: H, model: [] }] });
ok((await PDFDocument.load(out2)).getPageCount() === 1, '空模型单页导出正常');

/* ---------- 链接注释：外链 URI / 文档内跳页 ---------- */
const outL = await buildPdf({
  sources,
  pages: [
    { docId: 'd1', index: 0, extraRot: 0, map: MAP0, viewW: W, viewH: H, model: [
      { type: 'link', x: 60, y: 100, w: 160, h: 24, url: 'https://example.com/x' },
      { type: 'link', x: 60, y: 160, w: 160, h: 24, page: 2 }
    ] },
    { docId: 'd1', index: 1, extraRot: 0, map: MAP0, viewW: W, viewH: H, model: [] }
  ],
  opts: {}
});
const docL = await pdfjs.getDocument({ data: new Uint8Array(outL), useSystemFonts: true, disableFontFace: true }).promise;
const annL = await (await docL.getPage(1)).getAnnotations();
ok(annL.length === 2, `链接注释数 ${annL.length}`);
const uriL = annL.find((a) => a.url);
ok(!!uriL && uriL.url === 'https://example.com/x', `外链 URI ${uriL ? uriL.url : '缺失'}`);
const destL = annL.find((a) => !a.url);
let destIdx = null;
if (destL) {
  let d = destL.dest;
  if (typeof d === 'string') d = await docL.getDestination(d);
  if (Array.isArray(d)) destIdx = await docL.getPageIndex(d[0]);
}
ok(destIdx === 1, `内跳目标页 ${destIdx === null ? '缺失' : destIdx + 1}`);
const annL2 = await (await docL.getPage(2)).getAnnotations();
ok(annL2.length === 0, `第 2 页无链接注释（${annL2.length}）`);

/* ---------- 装订边：页面扩边 + 内容平移，文字层保留 ---------- */
const gutSrc = await buildPdf({
  sources,
  pages: [
    { docId: 'd1', index: 0, extraRot: 0, map: MAP0, viewW: W, viewH: H, model: [] },
    { docId: 'd1', index: 1, extraRot: 0, map: MAP0, viewW: W, viewH: H, model: [] }
  ],
  opts: {}
});
const gut = await addGutter(gutSrc, { side: 'left', mm: 10 });
const docG = await pdfjs.getDocument({ data: new Uint8Array(gut.bytes), useSystemFonts: true, disableFontFace: true }).promise;
const vG = (await docG.getPage(1)).getViewport({ scale: 1 });
ok(gut.pages === 2, `装订边处理页数 ${gut.pages}`);
ok(Math.abs(vG.width - (W + 10 * 2.8346456693)) < 0.5, `左侧装订边后宽 ${vG.width.toFixed(2)}`);
ok(Math.abs(vG.height - H) < 0.5, `左侧装订边后高不变 ${vG.height.toFixed(2)}`);
const txG = await (await docG.getPage(1)).getTextContent();
ok(txG.items.length > 0, `装订边后文字层还在（${txG.items.length} 项）`);
const alt = await addGutter(gutSrc, { side: 'alternate', mm: 10 });
const docA = await pdfjs.getDocument({ data: new Uint8Array(alt.bytes), useSystemFonts: true, disableFontFace: true }).promise;
const wA = [];
for (let i = 1; i <= 2; i++) wA.push((await docA.getPage(i)).getViewport({ scale: 1 }).width);
ok(wA.every((w) => Math.abs(w - (W + 10 * 2.8346456693)) < 0.5), `左右交替每页都扩边 ${wA.map((w) => w.toFixed(1)).join('/')}`);
const one = await addGutter(gutSrc, { side: 'left', mm: 10, only: [1] });
const docO = await pdfjs.getDocument({ data: new Uint8Array(one.bytes), useSystemFonts: true, disableFontFace: true }).promise;
const w1 = (await docO.getPage(1)).getViewport({ scale: 1 }).width;
const w2 = (await docO.getPage(2)).getViewport({ scale: 1 }).width;
ok(Math.abs(w1 - W) < 0.5 && Math.abs(w2 - (W + 10 * 2.8346456693)) < 0.5, `只处理第 2 页 ${w1.toFixed(1)}/${w2.toFixed(1)}`);
ok(one.pages === 1, `只处理 1 页时计数 ${one.pages}`);
const noop = await addGutter(gutSrc, { side: 'left', mm: 0 });
ok(noop.pages === 0 && noop.bytes === gutSrc, '装订边 0mm 不改文件');

/* ---------- 双面交错：前半正面、后半反面 ---------- */
const dupSrc = await buildPdf({
  sources,
  pages: [
    { docId: 'd1', index: 0, extraRot: 0, map: MAP0, viewW: W, viewH: H, model: [] },
    { docId: 'd1', index: 1, extraRot: 0, map: MAP0, viewW: W, viewH: H, model: [] },
    { docId: 'd1', index: 0, extraRot: 0, map: MAP0, viewW: W, viewH: H, model: [] },
    { docId: 'd1', index: 1, extraRot: 0, map: MAP0, viewW: W, viewH: H, model: [] }
  ],
  opts: {}
});
/* 源页序是 A,B,A,B：前半当正面、后半当反面，用整页文字判断交错顺序 */
const dupText = async (bytes) => {
  const d = await pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: true, disableFontFace: true }).promise;
  const out = [];
  for (let i = 1; i <= d.numPages; i++) {
    const tc = await (await d.getPage(i)).getTextContent();
    out.push(tc.items.map((it) => it.str).join('').slice(0, 40));
  }
  return out;
};
const srcText = await dupText(dupSrc);
ok(srcText[0] !== srcText[1], '源样本两页文字不同');
const A = srcText[0];
const B = srcText[1];
const dupRev = await duplexInterleave(dupSrc, { reverseBack: true });
const tRev = await dupText(dupRev.bytes);
ok(tRev.length === 4 && tRev[0] === A && tRev[1] === B && tRev[2] === B && tRev[3] === A, `背面倒序交错 A/B/B/A`);
const dupFwd = await duplexInterleave(dupSrc, { reverseBack: false });
const tFwd = await dupText(dupFwd.bytes);
ok(tFwd.length === 4 && tFwd[0] === A && tFwd[1] === A && tFwd[2] === B && tFwd[3] === B, `背面正序交错 A/A/B/B`);
const oddSrc = await buildPdf({
  sources,
  pages: [
    { docId: 'd1', index: 0, extraRot: 0, map: MAP0, viewW: W, viewH: H, model: [] },
    { docId: 'd1', index: 1, extraRot: 0, map: MAP0, viewW: W, viewH: H, model: [] },
    { docId: 'd1', index: 0, extraRot: 0, map: MAP0, viewW: W, viewH: H, model: [] }
  ],
  opts: {}
});
const dupOdd = await duplexInterleave(oddSrc, {});
ok(dupOdd.bytes === null && dupOdd.pages === 3, `奇数页不给交错（${dupOdd.pages} 页）`);

/* ---------- 批注汇总页：每行可点跳转 ---------- */
const sum = await appendSummaryPage(gutSrc, [
  { page: 1, type: '画笔', text: '第一页标记', xy: '10,20' },
  { page: 2, type: '文字', text: '第二页备注', xy: '30,40' }
]);
const docS = await pdfjs.getDocument({ data: new Uint8Array(sum), useSystemFonts: true, disableFontFace: true }).promise;
const annS = await (await docS.getPage(docS.numPages)).getAnnotations();
ok(annS.filter((a) => a.subtype === 'Link').length === 2, `汇总页跳转链接 ${annS.filter((a) => a.subtype === 'Link').length} 个`);

/* 第 201 批：附图页「回报告」链接 */
{
  const { appendThumbIndex } = await import('../src/tools.js');
  const JPEG1 = Buffer.from(
    '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0a'
    + 'HBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPDQ0NDP/wAALCAABAAEBAREA/8QAFAABAQAAAAAA'
    + 'AAAAAAAAAAAAAAv/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/a'
    + 'AAwDAQACEQMRAD8AmAA=', 'base64');
  const base = await PDFDocument.create();
  base.addPage([W, H]);
  base.addPage([W, H]);
  const baseBytes = await base.save({ useObjectStreams: false });
  const out = await appendThumbIndex(baseBytes, [{ jpeg: JPEG1, page: 2 }], {
    cols: 3, labels: true, title: '附图', linkTo: 1, linkText: '回报告首页'
  });
  const d2 = await pdfjs.getDocument({ data: new Uint8Array(out.bytes), useSystemFonts: true, disableFontFace: true }).promise;
  ok(d2.numPages === 3, '附图页追加后 ' + d2.numPages + ' 页');
  const ann = await (await d2.getPage(d2.numPages)).getAnnotations();
  const links = ann.filter((a) => a.subtype === 'Link');
  ok(links.length === 1, '附图页回报告链接 ' + links.length + ' 个');
  const out2 = await appendThumbIndex(baseBytes, [{ jpeg: JPEG1, page: 2 }], { cols: 3, labels: true, title: '附图' });
  const d3 = await pdfjs.getDocument({ data: new Uint8Array(out2.bytes), useSystemFonts: true, disableFontFace: true }).promise;
  const ann3 = await (await d3.getPage(d3.numPages)).getAnnotations();
  ok(ann3.filter((a) => a.subtype === 'Link').length === 0, '不传 linkTo 时不加链接');
}

/* 第 202 批：addPageLink 首页跳附图 */
{
  const { addPageLink } = await import('../src/tools.js');
  const base = await PDFDocument.create();
  base.addPage([W, H]);
  base.addPage([W, H]);
  base.addPage([W, H]);
  const baseBytes = await base.save({ useObjectStreams: false });
  const out = await addPageLink(baseBytes, { from: 0, to: 2, text: '跳到附图 →' });
  const d4 = await pdfjs.getDocument({ data: new Uint8Array(out), useSystemFonts: true, disableFontFace: true }).promise;
  ok(d4.numPages === 3, 'addPageLink 不增页 ' + d4.numPages + ' 页');
  const ann4 = await (await d4.getPage(1)).getAnnotations();
  const l4 = ann4.filter((a) => a.subtype === 'Link');
  ok(l4.length === 1, '首页跳转链接 ' + l4.length + ' 个');
  const tc4 = await (await d4.getPage(1)).getTextContent();
  ok(tc4.items.map((i) => i.str).join('').includes('跳到附图'), '链接文字已写入');
  const outBad = await addPageLink(baseBytes, { from: 0, to: 9, text: 'x' });
  const dBad = await pdfjs.getDocument({ data: new Uint8Array(outBad), useSystemFonts: true, disableFontFace: true }).promise;
  ok(dBad.numPages === 3, '越界目标页被夹到末页不报错');
}

/* 第 203 批：附图页「回报告」指向真正的报告首页 */
{
  const { appendThumbIndex } = await import('../src/tools.js');
  const { PDFName: NM, PDFArray: PA } = await import('@cantoo/pdf-lib');
  const JPEG1 = Buffer.from(
    '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0a'
    + 'HBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPDQ0NDP/wAALCAABAAEBAREA/8QAFAABAQAAAAAA'
    + 'AAAAAAAAAAAAAAv/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/a'
    + 'AAwDAQACEQMRAD8AmAA=', 'base64');
  const base = await PDFDocument.create();
  base.addPage([W, H]);
  base.addPage([W, H]);
  const baseBytes = await base.save({ useObjectStreams: false });
  const out = await appendThumbIndex(baseBytes, [{ jpeg: JPEG1, page: 2 }], {
    cols: 3, labels: true, title: '附图', linkTo: 0, linkText: '回报告首页'
  });
  const dl = await PDFDocument.load(out.bytes);
  const refs = dl.getPages().map((pg) => pg.ref.objectNumber);
  const lastPg = dl.getPages()[dl.getPageCount() - 1];
  const annL = lastPg.node.lookupMaybe(NM.of('Annots'), PA);
  const destL = annL.get(0).lookup(NM.of('Dest'));
  ok(destL.get(0).objectNumber === refs[0], '回报告链接指向第 1 页（' + destL.get(0).objectNumber + ' vs ' + refs[0] + '）');
}

/* 第 215 批：页码双面交错位置 + 只奇数页/偶数页 */
{
  const d3 = await PDFDocument.create();
  const f3b = await d3.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < 3; i++) {
    const pg = d3.addPage([W, H]);
    pg.drawText(`Body ${i + 1}`, { x: 60, y: H - 80, size: 18, font: f3b, color: rgb(0, 0, 0) });
  }
  const src3 = new Map([['d1', await d3.save()]]);
  const pages3 = [0, 1, 2].map((i) => ({ docId: 'd1', index: i, extraRot: 0, map: MAP0, viewW: W, viewH: H, model: [] }));
  const readX = async (bytes) => {
    const dj = await pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: true, disableFontFace: true }).promise;
    const out = [];
    for (let i = 1; i <= dj.numPages; i++) {
      const its = (await (await dj.getPage(i)).getTextContent()).items;
      const num = its.find((it) => /^[0-9]+$/.test(String(it.str).trim()));
      out.push({ txt: its.map((it) => it.str).join(''), x: num ? num.transform[4] : null });
    }
    return out;
  };
  const outMirror = await buildPdf({
    sources: src3, pages: pages3,
    opts: { pageNumber: { enabled: true, pos: 'mirror', format: '{n}', size: 10 } }
  });
  const mx = await readX(outMirror);
  ok(mx[0].x != null && mx[1].x != null && mx[0].x > mx[1].x && mx[2].x > mx[1].x,
    `双面交错：奇数页靠右、偶数页靠左（x ${mx.map((m) => Math.round(m.x || 0)).join(' / ')}）`);
  const outOdd = await buildPdf({
    sources: src3, pages: pages3,
    opts: { pageNumber: { enabled: true, pos: 'bottom-center', format: '{n}/{total}', size: 10, parity: 'odd' } }
  });
  const od = await readX(outOdd);
  ok(od[0].txt.includes('1/3') && !/[0-9]/.test(od[1].txt.replace('Body 2', '')) && od[2].txt.includes('3/3'),
    `只奇数页：第 1、3 页有页码（${od.map((m) => (/[0-9]+\/[0-9]+/.exec(m.txt) || ['-'])[0]).join(' / ')}）`);
  const outEven = await buildPdf({
    sources: src3, pages: pages3,
    opts: { pageNumber: { enabled: true, pos: 'bottom-center', format: '{n}/{total}', size: 10, parity: 'even' } }
  });
  const ev = await readX(outEven);
  ok(!/[0-9]+\/[0-9]+/.test(ev[0].txt) && ev[1].txt.includes('2/3') && !/[0-9]+\/[0-9]+/.test(ev[2].txt),
    `只偶数页：只有第 2 页有页码（${ev.map((m) => (/[0-9]+\/[0-9]+/.exec(m.txt) || ['-'])[0]).join(' / ')}）`);
  const outFrom = await buildPdf({
    sources: src3, pages: pages3,
    opts: { pageNumber: { enabled: true, pos: 'bottom-left', format: '{n}/{total}', size: 10, from: 1, start: 1 } }
  });
  const fr = await readX(outFrom);
  ok(!/[0-9]+\/[0-9]+/.test(fr[0].txt) && fr[1].txt.includes('1/2') && fr[2].txt.includes('2/2'),
    `从第 2 页起：第 1 页无页码，后两页 1/2、2/2（${fr.map((m) => (/[0-9]+\/[0-9]+/.exec(m.txt) || ['-'])[0]).join(' / ')}）`);
  const pnBase = { enabled: true, pos: 'bottom-center', format: '{n}/{total}', size: 10 };
  const countRect = async (bytes) => {
    const dj = await pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: true, disableFontFace: true }).promise;
    const ops = await (await dj.getPage(1)).getOperatorList();
    let n = 0;
    for (const fn of ops.fnArray) if (fn === pdfjs.OPS.constructPath) n += 1;
    return n;
  };
  const nHalo = await countRect(await buildPdf({ sources: src3, pages: pages3, opts: { pageNumber: { ...pnBase, halo: true } } }));
  const nPlain = await countRect(await buildPdf({ sources: src3, pages: pages3, opts: { pageNumber: { ...pnBase } } }));
  ok(nHalo === nPlain + 1,
    `白底衬：开了才多画一个路径（halo ${nHalo} / plain ${nPlain}）`);

  /* 第 217 批：上下交错位置 / 白底衬颜色 */
  const readPos = async (bytes) => {
    const dj = await pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: true, disableFontFace: true }).promise;
    const out = [];
    for (let i = 1; i <= dj.numPages; i++) {
      const its = (await (await dj.getPage(i)).getTextContent()).items;
      const num = its.find((it) => /^[0-9]+$/.test(String(it.str).trim()));
      out.push({ y: num ? num.transform[5] : null });
    }
    return out;
  };
  const bk = await readPos(await buildPdf({
    sources: src3, pages: pages3,
    opts: { pageNumber: { enabled: true, pos: 'book', format: '{n}', size: 10 } }
  }));
  ok(bk[0].y != null && bk[1].y != null && bk[2].y != null && bk[0].y < bk[1].y && bk[2].y < bk[1].y,
    `上下交错：奇页在下、偶页在上（y ${bk.map((m) => Math.round(m.y || 0)).join(' / ')}）`);
  const fillColors = async (bytes, page = 1) => {
    const dj = await pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: true, disableFontFace: true }).promise;
    const ops = await (await dj.getPage(page)).getOperatorList();
    const out = [];
    for (let i = 0; i < ops.fnArray.length; i++) {
      if (ops.fnArray[i] === pdfjs.OPS.setFillRGBColor) out.push(ops.argsArray[i]);
    }
    return out;
  };
  const redFill = await fillColors(await buildPdf({ sources: src3, pages: pages3, opts: { pageNumber: { ...pnBase, halo: true, haloColor: '#ff0000' } } }));
  const plainFill = await fillColors(await buildPdf({ sources: src3, pages: pages3, opts: { pageNumber: { ...pnBase, halo: true } } }));
  /* pdf.js 给的是 "#rrggbb" 字符串，白底默认是 #ffffff */
  const isRed = redFill.some((c) => String(c).toLowerCase() === '#ff0000');
  const isWhite = plainFill.some((c) => String(c).toLowerCase() === '#ffffff');
  ok(isRed && isWhite, `白底衬颜色：默认 #ffffff、改成 #ff0000 后出现红色填充（${redFill.length} 个填充色算子）`);

  /* 第 218 批：起页前不印但仍计数 / 白底圆角与描边 */
  const outSkip = await buildPdf({
    sources: src3, pages: pages3,
    opts: { pageNumber: { enabled: true, pos: 'bottom-left', format: '{n}/{total}', size: 10, from: 1, skip: true } }
  });
  const readTok = async (bytes) => {
    const dj = await pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: true, disableFontFace: true }).promise;
    const out = [];
    for (let i = 1; i <= dj.numPages; i++) {
      const its = (await (await dj.getPage(i)).getTextContent()).items;
      /* 单独取「形如 1/3 的整个文字块」，避免和前面正文里的数字粘连 */
      const hit = its.find((it) => /^[0-9]+\/[0-9]+$/.test(String(it.str).trim()));
      out.push(hit ? String(hit.str).trim() : '-');
    }
    return out;
  };
  const skTxt = await readTok(outSkip);
  ok(skTxt[0] === '-' && skTxt[1] === '2/3' && skTxt[2] === '3/3',
    `前几页不印但仍计数：第 1 页无页码，正文从 2/3 起（${skTxt.join(' / ')}）`);
  /* pdf.js 会把「填充+描边」合并成一次绘制、数不到 stroke 算子，
     改成直接解压内容流看 pdf-lib 写下的算子：B=填充并描边，c=贝塞尔曲线（圆角） */
  const streamOps = async (bytes) => {
    const buf = Buffer.from(bytes);
    const t = buf.toString('latin1');
    let pos = 0;
    const out = [];
    while (true) {
      const at = t.indexOf('stream', pos);
      if (at < 0) break;
      let b = at + 6;
      if (t[b] === '\r') b += 1;
      if (t[b] === '\n') b += 1;
      const end = t.indexOf('endstream', b);
      if (end < 0) break;
      const chunk = buf.subarray(b, end);
      let o;
      try { o = zlib.inflateSync(chunk).toString('latin1'); } catch { o = chunk.toString('latin1'); }
      out.push(o);
      pos = end + 9;
    }
    return out.join('\n');
  };
  const bdOnOps = await streamOps(await buildPdf({ sources: src3, pages: pages3, opts: { pageNumber: { ...pnBase, halo: true, haloBorder: true, haloR: 6 } } }));
  const bdOffOps = await streamOps(await buildPdf({ sources: src3, pages: pages3, opts: { pageNumber: { ...pnBase, halo: true, haloR: 6 } } }));
  const sharpOps = await streamOps(await buildPdf({ sources: src3, pages: pages3, opts: { pageNumber: { ...pnBase, halo: true } } }));
  ok(/\b0\.6 w\b/.test(bdOnOps) && !/\b0\.6 w\b/.test(bdOffOps), '白底描边：勾了才写 0.6 线宽描边');
  ok(/0\.6 w[\s\S]{0,500}?\nB\b/.test(bdOnOps) && !/0\.6 w[\s\S]{0,500}?\nB\b/.test(bdOffOps),
    '白底描边：0.6 线宽那段路径用「填充并描边」收尾');
  ok((bdOnOps.match(/\bc\b/g) || []).length > (sharpOps.match(/\bc\b/g) || []).length,
    '白底圆角：设了半径才画贝塞尔圆角');

  /* 第 219 批：首页/末页不印（编号仍连续）、白底描边颜色可调 */
  const outNoFirst = await buildPdf({
    sources: src3, pages: pages3,
    opts: { pageNumber: { enabled: true, pos: 'bottom-left', format: '{n}/{total}', size: 10, noFirst: true } }
  });
  const nfTxt = await readTok(outNoFirst);
  ok(nfTxt[0] === '-' && nfTxt[1] === '2/3' && nfTxt[2] === '3/3',
    `首页不印：第 1 页无页码，后两页编号照常（${nfTxt.join(' / ')}）`);

  const outNoLast = await buildPdf({
    sources: src3, pages: pages3,
    opts: { pageNumber: { enabled: true, pos: 'bottom-left', format: '{n}/{total}', size: 10, noLast: true } }
  });
  const nlTxt = await readTok(outNoLast);
  ok(nlTxt[0] === '1/3' && nlTxt[1] === '2/3' && nlTxt[2] === '-',
    `末页不印：前两页正常、最后一页无页码（${nlTxt.join(' / ')}）`);

  const bdRed = await streamOps(await buildPdf({ sources: src3, pages: pages3, opts: { pageNumber: { ...pnBase, halo: true, haloBorder: true, haloR: 6, haloBdColor: '#ff0000' } } }));
  const bdGrey = await streamOps(await buildPdf({ sources: src3, pages: pages3, opts: { pageNumber: { ...pnBase, halo: true, haloBorder: true, haloR: 6 } } }));
  ok(/1 0 0 RG/i.test(bdRed) || /#ff0000/i.test(bdRed), '描边颜色：传 #ff0000 后写进内容流');
  ok(!/1 0 0 RG/i.test(bdGrey), '描边颜色：不传时仍用默认灰');

  /* 第 220 批：按页不印（pn.noPages）、描边粗细可调（haloBdW） */
  const outNoPages = await buildPdf({
    sources: src3, pages: pages3,
    opts: { pageNumber: { enabled: true, pos: 'bottom-left', format: '{n}/{total}', size: 10, noPages: [1] } }
  });
  const npTxt = await readTok(outNoPages);
  ok(npTxt[0] === '1/3' && npTxt[1] === '-' && npTxt[2] === '3/3',
    `按页不印：只跳过第 2 页，其余页编号连续（${npTxt.join(' / ')}）`);

  const outNoPagesEmpty = await buildPdf({
    sources: src3, pages: pages3,
    opts: { pageNumber: { enabled: true, pos: 'bottom-left', format: '{n}/{total}', size: 10, noPages: [] } }
  });
  const npeTxt = await readTok(outNoPagesEmpty);
  ok(npeTxt.join('|') === '1/3|2/3|3/3', '按页不印：传空数组时三页都印');

  const outNoPagesAll = await buildPdf({
    sources: src3, pages: pages3,
    opts: { pageNumber: { enabled: true, pos: 'bottom-left', format: '{n}/{total}', size: 10, noPages: [0, 1, 2] } }
  });
  const npaTxt = await readTok(outNoPagesAll);
  ok(npaTxt.every((t) => t === '-'), '按页不印：全选时一页都不印');

  const wThin = await streamOps(await buildPdf({ sources: src3, pages: pages3, opts: { pageNumber: { ...pnBase, halo: true, haloBorder: true, haloR: 6, haloBdW: 0.3 } } }));
  const wThick = await streamOps(await buildPdf({ sources: src3, pages: pages3, opts: { pageNumber: { ...pnBase, halo: true, haloBorder: true, haloR: 6, haloBdW: 2 } } }));
  ok(/\b0\.3 w\b/.test(wThin) && !/\b2 w\b/.test(wThin), '描边粗细：传 0.3 时线宽写 0.3');
  ok(/\b2 w\b/.test(wThick) && !/\b0\.3 w\b/.test(wThick), '描边粗细：传 2 时线宽写 2');

  const wClamp = await streamOps(await buildPdf({ sources: src3, pages: pages3, opts: { pageNumber: { ...pnBase, halo: true, haloBorder: true, haloR: 6, haloBdW: 99 } } }));
  ok(/\b3 w\b/.test(wClamp), '描边粗细：超上限时夹到 3');

  /* 第 221 批：装订边联动（页码 / 贝茨靠装订侧时自动翻到外侧） */
  const readXy = async (bytes) => {
    const dj = await pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: true, disableFontFace: true }).promise;
    const out = [];
    for (let i = 1; i <= dj.numPages; i++) {
      const its = (await (await dj.getPage(i)).getTextContent()).items;
      const tok = its.find((it) => /^[0-9]+\/[0-9]+$/.test(String(it.str).trim()));
      out.push({ x: tok ? tok.transform[4] : null, w: tok && tok.width != null ? tok.width : 0 });
    }
    return out;
  };
  const pnOpts = (extra) => ({ pageNumber: { enabled: true, pos: 'bottom-left', format: '{n}/{total}', size: 10, ...extra } });
  const gLeft = await readXy(await buildPdf({ sources: src3, pages: pages3, opts: pnOpts({ avoidGutter: true, gutterGap: 42.5, gutterSide: 'left' }) }));
  const gLeftOff = await readXy(await buildPdf({ sources: src3, pages: pages3, opts: pnOpts({ avoidGutter: false, gutterGap: 42.5, gutterSide: 'left' }) }));
  ok(gLeftOff[0].x < 60 && gLeft[0].x > 300,
    `装订边联动：装订边在左、页码靠左时翻到右侧（关 ${Math.round(gLeftOff[0].x)} / 开 ${Math.round(gLeft[0].x)}）`);

  const gNoGap = await readXy(await buildPdf({ sources: src3, pages: pages3, opts: pnOpts({ avoidGutter: true, gutterGap: 0, gutterSide: 'left' }) }));
  ok(gNoGap[0].x < 60, '装订边联动：没有装订边时不移动（gap 0）');

  const gRight = await readXy(await buildPdf({ sources: src3, pages: pages3, opts: pnOpts({ pos: 'bottom-right', avoidGutter: true, gutterGap: 42.5, gutterSide: 'right' }) }));
  ok(gRight[0].x < 60, `装订边联动：装订边在右、页码靠右时翻到左侧（x ${Math.round(gRight[0].x)}）`);

  const batesPos = async (extra) => {
    const dj = await pdfjs.getDocument({ data: new Uint8Array(await buildPdf({
      sources: src3, pages: pages3,
      opts: { bates: { enabled: true, prefix: 'B-', start: 1, pad: 4, pos: 'bottom-right', ...extra } }
    })), useSystemFonts: true, disableFontFace: true }).promise;
    const its = (await (await dj.getPage(1)).getTextContent()).items;
    const tok = its.find((it) => /^B-[0-9]{4}$/.test(String(it.str).trim()));
    return tok ? tok.transform[4] : null;
  };
  const bOff = await batesPos({ avoidGutter: false, gutterGap: 42.5, gutterSide: 'right' });
  const bOn = await batesPos({ avoidGutter: true, gutterGap: 42.5, gutterSide: 'right' });
  ok(bOff > 300 && bOn < 60, `装订边联动：贝茨靠右时翻到左侧（关 ${Math.round(bOff)} / 开 ${Math.round(bOn)}）`);

  /* 贝茨独立页码范围：只给 3-10 页编号，且从范围第一页重新起号 */
  const batesTokens = async (extra) => {
    const dj = await pdfjs.getDocument({ data: new Uint8Array(await buildPdf({
      sources: src3, pages: pages3,
      opts: { bates: { enabled: true, prefix: 'B-', start: 1, pad: 4, pos: 'bottom-right' }, batesRange: [1, 2], ...extra() }
    })), useSystemFonts: true, disableFontFace: true }).promise;
    const out = [];
    for (let i = 1; i <= 3; i++) {
      const its = (await (await dj.getPage(i)).getTextContent()).items;
      const tok = its.find((it) => /^B-[0-9]{4}$/.test(String(it.str).trim()));
      out.push(tok ? String(tok.str).trim() : '-');
    }
    return out;
  };
  const brReset = await batesTokens(() => ({ bates: { enabled: true, prefix: 'B-', start: 1, pad: 4, pos: 'bottom-right', resetInRange: true } }));
  ok(brReset[0] === '-' && brReset[1] === 'B-0001' && brReset[2] === 'B-0002',
    `贝茨范围+重新起号：只有 2-3 页有编号，且从 0001 起（${brReset.join(' / ')}）`);

  const brKeep = await batesTokens(() => ({ bates: { enabled: true, prefix: 'B-', start: 1, pad: 4, pos: 'bottom-right', resetInRange: false } }));
  ok(brKeep[0] === '-' && brKeep[1] === 'B-0002' && brKeep[2] === 'B-0003',
    `贝茨范围不重新起号：按物理页序连续（${brKeep.join(' / ')}）`);

  const brAll = await batesTokens(() => ({ batesRange: null, bates: { enabled: true, prefix: 'B-', start: 1, pad: 4, pos: 'bottom-right', resetInRange: true } }));
  ok(brAll[0] === 'B-0001' && brAll[1] === 'B-0002' && brAll[2] === 'B-0003',
    `贝茨范围留空：三页都编号（${brAll.join(' / ')}）`);

  /* 贝茨位置：book 上下交错（奇下偶上）与 top-left */
  const batesPosXY = async (pos) => {
    const bytes = await buildPdf({
      sources: src3, pages: pages3,
      opts: { bates: { enabled: true, prefix: 'B-', start: 1, pad: 4, pos } }
    });
    const dj = await pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: true, disableFontFace: true }).promise;
    const out = [];
    for (let i = 1; i <= 3; i++) {
      const its = (await (await dj.getPage(i)).getTextContent()).items;
      const tok = its.find((it) => /^B-[0-9]{4}$/.test(String(it.str).trim()));
      out.push(tok ? { x: Math.round(tok.transform[4]), y: Math.round(tok.transform[5]) } : null);
    }
    return out;
  };
  const bBook = await batesPosXY('book');
  ok(bBook[0].y < 40 && bBook[1].y > 800 && bBook[2].y < 40
    && Math.abs(bBook[0].x - bBook[1].x) < 1.5 && Math.abs(bBook[2].x - bBook[0].x) < 1.5,
    `贝茨上下交错：奇页贴底、偶页贴顶，横向都在同一侧（${bBook.map((b) => `${b.x},${b.y}`).join(' / ')}）`);
  const bTL = await batesPosXY('top-left');
  ok(bTL[0].x < 100 && bTL[0].y > 800,
    `贝茨左上：x 靠左、y 靠上（${bTL[0].x},${bTL[0].y}）`);
  /* 第 224 批：页眉靠右 / 页眉靠左 */
  const readXY = async (bytes) => {
    const dj = await pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: true, disableFontFace: true }).promise;
    const its = (await (await dj.getPage(1)).getTextContent()).items;
    const tok = its.find((it) => /^[0-9]+\/[0-9]+$/.test(String(it.str).trim()));
    return tok ? { x: tok.transform[4], y: tok.transform[5] } : { x: null, y: null };
  };
  const withPos = (pos) => buildPdf({ sources: src3, pages: pages3, opts: { pageNumber: { enabled: true, pos, format: '{n}/{total}', size: 10 } } });
  const tr = await readXY(await withPos('top-right'));
  const tl = await readXY(await withPos('top-left'));
  const bc = await readXY(await withPos('bottom-center'));
  ok(tr.x > 500 && tr.y > 800, `页眉靠右：x 贴右、y 贴页顶（${Math.round(tr.x)},${Math.round(tr.y)}）`);
  ok(tl.x < 60 && tl.y > 800, `页眉靠左：x 贴左、y 贴页顶（${Math.round(tl.x)},${Math.round(tl.y)}）`);
  ok(Math.abs(tr.y - tl.y) < 1, `页眉左右两档同一条基线（${Math.round(tr.y)} / ${Math.round(tl.y)}）`);
  ok(tr.x - tl.x > 400, `页眉左右两档分居两侧（${Math.round(tr.x)} / ${Math.round(tl.x)}）`);
  ok(bc.y < 40, `页脚居中仍贴页脚（y=${Math.round(bc.y)}）`);

  /* 第 227 批：页码 / 贝茨 的字号与颜色可调 */
  const readHeight = async (bytes, re) => {
    const dj = await pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: true, disableFontFace: true }).promise;
    const its = (await (await dj.getPage(1)).getTextContent()).items;
    const tok = its.find((it) => re.test(String(it.str).trim()));
    return tok ? Math.abs(tok.height || 0) : null;
  };
  const pnRe = /^[0-9]+\/[0-9]+$/;
  const h10 = await readHeight(await buildPdf({ sources: src3, pages: pages3, opts: pnOpts({ size: 10 }) }), pnRe);
  const h18 = await readHeight(await buildPdf({ sources: src3, pages: pages3, opts: pnOpts({ size: 18 }) }), pnRe);
  ok(h10 != null && h18 != null && h18 > h10 * 1.5,
    `页码字号：18pt 明显高于 10pt（${h10 && h10.toFixed(1)} → ${h18 && h18.toFixed(1)}）`);
  const batesH = async (size) => {
    const bytes = await buildPdf({ sources: src3, pages: pages3, opts: { bates: { enabled: true, prefix: 'B-', start: 1, pad: 4, pos: 'bottom-right', size } } });
    return readHeight(bytes, /^B-[0-9]{4}$/);
  };
  const bh9 = await batesH(9);
  const bh20 = await batesH(20);
  ok(bh9 != null && bh20 != null && bh20 > bh9 * 1.6,
    `贝茨字号：20pt 明显高于 9pt（${bh9 && bh9.toFixed(1)} → ${bh20 && bh20.toFixed(1)}）`);
  const pnColorFill = await fillColors(await buildPdf({ sources: src3, pages: pages3, opts: pnOpts({ color: '#ff0000' }) }));
  const btColorFill = await fillColors(await buildPdf({ sources: src3, pages: pages3, opts: { bates: { enabled: true, prefix: 'B-', start: 1, pad: 4, pos: 'bottom-right', color: '#0000ff' } } }));
  ok(pnColorFill.some((c) => String(c).toLowerCase() === '#ff0000'),
    `页码颜色：自定义 #ff0000 出现在填充色里（${pnColorFill.slice(-3).join(',')}）`);
  ok(btColorFill.some((c) => String(c).toLowerCase() === '#0000ff'),
    `贝茨颜色：自定义 #0000ff 出现在填充色里（${btColorFill.slice(-3).join(',')}）`);

  /* ---------- 第二百二十八批：页眉页脚对齐 / 奇偶 / 范围，以及白条遮盖 ---------- */
  const hfBase = await makeSource();
  const hfHits = async (bytes) => {
    const d = await pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: false }).promise;
    const out = [];
    for (let i = 1; i <= d.numPages; i++) {
      const tc = await (await d.getPage(i)).getTextContent();
      const hits = tc.items.filter((it) => it.str && it.str.includes('HFX'));
      out.push(hits.map((it) => ({ x: Math.round(it.transform[4]), y: Math.round(it.transform[5]) })));
    }
    return out;
  };
  const hfRight = await hfHits(await headerFooter(hfBase, { header: 'HFX {n}', align: 'right' }));
  const hfLeft = await hfHits(await headerFooter(hfBase, { header: 'HFX {n}', align: 'left' }));
  ok(hfRight.every((h) => h.length === 1 && h[0].x > 450) && hfLeft.every((h) => h.length === 1 && h[0].x < 60),
    `页眉对齐：靠右都在 x>450（${hfRight.map((h) => h[0] && h[0].x).join(',')}），靠左都在 x<60（${hfLeft.map((h) => h[0] && h[0].x).join(',')}）`);
  ok(hfRight[0][0].y === hfRight[1][0].y,
    `页眉对齐：两页同一基线（y=${hfRight[0][0].y} / ${hfRight[1][0].y}）`);
  const hfOdd = await hfHits(await headerFooter(hfBase, { header: 'HFX {n}', parity: 'odd' }));
  const hfEven = await hfHits(await headerFooter(hfBase, { header: 'HFX {n}', parity: 'even' }));
  ok(hfOdd[0].length === 1 && hfOdd[1].length === 0 && hfEven[0].length === 0 && hfEven[1].length === 1,
    `页眉奇偶：只奇数页命中第 1 页（${hfOdd.map((h) => h.length).join(',')}），只偶数页命中第 2 页（${hfEven.map((h) => h.length).join(',')}）`);
  const hfRange = await hfHits(await headerFooter(hfBase, { header: 'HFX {n}', range: [1] }));
  ok(hfRange[0].length === 0 && hfRange[1].length === 1,
    `页眉范围：只给第 2 页加（${hfRange.map((h) => h.length).join(',')}）`);

  const onePage = await PDFDocument.create();
  onePage.addPage([W, H]);
  const oneBytes = await onePage.save();
  const opsOf = async (bytes) => {
    const d = await pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: false }).promise;
    const p = await d.getPage(1);
    const ops = await p.getOperatorList();
    const M = Object.fromEntries(Object.entries(pdfjs.OPS).map(([k, v]) => [v, k]));
    return { names: ops.fnArray.map((f) => M[f]), args: ops.argsArray };
  };
  const plainOps = await opsOf(oneBytes);
  const stripOps = await opsOf(await stripBands(oneBytes, { topMm: 18, bottomMm: 12 }));
  const rectPaths = (o) => o.names.filter((n) => n === 'constructPath').length;
  ok(rectPaths(stripOps) === rectPaths(plainOps) + 2,
    `白条遮盖：新增两个矩形（${rectPaths(plainOps)} → ${rectPaths(stripOps)}）`);
  const skip = await stripBands(oneBytes, { indices: [5], topMm: 18, bottomMm: 12 });
  ok(rectPaths(await opsOf(skip)) === rectPaths(plainOps),
    `白条遮盖：indices 不含这一页时不画（${rectPaths(await opsOf(skip))} 条路径不变）`);
  let threw = false;
  try { await stripBands(oneBytes, { topMm: 0, bottomMm: 0 }); } catch { threw = true; }
  ok(threw, '白条遮盖：顶部底部都是 0 时报错而不是静默成功');

  /* 第 229 批：页码/贝茨描边字（renderMode=2 是 PDF 的 fillAndOutline，先描边再填字） */
  const ob = await PDFDocument.create();
  const obf = await ob.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < 2; i++) {
    const pg = ob.addPage([W, H]);
    pg.drawText(`Body ${i + 1}`, { x: 60, y: H - 80, size: 18, font: obf, color: rgb(0, 0, 0) });
  }
  const obSrc = new Map([['d1', await ob.save()]]);
  const obPages = [0, 1].map((i) => ({ docId: 'd1', index: i, extraRot: 0, map: MAP0, viewW: W, viewH: H, model: [] }));
  const renderModeOf = async (bytes) => {
    const d = await pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: false }).promise;
    const pg = await d.getPage(1);
    const ops = await pg.getOperatorList();
    const M = Object.fromEntries(Object.entries(pdfjs.OPS).map(([k, v]) => [v, k]));
    const out = [];
    ops.fnArray.forEach((f, i) => { if (M[f] === 'setTextRenderingMode') out.push(ops.argsArray[i][0]); });
    return out;
  };
  const pnPlain = await buildPdf({ sources: obSrc, pages: obPages, opts: { pageNumber: { enabled: true, pos: 'bottom-left', format: '{n}/{total}', size: 10 } } });
  const pnOut = await buildPdf({ sources: obSrc, pages: obPages, opts: { pageNumber: { enabled: true, pos: 'bottom-left', format: '{n}/{total}', size: 10, outline: true, outlineW: 0.8, outlineColor: '#ffffff' } } });
  const modePlain = await renderModeOf(pnPlain);
  const modeOut = await renderModeOf(pnOut);
  ok(modePlain.length === 0, `描边字：页码不开时没有 renderMode 算子（${modePlain.join(',') || '无'}）`);
  ok(modeOut.includes(2), `描边字：页码开了是 fillAndOutline（renderMode ${modeOut.join(',')}）`);
  const hwPlain = await streamOps(pnPlain);
  const hwOut = await streamOps(pnOut);
  ok(!/\b0\.8 w\b/.test(hwPlain) && /\b0\.8 w\b/.test(hwOut),
    `描边字：线宽只在开了描边时写 0.8（开 ${/\b0\.8 w\b/.test(hwOut)} / 关 ${/\b0\.8 w\b/.test(hwPlain)}）`);
  const btPlain = await buildPdf({ sources: obSrc, pages: obPages, opts: { bates: { enabled: true, prefix: 'B-', start: 1, pad: 4, pos: 'bottom-right' } } });
  const btOut = await buildPdf({ sources: obSrc, pages: obPages, opts: { bates: { enabled: true, prefix: 'B-', start: 1, pad: 4, pos: 'bottom-right', outline: true, outlineW: 0.6, outlineColor: '#ffffff' } } });
  ok((await renderModeOf(btPlain)).length === 0 && (await renderModeOf(btOut)).includes(2),
    '描边字：贝茨也只在开了的时候描边');
  ok(/\b0\.6 w\b/.test(await streamOps(btOut)), '描边字：贝茨的线宽 0.6 写进了内容流');
}

/* ---------- 第二百三十一批：水印落点 / 元数据 / 表单必填 ---------- */
{
  const mk = async (opts) => buildPdf({ sources, pages: [{ docId: 'd1', index: 0, extraRot: 0, map: MAP0, viewW: W, viewH: H, model: [] }], opts });
  const textsOf = async (bytes) => {
    const d = await pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: true, disableFontFace: true }).promise;
    const pg = await d.getPage(1);
    const tc = await pg.getTextContent();
    return tc.items.map((it) => ({ s: it.str, x: it.transform[4], y: it.transform[5] }));
  };
  const wmBase = { text: '机密', size: 20, opacity: 0.3, angle: 0, color: '#9ca3af' };
  const tc1 = await textsOf(await mk({ watermark: { ...wmBase, pos: 'center' } }));
  const tc2 = await textsOf(await mk({ watermark: { ...wmBase, pos: 'corners' } }));
  const tc3 = await textsOf(await mk({ watermark: { ...wmBase, pos: 'diag' } }));
  ok(tc1.filter((t) => t.s === '机密').length === 1, `水印居中：1 处（${tc1.filter((t) => t.s === '机密').length}）`);
  ok(tc2.filter((t) => t.s === '机密').length === 4, `水印四角：4 处（${tc2.filter((t) => t.s === '机密').length}）`);
  const diag = tc3.filter((t) => t.s === '机密');
  ok(diag.length === 2 && Math.abs(diag[0].y - diag[1].y) > 200 && Math.abs(diag[0].x - diag[1].x) > 150,
    `水印对角：2 处且分居两角（x ${diag.map((d) => Math.round(d.x)).join('/')} y ${diag.map((d) => Math.round(d.y)).join('/')}）`);

  const withMeta = await mk({ meta: { title: '标题甲', author: '张三', subject: '合同附件', keywords: 'a,b c' } });
  const md = await PDFDocument.load(withMeta);
  ok(md.getAuthor() === '张三' && md.getSubject() === '合同附件',
    `导出保留作者/主题（${md.getAuthor()} / ${md.getSubject()}）`);
  ok((md.getKeywords() || '').includes('a') && (md.getKeywords() || '').includes('c'),
    `导出保留关键词（${md.getKeywords()}）`);

  const noMeta = await PDFDocument.load(await mk({ meta: { title: '只有标题' } }));
  ok(noMeta.getAuthor() === undefined && noMeta.getSubject() === undefined,
    '没给作者/主题时不写空字符串');

  /* readForm：必填 / 只读能读出来 */
  const fd = await PDFDocument.create();
  fd.addPage([300, 300]);
  const fm = fd.getForm();
  const fA = fm.createTextField('need_me');
  fA.enableRequired();
  fm.createTextField('locked').enableReadOnly();
  const fb = await fd.save();
  const formed = await readForm(fb);
  const reqOne = formed.find((f) => f.name === 'need_me');
  const roOne = formed.find((f) => f.name === 'locked');
  ok(reqOne && reqOne.required === true && roOne && roOne.readOnly === true,
    `readForm 读出必填/只读（${reqOne?.required} / ${roOne?.readOnly}）`);
  ok(formed.every((f) => f.required === false || typeof f.required === 'boolean'),
    '每个字段都带 required 布尔量');
}

/* ---------- 第二百三十三批：导出保留原始创建/修改时间 ---------- */
{
  const src = new Map();
  {
    const d = await PDFDocument.create();
    d.addPage([400, 400]);
    src.set('d1', await d.save());
  }
  const mkAt = async (meta) => buildPdf({
    sources: src,
    pages: [{ docId: 'd1', index: 0, extraRot: 0, model: [], map: { a: 1, b: 0, c: 0, d: -1, e: 0, f: 400 }, viewW: 400, viewH: 400 }],
    opts: { meta }
  });
  const dg = await mkAt({ title: 'T', created: '2021-04-05T06:07:08Z', modified: '2022-09-10T11:12:13Z' });
  const rd = await PDFDocument.load(dg, { updateMetadata: false });
  ok(rd.getCreationDate().toISOString() === '2021-04-05T06:07:08.000Z',
    `导出写回创建时间（${rd.getCreationDate().toISOString()}）`);
  ok(rd.getModificationDate().toISOString() === '2022-09-10T11:12:13.000Z',
    `导出写回修改时间（${rd.getModificationDate().toISOString()}）`);

  const noDate = await mkAt({ title: 'T' });
  const rn = await PDFDocument.load(noDate, { updateMetadata: false });
  const fresh = Date.now() - rn.getModificationDate().getTime();
  ok(fresh >= 0 && fresh < 120000, '没给时间戳时用导出那一刻');

  const badDate = await mkAt({ title: 'T', created: 'not-a-date' });
  const rb = await PDFDocument.load(badDate, { updateMetadata: false });
  ok(!!rb.getCreationDate(), '日期解析不出来时不抛错，退回当前时间');
}

/* ---------- 第二百三十二批：水印第二套文字（按页换句） ---------- */
{
  const src3 = new Map();
  {
    const d = await PDFDocument.create();
    for (let i = 0; i < 3; i++) d.addPage([595, 842]);
    src3.set('d1', await d.save());
  }
  const pages3 = [0, 1, 2].map((i) => ({ docId: 'd1', index: i, extraRot: 0, map: { a: 1, b: 0, c: 0, d: -1, e: 0, f: 842 }, viewW: 595, viewH: 842, model: [] }));
  const wm2 = { text: '副本', text2: '原件', range2: [0], size: 20, opacity: 0.3, angle: 0, color: '#9ca3af' };
  const alt = await buildPdf({ sources: src3, pages: pages3, opts: { watermark: wm2 } });
  const d2 = await pdfjs.getDocument({ data: new Uint8Array(alt), useSystemFonts: true, disableFontFace: true }).promise;
  const perPage = [];
  for (let i = 1; i <= 3; i++) {
    const tc = await (await d2.getPage(i)).getTextContent();
    perPage.push(tc.items.map((it) => it.str).join('|'));
  }
  ok(perPage[0].includes('原件') && !perPage[0].includes('副本'),
    `第二套水印：第 1 页用「原件」（${perPage[0]}）`);
  ok(perPage[1].includes('副本') && !perPage[1].includes('原件'),
    `第二套水印：第 2 页还是「副本」（${perPage[1]}）`);
  ok(perPage[2].includes('副本'), `第二套水印：第 3 页也是「副本」（${perPage[2]}）`);

  const noRange = await buildPdf({ sources: src3, pages: pages3, opts: { watermark: { ...wm2, range2: [] } } });
  const d3 = await pdfjs.getDocument({ data: new Uint8Array(noRange), useSystemFonts: true, disableFontFace: true }).promise;
  const t1 = (await (await d3.getPage(1)).getTextContent()).items.map((it) => it.str).join('|');
  ok(t1.includes('副本') && !t1.includes('原件'),
    `第二套水印：没给页范围时整份都用第一句（${t1}）`);

  const noText2 = await buildPdf({ sources: src3, pages: pages3, opts: { watermark: { text: '副本', range2: [0], size: 20, opacity: 0.3, angle: 0, color: '#9ca3af' } } });
  const d4 = await pdfjs.getDocument({ data: new Uint8Array(noText2), useSystemFonts: true, disableFontFace: true }).promise;
  const u1 = (await (await d4.getPage(1)).getTextContent()).items.map((it) => it.str).join('|');
  ok(u1.includes('副本') && !u1.includes('原件'),
    `第二套水印：只给了范围没给文字时不出空水印（${u1}）`);
}

console.log(`\nexport tests passed: ${pass}/${pass}`);
