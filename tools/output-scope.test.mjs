import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PDFDocument, degrees } from '@cantoo/pdf-lib';
import { getDocument, Util } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { setFontBuffer } from '../src/exporter.js';
import { addGutter, addTextLayer, redactPages, appendSummaryPage, summaryPageCount } from '../src/tools.js';
import { checkedPages, outputIndexes, projectRange, gutterTargets, summaryRows, selectThumb } from '../src/export-scope.js';
import { keywordMask, burnMasks, stripLayout } from '../src/raster-output.js';

test('blank is all; invalid and empty selections never become all', () => {
  assert.deepEqual(checkedPages(' ',3), [0,1,2]);
  assert.deepEqual(checkedPages('3 ~ 2，最后1',4), [1,2,3]);
  assert.deepEqual(checkedPages('odd,1',3), [0,2]);
  for (const s of ['1,abc','6','0','2-4','1,4',',']) assert.throws(() => checkedPages(s,3));
  assert.throws(() => checkedPages('even',1));
});

test('remap settings and reject stale or empty page lists', () => {
  const pages = [{},{},{}];
  const indexes = outputIndexes(pages,[pages[2],pages[0],pages[2]]);
  assert.deepEqual(indexes,[2,0,2]);
  assert.deepEqual(projectRange(indexes,[2]),[0,2]);
  assert.deepEqual(projectRange(indexes,[1]),[]);
  assert.equal(projectRange(indexes,[2,0]),null);
  assert.throws(() => outputIndexes(pages,[]));
  assert.throws(() => outputIndexes(pages,[{}]));
});

test('summary never includes excluded rows and relinks to output positions', () => {
  const rows = [{page:1,text:'A'}, {page:2,text:'private'}, {page:3,text:'C'}];
  assert.deepEqual(summaryRows(rows,[2,0,2]),[
    {page:1,text:'C'}, {page:2,text:'A'}, {page:3,text:'C'}
  ]);
  assert.equal(rows[2].page,3);
});

test('thumbnail filters do not default to exporting every page', () => {
  const data = {hits:new Set([1]),noNumber:new Set([0]),stats:() => ({all:1,open:0})};
  assert.ok(selectThumb(1,'hit',data));
  assert.ok(!selectThumb(0,'hit',data));
  assert.ok(!selectThumb(1,'nopn',data));
  assert.ok(selectThumb(0,'annot',data));
  assert.ok(!selectThumb(0,'open',data));
});

test('gutter parity intersects original pages, including empty intersections', async () => {
  assert.deepEqual(gutterTargets([0,1,2],3,'2','odd'),[]);
  assert.deepEqual(gutterTargets([1,2],3,'','odd'),[1]);
  assert.equal(gutterTargets([2],3,'3','odd'),null);
  const bytes = new Uint8Array();
  assert.equal((await addGutter(bytes,{mm:6,only:[]})).bytes,bytes);
});

test('rotated, cropped and blank pages retain orientation, form and title', async () => {
  const doc = await PDFDocument.create();
  doc.setTitle('form');
  const p = doc.addPage([300,450]);
  p.setCropBox(10,20,260,400);
  p.setRotation(degrees(90));
  p.drawText('body',{x:40,y:200});
  const field = doc.getForm().createTextField('code');
  field.setText('123');
  field.addToPage(p,{x:40,y:90,width:90,height:25});
  doc.addPage([300,450]);
  const result = await addGutter(await doc.save(),{mm:25.4,side:'left'});
  assert.equal(result.pages,2);
  const copy = await PDFDocument.load(result.bytes);
  assert.equal(copy.getTitle(),'form');
  assert.equal(copy.getForm().getTextField('code').getText(),'123');
  assert.equal(copy.getPage(0).getRotation().angle,90);
  const crop = copy.getPage(0).getCropBox();
  assert.equal(crop.x,10);
  assert.ok(Math.abs(crop.y+52)<0.001 && Math.abs(crop.height-472)<0.001);
  assert.ok(Math.abs(copy.getPage(1).getWidth()-372)<0.001);
});

test('redaction aborts instead of silently copying a page without its mask', async () => {
  const doc = await PDFDocument.create();
  doc.addPage();
  const bytes = await doc.save();
  for (const i of [0,1,-1]) {
    await assert.rejects(redactPages(bytes,new Set([i]),new Map()),/遮盖页/);
  }
});

test('opaque masks include fractional edge pixels and reject invalid rectangles', () => {
  const ctx = {save(){},restore(){},resetTransform(){},fillRect(...args) { this.rect=args; }};
  const canvas = {width:200,height:200,getContext:() => ctx};
  const draw = m => burnMasks(canvas,{width:100,height:100},[m]);
  draw({x:1.1,y:-1,w:3.1,h:5.2,color:'transparent'});
  assert.deepEqual(ctx.rect,[2,0,7,9]);
  assert.equal(ctx.globalAlpha,1);
  assert.equal(ctx.fillStyle,'#111827');
  for (const x of [120,NaN,-50]) assert.throws(() => draw({x,y:0,w:10,h:8}));
});

test('rotated keyword masks run down the displayed page, not across it', () => {
  const m = keywordMask({left:80,top:10,width:55,height:9,angle:Math.PI/2});
  assert.ok(m.x<80 && m.x+m.w>88 && m.y<19 && m.y+m.h>74);
  assert.ok(m.h>m.w);
});

test('long image bounds both dimensions and the entire bitmap area', () => {
  const small = stripLayout([{width:842,height:595},{width:595,height:842}]);
  assert.deepEqual([small.width,small.height],[1684,2886]);
  for (const n of [1,20,200,500]) {
    const s = stripLayout(Array(n).fill({width:2400,height:800}));
    assert.ok(s.width<=8192 && s.height<=16380 && s.width*s.height<=16e6);
  }
  assert.throws(() => stripLayout([]));
});

test('OCR text on a 90 degree page is horizontal in the displayed viewport', async () => {
  setFontBuffer(readFileSync('public/fonts/NotoSansSC-Regular.ttf'));
  const doc = await PDFDocument.create();
  doc.addPage([300,450]).setRotation(degrees(90));
  const result = await addTextLayer(await doc.save(),[{index:0,words:[{text:'Studio',x:80,y:40,size:14}]}]);
  const task = getDocument({data:result.bytes,disableFontFace:true});
  try {
    const page = await (await task.promise).getPage(1);
    const item = (await page.getTextContent()).items.find(it => it.str==='Studio');
    const tx = Util.transform(page.getViewport({scale:1}).transform,item.transform);
    assert.ok(tx[0]>0 && Math.abs(tx[1])<0.001);
    assert.deepEqual(tx.slice(4),[40,80]);
  } finally { await task.destroy(); }
});

test('all 96 rows, wrapped text, and links survive summary pagination', async () => {
  setFontBuffer(readFileSync('public/fonts/NotoSansSC-Regular.ttf'));
  const doc = await PDFDocument.create();
  for (let i=0; i<3; i++) doc.addPage();
  const rows = Array.from({length:96},(_,i) => ({
    type:'文字', page:i%3+1, text:'ID'+String(i+1).padStart(3,'0') +
      (i === 1 ? '长备注'.repeat(40)+'备注结束' : ''), xy:'10,20'
  }));
  assert.equal(summaryPageCount([]),0);
  assert.equal(summaryPageCount(rows),3);
  const data = await appendSummaryPage(await doc.save(),rows);
  const task = getDocument({data,disableFontFace:true});
  try {
    const pdf = await task.promise;
    assert.equal(pdf.numPages,6);
    const targets = [];
    let text = '';
    for (let i=4; i<=pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const contents = (await page.getTextContent()).items.map(it => it.str).join('');
      assert.ok(contents.includes('共 96 条') && contents.includes('第 '+i+' 页 / 共 6 页'));
      text += contents;
      for (const a of await page.getAnnotations()) targets.push(await pdf.getPageIndex(a.dest[0]));
    }
    assert.deepEqual(targets, rows.map(r => r.page-1));
    assert.equal(new Set(text.match(/ID[0-9]{3}/g)).size,96);
    assert.ok(text.includes('备注结束'));
  } finally { await task.destroy(); }
});

test('one oversized review can span sheets without linking to the appendix', async () => {
  setFontBuffer(readFileSync('public/fonts/NotoSansSC-Regular.ttf'));
  const doc = await PDFDocument.create();
  doc.addPage();
  const rows = [{type:'文字',page:1,text:'甲'.repeat(2100)+'END'},
    {type:'文字',page:2,text:'no target'}];
  const opts = {size:'A5',notes:[{text:'last note',page:0}]};
  const count = summaryPageCount(rows,opts);
  assert.ok(count>1);
  const task = getDocument({data:await appendSummaryPage(await doc.save(),rows,opts),disableFontFace:true});
  try {
    const pdf = await task.promise;
    assert.equal(pdf.numPages,count+1);
    let text = '';
    for (let i=2; i<=pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      for (const a of await page.getAnnotations()) assert.equal(await pdf.getPageIndex(a.dest[0]),0);
      text += (await page.getTextContent()).items.map(it => it.str).join('');
    }
    assert.equal(text.match(/甲/g).length,2100);
    assert.ok(text.includes('END') && text.includes('last note'));
  } finally { await task.destroy(); }
});
