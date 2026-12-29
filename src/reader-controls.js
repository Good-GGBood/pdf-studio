import { PDF_CSS_SCALE, clamp, pageAnchor, anchorDelta } from './reader-geometry.js';

export function initReaderControls({ state, surface, render, relayout, isDrawing, isEditing = () => false, remember }) {
  const select = document.getElementById('zoom-level');
  const wrap = document.getElementById('page-wrap');
  const widthButton = document.getElementById('btn-fit');
  const pageButton = document.getElementById('btn-fit-page');
  const previous = document.getElementById('reader-prev');
  const next = document.getElementById('reader-next');
  let timer = 0;
  function capture(point) {
    const viewport = surface();
    const r = viewport.getBoundingClientRect();
    const x = point?.x ?? r.left + viewport.clientWidth / 2;
    const y = point?.y ?? r.top + viewport.clientHeight / 2;
    let element = wrap, index = null;
    if (state.scroll) {
      const slots = [...viewport.querySelectorAll('.pv-slot')];
      element = slots.find(el => { const q = el.getBoundingClientRect(); return y >= q.top && y <= q.bottom; })
        || slots.reduce((best, el) => !best || Math.abs(el.getBoundingClientRect().top - y) < Math.abs(best.getBoundingClientRect().top - y) ? el : best, null);
      index = element?.dataset.i;
    }
    const anchor = element && pageAnchor(element.getBoundingClientRect(), x, y);
    return anchor ? { ...anchor, index } : null;
  }
  function restore(anchor) {
    if (!anchor) return;
    const viewport = surface();
    const element = state.scroll && anchor.index !== null ? viewport.querySelector('.pv-slot[data-i="' + anchor.index + '"]') : wrap;
    if (!element) return;
    const delta = anchorDelta(anchor, element.getBoundingClientRect());
    viewport.scrollLeft += delta.x; viewport.scrollTop += delta.y;
  }
  function redraw(anchor, reset = false) {
    if (!state.pages.length) { sync(); return; }
    relayout();
    void render(state.cur, { readerAnchor: anchor, readerReset: reset, noHist: true });
  }
  function setPercent(percent, point) {
    if (!state.pages.length || isDrawing()) return;
    const anchor = capture(point);
    state.viewMode = 'custom'; state.zoom = clamp(Number(percent) / 100 || 1, .2, 6);
    remember(); redraw(anchor);
  }
  function fit(mode) {
    if (!state.pages.length || isDrawing()) return;
    state.viewMode = mode; state.zoom = 1;
    remember(); redraw(null, true);
  }
  function step(direction, point) {
    const current = (state.viewport?.scale || PDF_CSS_SCALE) / PDF_CSS_SCALE * 100;
    setPercent(current * (direction > 0 ? 1.2 : 1 / 1.2), point);
  }
  function sync() {
    const active = state.pages.length > 0;
    const percent = Math.round((state.viewport?.scale || PDF_CSS_SCALE) / PDF_CSS_SCALE * 100);
    document.getElementById('zoom-label').textContent = percent + '%';
    select.querySelector('[value="current"]').textContent = percent + '%';
    select.value = ['50','75','100','125','150','200'].includes(String(percent)) && state.viewMode === 'custom' ? String(percent) : 'current';
    select.disabled = !active; widthButton.disabled = !active; pageButton.disabled = !active;
    widthButton.setAttribute('aria-pressed', String(state.viewMode === 'width'));
    pageButton.setAttribute('aria-pressed', String(state.viewMode === 'page'));
    previous.disabled = !active || state.cur <= 0;
    next.disabled = !active || state.cur >= state.pages.length - 1;
    for (const button of document.querySelectorAll('[data-zoom]')) button.disabled = !active;
  }
  for (const button of document.querySelectorAll('[data-zoom]')) button.addEventListener('click', () => step(button.dataset.zoom === 'in' ? 1 : -1));
  widthButton.addEventListener('click', () => fit('width'));
  pageButton.addEventListener('click', () => fit('page'));
  select.addEventListener('change', () => {
    if (select.value === 'input') { document.getElementById('zoom-label').click(); sync(); }
    else if (select.value === 'page' || select.value === 'width') fit(select.value);
    else if (select.value !== 'current') setPercent(Number(select.value));
  });
  previous.addEventListener('click', () => { if (state.cur > 0) void render(state.cur - 1, { readerReset: true }); });
  next.addEventListener('click', () => { if (state.cur < state.pages.length - 1) void render(state.cur + 1, { readerReset: true }); });
  document.getElementById('viewport').addEventListener('wheel', event => {
    if (!(event.ctrlKey || event.metaKey) || !state.pages.length) return;
    event.preventDefault(); if (isDrawing()) return;
    const anchor = capture({ x: event.clientX, y: event.clientY });
    const base = state.viewMode === 'custom' ? state.zoom : (state.viewport?.scale || PDF_CSS_SCALE) / PDF_CSS_SCALE;
    state.viewMode = 'custom'; state.zoom = clamp(base * Math.exp(-clamp(event.deltaY, -100, 100) * .003), .2, 6);
    remember(); clearTimeout(timer); timer = setTimeout(() => redraw(anchor), 75);
  }, { passive: false });
  let resizeTimer = 0, previousSize = '', resizeDeferred = false;
  const observer = new ResizeObserver(entries => {
    const r = entries[0].contentRect, key = Math.round(r.width) + ':' + Math.round(r.height);
    if (key === previousSize) return;
    previousSize = key; clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { if(isEditing()){resizeDeferred=true;return;} if (state.pages.length && !isDrawing()) redraw(capture()); }, 140);
  });
  observer.observe(document.getElementById('viewport'));
  const readingMenu = document.querySelector('.reader-options');
  document.addEventListener('click', event => { if (!readingMenu.contains(event.target)) readingMenu.open = false; });
  readingMenu.querySelectorAll('button').forEach(button => button.addEventListener('click', () => { readingMenu.open = false; }));
  sync();
  return { sync, capture, restore, setPercent, fit, resumeResize: () => { if(resizeDeferred){resizeDeferred=false;requestAnimationFrame(()=>redraw(capture()));} } };
}

export function initSidebarViews() {
  const thumbs = document.getElementById('thumb-list');
  const outline = document.getElementById('outline-list');
  const annotations = document.getElementById('annots-list');
  const controls = { pages: document.getElementById('btn-thumbs'), outline: document.getElementById('btn-outline'), annotations: document.getElementById('btn-annots') };
  const setHidden = (element, hidden) => { if (element.hidden !== hidden) element.hidden = hidden; };
  function select(view) {
    setHidden(thumbs, view !== 'pages'); setHidden(outline, view !== 'outline'); setHidden(annotations, view !== 'annotations');
    for (const [name, button] of Object.entries(controls)) { button.classList.toggle('active', name === view); button.setAttribute('aria-pressed', String(name === view)); }
  }
  controls.pages.addEventListener('click', () => select('pages'));
  controls.outline.addEventListener('click', () => select(outline.hidden ? 'pages' : 'outline'));
  controls.annotations.addEventListener('click', () => select(annotations.hidden ? 'pages' : 'annotations'));
  const observer = new MutationObserver(records => {
    const opened = records.map(r => r.target).filter(el => !el.hidden).at(-1);
    if (opened) select(opened === outline ? 'outline' : 'annotations');
    else if (outline.hidden && annotations.hidden) select('pages');
  });
  observer.observe(outline, { attributes: true, attributeFilter: ['hidden'] });
  observer.observe(annotations, { attributes: true, attributeFilter: ['hidden'] });
  const actions = document.querySelector('.side-actions');
  document.addEventListener('click', event => { if (!actions.contains(event.target)) actions.open = false; });
  actions.querySelectorAll('button').forEach(button => button.addEventListener('click', () => { actions.open = false; }));
  select('pages');
}
