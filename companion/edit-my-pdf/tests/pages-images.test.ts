import assert from "node:assert/strict";
import { test } from "node:test";
import { PDFDocument, degrees, rgb } from "pdf-lib";
import { initialPages, insertBlankPage, applyPageEntries, normalizePageEntries } from "../src/pageStructure.ts";
import { imageAnnotation, isRasterImage, readInsertImage } from "../src/insertImages.ts";
import { normalizeAnnotations } from "../src/session.ts";
import type { Annotation, PatchAnnotation } from "../src/types.ts";

test("中间连续插页会移动批注与原文定位，且不改写之前的撤销快照", () => {
  const pages = initialPages([{ width: 612, height: 792 }, { width: 400, height: 300 }]);
  const patch = { id: "patch", kind: "patch", page: 1, sourceId: "1:text:12:28:60" } as PatchAnnotation;
  const original = { pages, annotations: [patch] as Annotation[] };
  const one = insertBlankPage(original, 1, "blank-a");
  const two = insertBlankPage(one, 2, "blank-b");
  assert.deepEqual(two.pages.map((p) => p.source), [0, null, null, 1]);
  assert.equal(two.annotations[0]!.page, 3);
  assert.equal((two.annotations[0] as PatchAnnotation).sourceId, "3:text:12:28:60");
  assert.equal(patch.page, 1);
  assert.equal(original.pages.length, 2);
  assert.equal(one.annotations[0]!.page, 2);
  assert.deepEqual(two.pages[1], { id: "blank-a", source: null, width: 612, height: 792 });
});

test("导出插页保留原页面对象、旋转与不同纸张尺寸", async () => {
  const doc = await PDFDocument.create();
  const first = doc.addPage([612, 792]); first.drawText("ORIGINAL-FIRST", { x: 32, y: 720, color: rgb(0, 0, 0) });
  const last = doc.addPage([300, 400]); last.setRotation(degrees(90));
  const firstRef = first.ref, lastRef = last.ref;
  const state = insertBlankPage({ pages: initialPages([{ width: 612, height: 792 }, { width: 400, height: 300 }]), annotations: [] }, 1, "blank");
  applyPageEntries(doc, state.pages);
  assert.equal(doc.getPageCount(), 3);
  assert.equal(doc.getPage(0).ref, firstRef);
  assert.equal(doc.getPage(2).ref, lastRef);
  assert.deepEqual(doc.getPage(1).getSize(), { width: 612, height: 792 });
  const restored = await PDFDocument.load(await doc.save());
  assert.equal(restored.getPageCount(), 3);
  assert.equal(restored.getPage(2).getRotation().angle, 90);
  assert.deepEqual(restored.getPage(2).getSize(), { width: 300, height: 400 });
});

test("页面记录拒绝损坏、重号或越界原页，旧批注仍可读取", async () => {
  assert.throws(() => normalizePageEntries([{ id: "a", source: -1, width: 612, height: 792 }]));
  assert.throws(() => normalizePageEntries([{ id: "a", source: null, width: NaN, height: 792 }]));
  const doc = await PDFDocument.create(); doc.addPage(); doc.addPage();
  assert.throws(() => applyPageEntries(doc, [{ id: "a", source: 2, width: 612, height: 792 }]));
  assert.deepEqual(normalizeAnnotations([]), []);
});

test("插图保持长宽比、透明 PNG 数据和页码，限制在目标页面内", () => {
  const image = { src: "data:image/png;base64,dGVzdA==", width: 1200, height: 300 };
  const mark = imageAnnotation(image, 2, { width: 600, height: 800 }, { x: 590, y: 790 }, "test.png", "image");
  assert.equal(mark.page, 2); assert.equal(mark.w / mark.h, 4); assert.equal(mark.imageName, "test.png");
  assert.ok(mark.x >= 0 && mark.x + mark.w <= 600); assert.ok(mark.y >= 0 && mark.y + mark.h <= 800);
  assert.equal(normalizeAnnotations([mark])[0]?.id, "image");
  assert.equal(normalizeAnnotations([{ ...mark, src: "https://external.invalid/test.png" }]).length, 0);
});

test("支持 PNG/JPEG/WebP 与无 MIME 图片；拒绝 PDF 混入和超大图片", async () => {
  for (const name of ["test.PNG", "test.jpg", "test.jpeg", "test.webp"]) assert.ok(isRasterImage({ name, type: "" }));
  assert.ok(isRasterImage({ name: "unknown", type: "image/jpeg" }));
  assert.equal(isRasterImage({ name: "file.pdf", type: "application/pdf" }), false);
  await assert.rejects(readInsertImage(new File(["pdf"], "file.pdf", { type: "application/pdf" })), /分别拖入/);
  const big = new File([new Uint8Array(20 * 1024 * 1024 + 1)], "large.png", { type: "image/png" });
  await assert.rejects(readInsertImage(big), /20 MB/);
});
