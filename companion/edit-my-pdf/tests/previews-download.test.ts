import assert from "node:assert/strict";
import { test } from "node:test";
import { PDFDocument, degrees } from "pdf-lib";
import { applyPageEntries, deletePage, initialPages, insertBlankPage, normalizePageEntries, validatePageSources } from "../src/pageStructure.ts";
import { withSupportedTextFont } from "../src/insertTextFont.ts";
import { normalizeAnnotations } from "../src/session.ts";
import { PdfOutputCache, SupersededPdfOutput } from "../src/pdfOutputCache.ts";
import type { Annotation, PatchAnnotation, TextAnnotation } from "../src/types.ts";

test("删除原页/空白页移除该页批注、重排页码与 patch ID，不修改撤销前像", async () => {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]); doc.addPage([400, 300]);
  const last = doc.addPage([300, 400]); last.setRotation(degrees(90));
  const original = { pages: initialPages([{ width: 612, height: 792 }, { width: 400, height: 300 }, { width: 400, height: 300 }]),
    annotations: [{ id: "first", kind: "text", page: 0 }, { id: "last", kind: "patch", page: 2, sourceId: "2:text:12" }] as Annotation[] };
  const inserted = insertBlankPage(original, 1, "blank");
  const one = deletePage(inserted, 0);
  const two = deletePage(one, 1);
  assert.deepEqual(two.pages.map(p => p.source), [null, 2]);
  assert.equal(two.annotations.length, 1);
  assert.equal(two.annotations[0]!.page, 1);
  assert.equal((two.annotations[0] as PatchAnnotation).sourceId, "1:text:12");
  assert.equal(original.annotations[1]!.page, 2);
  assert.equal(inserted.pages.length, 4);
  assert.equal(inserted.annotations.length, 2);
  applyPageEntries(doc, two.pages);
  assert.equal(doc.getPageCount(), 2);
  assert.equal(doc.getPage(1).ref, last.ref);
  assert.equal(doc.getPage(1).getRotation().angle, 90);
  assert.deepEqual(doc.getPage(0).getSize(), { width: 612, height: 792 });
  const restored = await PDFDocument.load(await doc.save());
  assert.equal(restored.getPageCount(), 2);
  assert.equal(restored.getPage(1).getRotation().angle, 90);
  const only = deletePage(two, 0);
  assert.deepEqual(only.pages.map(p => p.source), [2]);
  assert.throws(() => deletePage(only, 0), /至少保留一页/);
  assert.throws(() => deletePage(two, 2), /无效/);
});

test("允许删除全部原页后保留空白页；拒绝重号/倒序/越界原页", async () => {
  const doc = await PDFDocument.create(); doc.addPage();
  const blank = insertBlankPage({ pages: initialPages([{ width: 612, height: 792 }]), annotations: [] }, 1, "blank");
  applyPageEntries(doc, deletePage(blank, 0).pages);
  assert.equal(doc.getPageCount(), 1);
  assert.equal(normalizePageEntries([{ id: "last", source: 5, width: 600, height: 800 }])[0]!.source, 5);
  assert.throws(() => validatePageSources([{ id: "bad", source: 5, width: 600, height: 800 }], 5));
  for (const sources of [[1, 1], [2, 0]]) assert.throws(() => normalizePageEntries(sources.map((source, i) => ({ id: String(i), source, width: 600, height: 800 }))));
});

test('旧记录和手动西文字体选择中的“解”在恢复与导出时自动使用中文字体', () => {
  const old = { id: "legacy", kind: "text", page: 0, text: "解决中文下载问题，解 END-EXPORT", fontId: "helvetica", fontSize: 18, width: 400 } as TextAnnotation;
  for (const fontId of ["helvetica", "times", "courier"] as const) {
    const changed = { ...old, fontId };
    assert.equal(withSupportedTextFont(changed).fontId, "noto-sc");
    const restored = normalizeAnnotations([changed])[0] as TextAnnotation;
    assert.equal(restored.fontId, "noto-sc");
    assert.equal(restored.text, old.text);
    assert.equal(changed.fontId, fontId);
  }
  const latin = { ...old, text: "English only" };
  assert.equal(withSupportedTextFont(latin), latin);
});

test("同一快照的预览与下载合并导出，失败可重试", async () => {
  const cache = new PdfOutputCache<object>(); const key = {}; let builds = 0;
  const build = async () => { builds++; return new Uint8Array([37, 80, 68, 70]); };
  const [preview, download] = await Promise.all([cache.get(key, build, () => true), cache.get(key, build, () => true)]);
  assert.equal(builds, 1); assert.deepEqual(preview, download);
  const retry = {};
  await assert.rejects(cache.get(retry, async () => { throw new Error("font temporarily unavailable"); }, () => true));
  assert.deepEqual(await cache.get(retry, build, () => true), preview);
  assert.equal(builds, 2);
  await assert.rejects(cache.get(retry, build, () => false), SupersededPdfOutput);
});

test("串行生成预览，跳过已过期的排队任务并拒绝旧内容下载", async () => {
  const cache = new PdfOutputCache<string>(); let current = "first";
  let release!: (bytes: Uint8Array) => void;
  const gate = new Promise<Uint8Array>(resolve => { release = resolve; });
  const built: string[] = [];
  const first = cache.get("first", async () => { built.push("first"); return gate; }, () => current === "first");
  await Promise.resolve();
  current = "obsolete";
  const skipped = cache.get("obsolete", async () => { built.push("obsolete"); return new Uint8Array([2]); }, () => current === "obsolete");
  current = "latest";
  const last = cache.get("latest", async () => { built.push("latest"); return new Uint8Array([3]); }, () => current === "latest");
  release(new Uint8Array([1]));
  const results = await Promise.allSettled([first, skipped, last]);
  assert.equal(results[0]!.status, "rejected"); assert.equal(results[1]!.status, "rejected");
  assert.equal(results[2]!.status, "fulfilled"); assert.deepEqual(built, ["first", "latest"]);
});
