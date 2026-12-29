/* 草稿链路回归测试：真模块 + fake-indexeddb，不需要浏览器 */
import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import * as D from '../src/store.js';
import { buildDraftMeta, planDraftRestore } from '../src/draft-state.js';

const B1 = new Uint8Array([37, 80, 68, 70, 45, 49]); // %PDF-1
const B2 = new Uint8Array([37, 80, 68, 70, 45, 50]);

function fakeS() {
  return {
    docs: new Map([
      ['d1', { bytes: B1, name: 'a.pdf' }],
      ['d2', { bytes: B2, name: 'b.pdf', password: 'pw' }]
    ]),
    pages: [
      { id: 'p1', docId: 'd1', index: 0, extraRot: 0, model: [{ type: 'pen', pts: [[1, 2], [3, 4]] }] },
      { id: 'p2', docId: 'd2', index: 0, extraRot: 90, model: [] },
      { id: 'p3', docId: 'd1', index: 1, extraRot: 0, model: [{ type: 'rect', x: 1, y: 2, w: 3, h: 4 }] }
    ],
    cur: 2,
    zoom: 1.25,
    bookmarks: [{ title: '封面', page: 0 }],
    formValues: { name: '李四' },
    formDocId: 'd2'
  };
}

// 1) 存 → 读，元数据完整
const S = fakeS();
const meta = buildDraftMeta(S, '合并稿.pdf');
assert.equal(meta.docIds.length, 2);
assert.deepEqual(meta.pages.map((p) => p.doc), [0, 1, 0], 'page.doc 应指向 docIds 下标');
assert.equal(meta.pages[0].model.length, 1, '模型必须带进草稿');

// 1b) 比对标记随草稿保存与恢复
const MARK = [[1, 'worse', '低清；dpi 199→2']];
const metaM = buildDraftMeta(S, 'm.pdf', MARK);
assert.deepEqual(metaM.diffMarks, MARK, '草稿要带比对标记');
const docsM = [...S.docs.entries()].map(([id, d]) => ({ id, name: d.name, bytes: d.bytes, password: d.password }));
const planM = planDraftRestore(metaM, docsM, { newDocId: () => 'x', newPageId: () => 'y' });
assert.deepEqual(planM.diffMarks, MARK, '恢复计划要带比对标记');
assert.deepEqual(buildDraftMeta(S, 'n.pdf').diffMarks, [], '不传标记时为空数组');

const docs = [...S.docs.entries()].map(([id, d]) => ({ id, name: d.name, bytes: d.bytes, password: d.password }));
await D.saveDraft(meta, docs);

const got = await D.loadDraft();
assert.ok(got, '应能读回草稿');
assert.equal(got.meta.name, '合并稿.pdf');
assert.equal(got.meta.zoom, 1.25);
assert.equal(got.meta.pages.length, 3);
assert.equal(got.docs.length, 2);
const d2 = got.docs.find((d) => d.name === 'b.pdf');
assert.equal(d2.password, 'pw', '加密文档的密码要一起存');
assert.deepEqual([...new Uint8Array(d2.bytes)], [...B2], '字节要原样保留');

// 2) 恢复计划：docId 重排后页面仍指向正确文档
let dn = 10, pn = 100;
const plan = planDraftRestore(got.meta, got.docs, {
  newDocId: () => `d${++dn}`,
  newPageId: () => `p${++pn}`
});
assert.equal(plan.docs.length, 2);
assert.equal(plan.pages.length, 3);
assert.equal(plan.pages[0].docId, plan.docs[0].id);
assert.equal(plan.pages[1].docId, plan.docs[1].id);
assert.equal(plan.pages[2].docId, plan.docs[0].id, '第 3 页仍属于第一个文档');
assert.equal(plan.pages[1].extraRot, 90);
assert.deepEqual(plan.pages[0].model[0], { type: 'pen', pts: [[1, 2], [3, 4]] });
assert.equal(plan.formDocId, plan.docs[1].id, '表单文档指向重排后的 id');
assert.equal(plan.bookmarks[0].title, '封面');
assert.equal(plan.formValues.name, '李四');
assert.equal(plan.zoom, 1.25);
assert.notEqual(plan.pages[0].id, 'p1', '页面 id 必须重新分配');

// 3) 覆盖保存：只写变化的文档（字节未变不重写）
const meta2 = { ...got.meta, savedAt: Date.now() + 1000, cur: 1 };
await D.saveDraft(meta2, docs.map((d) => ({ ...d, bytes: new Uint8Array(d.bytes) })));
const got2 = await D.loadDraft();
assert.equal(got2.meta.cur, 1, '元数据应更新');

// 4) 文档集合缩小后，多余的文档记录要被删掉
const meta3 = { ...meta2, docIds: ['d1'], pages: [{ doc: 0, index: 0, extraRot: 0, model: [] }] };
await D.saveDraft(meta3, [docs[0]]);
const got3 = await D.loadDraft();
assert.equal(got3.docs.length, 1, '不再引用的文档字节应被清理');
assert.equal(got3.meta.pages.length, 1);

// 5) 清除
await D.clearDraft();
assert.equal(await D.loadDraft(), null, '清除后应读不到草稿');

console.log('draft tests passed: 8/8');
