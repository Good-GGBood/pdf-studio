import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readerScale, PDF_CSS_SCALE, canvasPixelRatio, pageAnchor, anchorDelta } from '../src/reader-geometry.js';
import { buildDraftMeta, planDraftRestore } from '../src/draft-state.js';
test('整页与宽度适配覆盖手机、横版、长页和大纸张', () => {
 for (const [width,height] of [[595,842],[842,595],[595,4000],[14000,14000]]) for (const [aw,ah] of [[296,570],[366,680],[1000,650],[1800,900]]) {
  const page=readerScale({width,height,availableWidth:aw,availableHeight:ah});
  assert.ok(width*page<=aw+.001);assert.ok(height*page<=ah+.001);
  const wide=readerScale({width,height,availableWidth:aw,availableHeight:ah,mode:'width'});
  assert.ok(Math.abs(width*wide-aw)<.001);
 }
});
test('百分比采用标准 PDF 尺寸，改变窗口不改变自定义比例', () => {
 for(const availableWidth of [296,1000,1800])assert.equal(readerScale({width:595,height:842,availableWidth,availableHeight:650,mode:'custom',zoom:1.5}),2);
 assert.equal(PDF_CSS_SCALE,4/3);assert.equal(readerScale({width:595,height:842,availableWidth:1000,availableHeight:650,mode:'custom',zoom:99}),8);
});
test('高倍和高 DPR 画布始终受像素数和边长预算限制', () => {
 for(const [w,h]of[[595,842],[4762,6735],[16000,20000],[200000,40000]])for(const dpr of [1,2,3,5]) {
  const ratio=canvasPixelRatio(w,h,dpr);const pw=Math.floor(w*ratio),ph=Math.floor(h*ratio);
  assert.ok(pw*ph<=8*1024*1024);assert.ok(pw<=8192&&ph<=8192);assert.ok(ratio>0&&ratio<=3);
 }
 assert.equal(canvasPixelRatio(600,800,2),2);
});
test('缩放后同一文档点保持在原光标位置', () => {
 const anchor=pageAnchor({left:100,top:100,width:400,height:600},300,450);
 const rect={left:40,top:70,width:800,height:1200};const d=anchorDelta(anchor,rect);
 assert.equal(rect.left-d.x+anchor.u*rect.width,300);assert.equal(rect.top-d.y+anchor.v*rect.height,450);
 assert.equal(pageAnchor({width:0,height:0},0,0),null);
});
test('旧草稿继续按原适合宽度倍率恢复，新草稿记住适配模式', () => {
 const docs=[{id:'old',name:'sample.pdf',bytes:new Uint8Array([1])}];
 const meta={docIds:['old'],pages:[{doc:0,index:0}],zoom:1.5};let n=0;
 const ids={newDocId:()=>String(++n),newPageId:()=>String(++n)};
 const legacy=planDraftRestore(meta,docs,ids);assert.equal(legacy.viewMode,'legacy');assert.equal(legacy.zoom,1.5);
 assert.equal(readerScale({width:600,height:800,availableWidth:900,availableHeight:600,mode:legacy.viewMode,zoom:legacy.zoom}),2.25);
 const current=buildDraftMeta({docs:new Map([['old',docs[0]]]),pages:[{docId:'old',index:0}],zoom:1.5,viewMode:'custom'},'sample.pdf');
 const plan=planDraftRestore(current,docs,ids);assert.equal(plan.viewMode,'custom');assert.equal(plan.zoom,1.5);
});
