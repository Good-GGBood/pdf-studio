import assert from "node:assert/strict";
import { test } from "node:test";
import { IDBFactory } from "../../../outputs/edit-my-pdf/pages-images-20261121/test-runtime/node_modules/fake-indexeddb/build/esm/index.js";
import { createSession, persistAnnotations, readSession } from "../src/session.ts";
import { initialPages, insertBlankPage, deletePage } from "../src/pageStructure.ts";
import { imageAnnotation } from "../src/insertImages.ts";
import type { TextAnnotation } from "../src/types.ts";

class TestStorage implements Storage {
  private records = new Map<string, string>();
  rejectAnnotations = false;
  get length() { return this.records.size; }
  clear() { this.records.clear(); }
  getItem(key: string) { return this.records.get(key) ?? null; }
  key(index: number) { return [...this.records.keys()][index] ?? null; }
  removeItem(key: string) { this.records.delete(key); }
  setItem(key: string, value: string) {
    if (this.rejectAnnotations && key.startsWith("hk-edit-my-pdf:ann:")) throw new DOMException("Test quota", "QuotaExceededError");
    this.records.set(key, value);
  }
}

test("localStorage 配额不足时使用 IndexedDB，恢复页序和超过旧容量限制的图片", async () => {
  const storage = new TestStorage();
  Object.assign(globalThis, { localStorage: storage, indexedDB: new IDBFactory() });
  const original = new Uint8Array([37, 80, 68, 70, 45]);
  const id = await createSession("quota-test.pdf", original);
  const pages = insertBlankPage({ annotations: [], pages: initialPages([{ width: 600, height: 800 }, { width: 300, height: 400 }]) }, 1, "blank").pages;
  const src = "data:image/png;base64," + "A".repeat(1_600_000);
  const image = imageAnnotation({ src, width: 320, height: 180 }, 2, { width: 300, height: 400 }, undefined, "large.png", "large-image");
  storage.rejectAnnotations = true;
  await persistAnnotations(id, [image], pages);
  assert.equal(storage.getItem(`hk-edit-my-pdf:ann:${id}`), null);
  const restored = await readSession(id);
  assert.ok(restored);
  assert.deepEqual(restored.bytes, original);
  assert.equal(restored.pages?.length, 3);
  assert.equal(restored.annotations.length, 1);
  const savedImage = restored.annotations[0];
  assert.ok(savedImage?.kind === "signature");
  assert.equal(savedImage.imageName, "large.png");
  assert.equal(savedImage.src, src);
  await Promise.all([persistAnnotations(id, [{ ...image, x: 10 }], pages), persistAnnotations(id, [{ ...image, x: 45 }], pages)]);
  const last = (await readSession(id))?.annotations[0];
  assert.ok(last?.kind === "signature"); assert.equal(last.x, 45);
});

test("旧版数组记录保持兼容；恢复不依赖重新导出原始 PDF", async () => {
  Object.assign(globalThis, { localStorage: new TestStorage(), indexedDB: new IDBFactory() });
  const mark = imageAnnotation({ src: "data:image/png;base64,dGVzdA==", width: 10, height: 10 }, 0, { width: 600, height: 800 }, undefined, "old.png", "old");
  const id = await createSession("legacy.pdf", new Uint8Array([1, 2, 3]), [mark]);
  const session = await readSession(id);
  assert.equal(session?.annotations[0]?.id, "old");
  assert.equal(session?.pages, undefined);
});

test("删除原页后稀疏页序、空白页与旧中文字体记录可以完整恢复", async () => {
  Object.assign(globalThis, { localStorage: new TestStorage(), indexedDB: new IDBFactory() });
  const text = { id: "legacy-cn", kind: "text", page: 2, text: "解决中文下载，解", fontId: "helvetica", fontSize: 18, width: 220 } as TextAnnotation;
  const original = { pages: initialPages(Array.from({ length: 3 }, () => ({ width: 612, height: 792 }))), annotations: [text] };
  const state = deletePage(insertBlankPage(original, 1, "blank"), 0);
  const id = await createSession("delete-recovery.pdf", new Uint8Array([37, 80, 68, 70]), []);
  await persistAnnotations(id, state.annotations, state.pages);
  const restored = await readSession(id);
  assert.deepEqual(restored?.pages?.map(p => p.source), [null, 1, 2]);
  const saved = restored?.annotations[0] as TextAnnotation;
  assert.equal(saved.text, text.text); assert.equal(saved.fontId, "noto-sc"); assert.equal(saved.page, 2);
});
