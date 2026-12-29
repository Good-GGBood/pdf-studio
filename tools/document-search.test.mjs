import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  advancesFor, indexText, partsFor, compileQuery, findOffsets, createPageIndex,
  searchPages, resultCsv, literalOffsets, RESULT_LIMIT
} from '../src/document-search.js';
import { planSearchEdits } from '../src/search-edits.js';
import { scanPages } from '../src/search-session.js';
import { csvRecords } from '../src/form-data.js';

const item = (str, sourceX = 0, sourceY = 100) =>
  ({ str, sourceX, sourceY, left:sourceX, top:100-sourceY, width:str.length*10, height:10 });
const page = indexText([item('PDF'), item('Studio',40), item('PDF Studio',0,80)]);
const search = (query, mode = 'any', data = [page], signal = new AbortController().signal) =>
  scanPages({ pages:data.map((_,i) => i), read:i => data[i], pattern:compileQuery(query,mode),
    query, signal, progress() {} });

test('non-contiguous items, line breaks, and a phrase across item boundaries', async () => {
  assert.equal(page.text, 'PDF Studio\nPDF Studio');
  const {results} = await search('“studio pdf”','word');
  assert.equal(results.length, 1);
  assert.deepEqual(results[0].parts.map(p => [p.i,p.start,p.end]), [[1,0,6],[2,0,3]]);
  assert.equal(results[0].hit, 'Studio\nPDF');
  assert.equal((await search('PDF Studio','literal')).results.length, 1);
  assert.equal((await search('PDF Studio')).results.length, 2);
  assert.equal(literalOffsets(page,'',10).length, 0);
  assert.deepEqual(partsFor(page,{at:3,len:1}), []);
});

test('case, word, literal metacharacters, regex flags, groups and unicode zero-width', async () => {
  const data = [indexText([item('pdf PDF pdfX /pdf/i .+?[[中文')])];
  assert.equal((await search('PDF','wordcase',data)).results.length, 1);
  assert.equal((await search('pdf','word',data)).results.length, 3);
  assert.equal((await search('.+?[[','any',data)).results.length, 1);
  assert.equal((await search('/pdf/i','literal',data)).results.length, 1);
  assert.throws(() => compileQuery('/pdf/ii','any'), /标志/);
  assert.throws(() => compileQuery('/pdf/z','any'), /标志/);
  assert.throws(() => compileQuery('/[/','any'), /正则/);
  assert.deepEqual(findOffsets('😃ab', /(?=.)/gu, 100), []);
  assert.deepEqual(findOffsets('😃ab', compileQuery('/(A)(B)/iu','case').re, 10),
    [{at:2,len:2,groups:['a','b']}]);
});

test('empty selection is not an alias for all pages or the current page', () => {
  assert.deepEqual(searchPages(4,1,new Set(),'sel'), []);
  assert.deepEqual(searchPages(4,1,new Set([3,2]),'sel'), [2,3]);
  assert.deepEqual(searchPages(4,1,new Set([3]),'page'), [1]);
  assert.deepEqual(searchPages(4,1,new Set([3]),'all'), [0,1,2,3]);
});

test('share pending extraction, retry errors, invalidate by rotation and source', async () => {
  let calls = 0;
  const cache = createPageIndex(async () => {
    if (++calls === 1) throw new Error('读取失败');
    return [item('OK')];
  });
  const spec = {docId:'a',index:0,extraRot:0};
  const bad = cache.get(spec);
  assert.equal(cache.get(spec),bad);
  await assert.rejects(bad);
  assert.equal((await cache.get(spec)).text,'OK');
  await cache.get({...spec,id:'duplicate'});
  await cache.get({...spec,docId:'b'});
  await cache.get({...spec,extraRot:90});
  cache.clear();
  await cache.get(spec);
  assert.equal(calls,5);
});

test('more than 200 results remain addressable, never silently truncate an edit', async () => {
  const data = [indexText([item('ab'.repeat(250))]),page];
  const result = await search('a','any',data);
  assert.equal(result.results.length,250);
  assert.equal(result.byPage.get(0).rows[249].k,249);
  await assert.rejects(search('a','any',[indexText([item('a'.repeat(RESULT_LIMIT + 1))])]),/缩小范围/);
  const ctrl = new AbortController();
  const pending = search('b','any',data,ctrl.signal);
  ctrl.abort();
  await assert.rejects(pending,{ name:'AbortError' });
});

test('proportional advances map mixed fonts, search marks and edits to the same offsets', async () => {
  const line = item('中ii');
  line.positions = advancesFor(line.str, c => c === '中' ? 2 : 1);
  const {results,byPage} = await search('ii','literal',[indexText([line])]);
  const pages = [{model:[]}];
  const edits = planSearchEdits(results,byPage,pages,'ABC');
  assert.equal(edits.changed,1);
  const [m] = edits.staged.get(0).additions;
  assert.deepEqual([m.x,m.w,m.text],[15,15,'ABC']);
  assert.equal(pages[0].model.length,0);
  assert.equal(planSearchEdits(results,byPage,[{model:[m]}],'ABC').changed,0);
  assert.deepEqual(advancesFor('a😃', () => 1),[0,0.5,0.5,1]);
});

test('batch highlighter skips exact duplicates, not longer hits with the same start', async () => {
  const {results,byPage} = await search('PDF Studio');
  const pages = [{ model:[] }];
  const batch = planSearchEdits(results,byPage,pages,null);
  assert.equal(batch.changed,2);
  const marks = batch.staged.get(0).additions;
  assert.equal(marks.length,3);
  assert.equal(marks.map(m => m.text).join('').replace(/\s/g,''),'PDFStudioPDFStudio');
  pages[0].model = marks;
  assert.equal(planSearchEdits(results,byPage,pages,null).changed,0);
  const shorter = await search('PD');
  assert.equal(planSearchEdits(shorter.results,shorter.byPage,pages,null).changed,2);
  const rotated = await search('a','literal',[indexText([item('a')]),indexText([{...item('a'),angle:1.57}])]);
  const untouched = [{model:[]},{model:[]}];
  assert.throws(() => planSearchEdits(rotated.results,rotated.byPage,untouched,''),/旋转/);
  assert.deepEqual(untouched,[{model:[]},{model:[]}]);
});

test('CSV keeps whole records, captures and text, neutralizes formula starts', () => {
  const csv = resultCsv([{page:2,before:' @',hit:'=1,"二"\n行',after:' foo',groups:['张三','x,y']}]);
  assert.equal(csv.charCodeAt(0),0xfeff);
  const [,r] = csvRecords(csv);
  assert.deepEqual(r,['1','3',"'=1,\"二\"\n行","' @=1,\"二\"\n行 foo",'$1=张三 · $2=x,y']);
});
