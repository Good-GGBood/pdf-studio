import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { clearedForm, fieldValue, fieldFilled, importFormCsv } from '../src/form-data.js';
import { readForm, applyForm, setFontBuffer } from '../src/exporter.js';

const fields = [
  {name:'user', value:'张三', type:'PDFTextField'},
  {name:'ok', value:true, type:'PDFCheckBox'},
  {name:'role', value:'staff', options:['staff','manager'], type:'PDFDropdown'},
  {name:'locked', value:'fixed', readOnly:true, type:'PDFTextField'}
];
test('恢复空值和 false 不会被 PDF 预填值覆盖，只读项不参与清空', () => {
  assert.equal(fieldFilled(fields[0],{}),true);
  const changes=clearedForm(fields);
  assert.deepEqual(changes,{user:'',ok:false,role:''});
  assert.equal(fieldFilled(fields[0],changes),false);
  assert.equal(fieldFilled(fields[1],changes),false);
  assert.equal(fieldValue(fields[3],changes),'fixed');
  assert.equal(fieldFilled(fields[0],{user:'  '}),false);
});
test('保留 CSV 内嵌逗号、双引号和多行；跳过缺列、未知、只读和非法值', () => {
  const {changes,skipped}=importFormCsv('\ufeffname,value\r\nuser,"一,二\n""三"""\r\nok,NO\r\nrole,bad\r\nlocked,x\r\nmissing,1\r\nuser\r\nok,maybe',fields);
  assert.equal(skipped,5);
  assert.deepEqual({...changes},{user:'一,二\n"三"',ok:false});
  assert.throws(()=>importFormCsv('name,value\nuser,"unfinished',fields), /引号/);
});
test('真实表单：清空后导出，再次解析不再出现预填文字、勾选或下拉值',async()=>{
  setFontBuffer(await readFile('public/fonts/NotoSansSC-Regular.ttf'),'Noto Sans SC');
  const src=await readFile('public/samples/form.pdf');
  const edited=await applyForm(src,{city:'上海',agree:true},false);
  const current=await readForm(edited);
  assert.equal(current.find(f=>f.name==='city').value,'上海');
  const output=await applyForm(edited,clearedForm(current),false);
  const values=Object.fromEntries((await readForm(output)).map(f=>[f.name,f.value]));
  assert.deepEqual(values,{name:'',email:'',agree:false,city:''});
});

test('两份表单保留各自的同名字段；扁平化未修改的预填表单不留下控件',async()=>{
  const {buildPdf}=await import('../src/exporter.js');
  setFontBuffer(await readFile('public/fonts/NotoSansSC-Regular.ttf'),'Noto Sans SC');
  const src=await readFile('public/samples/form.pdf');
  const sources=new Map();
  for (const id of ['甲','乙']) sources.set(id,await applyForm(src,{name:id},false));
  const merged=await buildPdf({sources,pages:['乙','甲'].map(docId=>({docId,index:0}))});
  const fields=await readForm(merged);
  assert.deepEqual(fields.filter(f=>f.name.startsWith('name')).map(f=>f.value),['乙','甲']);
  const flat=await applyForm(src,{},true);
  assert.deepEqual(await readForm(flat),[]);
});
