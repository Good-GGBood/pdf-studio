// Orders are immutable arrays of page descriptors. Never duplicate the source PDF.
// IDs track physical pages; docId/index alone are ambiguous after copying a page.
export function movePages(pages, selected, gap) {
  const moving = pages.filter(p => selected.has(p.id));
  const rest = pages.filter(p => !selected.has(p.id));
  const at = Math.max(0, Math.min(rest.length, gap));
  return [...rest.slice(0, at), ...moving, ...rest.slice(at)];
}

export function dropPosition(pages, selected, target, after) {
  let gap = 0;
  for (let i = 0; i < target; i++) if (!selected.has(pages[i].id)) gap++;
  return after ? gap + 1 : gap;
}

export function reversePages(pages, selected) {
  const stack = pages.filter(p => selected.has(p.id));
  return pages.map(p => selected.has(p.id) ? stack.pop() : p);
}

export function turnPages(pages, selected, deg) {
  return pages.map(p => selected.has(p.id)
    ? {...p, turn: ((p.turn || 0) + deg + 360) % 360} : p);
}

export function duplicatePages(pages, selected, at, nextId) {
  const copies = pages.filter(p => selected.has(p.id)).map(p => ({
    ...p, id:nextId(), copyOf:p.copyOf || p.id
  }));
  return {
    pages:[...pages.slice(0, at), ...copies, ...pages.slice(at)],
    selected:new Set(copies.map(p => p.id))
  };
}

export function selectionFromRange(value, total) {
  const input = value.trim().replace(/\s*[-–—~至]\s*/g,'-');
  if (!input) throw new Error('请输入页码，例如 1, 3-5。');
  const indexes = new Set();
  for (const part of input.split(/[，、,\s]+/)) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!m) throw new Error('无法识别「' + part + '」，请使用逗号或短横线。');
    const a = Number(m[1]), b = Number(m[2] || m[1]);
    if (Math.min(a,b) < 1 || Math.max(a,b) > total) throw new Error('页码应在 1 到 ' + total + ' 之间。');
    for (let i = Math.min(a,b); i <= Math.max(a,b); i++) indexes.add(i-1);
  }
  return indexes;
}

export function pageMapping(before, after) {
  const positions = new Map(after.map((page,i) => [page.id,i]));
  // If only a duplicate survives, allow it to inherit the deleted destination.
  after.forEach((p,i) => {
    if (p.copyOf && !positions.has(p.copyOf)) positions.set(p.copyOf,i);
  });
  const map = new Map();
  before.forEach((page,i) => {
    if (positions.has(page.id)) map.set(i,positions.get(page.id));
  });
  return map;
}

export function remapBookmarks(bookmarks, map) {
  // Keep surviving descendants under the nearest surviving ancestor,
  // not under an unrelated sibling when their parent was removed.
  const stack = [], kept = [];
  for (const b of bookmarks) {
    const depth = Math.max(0,Math.min(stack.length,Math.trunc(b.depth) || 0));
    stack.length = depth;
    const retained = map.has(b.page);
    if (retained) {
      const row = {...b,page:map.get(b.page)};
      if (b.depth != null) row.depth = stack.filter(Boolean).length;
      kept.push(row);
    }
    stack.push(retained);
  }
  return kept;
}

export function remapLinks(model, map) {
  if (!model.some(m => m.type === 'link' && !m.url && m.page)) return model;
  return model.flatMap(m => {
    if (m.type !== 'link' || m.url || !m.page) return [m];
    const index = map.get(Number(m.page)-1);
    return index === undefined ? [] : [{...m,page:index+1}];
  });
}

// Apply only after all required PDF.js pages have loaded. The editor's state
// must remain intact if one page fails to render or the user cancels.
export async function materializeOrder(original, plan, {geometry, rotate}) {
  if (!plan.length) throw new Error('至少保留一页。');
  if (new Set(plan.map(p => p.id)).size !== plan.length) throw new Error('页面编号重复。');
  const map = pageMapping(original,plan);
  const next = [];
  for (const item of plan) {
    const {turn = 0, copyOf, ...spec} = item;
    let model = item.model || [];
    if (copyOf && model.length) model = structuredClone(model);
    if (turn && model.length) {
      const {width,height} = await geometry(spec);
      model = rotate(model,turn,width,height);
    }
    spec.extraRot = ((spec.extraRot || 0) + turn) % 360;
    spec.model = remapLinks(model,map);
    next.push(spec);
  }
  return {pages:next, map};
}

// A single input file does not mean the workspace is still the original PDF.
export function isOriginalLayout(pages, id, total) {
  return pages.length === total && pages.every((p,i) =>
    p.docId === id && p.index === i && !p.extraRot && !p.model?.length);
}

export function bookmarkSections(bookmarks, total) {
  const valid = bookmarks.filter(b => Number.isInteger(b.page) && b.page >= 0 && b.page < total);
  if (!valid.length) return [];
  const root = valid.reduce((n,b) => Math.min(n,b.depth || 0), Infinity);
  const starts = new Map();
  for (const b of valid) {
    if ((b.depth || 0) === root && !starts.has(b.page)) starts.set(b.page,b.title || '未命名');
  }
  if (!starts.has(0)) starts.set(0,'首页与前言');
  const sorted = [...starts.keys()].sort((a,b) => a-b);
  return sorted.map((start,i) => ({start,end:sorted[i+1] ?? total,title:starts.get(start)}));
}
