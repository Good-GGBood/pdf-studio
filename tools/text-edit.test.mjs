import test from 'node:test';
import assert from 'node:assert/strict';
import { textTarget, createTextEditor } from '../src/text-edit.js';
import { Annotator } from '../src/annotate.js';
import { shareDraftSave } from '../src/draft-save.js';

const items = [{ str:'学生操作手册', left:100, top:200, width:220, height:24 }];
const point = {x:310,y:210};
function setup(ask = async () => '学生测试手册') {
  const state = {page:{id:'one'}, revision:1, items, models:[], scale:1, busy:false};
  const commits=[], notices=[];
  return {state,commits,notices,edit:createTextEditor({context:()=>state,ask,
    commit:(...args)=>commits.push(args),notify:message=>notices.push(message)})};
}
test('PDF 字宽命中不依赖透明 span 的替代字体或事件 target', () => {
  const hit=textTarget(items,[],point); assert.equal(hit.text,'学生操作手册');
  assert.equal(hit.box.w,222); assert.equal(textTarget(items,[],{x:500,y:200}),null);
  for(const scale of [.37,1,2]) assert.equal(textTarget(items,[],point,scale).text,items[0].str);
  assert.equal(textTarget(items,[],{x:NaN,y:210}),null);
});
test('已改文字优先于原文，锁定对象不会被修改', () => {
  const model={type:'retext',x:99,y:199,w:222,h:30,text:'新标题',size:24};
  assert.equal(textTarget(items,[model],point).model,model);
  assert.equal(textTarget(items,[{...model,locked:true}],point),null);
});
test('命中相邻行时优先真实边界，再选较小文本块', () => {
  const small={str:'精确行',left:100,top:200,width:20,height:10};
  assert.equal(textTarget([...items,small],[],{x:110,y:205}).text,'精确行');
});
test('确认编辑提交中文；相同内容和取消不创建空撤销', async () => {
  const s=setup();assert.equal(await s.edit(point),true);assert.equal(s.commits[0][1],'学生测试手册');
  for(const value of [null,items[0].str]){const s=setup(async()=>value);assert.equal(await s.edit(point),false);assert.equal(s.commits.length,0);}
});
test('空文本允许覆盖删除，但不声称安全脱敏', async () => {
  let message='';const s=setup(async options=>{message=options.sub;return '';});
  assert.equal(await s.edit(point),true);assert.equal(s.commits[0][1],'');assert.match(message,/不.*删除底层原文/);
});
test('扫描或空白页说明 OCR，不弹空编辑框', async () => {
  const s=setup(()=>{throw Error('must not prompt');});s.state.items=[];
  assert.equal(await s.edit(point),false);assert.match(s.notices[0],/OCR/);assert.equal(s.commits.length,0);
});
test('双击的第二次事件不能重复打开或提交编辑框', async () => {
  let finish;let calls=0;const s=setup(()=>{calls++;return new Promise(resolve=>finish=resolve);});
  const first=s.edit(point);assert.equal(await s.edit(point),false);finish('新文字');await first;
  assert.equal(calls,1);assert.equal(s.commits.length,1);
});
test('换页或换文档期间取消旧提交，不写入另一页', async () => {
  for(const mutate of [s=>s.page={id:'two'},s=>s.revision++,s=>s.busy=true]){
    let finish;const s=setup(()=>new Promise(resolve=>finish=resolve));const pending=s.edit(point);mutate(s.state);finish('新文字');
    assert.equal(await pending,false);assert.equal(s.commits.length,0);assert.match(s.notices[0],/页面已变化/);
  }
});
test('预渲染及无文档不打开对话框，异常后仍能重试', async () => {
  const busy=setup();busy.state.busy=true;assert.equal(await busy.edit(point),false);
  const empty=setup();empty.state.page=null;assert.equal(await empty.edit(point),false);
  let n=0;const s=setup(async()=>{if(!n++)throw Error('dialog error');return '重试成功';});
  await assert.rejects(s.edit(point));assert.equal(await s.edit(point),true);
});
test('覆盖改字保留独立颜色、撤销和重做；重复编辑不叠加对象', async () => {
  const host={model:[],style:{color:'#e11d48'},_undo:[],_redo:[],onChange(){},paintInk(){},
    serialize(){return structuredClone(this.model);},load(m){this.model=m;},_snapshot:Annotator.prototype._snapshot};
  Annotator.prototype.addRetext.call(host,{x:99,y:199,w:222,h:30},'第一次',24,'#fff','#111827');
  assert.equal(host.model[0].color,'#111827');
  const s=setup();s.state.models=host.model;await s.edit(point);assert.equal(s.commits[0][0].model,host.model[0]);
  host._snapshot();host.model[0].text='第二次';assert.equal(host.model.length,1);
  Annotator.prototype.undo.call(host);assert.equal(host.model[0].text,'第一次');
  Annotator.prototype.redo.call(host);assert.equal(host.model[0].text,'第二次');
});
test('手动中转等待已运行的自动保存，不误报失败也不并发写入', async () => {
  let finish, calls=0;
  const save=shareDraftSave(()=>{calls++;return new Promise(resolve=>finish=resolve);});
  const auto=save();const manual=save();assert.equal(auto,manual);
  await Promise.resolve();assert.equal(calls,1);finish(true);
  assert.equal(await manual,true);
  const next=save();await Promise.resolve();assert.equal(calls,2);finish(true);await next;
});
test('自动保存异常释放共享任务，下一次仍可重试', async () => {
  let calls=0;const save=shareDraftSave(async()=>{if(!calls++)throw Error('storage');return true;});
  await assert.rejects(save(),/storage/);assert.equal(await save(),true);
});
