import fs from 'node:fs';
import { auditPdf, unifySizes, encryptPdf, headerFooter } from '../src/tools.js';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { setFontBuffer } from '../src/exporter.js';
import { PDFDocument } from '@cantoo/pdf-lib';

let pass = 0;
const ok = (c, m) => { if (!c) throw new Error('FAIL: ' + m); pass++; console.log('  ok - ' + m); };

// Node 环境没有 import.meta.env.BASE_URL，字体直接喂给 exporter
setFontBuffer(new Uint8Array(fs.readFileSync('public/fonts/NotoSansSC-Regular.ttf')), 'Noto Sans SC');

const bytes = new Uint8Array(fs.readFileSync('public/samples/test.pdf'));
const r = await auditPdf(bytes);
ok(r.pages === 3, `页数 ${r.pages}`);
ok(r.sizes.length === 1 && r.sizes[0].count === 3, `页面尺寸 ${JSON.stringify(r.sizes)}`);
ok(r.fonts.length === 1, `复合字体合并成一条（${r.fonts.length}）`);
ok(/Type0\/.+/.test(r.fonts[0].type), `字体类型 ${r.fonts[0].type}`);
const noto = r.fonts.find((f) => /Noto|SourceHan/i.test(f.name));
ok(!!noto, `找到中文字体 ${noto ? noto.name : '缺失'}`);
ok(noto.embedded === true, `中文字体已内嵌 ${noto && noto.embedded}`);
ok(noto.subset === true, `中文字体是子集 ${noto && noto.subset}`);
ok(r.images === 0, `纯文字文档图片数 ${r.images}`);

const img = await auditPdf(new Uint8Array(fs.readFileSync('public/samples/imgpdf.pdf')));
ok(img.images >= 2, `图片文档图片数 ${img.images}`);
ok(img.fonts.every((f) => f.type !== ''), '字体都带 Subtype');

/* ---------- 统一页面尺寸 ---------- */
const mixed = await PDFDocument.create();
mixed.addPage([595.28, 841.89]);
mixed.addPage([419.53, 595.28]);
mixed.addPage([595.28, 841.89]);
const mb = await mixed.save();
const u1 = await unifySizes(mb);
ok(u1.changed === 1, `最常见尺寸统一：改了 ${u1.changed} 页`);
ok(Math.round(u1.width) === 595 && Math.round(u1.height) === 842, `目标尺寸 ${u1.width}×${u1.height}`);
const ub = await PDFDocument.load(u1.bytes);
ok(ub.getPages().every((q) => Math.abs(q.getWidth() - 595.28) < 1 && Math.abs(q.getHeight() - 841.89) < 1), '统一后所有页都是 A4');
const u2 = await unifySizes(mb, { mode: 'first' });
ok(Math.round(u2.width) === 595 && u2.changed === 1, '按第一页尺寸统一');
const same = await unifySizes(new Uint8Array(fs.readFileSync('public/samples/test.pdf')));
ok(same.changed === 0 && same.bytes.length > 0, '尺寸已一致时不动文件');

/* ---------- 加密算法 ---------- */
const enc = await encryptPdf(mb, { userPassword: 'k', algorithm: 'AES-128' });
const reopened = await PDFDocument.load(enc, { password: 'k' });
ok(reopened.getPageCount() === 3, `AES-128 加密后能用密码打开（${enc.length}B）`);
let blocked = false;
try { await PDFDocument.load(enc); } catch { blocked = true; }
ok(blocked, '不带密码打不开');

/* ---------- 页眉页脚支持 {n} / {total} ---------- */
{
  const src = await PDFDocument.create();
  src.addPage([595.28, 841.89]);
  src.addPage([595.28, 841.89]);
  const srcBytes = await src.save();
  const out = await headerFooter(srcBytes, { header: '', footer: '第 {n} / {total} 页' });
  const doc = await pdfjs.getDocument({ data: new Uint8Array(out), useSystemFonts: true, disableFontFace: true }).promise;
  const texts = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const tc = await (await doc.getPage(i)).getTextContent();
    texts.push(tc.items.map((x) => x.str).join(''));
  }
  ok(texts[0].includes('第 1 / 2 页'), `页眉页脚 {n} 替换：p1 含「第 1 / 2 页」(${texts[0]})`);
  ok(texts[1].includes('第 2 / 2 页'), `页眉页脚 {n} 替换：p2 含「第 2 / 2 页」(${texts[1]})`);
  ok(!texts[0].includes('{n}'), '页眉页脚不留占位符');
}

console.log(`\naudit tests passed: ${pass}/${pass}`);
