import 'fake-indexeddb/auto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as store from '../src/store.js';
import { buildDraftMeta, planDraftRestore } from '../src/draft-state.js';

const bytes = n => new Uint8Array([37, 80, 68, 70, n]);
const doc = (id, value) => ({ id, name:id + '.pdf', bytes:bytes(value) });
const meta = id => ({docIds:[id],pages:[{doc:0,index:0}]});

test('最近文件保留同名同大小但内容不同的版本，重复导入去重', async () => {
  await store.addRecent('同名.pdf', bytes(1));
  await store.addRecent('同名.pdf', bytes(2));
  await store.addRecent('同名.pdf', bytes(1));
  const items = await store.listRecent();
  assert.equal(items.length, 2);
  assert.equal((await store.getRecent(items[0].id)).bytes[4],1);
  assert.equal((await store.getRecent(items[1].id)).bytes[4],2);
  assert.ok(items.every(i => !('bytes' in i)));
});

test('同一批排队写入和清空按调用顺序完成，立即读取不丢最后一项', async () => {
  await Promise.all([store.addRecent('first.pdf',bytes(1)), store.clearRecent(), store.addRecent('last.pdf',bytes(2))]);
  assert.deepEqual((await store.listRecent()).map(x=>x.name), ['last.pdf']);
  await store.clearRecent();
});

test('并发保存不同文档后草稿元数据和字节必须属于同一份文档', async () => {
  await Promise.all([store.saveDraft(meta('A'),[doc('A',1)]),store.saveDraft(meta('B'),[doc('B',2)])]);
  const draft = await store.loadDraft();
  assert.deepEqual(draft.docs.map(x=>x.id),draft.meta.docIds);
  assert.deepEqual(draft.docs[0].bytes,bytes(2));
});

test('另一标签页复用 id 后写入同一对象也不能跳过已被替换的字节', async () => {
  const second = await import('../src/store.js?second');
  const a=doc('d1',1);
  await store.saveDraft(meta('d1'),[a]);
  await second.saveDraft(meta('d1'),[doc('d1',2)]);
  await store.saveDraft(meta('d1'),[a]);
  assert.deepEqual((await store.loadDraft()).docs[0].bytes,bytes(1));
});

test('草稿恢复页码及显式清空的表单值', () => {
  const state={docs:new Map([['d',{}]]),pages:[0,1,2].map(index=>({docId:'d',index})),cur:2,formValues:{name:'',check:false}};
  const saved=buildDraftMeta(state,'abc.pdf');
  const restored=planDraftRestore(saved,[doc('d',1)],{newPageId:()=>1,newDocId:()=>2});
  assert.equal(restored.cur,2);
  assert.deepEqual(restored.formValues,state.formValues);
});

test('超过上限按最近顺序淘汰；打开文件时可复用 Blob，不改变其内容', async () => {
  await store.clearRecent();
  await Promise.all(Array.from({length:8},(_,i)=>store.addRecent(i+'.pdf',bytes(i))));
  const items=await store.listRecent();
  assert.deepEqual(items.map(x=>x.name),['7.pdf','6.pdf','5.pdf','4.pdf','3.pdf','2.pdf']);
  const file=await store.getRecent(items[0].id,true);
  assert.equal(file.name,'7.pdf');
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()),bytes(7));
  await store.removeRecent(items[0].id);
  assert.equal(await store.getRecent(items[0].id),null);
});

test('多来源同名字段分开保存，重排 ID 和修改原对象不会串值；兼容旧草稿', () => {
  const valuesA = {name:'甲',agree:true}, valuesB = {name:'乙',agree:false};
  const state = {docs:new Map([['a',{}],['b',{}]]), pages:[{docId:'b',index:0},{docId:'a',index:0}],
    formDocId:'b',formValues:valuesB,forms:new Map([['a',{values:valuesA}],['b',{values:valuesB}]])};
  const saved = buildDraftMeta(state,'test.pdf');
  valuesA.name = '丙';
  let seq = 0;
  const restore = record => planDraftRestore(record,[doc('b',2),doc('a',1)],{newDocId:()=>++seq,newPageId:()=>++seq});
  const back = restore(saved);
  assert.equal(back.forms.get(back.pages[1].docId).name,'甲');
  assert.equal(back.forms.get(back.pages[0].docId).agree,false);
  assert.equal(back.formDocId,back.pages[0].docId);
  delete saved.forms;
  const legacy=restore(saved);
  assert.deepEqual(legacy.forms.get(legacy.formDocId),valuesB);
});

test('拒绝不完整的草稿，不覆盖之前可以恢复的版本', async () => {
  await store.saveDraft(meta('a'),[doc('a',1)]);
  await assert.rejects(store.saveDraft(meta('b'),[doc('c',2)]), /列表不一致/);
  assert.deepEqual((await store.loadDraft()).docs[0].bytes,bytes(1));
});
