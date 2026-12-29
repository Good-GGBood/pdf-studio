import { checkedPages } from './export-scope.js';
import { rangeBrief } from './util.js';

export function splitGroups(text, count) {
  return text.split(/[,，;；]/).map((part, index) => {
    const [range, ...label] = part.split(/[:：]/);
    const namePart = label.join(':').trim();
    const title = '第 ' + (index + 1) + ' 组' + (namePart ? '「' + namePart + '」' : '');
    if (!range.trim()) throw new Error(title + '缺少页码，未生成任何文件。');
    return { namePart, idx:checkedPages(range, count, title + '页码范围') };
  });
}

export function pageFileSuffix(indexes) {
  const range = rangeBrief(indexes, Infinity);
  if (range.length <= 95) return '-p' + range;
  return '-p' + rangeBrief(indexes, 5) + '-至' + (indexes.at(-1) + 1) + '-共' + indexes.length + '页';
}

export function linkError(text, count) {
  const target = text.trim();
  if (!target.startsWith('#')) return '';
  const number = target.match(/^#\s*(\d+)$/);
  return number && +number[1] >= 1 && +number[1] <= count ? ''
    : '目标页超出范围，请输入 #1 至 #' + count + '。';
}

export function fieldDefinition(m) {
  const type = m.kind === 'check' ? 'PDFCheckBox' : m.kind === 'select' ? 'PDFDropdown' : 'PDFTextField';
  const value = m.kind === 'check' ? m.value === true || m.value === 'true' : m.value || '';
  return {type, name:m.name, value, options:m.options, created:true};
}

// Prefer keeping the page upright. Letter edges generate many short jumps
// along a line; compare concentration of ink in whole lines instead.
export function scanRotation(rows, cols) {
  const concentration = bins => {
    let score = 0, count = 0, ink = 0;
    for (const n of bins) {
      if (!n) continue;
      score += n * n;
      count++;
      ink += n;
    }
    return ink >= 100 && count >= 10 ? score / ink : 0;
  };
  const horizontal = concentration(rows), vertical = concentration(cols);
  return horizontal && vertical > horizontal * 2 ? 90 : 0;
}

export function levelTable(lo, hi, strength) {
  // With sparse ink both percentiles can land on the paper. In that case
  // scale from black instead of turning near-white pixels into dark gray.
  if (hi - lo < 32) lo = 0;
  const span = Math.max(1, hi - lo);
  const lut = new Uint8ClampedArray(256);
  for (let v=0; v<256; v++) {
    const raw = (v - lo) * 255 / span;
    lut[v] = v >= Math.max(hi, 240) ? 255 : Math.round(v + (raw - v) * strength);
  }
  return lut;
}
