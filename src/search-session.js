import { RESULT_LIMIT, literalOffsets, findOffsets, partsFor, contextFor } from './document-search.js';

function regexPage(worker, payload, signal) {
  return new Promise((resolve, reject) => {
    const stop = () => finish(null, signal.reason);
    const timer = setTimeout(() => finish(null, new Error('正则匹配超时，请简化表达式。')), 2500);
    function finish(found, error) {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      worker.onmessage = worker.onerror = null;
      if (error) reject(error);
      else resolve(found);
    }
    signal.addEventListener('abort', stop, { once:true });
    worker.onmessage = e => finish(e.data);
    worker.onerror = e => {
      e.preventDefault();
      finish(null, new Error('正则匹配失败，请改用普通文字。'));
    };
    worker.postMessage(payload);
  });
}

// Queries own their worker and result state. Only the read-only page promises
// are shared across searches; aborted jobs never publish a partial result.
export async function scanPages({ pages, read, query, pattern, signal, progress }) {
  const worker = pattern.regex ? new Worker(new URL('./search-worker.js', import.meta.url), { type:'module' }) : null;
  const results = [], byPage = new Map();
  let readable = 0, lastPaint = performance.now();
  try {
    for (const [n, page] of pages.entries()) {
      signal.throwIfAborted();
      if (performance.now() - lastPaint > 45) {
        progress(n);
        await new Promise(resolve => setTimeout(resolve, 0));
        signal.throwIfAborted();
        lastPaint = performance.now();
      }
      const data = await read(page);
      signal.throwIfAborted();
      if (!data.text) continue;
      readable++;
      const limit = RESULT_LIMIT + 1 - results.length;
      const offsets = worker ? await regexPage(worker, { text:data.text, re:pattern.re, limit }, signal)
        : pattern.literal ? literalOffsets(data, query, limit) : findOffsets(data.text, pattern.re, limit);
      if (offsets.length >= limit) throw new Error('超过 ' + RESULT_LIMIT + ' 处，请缩小范围或细化查找词。');
      for (const offset of offsets) {
        const parts = partsFor(data, offset);
        if (!parts.length) continue;
        const k = results.length;
        const row = { k, page, parts, groups:offset.groups, ...contextFor(data, offset) };
        if (!byPage.has(page)) byPage.set(page, { page, data, rows:[] });
        byPage.get(page).rows.push(row);
        results.push(row);
      }
    }
    return { results, byPage, readable };
  } finally {
    worker?.terminate();
  }
}
