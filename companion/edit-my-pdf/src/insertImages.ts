import type { Point, SignatureAnnotation } from "./types.ts";

export const MAX_IMAGE_DATA_URL = 16_000_000;
export const isRasterImage = (file: Pick<File, "name" | "type">) =>
  /\.(png|jpe?g|webp)$/i.test(file.name) || /^(image\/png|image\/jpeg|image\/webp)$/.test(file.type);

export async function readInsertImage(file: File): Promise<{ src: string; width: number; height: number }> {
  if (!isRasterImage(file)) throw new Error("请选择 PNG、JPG 或 WebP 图片；图片与 PDF 请分别拖入。");
  if (file.size > 20 * 1024 * 1024) throw new Error("图片超过 20 MB，请压缩后再插入。");
  const bitmap = await createImageBitmap(file);
  try {
    if (bitmap.width * bitmap.height > 40_000_000) throw new Error("图片分辨率过大，请缩小后再插入。");
    const ratio = Math.min(1, 2048 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * ratio));
    canvas.height = Math.max(1, Math.round(bitmap.height * ratio));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("无法读取图片，请重试。");
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const src = canvas.toDataURL("image/png");
    if (src.length > MAX_IMAGE_DATA_URL) throw new Error("图片内容较大，请压缩后再插入。");
    return { src, width: canvas.width, height: canvas.height };
  } finally {
    bitmap.close();
  }
}

export function imageAnnotation(
  image: { src: string; width: number; height: number },
  page: number, size: { width: number; height: number }, point: Point | undefined, name: string, id: string,
): SignatureAnnotation {
  const factor = Math.min(1, size.width * 0.6 / image.width, size.height * 0.6 / image.height);
  const w = image.width * factor, h = image.height * factor;
  const x = Math.max(0, Math.min(size.width - w, (point?.x ?? size.width / 2) - w / 2));
  const y = Math.max(0, Math.min(size.height - h, (point?.y ?? size.height / 2) - h / 2));
  return { kind: "signature", imageName: name, id, page, src: image.src, x, y, w, h, rotation: 0 };
}
