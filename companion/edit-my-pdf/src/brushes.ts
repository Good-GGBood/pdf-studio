import type { LineCap } from "./types.ts";

export type BrushId =
  | "pen"
  | "pencil"
  | "fountain"
  | "marker"
  | "highlighter"
  | "brush"
  | "crayon";

export type Brush = {
  id: BrushId;
  label: string;
  detail: string;
  width: number;
  opacity: number;
  cap: LineCap;
  dash: string | null;
};

export const BRUSHES: Brush[] = [
  {
    id: "pen",
    label: "签字笔",
    detail: "清晰实线",
    width: 2,
    opacity: 1,
    cap: "round",
    dash: null,
  },
  {
    id: "pencil",
    label: "铅笔",
    detail: "浅色铅笔线",
    width: 1,
    opacity: 0.72,
    cap: "round",
    dash: null,
  },
  {
    id: "fountain",
    label: "钢笔",
    detail: "流畅书写",
    width: 3,
    opacity: 0.92,
    cap: "round",
    dash: null,
  },
  {
    id: "marker",
    label: "马克笔",
    detail: "宽平笔触",
    width: 14,
    opacity: 0.88,
    cap: "square",
    dash: null,
  },
  {
    id: "highlighter",
    label: "荧光笔",
    detail: "半透明宽笔触",
    width: 24,
    opacity: 0.35,
    cap: "square",
    dash: null,
  },
  {
    id: "brush",
    label: "毛笔",
    detail: "柔和笔触",
    width: 8,
    opacity: 0.75,
    cap: "round",
    dash: null,
  },
  {
    id: "crayon",
    label: "蜡笔",
    detail: "颗粒质感",
    width: 10,
    opacity: 0.7,
    cap: "round",
    dash: "1 3.5",
  },
];

export const DASHES: { id: string; label: string; dash: string | null }[] = [
  { id: "solid", label: "实线", dash: null },
  { id: "dashed", label: "虚线", dash: "10 8" },
  { id: "dotted", label: "点线", dash: "1.5 6" },
];

const BRUSH_IDS = new Set<string>(BRUSHES.map((brush) => brush.id));

export function isBrushId(value: unknown): value is BrushId {
  return typeof value === "string" && BRUSH_IDS.has(value);
}

export function brushById(id: BrushId): Brush {
  return BRUSHES.find((brush) => brush.id === id) ?? BRUSHES[0]!;
}
