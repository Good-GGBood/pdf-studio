import { headingsFromPages } from '../src/outline-gen.js';

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra ? '  ' + JSON.stringify(extra) : '')); }
}

// 1) 正文 10pt，标题 20/16/12pt → 只认后三者，级别按字号
const pages = [
  {
    page: 0,
    items: [
      { str: '第一章 总则', size: 20 },
      { str: '1.1 适用范围', size: 16 },
      { str: '本合同适用于甲乙双方', size: 10 },
      { str: '本合同适用于甲乙双方（续）', size: 10 }
    ]
  },
  { page: 1, items: [{ str: '第二章 价款', size: 20 }, { str: '金额 12,800 元', size: 10 }] }
];
const h = headingsFromPages(pages);
ok('识别 3 个标题', h.length === 3, h);
ok('标题文字正确', h.map((x) => x.title).join('|') === '第一章 总则|1.1 适用范围|第二章 价款', h.map((x) => x.title));
ok('页码映射正确', h[2].page === 1, h[2]);
ok('最大字号是 1 级', h[0].level === 1 && h[2].level === 1, h.map((x) => x.level));
ok('次大字号是 2 级', h[1].level === 2, h[1]);

// 2) 全文同一字号 → 不应产生标题
const flat = [{ page: 0, items: [{ str: 'A', size: 11 }, { str: 'B', size: 11 }, { str: 'C', size: 11 }] }];
ok('纯正文不产标题', headingsFromPages(flat).length === 0);

// 3) 空输入
ok('空输入返回空数组', headingsFromPages([]).length === 0 && headingsFromPages(null).length === 0);

// 4) 同一页重复标题去重
const dup = [{
  page: 0,
  items: [
    { str: '标题', size: 30 }, { str: '标题', size: 30 },
    { str: '正文一', size: 9 }, { str: '正文二', size: 9 }, { str: '正文三', size: 9 }
  ]
}];
ok('同页重复标题只留一条', headingsFromPages(dup).length === 1);

// 5) max 上限
const many = [{
  page: 0,
  items: [
    ...Array.from({ length: 14 }, (_, i) => ({ str: '正文' + i, size: 9 })),
    ...Array.from({ length: 10 }, (_, i) => ({ str: 'T' + i, size: 30 }))
  ]
}];
ok('max 生效', headingsFromPages(many, { max: 4 }).length === 4);

console.log(`\noutline-gen tests: ${pass}/${pass + fail}`);
if (fail) process.exit(1);

// 6) 真实 PDF：test.pdf 有 20pt 标题 + 10pt 正文，应识别出标题
const fs = await import('node:fs/promises');
const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
const data = new Uint8Array(await fs.readFile('public/samples/test.pdf'));
const doc = await pdfjs.getDocument({ data, useSystemFonts: true, disableFontFace: true }).promise;
const real = [];
for (let i = 1; i <= doc.numPages; i++) {
  const page = await doc.getPage(i);
  const tc = await page.getTextContent();
  const items = [];
  for (const it of tc.items) {
    if (!String(it.str || '').trim()) continue;
    const tr = it.transform || [1, 0, 0, 1, 0, 0];
    items.push({ str: it.str, size: Math.hypot(tr[2], tr[3]) || it.height || 10 });
  }
  real.push({ page: i - 1, items });
}
const rh = headingsFromPages(real);
ok('真实 PDF 识别到标题', rh.length >= 1, rh);
ok('真实 PDF 标题按页分布', rh.every((h) => h.page >= 0 && h.page < doc.numPages), rh);
console.log('  真实 PDF 标题：' + rh.map((h) => `p${h.page + 1}:${h.title}`).join(' | '));
console.log(`\noutline-gen tests: ${pass}/${pass + fail}`);
if (fail) process.exit(1);
