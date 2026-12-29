import { parseRangeEx } from './util.js';

// A blank control means "all"; an explicit expression that selects nothing
// must never turn into a full export (or an all-page decoration).
export function checkedPages(value, count, label = '页码范围') {
  const hint = label === '文字提取范围' ? '请修正提取范围。' : '请修正范围。';
  const text = value.trim().replace(/(\d)\s*[-~]\s*(?=\d)/g, '$1-');
  for (const token of text.split(/[,，、\s]+/)) {
    if (/^\d+(?:-\d+)?$/.test(token) && token.split('-').some(n => +n < 1 || +n > count)) {
      throw new Error(label + '「' + token + '」超出 1–' + count + ' 页，' + hint);
    }
  }
  const { idxs, error } = parseRangeEx(text, count);
  if (error || !idxs.length) throw new Error(label + '：' + (error || '没有符合条件的页') + '，' + hint);
  return idxs;
}

export function outputIndexes(pages, subset) {
  if (!subset) return pages.map((_, i) => i);
  const indexes = new Map(pages.map((p,i) => [p,i]));
  const picked = subset.map(p => indexes.get(p));
  if (!picked.length || picked.includes(undefined)) throw new Error('所选页面已改变，请重新选择。');
  return picked;
}

// Settings are entered against document pages, but PDF drawing operates on
// the reindexed output. null means all, [] means no intersection.
export function projectRange(indexes, targets) {
  if (targets == null) return null;
  const match = new Set(targets);
  const local = [];
  indexes.forEach((original,i) => { if (match.has(original)) local.push(i); });
  return local.length === indexes.length ? null : local;
}

export function gutterTargets(indexes, count, text, parity) {
  const pages = checkedPages(text, count, '装订边范围');
  const filtered = pages.filter(i => parity === 'all' || i % 2 === (parity === 'odd' ? 0 : 1));
  return projectRange(indexes, filtered);
}

export function summaryRows(rows, indexes) {
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.page)) groups.set(row.page, []);
    groups.get(row.page).push(row);
  }
  return indexes.flatMap((source, i) =>
    (groups.get(source + 1) || []).map(row => ({ ...row, page:i + 1 })));
}

export function selectThumb(i, filter, data) {
  switch (filter) {
    case 'all': return true;
    case 'annot': return data.stats(i).all > 0;
    case 'bm': return data.bookmarks.some(b => b.page === i);
    case 'low': return data.low.has(i);
    case 'diff': return data.diff.has(i);
    case 'better': return data.better.has(i);
    case 'hit': return data.hits.has(i);
    case 'nopn': return data.noNumber.has(i);
    case 'nobates': return data.bates && data.misses(i);
    default: return data.stats(i).open > 0;
  }
}
