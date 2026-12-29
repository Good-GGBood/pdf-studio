// Stage all edits before touching a document. Do not fall back to painting
// entire PDF text items when the preview and the source disagree.
const xy = (x,y) => Math.round(x * 10) + ':' + Math.round(y * 10);

function signature(m) {
  if (m.type === 'highlight' && m.points?.length === 2) {
    return 'h' + m.points.map(p => xy(p.x,p.y)).join(':');
  }
  if (m.type === 'retext') return 'r' + xy(m.x,m.y) + ':' + xy(m.w,m.h);
}

export function planSearchEdits(rows, byPage, pages, replacement) {
  const staged = new Map();
  let changed = 0;
  for (const row of rows) {
    const spec = pages[row.page], group = byPage.get(row.page);
    if (!spec || !group || !row.parts.length) throw new Error('文档已更改，请重新查找。');
    if (!staged.has(row.page)) {
      const before = spec.model || [];
      staged.set(row.page, { before, additions:[], seen:new Set(before.map(signature)) });
    }
    const { seen, additions } = staged.get(row.page);
    const n = additions.length;
    for (const { i, start, end, left, right } of row.parts) {
      const item = group.data.items[i];
      if (!item || start < 0 || end > item.str.length || end <= start) throw new Error('位置无效，未添加批注。');
      if (item.angle && Math.abs(item.angle) > 0.01) throw new Error('命中含旋转文字，请缩小范围后再标注。');
      const x = item.left + item.width * left;
      const w = item.width * (right - left);
      const y = item.top + item.height * 0.55;
      const edit = replacement === null ? {
        type:'highlight', text:item.str.slice(start,end), points:[{ x, y }, { x:x+w, y }], color:'#ffd54f',
        width:Math.max(6, item.height * 0.95), opacity:0.35
      } : {
        type:'retext', x, y:item.top, w:Math.max(w,4), h:item.height,
        text:replacement, size:Math.max(4,item.height * 0.9), color:'#111827', mask:'#ffffff'
      };
      const key = signature(edit);
      if (seen.has(key)) continue;
      seen.add(key);
      additions.push(edit);
    }
    if (additions.length > n) changed++;
  }
  return { staged, changed };
}
