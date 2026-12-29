/* 纯函数：编辑器状态 ↔ 草稿记录，不碰 DOM，可直接在 Node 里测 */

/** S → 可序列化草稿（page.doc 存 docId 在 docIds 里的下标，避免 docId 变化失效） */
export function buildDraftMeta(S, name, marks = []) {
  const ids = [...S.docs.keys()];
  return {
    savedAt: Date.now(),
    name,
    cur: S.cur,
    zoom: S.zoom,
    viewMode: S.viewMode || 'legacy',
    scroll: !!S.scroll,
    bookmarks: S.bookmarks || [],
    formValues: S.formValues || {},
    formDocId: S.formDocId || null,
    diffMarks: marks,
    docIds: ids,
    pages: S.pages.map((p) => ({
      doc: ids.indexOf(p.docId),
      index: p.index,
      extraRot: p.extraRot,
      model: p.model || []
    }))
  };
}

/**
 * 草稿记录 → 恢复计划（重新分配 docId / 页面 id）
 * ids = { newDocId(), newPageId() }
 */
export function planDraftRestore(meta, docs, ids) {
  const byOld = new Map((docs || []).map((d) => [d.id, d]));
  const mapped = [];
  const restored = [];
  (meta.docIds || []).forEach((oldId, i) => {
    const rec = byOld.get(oldId);
    if (!rec) return;
    const nid = ids.newDocId();
    mapped[i] = nid;
    restored.push({
      id: nid,
      bytes: new Uint8Array(rec.bytes),
      name: rec.name,
      password: rec.password || undefined
    });
  });

  const pages = [];
  for (const p of meta.pages || []) {
    const docId = mapped[p.doc];
    if (!docId) continue;
    pages.push({
      id: ids.newPageId(),
      docId,
      index: p.index,
      extraRot: p.extraRot || 0,
      model: p.model || []
    });
  }

  const fi = (meta.docIds || []).indexOf(meta.formDocId);
  return {
    docs: restored,
    pages,
    formDocId: fi >= 0 ? mapped[fi] || null : null,
    cur: 0,
    zoom: meta.zoom || 1,
    viewMode: ['page','width','custom','legacy'].includes(meta.viewMode) ? meta.viewMode : 'legacy',
    scroll: !!meta.scroll,
    bookmarks: meta.bookmarks || [],
    formValues: meta.formValues || {},
    diffMarks: meta.diffMarks || [],
    name: meta.name || '草稿.pdf'
  };
}
