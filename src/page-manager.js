import { dropPosition, duplicatePages, movePages, reversePages, selectionFromRange, turnPages } from './page-order.js';

const shapes = {
  undo:'M9 5 3 11l6 6M3 11h10a7 7 0 0 1 7 7',
  redo:'m15 5 6 6-6 6m6-6H11a7 7 0 0 0-7 7',
  left:'M4 5v6h6M4 11a8 8 0 1 1 2 7',
  right:'M20 5v6h-6m6 0a8 8 0 1 0-2 7',
  copy:'M8 8h12v13H8zM4 16V3h11',
  delete:'M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7',
  reverse:'M7 4v16m-4-4 4 4 4-4M17 20V4m-4 4 4-4 4 4',
  download:'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
  close:'m6 6 12 12M6 18 18 6',
  first:'M4 4v16m10-14-6 6 6 6M8 12h13',
  last:'M20 4v16M10 6l6 6-6 6m6-6H3',
};
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('viewBox','0 0 24 24');
  svg.setAttribute('aria-hidden','true');
  const path = document.createElementNS(svg.namespaceURI,'path');
  path.setAttribute('d',shapes[name]);
  svg.append(path);
  return svg;
}

// One modal, mounted only while editing. Selections follow page IDs, not slots.
export function openPageManager({pages:original, current, selected, name, source, nextId, preview, apply, download, findBlanks}) {
  const dialog = document.getElementById('page-manager');
  if (dialog.open) return;
  const el = id => dialog.querySelector('#pm-' + id);
  const grid = el('grid'), range = el('range'), position = el('position');
  const button = action => dialog.querySelector('[data-pm="'+action+'"]');
  const buttons = [...dialog.querySelectorAll('[data-pm]')];
  const setOf = pages => new Set(pages.map(p => p.id));
  let pages = original.slice();
  let chosen = selected.size ? new Set(selected) : new Set([pages[current].id]);
  let anchor = pages[current].id;
  let pending = false, drag = null, target = null, scan = null;
  el('size').oninput = () => grid.style.setProperty('--pm-width',el('size').value + 'px');
  const undo = [], redo = [], cards = new Map();
  el('name').textContent = name;
  el('name').title = name;
  range.value = position.value = '';
  grid.replaceChildren();
  el('discard').hidden = true;
  el('message').textContent = '';
  for (const b of buttons) {
    if (shapes[b.dataset.pm] && !b.querySelector('svg')) b.prepend(icon(b.dataset.pm));
  }
  const sources = new Set(original.map(p => p.docId));
  el('source').replaceChildren(new Option('按文件选择',''));
  for (const id of sources) el('source').append(new Option(source(id),id));
  el('source').hidden = sources.size < 2;
  const warn = (message = '') => { el('message').textContent = message; };
  const snapshot = () => ({pages,chosen,anchor});
  const dirty = () => pages.length !== original.length ||
    pages.some((p,i) => p.id !== original[i].id || p.turn);
  function selection(next, focus) {
    chosen = next;
    anchor = focus ?? chosen.values().next().value;
    warn();
    sync();
  }
  function change(next, picked = chosen) {
    if (!next.length) return warn('至少保留一页。');
    if (next.length === pages.length && next.every((p,i) => p === pages[i])) return;
    undo.push(snapshot());
    if (undo.length > 50) undo.shift();
    redo.length = 0;
    const keep = picked.values().next().value;
    pages = next;
    chosen = picked;
    anchor = keep;
    range.value = '';
    position.value = '';
    draw(keep);
  }
  function travel(from,to) {
    if (!from.length) return;
    to.push(snapshot());
    ({pages,chosen,anchor} = from.pop());
    range.value = position.value = '';
    draw(anchor);
  }
  function sync() {
    const n = chosen.size;
    el('count').textContent = '已选 ' + n + ' / ' + pages.length + ' 页';
    for (const [id, card] of cards) {
      card.setAttribute('aria-pressed',String(chosen.has(id)));
    }
    for (const b of buttons) b.disabled = pending || (b.hasAttribute('data-pick') && !n);
    button('undo').disabled = pending || !undo.length;
    button('redo').disabled = pending || !redo.length;
    button('reverse').disabled = pending || n < 2;
    button('delete').disabled = pending || n === pages.length || !n;
    button('apply').disabled = pending || !dirty();
    button('apply').textContent = '应用更改';
    position.max = Math.max(1,pages.length-n+1);
    position.disabled = pending || !n;
    el('source').disabled = range.disabled = pending;
    button('stop').hidden = !scan;
    button('stop').disabled = !scan;
    grid.inert = pending;
    dialog.setAttribute('aria-busy',String(pending));
  }

  // Three in-flight thumbnails, including jobs from the preceding layout.
  // Drop off-screen canvases instead of retaining an entire long PDF in RAM.
  const queue = new Set();
  let running = 0;
  async function drawPreview(card) {
    const page = card.spec;
    running++;
    try {
      const canvas = await preview(page);
      if (card.isConnected && card.visible && page === card.spec && dialog.open) {
        card.querySelector('.pm-sheet').replaceChildren(canvas);
        card.loaded = true;
      }
    } catch {
      if (card.isConnected && page === card.spec) card.querySelector('.pm-sheet').textContent = '无法预览';
    } finally {
      running--;
      pump();
    }
  }
  function pump() {
    while (running < 3 && queue.size) {
      const card = queue.values().next().value;
      queue.delete(card);
      if (card.visible && card.isConnected && !card.loaded && dialog.open) void drawPreview(card);
    }
  }
  const observer = new IntersectionObserver(entries => {
    if (!dialog.open) return;
    for (const {target:card,isIntersecting} of entries) {
      card.visible = isIntersecting;
      if (isIntersecting) queue.add(card);
      else {
        queue.delete(card);
        card.loaded = false;
        card.querySelector('.pm-sheet').textContent = '载入中…';
      }
    }
    pump();
  }, {root:grid,rootMargin:'180px'});
  function draw(reveal) {
    warn();
    const keep = setOf(pages);
    for (const [id,card] of cards) if (!keep.has(id)) {
      observer.unobserve(card); queue.delete(card); card.remove(); cards.delete(id);
    }
    pages.forEach((p,i) => {
      let card = cards.get(p.id);
      if (!card) {
        card = document.createElement('button');
        card.className = 'pm-card';
        card.draggable = true;
        card.innerHTML = '<span class="pm-sheet">载入中…</span><span class="pm-check" aria-hidden="true">✓</span>' +
          '<span class="pm-meta"><b></b><span></span></span>';
        cards.set(p.id,card);
        observer.observe(card);
      }
      card.dataset.index = i;
      const label = source(p.docId) + ' · 第 ' + (p.index+1) + ' 页';
      card.title = label;
      card.setAttribute('aria-label', '第 ' + (i+1) + ' 页，来源 ' + label);
      card.querySelector('b').textContent = i+1;
      card.querySelector('.pm-meta span').textContent = (p.copyOf ? '副本 · ' : '') +
        (sources.size > 1 ? label : '原第 ' + (p.index+1) + ' 页');
      if (card.spec !== p) {
        card.spec = p;
        card.loaded = false;
        card.querySelector('.pm-sheet').textContent = '载入中…';
        if (card.visible) queue.add(card);
      }
      if (grid.children[i] !== card) grid.insertBefore(card,grid.children[i] || null);
    });
    sync(); pump();
    if (reveal) cards.get(reveal)?.scrollIntoView({block:'nearest'});
  }
  function toggle(card, shift) {
    const i = +card.dataset.index, id = pages[i].id;
    const start = pages.findIndex(p => p.id === anchor);
    if (shift && start !== -1) {
      selection(setOf(pages.slice(Math.min(i,start), Math.max(i,start)+1)),anchor);
    } else {
      const next = new Set(chosen);
      if (!next.delete(id)) next.add(id);
      selection(next,id);
    }
  }
  function dropMark() {
    target?.classList.remove('pm-before','pm-after');
    target = null;
  }
  grid.onclick = e => {
    const card = e.target.closest('.pm-card');
    if (card && !pending) toggle(card,e.shiftKey);
  };
  grid.ondragstart = e => {
    const card = e.target.closest('.pm-card');
    if (!card || pending) return e.preventDefault();
    drag = card.spec.id;
    if (!chosen.has(drag)) selection(new Set([drag]));
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain','PDF Studio');
  };
  const isAfter = (card,event) => event.clientX > card.getBoundingClientRect().left + card.offsetWidth/2;
  grid.ondragover = e => {
    dropMark();
    const card = e.target.closest('.pm-card');
    if (!drag || !card || chosen.has(card.spec.id)) return;
    e.preventDefault();
    target = card;
    card.classList.add(isAfter(card,e) ? 'pm-after' : 'pm-before');
  };
  grid.ondrop = e => {
    e.preventDefault(); e.stopPropagation(); dropMark();
    const card = e.target.closest('.pm-card');
    if (!drag || !card || chosen.has(card.spec.id)) return;
    drag = null;
    change(movePages(pages,chosen,dropPosition(pages,chosen,+card.dataset.index,isAfter(card,e))));
  };
  grid.ondragend = () => { drag = null; dropMark(); };
  el('source').onchange = e => {
    if (e.target.value) selection(setOf(pages.filter(p => p.docId === e.target.value)));
    e.target.value = '';
  };
  function close() {
    window.removeEventListener('keydown', keydown, true);
    observer.disconnect();
    queue.clear(); cards.clear();
    grid.replaceChildren();
    grid.onclick = grid.ondragstart = grid.ondragover = grid.ondrop = grid.ondragend = null;
    dialog.onclick = dialog.oncancel = el('source').onchange = el('size').oninput = null;
    dialog.close();
  }
  function cancel() {
    if (scan) return scan.abort();
    if (pending) return;
    if (!dirty()) return close();
    el('discard').hidden = false;
    button('stay').focus();
  }
  async function run(action) {
    if (action === 'stop' || (action === 'close' && scan)) { scan?.abort(); return; }
    if (pending || button(action).disabled) return;
    warn();
    if (action !== 'discard') el('discard').hidden = true;
    try {
      switch (action) {
        case 'close': return cancel();
        case 'discard': return close();
        case 'stay': return button('close').focus();
        case 'undo': return travel(undo,redo);
        case 'redo': return travel(redo,undo);
        case 'all': return selection(setOf(pages));
        case 'inverse': return selection(setOf(pages.filter(p => !chosen.has(p.id))));
        case 'odd': case 'even': return selection(setOf(pages.filter((p,i) => i%2 === (action === 'odd' ? 0 : 1))));
        case 'none': return selection(new Set());
        case 'select': {
          const indexes = selectionFromRange(range.value,pages.length);
          selection(setOf(pages.filter((p,i) => indexes.has(i))));
          cards.get(anchor)?.scrollIntoView({block:'nearest'});
          return;
        }
        case 'left': case 'right': return change(turnPages(pages,chosen,action === 'right' ? 90 : -90));
        case 'copy': {
          const index = pages.findLastIndex(p => chosen.has(p.id));
          const result = duplicatePages(pages,chosen,index+1,nextId);
          return change(result.pages,result.selected);
        }
        case 'reverse': return change(reversePages(pages,chosen));
        case 'first': case 'last': return change(movePages(pages,chosen,action === 'first' ? 0 : pages.length));
        case 'move': {
          const value = Number(position.value);
          if (!Number.isInteger(value) || value < 1 || value > +position.max) {
            position.focus();
            return warn('请输入移动后的起始位置：1–' + position.max + '。');
          }
          return change(movePages(pages,chosen,value-1));
        }
        case 'delete': return change(pages.filter(p => !chosen.has(p.id)),new Set());
        case 'blank': {
          scan = new AbortController();
          pending = true; sync(); button('stop').focus();
          const hits = await findBlanks(pages,scan.signal,(index,total) => {
            warn('检测空白页：' + index + ' / ' + total);
          });
          if (scan.signal.aborted) return warn('已停止检测，保留原选择。');
          if (!hits.length) return warn('未找到疑似空白页，保留原选择。');
          selection(setOf(hits.map(hit => pages[hit.i])));
          cards.get(anchor)?.scrollIntoView({block:'nearest'});
          warn('已选 ' + hits.length + ' 个疑似空白页，请核对后再删除。');
          return;
        }
        case 'download': case 'apply': {
          pending = true; sync();
          warn(action === 'download' ? '正在生成选页 PDF…' : '正在应用更改…');
          if (action === 'apply') { await apply(pages); close(); }
          else {
            await download(pages.filter(p => chosen.has(p.id)));
            warn('已生成 ' + chosen.size + ' 页 PDF，未更改工作台。');
          }
          break;
        }
      }
    } catch (e) { warn(e.message || '未能完成操作，请重试。'); }
    finally { if (pending && dialog.open) { pending = false; scan = null; sync(); } }
  }
  function keydown(e) {
    e.stopPropagation();
    if (e.isComposing) return;
    const key = e.key.toLowerCase();
    const mod = e.ctrlKey || e.metaKey;
    let action;
    if (key === 'escape') action = el('discard').hidden ? 'close' : 'stay';
    else if (e.target === range || e.target === position) {
      if (key === 'enter') action = e.target === range ? 'select' : 'move';
    } else if (!pending && e.target.matches('.pm-card') && key.startsWith('arrow')) {
      e.preventDefault();
      const columns = getComputedStyle(grid).gridTemplateColumns.split(' ').length;
      const step = {arrowleft:-1,arrowright:1,arrowup:-columns,arrowdown:columns}[key];
      const card = grid.children[+e.target.dataset.index + step];
      if (card) {
        card.focus();
        if (e.shiftKey) toggle(card,true);
      }
      return;
    } else if (mod && key === 'a') action = 'all';
    else if (mod && key === 'z') action = e.shiftKey ? 'redo' : 'undo';
    else if (mod && key === 'y') action = 'redo';
    else if (key === 'delete') action = 'delete';
    if (action) { e.preventDefault(); void run(action); }
  }
  dialog.onclick = e => {
    const b = e.target.closest('button[data-pm]');
    if (b) void run(b.dataset.pm);
  };
  dialog.oncancel = e => { e.preventDefault(); cancel(); };
  window.addEventListener('keydown',keydown,true);
  dialog.showModal();
  draw(pages[current].id);
}
