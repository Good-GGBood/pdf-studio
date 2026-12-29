import { createWorker } from 'tesseract.js';
import { makeOcrService } from './ocr-worker.js';

// 全部资源本地化：worker / wasm 核心 / 语言包都在 public 下，不依赖外网 CDN
const BASE = (import.meta.env && import.meta.env.BASE_URL) || '/';
const asset = (path) => new URL(BASE + path, location.href).href;
const LOCAL = {
  workerPath: asset('tesseract/worker.min.js'),
  corePath: asset('tesseract'),
  langPath: asset('tessdata'),
  gzip: true
};
const service = makeOcrService(createWorker, LOCAL);

/** 去掉中文字符之间被 OCR 拆出来的空格 */
function tidy(text) {
  return text
    .replace(/([\u3400-\u9fff])\s+(?=[\u3400-\u9fff])/g, '$1')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * @param {HTMLCanvasElement} canvas
 * @param {string} lang e.g. 'chi_sim+eng'
 * @param {(p:number)=>void} onProgress 0..1
 */
export async function recognize(canvas, lang, onProgress) {
  const { data } = await service.recognize(canvas, lang, onProgress);
  const words = [];
  for (const b of data.blocks || []) {
    for (const p of b.paragraphs || []) {
      for (const l of p.lines || []) {
        for (const w of l.words || []) {
          if (w.text && w.text.trim()) words.push({ text: w.text, bbox: w.bbox, confidence: w.confidence });
        }
      }
    }
  }
  return { text: tidy(data.text || ''), words };
}

export async function disposeOcr() {
  await service.dispose();
}
