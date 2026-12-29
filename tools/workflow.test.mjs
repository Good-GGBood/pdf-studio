import {test} from 'node:test';
import assert from 'node:assert/strict';
import {splitGroups, linkError, pageFileSuffix, scanRotation, levelTable, fieldDefinition} from '../src/workflow.js';
import {checkedPages} from '../src/export-scope.js';

test('invalid groups fail the entire split, never imply all pages', () => {
  for (const input of [':Cover,2:Body','1:Cover,99:Missing','2-99:End','2,,3','0:bad','1,','  ']) {
    assert.throws(()=>splitGroups(input,3), /组/);
  }
  assert.deepEqual(splitGroups('1：封面；2-3:Detail',3), [
    {idx:[0], namePart:'封面'}, {idx:[1,2],namePart:'Detail'}
  ]);
  assert.throws(()=>checkedPages('1,99',3), /超出/);
});

test('internal link targets must refer to existing pages', () => {
  for (const target of ['#0','#4','#-1','#1.5','#']) assert.ok(linkError(target,3));
  for (const target of ['#1','# 3','https://example.com/#4','']) assert.equal(linkError(target,3),'');
});

test('selection filenames describe source indexes, not count', () => {
  assert.deepEqual([[0,2],[1,2],[1]].map(pageFileSuffix), ['-p1,3','-p2-3','-p2']);
});

test('new fields use the same data types as imported PDF forms', () => {
  assert.equal(fieldDefinition({kind:'check',value:'false'}).value, false);
  assert.equal(fieldDefinition({kind:'check',value:true}).value, true);
  assert.equal(fieldDefinition({kind:'text'}).type, 'PDFTextField');
  const menu = fieldDefinition({kind:'select',options:['甲','乙'],value:'乙'});
  assert.equal(menu.type,'PDFDropdown');
  assert.deepEqual(menu.options,['甲','乙']);
  assert.equal(menu.value,'乙');
});

test('scan cleanup preserves the paper even when both quantiles are white', () => {
  for (const strength of [.6,1,1.6]) {
    for (const lo of [0,50,249,255]) {
      const lut=levelTable(lo,255,strength);
      assert.equal(lut[255],255);
      assert.ok(lut[252] >= 240);
      assert.ok(lut[20] < 40);
    }
  }
});

test('direction needs positive multiline evidence; flat and sparse pages stay upright', () => {
  const lines=Array.from({length:120},(_,i)=>i%10===3 ? 60:0);
  const columns=Array(60).fill(12);
  assert.equal(scanRotation(lines,columns),0);
  assert.equal(scanRotation(columns,lines),90);
  assert.equal(scanRotation(columns,columns),0);
  assert.equal(scanRotation([0,2],lines),0);
});
