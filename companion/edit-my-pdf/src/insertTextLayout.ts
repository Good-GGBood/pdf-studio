import { fontCss, type TextAnnotation } from "./types.ts";

export const TEXT_MARGIN = 24;
export const TEXT_LINE_HEIGHT = 1.2;
export type TextRow = { start: number; end: number };
export type TextPage = { text: string; lineEnds: number[]; x: number; y: number; width: number; height: number };
type Size = { width: number; height: number };
type Measure = (text: string) => number;
let context: CanvasRenderingContext2D | null = null;

export function needsUnicodeFont(text: string): boolean {
  return /[^\u0000-\u00ff]/u.test(text);
}

export function textMeasurer(style: Pick<TextAnnotation, "fontId" | "fontSize" | "bold" | "italic">): Measure {
  context ??= typeof document === "undefined" ? null : document.createElement("canvas").getContext("2d");
  const canvas = context;
  if (canvas) {
    canvas.font = `${style.italic ? "italic" : "normal"} ${style.bold ? 700 : 400} ${style.fontSize}px ${fontCss(style.fontId)}`;
    canvas.fontKerning = "none";
  }
  const widths = new Map<string, number>();
  return (text) => {
    let value = widths.get(text);
    if (value === undefined) {
      value = canvas?.measureText(text).width ?? [...text].length * style.fontSize;
      widths.set(text, value);
    }
    return value;
  };
}

export function boundedText(annotation: TextAnnotation, size: Size): TextAnnotation {
  const fontSize = Math.max(6, Math.min(annotation.fontSize, (size.height - TEXT_MARGIN) / TEXT_LINE_HEIGHT, (size.width - TEXT_MARGIN) / 2));
  const x = Math.max(0, Math.min(annotation.x, size.width - TEXT_MARGIN - fontSize * 2));
  const y = Math.max(0, Math.min(annotation.y, size.height - TEXT_MARGIN - fontSize * TEXT_LINE_HEIGHT));
  return { ...annotation, fontSize, x, y, width: Math.max(fontSize * 2, Math.min(annotation.width, size.width - x - TEXT_MARGIN)) };
}

export function textRows(text: string, width: number, measure: Measure): TextRow[] {
  const segments = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)];
  const rows: TextRow[] = [];
  let start = 0, index = 0, used = 0, lastBreak = -1;
  while (index < segments.length) {
    const item = segments[index]!;
    if (item.segment === "\n") {
      rows.push({ start: segments[start]?.index ?? text.length, end: item.index + 1 });
      start = ++index; used = 0; lastBreak = -1;
      continue;
    }
    const advance = measure(item.segment === "\t" ? "    " : item.segment);
    if (used + advance > width && index > start) {
      const next = lastBreak > start ? lastBreak : index;
      rows.push({ start: segments[start]!.index, end: segments[next]!.index });
      start = index = next; used = 0; lastBreak = -1;
      continue;
    }
    used += advance;
    if (/\s|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(item.segment)) lastBreak = index + 1;
    index += 1;
  }
  if (start < segments.length) rows.push({ start: segments[start]!.index, end: text.length });
  if (!rows.length || text.endsWith("\n")) rows.push({ start: text.length, end: text.length });
  return rows;
}

export function paginateText(annotation: TextAnnotation, size: Size, measure?: Measure): TextPage[] {
  const item = boundedText(annotation.autoWidth ? { ...annotation, width: size.width - annotation.x - TEXT_MARGIN } : annotation, size);
  const text = item.text.replace(/\r\n?/g, "\n");
  const width = item.width;
  // 两端各留一个像素的测量余量，避免浏览器与 PDF 字体的舍入差触发额外一行。
  const rows = textRows(text, Math.max(1, width - 2), measure ?? textMeasurer(item));
  const lineHeight = item.fontSize * TEXT_LINE_HEIGHT;
  const result: TextPage[] = [];
  let row = 0;
  while (row < rows.length) {
    const y = result.length === 0 ? item.y : TEXT_MARGIN;
    const capacity = Math.max(1, Math.floor((size.height - y - TEXT_MARGIN) / lineHeight));
    let count = Math.min(capacity, rows.length - row);
    // A textarea renders an extra empty visual row after a trailing hard newline.
    // Reserve its space so the caret and scrollbar cannot spill over a full page.
    if (count > 1 && row + count < rows.length && text[rows[row + count - 1]!.end - 1] === "\n") count -= 1;
    const subset = rows.slice(row, row + count);
    const first = subset[0]!, last = subset.at(-1)!;
    const trailingRow = last.end > last.start && text[last.end - 1] === "\n" ? 1 : 0;
    result.push({ text: text.slice(first.start, last.end), lineEnds: subset.map((r) => r.end - first.start),
      x: item.x, y, width, height: Math.min(capacity, subset.length + trailingRow) * lineHeight });
    row += subset.length;
  }
  return result;
}

export function storedTextLines(annotation: TextAnnotation): string[] | null {
  const ends = annotation.lineEnds;
  if (!ends?.length || ends.at(-1) !== annotation.text.length) return null;
  let previous = 0;
  const lines: string[] = [];
  for (const end of ends) {
    if (!Number.isInteger(end) || end < previous || end > annotation.text.length) return null;
    lines.push(annotation.text.slice(previous, end).replace(/\n$/, ""));
    previous = end;
  }
  return lines;
}
