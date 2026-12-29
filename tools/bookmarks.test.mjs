import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { buildPdf, setFontBuffer } from '../src/exporter.js';
import { outlinePages } from '../src/pdf-outline.js';
import { branchEnd, moveBranch, normalizeTree, parseBookmarks, relocate, removeEntry } from '../src/bookmark-tree.js';

const row = (title,page,depth=0) => ({title,page,depth});
const tree = [row('A',0),row('B',1,1),row('C',2,2),row('D',2,1),row('E',2)];
const shape = rows => rows.map(b => b.title + b.depth).join(' ');

test('plain text, dotted leaders, nested numbers, Markdown and page offsets', () => {
  assert.deepEqual(parseBookmarks('概览……第 2 页\n\t1.1 结果 p.3\n附录..........4',3,-1),
    [row('概览',0),row('1.1 结果',1,1),row('附录',2)]);
  assert.deepEqual(parseBookmarks('# 目录 · sample.pdf\n\n- 第 1 页　同名\n  - 第 2 页　同名',2),
    [row('同名',0),row('同名',1,1)]);
  assert.deepEqual(parseBookmarks('绪论 1\n1.2 数据 2\n1.2.1 分析 3',3).map(b=>b.depth),[0,1,2]);
});

test('CSV understands quoted commas, escaped quotes, multiline text and safe formula prefixes', () => {
  assert.deepEqual(parseBookmarks('\ufeff序号,层级,标题,页码\r\n1,1,"a,""b""\nc",1\r\n2,2,"\'=备注",2',2),
    [row('a,"b"\nc',0),row('=备注',1,1)]);
  assert.deepEqual(parseBookmarks("序号,层级,标题,页码\n1,1,''+前言,1",2),[row("'+前言",0)]);
  assert.deepEqual(parseBookmarks('标题,页码\n示例,3',3),[row('示例',2)]);
  assert.throws(()=>parseBookmarks('标题,页码,层级\n开头,1',2),/列数/);
  assert.throws(()=>parseBookmarks('标题,页码\n"开头,1',2),/引号/);
});

test('reject malformed imports as a whole, never clamp or silently skip bad rows', () => {
  assert.throws(()=>parseBookmarks('封面 1\n错误 99',3),/第 2 行.*99.*超出/);
  assert.throws(()=>parseBookmarks('空白'+'.'.repeat(100000)+'无页码',3),/页码/);
  assert.throws(()=>parseBookmarks('封面 1',3,-1),/超出/);
  assert.throws(()=>parseBookmarks('封面 1',3,0.2),/整数/);
  assert.throws(()=>parseBookmarks('开头 1\n    子项 2',3),/上级/);
  assert.throws(()=>parseBookmarks('标题,页码,层级\n开头,1,6',3),/层级/);
  for (const text of ['', '文字', '标题2', '版本 1.2', '错误 -1','标题,页码\n,1']) {
    assert.throws(()=>parseBookmarks(text,3),Error,text);
  }
});

test('moving a whole branch preserves descendants and unrelated siblings', () => {
  assert.equal(branchEnd(tree,1),3);
  assert.equal(shape(moveBranch(tree,1,'down').rows),'A0 D1 B1 C2 E0');
  assert.equal(shape(moveBranch(tree,3,'up').rows),'A0 D1 B1 C2 E0');
  assert.equal(shape(moveBranch(tree,1,'out').rows),'A0 D1 B0 C1 E0');
  assert.equal(shape(moveBranch(tree,3,'in').rows),'A0 B1 C2 D2 E0');
  assert.equal(shape(relocate(tree,1,4,'child').rows),'A0 D1 E0 B1 C2');
  assert.equal(shape(relocate(tree,1,-1,'last').rows),'A0 D1 E0 B0 C1');
  assert.equal(shape(removeEntry(tree,0)),'B0 C1 D0 E0');
  assert.equal(shape(tree),'A0 B1 C2 D1 E0');
});

test('guard against cycles, gaps, and depth overflow in a descendant', () => {
  assert.throws(()=>relocate(tree,0,2,'child'),/自身/);
  assert.throws(()=>moveBranch(tree,1,'up'),/同级/);
  assert.throws(()=>moveBranch(tree,3,'down'),/同级/);
  const deep = [...tree,row('F',0,1),row('G',0,2)];
  assert.throws(()=>relocate(deep,0,6,'child'),/五级/);
  assert.equal(shape(normalizeTree([row('A',0,2),row('B',1,4),row('C',1,-1)])),'A0 B1 C0');
});

test('unsupported destinations do not invent a page or indent their children', async () => {
  const pdf = {numPages:3, getOutline:async()=>[
    {title:'A',dest:[0]}, {title:'external',dest:[99],items:[{title:'B',dest:'named'}]},
    {title:'invalid',dest:[-1]}, {title:'C',dest:[{num:10}]}],
    getDestination:async()=>[1],getPageIndex:async ref=>ref.num===10 ? 2 : null};
  assert.deepEqual(await outlinePages(pdf,3),[row('A',3),row('B',4),row('C',5)]);
});

test('PDF.js reads the same tree from a real export, with all open descendants counted', async () => {
  setFontBuffer(readFileSync('public/fonts/NotoSansSC-Regular.ttf'),'Noto Sans SC');
  const sources = new Map([['one',new Uint8Array(readFileSync('public/samples/test.pdf'))]]);
  const pages = [0,1,2].map(index=>({docId:'one',index,extraRot:0,model:[]}));
  const data = await buildPdf({sources,pages,opts:{bookmarks:tree}});
  const task = getDocument({data,disableFontFace:true});
  try {
    const doc = await task.promise;
    const outline = await doc.getOutline();
    assert.equal(outline[0].count,3);
    assert.equal(outline[0].items[0].count,1);
    assert.deepEqual(await outlinePages(doc),tree);
  } finally { await task.destroy(); }
});
