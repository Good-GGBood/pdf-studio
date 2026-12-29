// Hit-test PDF coordinates, not the browser's fallback-font span width.
export function textTarget(items, models, point, scale = 1) {
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return null;
  const inside = (box, padding = 0) => point.x >= box.x - padding && point.y >= box.y - padding
    && point.x <= box.x + box.w + padding && point.y <= box.y + box.h + padding;
  for (let i = models.length - 1; i >= 0; i--) {
    const m = models[i];
    if (m.type === 'retext' && inside(m)) return m.locked ? null : { model: m, box: m, text: m.text, size: m.size };
  }
  const padding = Math.min(8, 3 / Math.max(.1, scale));
  const hits = items.map(item => ({ item, box: { x: item.left - 1, y: item.top - 1,
    w: Math.max(12, item.width) + 2, h: item.height * 1.15 + 2 } }))
    .filter(hit => inside(hit.box, padding));
  hits.sort((a, b) => Number(inside(b.box)) - Number(inside(a.box)) || a.box.w * a.box.h - b.box.w * b.box.h);
  const hit = hits[0];
  return hit ? { box: hit.box, text: hit.item.str, size: hit.item.height } : null;
}

export function createTextEditor({ context, ask, commit, notify }) {
  let pending = false;
  return async point => {
    const start = { ...context() };
    if (pending || start.busy || !start.page) return false;
    const target = textTarget(start.items, start.models, point, start.scale);
    if (!target) {
      notify(start.items.length ? '请点击页面上的文字；双击也可编辑。'
        : '本页未检测到文字层，可能是扫描件、图片或空白页。可先做 OCR，或用“添加文字”。');
      return false;
    }
    pending = true;
    try {
      const text = await ask({ title: target.model ? '修改已改写的文字' : '编辑这段文字',
        sub: '快速改字使用覆盖式替换，不会重排段落或删除底层原文。原字体与长文本请用“原文编辑器”。', value: target.text });
      if (text === null || text === target.text) return false;
      const current = context();
      if (current.busy || current.page !== start.page || current.revision !== start.revision) {
        notify('页面已变化，本次修改未写入，请在目标页重新编辑。');
        return false;
      }
      commit(target, text);
      return true;
    } finally { pending = false; }
  };
}
