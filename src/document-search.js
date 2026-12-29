// Text positions are UTF-16 offsets, like RegExp indices and PDF.js strings.
// Keep a common map for preview, annotation, and literal replacement.
export const RESULT_LIMIT = 20000;

export function indexText(items) {
  const starts = [];
  let text = '';
  items.forEach((item, i) => {
    if (i) {
      const prev = items[i - 1];
      if (prev.hasEOL || Math.abs(item.sourceY - prev.sourceY) > 2) text += '\n';
      else if (item.sourceX - prev.sourceX - prev.width > Math.max(1, prev.height / 4)) text += ' ';
    }
    starts.push(text.length);
    text += item.str;
  });
  return { text, starts, items };
}

export function createPageIndex(read) {
  const cache = new Map();
  return {
    get(spec) {
      const key = spec.docId + ':' + spec.index + ':' + spec.extraRot;
      if (!cache.has(key)) {
        const pending = read(spec).then(indexText).catch(error => {
          if (cache.get(key) === pending) cache.delete(key);
          throw error;
        });
        cache.set(key, pending);
      }
      return cache.get(key);
    },
    clear() { cache.clear(); }
  };
}

export function searchPages(count, page, selected, scope) {
  if (scope === 'page') return [page];
  if (scope === 'sel') return [...selected].filter(i => i >= 0 && i < count).sort((a, b) => a - b);
  return Array.from({ length:count }, (_, i) => i);
}

export function compileQuery(query, mode) {
  const literal = mode === 'literal';
  const q = literal ? query : query.trim();
  if (!q.trim()) throw new Error('请输入要查找的文字。');
  const end = q.lastIndexOf('/');
  if (!literal && q.startsWith('/') && end > 1) {
    const flags = q.slice(end + 1);
    if (/[^gimsu]/.test(flags) || new Set(flags).size !== flags.length) {
      throw new Error('正则标志仅支持 g、i、m、s、u，每种只能写一次。');
    }
    try {
      return { regex:true, re:new RegExp(q.slice(1, end), flags.includes('g') ? flags : 'g' + flags) };
    } catch {
      throw new Error('正则表达式有误，请检查括号、转义符和量词。');
    }
  }
  const phrase = !literal && (/^"(.+)"$/.exec(q) || /^“(.+)”$/.exec(q));
  let pattern = (phrase ? phrase[1] : q).replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
  if (phrase) pattern = pattern.replace(/\s+/g, '\\s+');
  // Preserve Chinese substring discovery; Latin/number/underscore form words.
  if (!phrase && mode.includes('word')) pattern = '(?<![\\w])' + pattern + '(?![\\w])';
  return { literal, phrase:!!phrase, re:new RegExp(pattern, literal || mode.includes('case') ? 'g' : 'gi') };
}

// matchAll advances by code point for zero-width /u matches; don't turn
// assertions into fictitious hits or zero-sized annotations.
export function findOffsets(text, re, limit) {
  const found = [];
  for (const m of text.matchAll(re)) {
    if (!m[0].length) continue;
    found.push({ at:m.index, len:m[0].length, groups:m.slice(1) });
    if (found.length >= limit) break;
  }
  return found;
}

export function literalOffsets(page, query, limit) {
  if (!query) return [];
  const found = [];
  for (const [i, item] of page.items.entries()) {
    const str = item.str;
    for (let at = str.indexOf(query); at >= 0; at = str.indexOf(query, at + query.length)) {
      found.push({ at:page.starts[i] + at, len:query.length, groups:[] });
      if (found.length >= limit) return found;
    }
  }
  return found;
}

// Estimate proportional glyph advances once per text item and normalize them
// to its actual PDF width. Mixed CJK/Latin text is not a fixed-width grid.
export function advancesFor(str, measure) {
  const stops = [0];
  let width = 0;
  for (const char of str) {
    if (char.length > 1) stops.push(width);
    width += measure(char);
    stops.push(width);
  }
  return stops.map((v, i) => width ? v / width : i / str.length);
}

function positions(item) {
  if (!item.positions && typeof document !== 'undefined') {
    const ctx = measureContext ||= document.createElement('canvas').getContext('2d');
    ctx.font = '100px ' + (item.font || 'sans-serif');
    const widths = new Map();
    item.positions = advancesFor(item.str, ch => {
      if (!widths.has(ch)) widths.set(ch, ctx.measureText(ch).width);
      return widths.get(ch);
    });
  }
  return item.positions;
}
let measureContext;

export function partsFor(page, { at, len }) {
  const { items, starts } = page;
  let l = 0, r = items.length;
  while (l < r) {
    const mid = (l + r) >> 1;
    if (starts[mid] <= at) l = mid + 1;
    else r = mid;
  }
  const parts = [];
  for (let i = Math.max(0, l - 1); i < items.length && starts[i] < at + len; i++) {
    const n = items[i].str.length;
    const start = Math.max(0, at - starts[i]), end = Math.min(n, at + len - starts[i]);
    if (end <= start) continue;
    const stops = start === 0 && end === n ? null : positions(items[i]);
    const left = stops?.[start] ?? start / n, right = stops?.[end] ?? end / n;
    if (right > left) parts.push({ i, start, end, left, right });
  }
  return parts;
}

export function contextFor(page, offset) {
  const { at, len } = offset;
  return {
    before:page.text.slice(Math.max(0, at - 18), at),
    hit:page.text.slice(at, at + len),
    after:page.text.slice(at + len, at + len + 18)
  };
}

export function resultCsv(results) {
  const cell = value => {
    let s = String(value);
    if (/^\s*[=+\-@]/.test(s)) s = "'" + s;
    return '"' + s.replace(/"/g, '""') + '"';
  };
  const lines = ['序号,页码,匹配文字,上下文,捕获组'];
  results.forEach(({ page, before, hit, after, groups }, i) => {
    const captures = groups.map((v, n) => '$' + (n + 1) + '=' + (v ?? '')).join(' · ');
    lines.push([i + 1, page + 1, hit, before + hit + after, captures].map(cell).join(','));
  });
  return '\ufeff' + lines.join('\r\n');
}
