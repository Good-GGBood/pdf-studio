import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { detectTables } from '../src/tables.js';
import { tablesToXlsx } from '../src/xlsx.js';
import { asDelimited, selectTables, tableFile, tableIndexes } from '../src/table-export.js';

const inventory = [['物品','编号','单价'],['杯子','000123','5.77'],['茶叶','123456789012345678','-35']];
const sample = [1,2].map(number=>({page:3,number,rows:inventory}));
const read = async blob => JSZip.loadAsync(await blob.arrayBuffer());

test('whitespace between grids starts a separate table while preserving page coordinates', () => {
  const cells = [20,45,70,300,325,350].flatMap(top=>[10,90].map(left=>({top,left,str:'DATA',width:32,height:12})));
  const grids = detectTables(cells);
  assert.deepEqual(grids.map(t=>[t.top,t.bottom,t.rows.length]),[[20,82,3],[300,362,3]]);
});

test('validate every selected grid; retain requested column order and sort original rows', () => {
  assert.deepEqual(tableIndexes('3，1、2-3',3,'列',true),[2,0,1]);
  assert.deepEqual(selectTables(sample,{rows:'3, 1',cols:'2,1,2'})[0].rows,[['编号','物品'],['123456789012345678','茶叶']]);
  assert.deepEqual(tableIndexes('3 - 1',3,'行'),[0,1,2]);
  for (const rows of ['0','1,99','2,bad','3.5','2:4','1-99999999']) {
    assert.throws(()=>selectTables(sample,{rows}),/行号/);
  }
  assert.throws(()=>selectTables([...sample,{page:4,number:2,rows:[['a']]}],{cols:'1,2'}),/第 4 页 · 表 2.*列号/);
  assert.throws(()=>selectTables([]),/勾选/);
});

test('combining grids requires the original header and identifies every original row', () => {
  const merged = selectTables(sample,{merge:true});
  assert.equal(merged.length,1);
  assert.deepEqual(merged[0].rows[3],[3,2,...inventory[1]]);
  assert.equal(merged[0].rows.length,5);
  assert.throws(()=>selectTables(sample,{rows:'2-3',merge:true}),/第一行/);
  assert.throws(()=>selectTables([sample[0],{...sample[1],rows:[['不同']]}],{merge:true}),/表头不同/);
  assert.equal(sample[0].rows.length,3);
});

test('CSV, clipboard and ZIP retain original page/table IDs; quoted data and formula-like text', async () => {
  const t = {page:2,number:3,rows:[['a;b','a"b','x\ry'],['=前言','-4.5',' +标签'],['@备注','-文本','007']]};
  assert.equal(asDelimited(t,';'),'"a;b";"a""b";"x\ry"\r\n\'=前言;-4.5;\' +标签\r\n\'@备注;\'-文本;007\r\n');
  assert.match(asDelimited(t,'\t'),/'=前言\t-4.5/);
  const zip = await read(await tableFile([t],{format:'zip',source:true}));
  assert.match(await zip.file('P2-表3.csv').async('string'),/# 第 2 页 · 表格 3/);
  const csv = await tableFile([t],{format:'csv',source:false});
  assert.equal((await csv.text()).startsWith('a;b,'),true);
});

test('workbooks keep long identifiers, leading zeros and literal text; no auto-filter on plain data', async () => {
  const t = {...sample[1],rows:[...inventory,['\u0001A&B','=1+2','12345678901234.56']]};
  const zip = await read(await tableFile([t],{format:'xlsx'}));
  assert.match(await zip.file('xl/workbook.xml').async('string'),/P3-表2/);
  const sheet = await zip.file('xl/worksheets/sheet1.xml').async('string');
  assert.match(sheet,/>123456789012345678<\/t>/);
  assert.match(sheet,/>12345678901234.56<\/t>/);
  assert.match(sheet,/>000123<\/t>/);
  assert.match(sheet,/<v>-35<\/v>/);
  assert.match(sheet,/>A&amp;B<\/t>/);
  assert.match(sheet,/>=1\+2<\/t>/);
  assert.doesNotMatch(sheet,/<f>|\x01/);
  const text = await read(await tableFile([t],{format:'xlsx',text:true,header:false}));
  assert.doesNotMatch(await text.file('xl/worksheets/sheet1.xml').async('string'),/<v>|<pane |<autoFilter/);
});

test('annotation note link points at the actual note, and excessive cells fail explicitly', async () => {
  const zip = await read(await tablesToXlsx([sample],null,{note:'条件'}));
  const xml = await zip.file('xl/worksheets/sheet1.xml').async('string');
  assert.match(xml,/<c r="E1"/);
  assert.match(xml,/hyperlink ref="E1"/);
  await assert.rejects(tablesToXlsx([[{rows:[['x'.repeat(32768)]]}]]),/过长/);
});
