import { csvRecords } from './form-data.js';

// Depth is zero-based in the editor and PDF writer. A branch is the
// contiguous run of rows deeper than its first entry.
export function branchEnd(rows, i) {
  let end = i + 1;
  while (end < rows.length && (rows[end].depth || 0) > (rows[i].depth || 0)) end++;
  return end;
}

export function normalizeTree(rows) {
  let prev = -1;
  return rows.map(row => {
    prev = Math.max(0,Math.min(4,prev+1,Math.trunc(row.depth) || 0));
    return {...row,depth:prev};
  });
}

export function relocate(rows, from, target, mode) {
  if (!rows[from] || (!rows[target] && mode !== 'last')) throw new Error('书签已改变，请重新选择。');
  const end = branchEnd(rows,from);
  if (mode !== 'last' && target >= from && target < end) throw new Error('不能将书签移入自身或它的子目录。');
  const slot = mode === 'last' ? rows.length : mode === 'before' ? target : branchEnd(rows,target);
  const depth = mode === 'last' ? 0 : (rows[target].depth || 0) + (mode === 'child' ? 1 : 0);
  const delta = depth - (rows[from].depth || 0);
  const moving = rows.slice(from,end).map(row => ({...row,depth:(row.depth || 0)+delta}));
  if (moving.some(row => row.depth > 4)) throw new Error('最多支持五级目录，请先调整子书签。');
  const rest = rows.slice(0,from).concat(rows.slice(end));
  const index = slot > from ? slot - moving.length : slot;
  return {rows:[...rest.slice(0,index),...moving,...rest.slice(index)],index};
}

export function moveBranch(rows, i, action) {
  const level = rows[i]?.depth || 0;
  const next = branchEnd(rows,i);
  let prior = i-1;
  while (prior >= 0 && (rows[prior].depth || 0) > level) prior--;
  if (action === 'out') {
    if (!level) throw new Error('已经是顶层书签。');
    while (prior >= 0 && (rows[prior].depth || 0) >= level) prior--;
    return relocate(rows,i,prior,'after');
  }
  if (action === 'down') {
    if (!rows[next] || (rows[next].depth || 0) !== level) throw new Error('没有下一个同级书签。');
    return relocate(rows,i,next,'after');
  }
  if (!rows[prior] || (rows[prior].depth || 0) !== level) throw new Error('没有上一个同级书签。');
  return relocate(rows,i,prior,action === 'in' ? 'child' : 'before');
}

export function removeEntry(rows,i) {
  const end = branchEnd(rows,i);
  return [...rows.slice(0,i), ...rows.slice(i+1,end).map(row => ({...row,depth:row.depth-1})), ...rows.slice(end)];
}

// Reject the whole import on a bad row. Never clamp a bad destination to
// the front/back cover or silently discard a row.
export function parseBookmarks(text, count, offset = 0) {
  if (!Number.isSafeInteger(offset)) throw new Error('页码偏移必须为整数。');
  const rows = [];
  function add(line, title, page, depth) {
    const problem = message => { throw new Error('第 ' + line + ' 行：' + message); };
    title = String(title ?? '').trim();
    if (!title) problem('请填写书签标题。');
    if (!/^\d+$/.test(String(page).trim())) problem('需要数字页码。');
    const n = Number(page) + offset;
    if (n < 1 || n > count) problem('目标页 ' + n + ' 超出 1–' + count + ' 页。');
    if (!Number.isInteger(depth) || depth < 0 || depth > 4) problem('目录层级应为 1–5。');
    if (depth > (rows.length ? rows[rows.length-1].depth+1 : 0)) problem('缺少上级书签，请检查缩进或层级。');
    if (rows.length >= 10000) problem('一次最多导入 10000 条书签。');
    rows.push({title,page:n-1,depth});
  }
  text = text.replace(/^\ufeff/,'');
  if (/^\s*(?:序号\s*,\s*层级\s*,\s*标题\s*,\s*页码|标题\s*,\s*页码)(?:\s*,\s*层级)?\s*$/m.test(text.split(/\r?\n/).find(line => line.trim()) || '')) {
    const [header,...records] = csvRecords(text);
    const col = field => header.findIndex(name => name.trim() === field);
    records.forEach((record,i) => {
      if (record.length !== header.length) throw new Error('第 ' + (i+2) + ' 行：CSV 列数与表头不符。');
      let title = record[col('标题')];
      if (col('序号') !== -1) title = title.replace(/^'(?='*\s*[=+@-])/,'');
      add(i+2,title,record[col('页码')],col('层级') < 0 ? 0 : +record[col('层级')]-1);
    });
  } else {
    for (const [index,raw] of text.split(/\r\n?|\n/).entries()) {
      const line = raw.trim();
      if (!line || /^# 目录 · /.test(line)) continue;
      const indent = raw.match(/^\s*/)[0].replace(/[\t　]/g,'  ').length;
      const md = line.match(/^-\s*第\s*(\d+)\s*页\s+(.+)$/);
      if (md) { add(index+1,md[2],md[1],Math.floor(indent/2)); continue; }
      // Scan the suffix once. Dotted leaders can be very long; a single
      // decimal point in a version or section number isn't a separator.
      let prefix = line;
      const chinese = prefix.endsWith('页');
      if (chinese) prefix = prefix.slice(0,-1).trimEnd();
      let at = prefix.length;
      while (at && /\d/.test(prefix[at-1])) at--;
      const page = prefix.slice(at);
      let head = prefix.slice(0,at);
      const invalid = () => { throw new Error('第 ' + (index+1) + ' 行：请用空格分隔标题和页码，如「绪论 3」。'); };
      if (!page) invalid();
      const marker = head.trimEnd();
      if (chinese) {
        if (!marker.endsWith('第')) invalid();
        head = marker.slice(0,-1);
      } else if (/[\s.·…]p\.?$/i.test(marker)) {
        head = marker.replace(/p\.?$/i,'');
      }
      let end = head.length;
      while (end && /[\s.·…]/.test(head[end-1])) end--;
      if (!chinese && (end === head.length || head.slice(end) === '.')) invalid();
      const title = head.slice(0,end);
      const numbered = title.match(/^\d+(?:\.\d+)+(?=\s|[、.])/);
      add(index+1,title,page,Math.max(Math.floor(indent/2),numbered ? numbered[0].split('.').length-1 : 0));
    }
  }
  if (!rows.length) throw new Error('请粘贴目录内容，或打开 TXT、Markdown、CSV 文件。');
  return rows;
}
