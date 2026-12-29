import test from 'node:test';
import assert from 'node:assert/strict';
import { Annotator } from '../src/annotate.js';
import { createPdfPicker } from '../src/open-files.js';

test('多行改字预览与 PDF 导出一致，不裁掉原框以下的新文字', () => {
  const lines=[];
  const ctx={save(){},restore(){},fillRect(){},beginPath(){},rect(){},
    clip(){throw Error('长文本被原文字框裁切');},measureText(text){return {width:text.length*10};},
    fillText(text,x,y){lines.push({text,x,y});}};
  Annotator.prototype._paintRetext.call({}, {x:0,y:0,w:100,h:14,size:14,color:'#111',text:'第一行\n第二行'},ctx);
  assert.deepEqual(lines.map(x=>x.text),['第一行','第二行']);
  assert.ok(lines[1].y>14);
});

function fixture(open = async () => {}) {
  class Input extends EventTarget { value='';files=[];click(){this.clicks++;}clicks=0; }
  const input=new Input(),calls=[],errors=[],states=[];
  const pick=createPdfPicker({input,hasDocument:()=>true,open:async(...args)=>{calls.push(args);await open(...args);},onBusy:v=>states.push(v),fail:e=>errors.push(e)});
  const select=async()=>{input.files=[{name:'sample.pdf'}];input.dispatchEvent(new Event('change'));await new Promise(resolve=>setImmediate(resolve));};
  return {input,pick,select,calls,errors,states};
}
test('取消合并再点打开不会意外追加页，即使浏览器没有 cancel 事件', async () => {
  for(const cancel of [true,false]) {
    const f=fixture();f.pick('append');if(cancel)f.input.dispatchEvent(new Event('cancel'));
    f.pick('open');await f.select();assert.equal(f.calls[0][1],false);
  }
});
test('正常合并只作用于本次选择，随后打开仍替换文档', async () => {
  const f=fixture();f.pick('append');await f.select();assert.equal(f.calls[0][1],true);
  f.pick('open');await f.select();assert.equal(f.calls[1][1],false);assert.deepEqual(f.states,[true,false,true,false]);
});
test('合并意图在同步打开选择器之前设置，避免重入时读到旧模式', async () => {
  const f=fixture();f.input.click=()=>{f.input.files=[{}];f.input.dispatchEvent(new Event('change'));};
  f.pick('append');await new Promise(resolve=>setImmediate(resolve));assert.equal(f.calls[0][1],true);
});
test('导入期间不重复开启选择器，失败后可重试同一个文件', async () => {
  let finish;const f=fixture(()=>new Promise((resolve,reject)=>finish=reject));
  f.pick('open');const waiting=f.select();assert.equal(f.pick('append'),false);assert.equal(f.input.clicks,1);
  finish(Error('invalid PDF'));await waiting;assert.equal(f.errors.length,1);assert.equal(f.input.value,'');
  assert.equal(f.pick('open'),true);
});
