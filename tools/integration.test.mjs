import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { PDFDocument, PDFName, PDFString, PDFDict, PDFArray, StandardFonts } from '@cantoo/pdf-lib';
import { putTransfer, readTransfer, acknowledgeTransfer, TRANSFER_TTL } from '../src/pdf-transfer.js';
import { makeOcrService } from '../src/ocr-worker.js';
import { stagePdfFiles } from '../src/open-files.js';
import { persistDraftVersion } from '../src/draft-save.js';
import { pdfAssetOptions } from '../src/pdf-assets.js';
import { outlinePages } from '../src/pdf-outline.js';
import { buildPdf, applyForm, setFontBuffer, fontBytes } from '../src/exporter.js';
import { encryptPdf } from '../src/tools.js';
import * as store from '../src/store.js';
const font = await readFile('public/fonts/NotoSansSC-Regular.ttf');
const output = (process.env.PDF_TEST_OUTPUT || '.test-artifacts').replace(/[\\/]?$/, '/');
await mkdir(output, { recursive: true });
const header = new TextEncoder().encode('%PDF-1.7\n');
const spec = (id, index) => ({ docId: id, index, extraRot: 0, map: { a:1,b:0,c:0,d:-1,e:0,f:800 }, viewW:600,viewH:800,model:[] });

test('中转不改变来源字节；目标隔离、重试、确认接收与过期清理', async () => {
  const token = await putTransfer({ bytes: header, name:'中文.pdf', source:'studio',target:'edit' }, 1000);
  assert.equal(await readTransfer(token,'studio',1001),null);
  const read = await readTransfer(token,'edit',1001); assert.equal(read.name,'中文.pdf');
  read.bytes.fill(0); assert.deepEqual((await readTransfer(token,'edit',1002)).bytes,header);
  assert.ok(await readTransfer(token,'edit',1003));
  await acknowledgeTransfer(token,'studio'); assert.ok(await readTransfer(token,'edit',1003));
  await acknowledgeTransfer(token,'edit'); assert.equal(await readTransfer(token,'edit',1003),null);
  const expires = await putTransfer({ bytes:header,name:'exp.pdf',source:'edit',target:'studio' },2000);
  assert.equal(await readTransfer(expires,'studio',2000+TRANSFER_TTL),null);
  assert.equal(await readTransfer('not-a-token','studio'),null);
  await assert.rejects(putTransfer({bytes:new Uint8Array([1]),name:'bad.pdf',source:'studio',target:'edit'}));
  assert.equal(header.buffer.byteLength,9);
});

test('字体失败可重试，不缓存 rejected Promise', async () => {
  const original = globalThis.fetch; let requests=0;
  globalThis.fetch = async () => { requests++; if(requests===1)throw new Error('offline'); return {ok:true,arrayBuffer:async()=>font.buffer.slice(font.byteOffset,font.byteOffset+font.byteLength)}; };
  try { await assert.rejects(fontBytes()); assert.ok((await fontBytes()).byteLength>1000); assert.equal(requests,2); }
  finally { globalThis.fetch=original; setFontBuffer(font); }
});

test('加密保护目录与页面内联字符串，带正确密码可完整读回', async () => {
  const source=await PDFDocument.create(); const page=source.addPage([600,800]);
  const face=await source.embedFont(StandardFonts.Helvetica);page.drawText('ENCRYPTED-PAGE-CANARY',{font:face,x:20,y:700});
  source.catalog.set(PDFName.of('Lang'),PDFString.of('en-GB-PRIVATE-CANARY'));
  page.node.set(PDFName.of('Annots'),source.context.obj([{Type:'Annot',Subtype:'Text',Rect:[20,20,50,50],Contents:PDFString.of('PRIVATE-NOTE-CANARY')} ]));
  const encrypted=await encryptPdf(await source.save(),{userPassword:'test-pass',algorithm:'AES-256'});
  const raw=new TextDecoder('latin1').decode(encrypted); assert.ok(!raw.includes('PRIVATE-CANARY'));assert.ok(!raw.includes('PRIVATE-NOTE'));
  await assert.rejects(PDFDocument.load(encrypted,{password:'wrong'}));
  const reopened=await PDFDocument.load(encrypted,{password:'test-pass'});
  assert.equal(reopened.catalog.lookup(PDFName.of('Lang')).decodeText(),'en-GB-PRIVATE-CANARY');
  assert.equal(reopened.getPage(0).node.lookup(PDFName.of('Annots'),PDFArray).lookup(0,PDFDict).lookup(PDFName.of('Contents')).decodeText(),'PRIVATE-NOTE-CANARY');
  await writeFile(output+'encrypted-regression.pdf',encrypted);
});

test('页面复制后保留规范 AcroForm 和原值，删页不留下该页字段', async () => {
  const source=await PDFDocument.create();source.addPage([600,800]);source.addPage([600,800]);
  const form=source.getForm();const text=form.createTextField('person.name');text.setText('Alice');text.addToPage(source.getPage(0),{x:40,y:500,width:200,height:30});
  const checked=form.createCheckBox('agreed');checked.addToPage(source.getPage(1),{x:40,y:500,width:20,height:20});checked.check();
  const hidden=form.createTextField('hidden');hidden.setText('HIDDEN-KEPT');
  const bytes=await source.save();
  const built=await buildPdf({sources:new Map([['one',bytes]]),pages:[spec('one',1),spec('one',0)]});
  const out=await PDFDocument.load(built);assert.equal(out.getForm().getTextField('person.name').getText(),'Alice');assert.ok(out.getForm().getCheckBox('agreed').isChecked());assert.equal(out.getForm().getTextField('hidden').getText(),'HIDDEN-KEPT');
  const selected=await buildPdf({sources:new Map([['one',bytes]]),pages:[spec('one',0)]});
  const partial=await PDFDocument.load(selected);assert.equal(partial.getForm().getFields().length,2);assert.equal(partial.getForm().getFieldMaybe('agreed'),undefined);
  await writeFile(output+'forms-regression.pdf',built);
});

test('不同来源的同名字段独立保留值', async () => {
  const make=async(value)=>{const d=await PDFDocument.create();const p=d.addPage();const t=d.getForm().createTextField('name');t.setText(value);t.addToPage(p);return d.save();};
  const bytes=await buildPdf({sources:new Map([['one',await make('ONE')],['two',await make('TWO')]]),pages:[spec('one',0),spec('two',0)]});
  const d=await PDFDocument.load(bytes);assert.deepEqual(d.getForm().getFields().map(f=>f.getText()).sort(),['ONE','TWO']);
});

test('无效或取消密码的输入不会提交任何新文档', async () => {
  const failures=[];
  const files=[new File(['bad'],'bad.pdf'),new File(['locked'],'locked.pdf')];
  const records=await stagePdfFiles(files,{open:async(bytes)=>{const e=new Error('bad');if(new TextDecoder().decode(bytes)==='locked')e.name='PasswordException';throw e;},password:async()=>null,decrypt:async()=>{throw Error('not called');},dispose:async()=>{},fail:(name)=>failures.push(name)});
  assert.deepEqual(records,[]);assert.deepEqual(failures,['bad.pdf']);
});

test('OCR 串行复用 worker，各任务进度回调不串线，失败可重试', async () => {
  let creates=0,active=0,max=0,logger;const progress=[[],[]];
  const service=makeOcrService(async(lang,mode,options)=>{creates++;logger=options.logger;return {recognize:async()=>{active++;max=Math.max(max,active);logger({status:'recognizing text',progress:.5});await new Promise(r=>setTimeout(r,2));active--;return {data:{text:'OK'}};},terminate:async()=>{}};},{});
  await Promise.all([service.recognize({},'eng',v=>progress[0].push(v)),service.recognize({},'eng',v=>progress[1].push(v))]);
  assert.equal(creates,1);assert.equal(max,1);assert.deepEqual(progress,[[.5],[.5]]);await service.dispose();
  let attempts=0;const retry=makeOcrService(async()=>{if(++attempts===1)throw Error('offline');return {recognize:async()=>({data:{text:'OK'}}),terminate:async()=>{}};},{});
  await assert.rejects(retry.recognize({},'eng'));assert.equal((await retry.recognize({},'eng')).data.text,'OK');
});

test('写入时发生新修改必须仍是未保存状态', async () => {
  let revision=1,release;const wait=new Promise(r=>{release=r;});
  const saving=persistDraftVersion({name:'old'},[],revision,()=>revision,async()=>wait);
  revision++;release();assert.equal(await saving,false);
  assert.equal(await persistDraftVersion({},[],revision,()=>revision,async()=>{}),true);
});

test('草稿备份独立于当前文档清理，最近文件实际存储不超过六份', async () => {
  await store.saveDraft({docIds:['a'],pages:[{id:'p',docId:'a',index:0}]},[{id:'a',bytes:header,name:'before.pdf'}]);
  assert.ok(await store.backupDraft());await store.clearDraft();assert.equal((await store.loadPreviousDraft()).docs[0].name,'before.pdf');
  await Promise.all(Array.from({length:12},(_,i)=>store.addRecent(`sample${i}.pdf`,new Uint8Array([i]))));
  assert.equal((await store.listRecent()).length,6);
  const database=await new Promise((resolve,reject)=>{const r=indexedDB.open('pdf-studio-recent',1);r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
  const count=await new Promise(resolve=>{const r=database.transaction('files').objectStore('files').count();r.onsuccess=()=>resolve(r.result);});assert.equal(count,6);database.close();
});

test('资源子路径和书签页索引与文档顺序一致', async () => {
  assert.equal(pdfAssetOptions('/tools/pdf-studio/','6.5.438').cMapUrl,'/tools/pdf-studio/pdfjs/6.5.438/cmaps/');
  const outline=await outlinePages({numPages:2,getOutline:async()=>[{title:'中文目录',dest:[0],items:[{title:'第二页',dest:[1]}]}]},3);
  assert.deepEqual(outline.map(r=>r.page),[3,4]);assert.deepEqual(outline.map(r=>r.depth),[0,1]);
});

test('中文表单写回与扁平化后仍保留两页及文字', async () => {
  setFontBuffer(font);
  const demo=await readFile('public/samples/demo.pdf');
  const edited=await applyForm(demo,{'contact.name':'李四：中文表单导出'},false);
  const reader=await PDFDocument.load(edited);
  assert.equal(reader.getForm().getTextField('contact.name').getText(),'李四：中文表单导出');
  assert.equal(reader.getPageCount(),2);
  const flattened=await applyForm(edited,{},true);
  assert.equal((await PDFDocument.load(flattened)).getForm().getFields().length,0);
  await writeFile(output+'chinese-form-regression.pdf',edited);
  await writeFile(output+'flattened-form-regression.pdf',flattened);
});
