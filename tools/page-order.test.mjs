import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bookmarkSections, isOriginalLayout, duplicatePages, dropPosition, materializeOrder, movePages, pageMapping,
  remapBookmarks, remapLinks, reversePages, selectionFromRange, turnPages } from '../src/page-order.js';
import { rotateModel } from '../src/exporter.js';

const doc = () => [...'ABCDE'].map((id,index) => ({id,index,docId:'one',model:[],extraRot:0}));
const ids = pages => pages.map(p => p.id).join('');
const geometry = async () => ({width:100,height:200});

test('拖到目标上半和下半分别插到之前或之后，多选保持相对次序', () => {
  const pages = doc();
  for (const [keys,target,after,want] of [
    ['A',1,true,'BACDE'],['D',1,false,'ADBCE'],['B',4,true,'ACDEB'],
    ['CA',3,true,'BDACE'],['AC',3,false,'BACDE'],['BE',0,false,'BEACD']
  ]) {
    const selected = new Set(keys);
    const gap = dropPosition(pages,selected,target,after);
    assert.equal(ids(movePages(pages,selected,gap)),want);
  }
  assert.equal(ids(pages),'ABCDE');
});

test('倒序只交换选中位置；移动的目标按最终序号计算', () => {
  const pages=doc(), picked=new Set('ACE');
  assert.equal(ids(reversePages(pages,picked)),'EBCDA');
  assert.equal(ids(movePages(pages,picked,1)),'BACED');
  assert.equal(ids(movePages(pages,picked,99)),'BDACE');
});

test('中英文页码分隔、范围和倒写；越界时整次选择报错', () => {
  assert.deepEqual([...selectionFromRange('1，3 - 5、4  8至6',8)], [0,2,3,4,5,6,7]);
  for (const value of ['0','2,6','3-9','0-1','-4','a','3.4','','1,']) {
    assert.throws(() => selectionFromRange(value,5));
  }
});

test('非连续删除、排序后保留书签层级，内链跟随目标，删除目标不跳到别页', () => {
  const pages=doc(), map=pageMapping(pages,[pages[4],pages[0],pages[3]]);
  const bookmarks = [{title:'A',page:0,depth:0},{title:'B',page:1},{title:'E',page:4,depth:1}];
  assert.deepEqual(remapBookmarks(bookmarks,map),[{title:'A',page:1,depth:0},{title:'E',page:0,depth:0}]);
  assert.equal(bookmarks[0].page,0);
  assert.deepEqual(remapBookmarks(bookmarks,new Map([[0,0],[1,1],[4,4]])),bookmarks);
  const nested = [...bookmarks,{title:'F',page:3,depth:2}];
  assert.deepEqual(remapBookmarks(nested,map).map(b=>b.depth),[0,0,1]);
  const model=[{type:'link',page:1},{type:'link',page:3},{type:'link',url:'https://example.com'},{type:'text',text:'x'}];
  assert.deepEqual(remapLinks(model,map),[{type:'link',page:2},model[2],model[3]]);
  assert.equal(model[0].page,1);
});

test('复制不改源文档、共用只读 PDF、批注独立；删除原件后副本继承书签',async()=>{
  const pages=doc();
  pages[0].model=[{type:'pen',points:[{x:1,y:2}]}];
  const result=duplicatePages(pages,new Set('A'),1,()=>'X');
  assert.equal(ids(result.pages),'AXBCDE');
  const copy=await materializeOrder(pages,result.pages.slice(1),{});
  assert.equal(copy.map.get(0),0);
  assert.equal(copy.pages[0].docId,'one');
  assert.equal(copy.pages[0].index,0);
  copy.pages[0].model[0].points[0].x=66;
  assert.equal(pages[0].model[0].points[0].x,1);
  assert.equal('copyOf' in copy.pages[0],false);
});

test('旋转只更新目标页坐标，旋转累计后可回到初始角度', async()=>{
  const pages=doc();
  pages[1].model=[{type:'rect',x:1,y:2,w:20,h:30}];
  const plan=turnPages(pages,new Set('B'),90);
  const result=await materializeOrder(pages,plan,{geometry,rotate:rotateModel});
  assert.deepEqual(result.pages[1].model[0],{type:'rect',x:168,y:1,w:30,h:20});
  assert.equal(result.pages[1].extraRot,90);
  assert.equal(result.pages[0].extraRot,0);
  assert.equal(turnPages(plan,new Set('B'),-90)[1].turn,0);
  assert.equal(pages[1].model[0].x,1);
});

test('拒绝空文档与重复页面 ID；旋转出错时不污染原件',async()=>{
  const pages=doc();
  await assert.rejects(materializeOrder(pages,[],{}),/至少/);
  await assert.rejects(materializeOrder(pages,[pages[0],pages[0]],{}),/重复/);
  pages[1].model=[{type:'text',text:'keep'}];
  const plan=turnPages(pages,new Set('AB'),90);
  await assert.rejects(materializeOrder(pages,plan,{geometry:()=>{throw new Error('bad page');}}),/bad page/);
  assert.equal(pages[0].extraRot,0);
  assert.equal(pages[1].model[0].text,'keep');
});

test('单一来源的删页、排序、副本、批注与旋转都不能走原始文件捷径',()=>{
  const original=doc();
  assert.ok(isOriginalLayout(original,'one',5));
  assert.ok(!isOriginalLayout(original.slice(1),'one',5));
  assert.ok(!isOriginalLayout(original.slice().reverse(),'one',5));
  for (const change of [{index:3},{model:[{}]},{extraRot:90},{docId:'two'}]) {
    assert.equal(isOriginalLayout([{...original[0],...change},...original.slice(1)],'one',5),false);
  }
});

test('书签拆分保留封面，按物理顺序且同页书签不生成空章节',()=>{
  const entries=[{page:4,title:'乙'},{page:1,title:'甲'},{page:1,title:'别名'},
    {page:2,depth:1,title:'二级'},{page:6,title:'无效'}];
  assert.deepEqual(bookmarkSections(entries,6),[
    {start:0,end:1,title:'首页与前言'},{start:1,end:4,title:'甲'},{start:4,end:6,title:'乙'}
  ]);
  assert.deepEqual(bookmarkSections([],2),[]);
  assert.deepEqual(bookmarkSections([{page:0,title:'A',depth:2}],2),[{start:0,end:2,title:'A'}]);
});
