import { needsUnicodeFont } from "./insertTextLayout.ts";
import { publicUrl } from "./data/product.ts";
import type { TextAnnotation } from "./types.ts";

/** Also runs at export, so old sessions and a later font selection cannot break Chinese. */
export function withSupportedTextFont(annotation: TextAnnotation): TextAnnotation {
  return annotation.fontId !== "noto-sc" && needsUnicodeFont(annotation.text)
    ? { ...annotation, fontId: "noto-sc" }
    : annotation;
}

const fontBytes = new Map<string, Promise<Uint8Array>>();
export function loadInsertedCjkFont(bold: boolean): Promise<Uint8Array> {
  const url = publicUrl(`fonts/noto-sc/NotoSansSC-${bold ? "Bold" : "Regular"}.ttf`);
  let pending = fontBytes.get(url);
  if (!pending) {
    pending = fetch(url).then(async (response) => {
      if (!response.ok) throw new Error("中文字体加载失败，请重试下载。");
      return new Uint8Array(await response.arrayBuffer());
    });
    fontBytes.set(url, pending);
    void pending.catch(() => fontBytes.delete(url));
  }
  return pending;
}
