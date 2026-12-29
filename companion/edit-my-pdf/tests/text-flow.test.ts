import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { boundedText, needsUnicodeFont, paginateText, storedTextLines, textRows } from "../src/insertTextLayout.ts";
import { normalizeAnnotations } from "../src/session.ts";
import type { TextAnnotation } from "../src/types.ts";

const size = { width: 612, height: 792 };
const mark = (text: string, changes: Partial<TextAnnotation> = {}): TextAnnotation => ({
  id: "text", kind: "text", page: 0, text, x: 32, y: 32, fontId: "noto-sc", fontSize: 18,
  width: 220, height: null, autoWidth: true, color: "#000000", bold: false, italic: false,
  underline: false, align: "left", rotation: 0, ...changes,
});
const measure = (text: string) => [...text].length * 18;

test("中英文长文、空行、制表符和 CRLF 逐字保留并自动续页", () => {
  const raw = "起始标记 START\r\n" + "这是中文内容 English mixed words。\t数字123\r\n\r\n".repeat(95) + "末尾标记 END";
  const pages = paginateText(mark(raw), size, measure);
  assert.ok(pages.length > 3);
  assert.equal(pages.map(p => p.text).join(""), raw.replace(/\r\n?/g, "\n"));
  for (const [index, page] of pages.entries()) {
    assert.ok(page.x + page.width <= size.width - 24);
    assert.ok(page.y + page.height <= size.height - 24 + 1e-8);
    assert.equal(page.y, index === 0 ? 32 : 24);
    const saved = normalizeAnnotations([{ ...mark(page.text), ...page }])[0] as TextAnnotation;
    assert.ok(storedTextLines(saved));
    assert.deepEqual(saved.lineEnds, page.lineEnds);
  }
});

test("超长单词与 Unicode 字素不截断，换行索引可以复原全部原文", () => {
  const text = "https://example.com/" + "abcdef".repeat(600) + "汉字👩‍💻é".repeat(40);
  const pages = paginateText(mark(text, { autoWidth: false, width: 90 }), size, measure);
  assert.equal(pages.map(p => p.text).join(""), text);
  const boundaries = new Set([...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)].map(s => s.index));
  boundaries.add(text.length);
  const rows = textRows(text, 88, measure);
  assert.ok(rows.every(r => boundaries.has(r.start) && boundaries.has(r.end)));
});

test("靠近纸张底部与右侧的文本会限制边界并从新页顶部续写", () => {
  const original = mark("一行内容\n".repeat(16), { x: 600, y: 790, fontSize: 300 });
  const bounded = boundedText(original, size);
  assert.ok(bounded.x + bounded.width <= 588);
  assert.ok(bounded.y + bounded.fontSize * 1.2 <= 768 + 1e-8);
  const pages = paginateText(original, size, measure);
  assert.ok(pages.length > 1);
  assert.ok(pages[0]!.height > 0);
  assert.equal(pages[1]!.y, 24);
  assert.equal(pages.map(p => p.text).join(""), original.text);
});

test("空文本、尾部换行和损坏的行记录安全处理", () => {
  for (const text of ["", "\n", "\n\n", "最后一行\n", "\t a  b \n\n"]) {
    const pages = paginateText(mark(text), size, measure);
    assert.equal(pages.map(p => p.text).join(""), text);
    assert.ok(pages.length >= 1);
  }
  assert.equal(storedTextLines(mark("abc", { lineEnds: [3, 2] })), null);
  assert.equal(storedTextLines(mark("abc", { lineEnds: [1] })), null);
  assert.equal(needsUnicodeFont("plain ASCII"), false);
  for (const text of ["中文", "①", "非断连字符‑", "“引号”"]) assert.ok(needsUnicodeFont(text));
});

test("十万字长文本保持完整，排版耗时有明确上限", () => {
  const text = "长文ABC123。 ".repeat(10000);
  const before = performance.now();
  const pages = paginateText(mark(text), size, measure);
  assert.equal(pages.map(p => p.text).join(""), text);
  assert.ok(performance.now() - before < 8000);
});

test("导出使用的中文 TTF 全部字形都按偶数字节对齐，防止子集缺字", () => {
  for (const weight of ["Regular", "Bold"]) {
    const bytes = readFileSync(`public/fonts/noto-sc/NotoSansSC-${weight}.ttf`);
    const tables = new Map<string, number>();
    for (let i = 0; i < bytes.readUInt16BE(4); i++) {
      const at = 12 + 16 * i;
      tables.set(bytes.toString("ascii", at, at + 4), bytes.readUInt32BE(at + 8));
    }
    const long = bytes.readInt16BE(tables.get("head")! + 50) === 1;
    const count = bytes.readUInt16BE(tables.get("maxp")! + 4);
    for (let i = 0; i <= count; i++) {
      const offset = long ? bytes.readUInt32BE(tables.get("loca")! + i * 4) : bytes.readUInt16BE(tables.get("loca")! + i * 2) * 2;
      assert.equal(offset % 2, 0, `${weight}: glyph ${i}`);
    }
  }
});
