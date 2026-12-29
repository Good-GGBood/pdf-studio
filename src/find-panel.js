import { $, $$, baseName, download, toast, confirmDialog } from './util.js';
import { compileQuery, createPageIndex, resultCsv, searchPages } from './document-search.js';
import { scanPages } from './search-session.js';
import './find-panel.css';

const CHUNK = 50;
const store = (key, value) => { try { localStorage.setItem('pdfs_search_' + key, value); } catch {} };
const stored = key => { try { return localStorage.getItem('pdfs_search_' + key); } catch { return null; } };
const make = (tag, text, cls) => {
  const node = document.createElement(tag);
  node.textContent = text;
  if (cls) node.className = cls;
  return node;
};

export function initFindPanel({ state, read, render, badges, restorePages, selectPages, fileName, apply, ready }) {
  const panel = $('#find-panel'), toggle = $('#btn-find'), input = $('#search-input');
  const scope = $('#search-scope'), mode = $('#hi-mode'), replacement = $('#replace-text');
  const info = $('#search-info'), list = $('#search-results'), view = $('#search-view');
  const index = createPageIndex(read);
  let fitForSearch = false;
  let active = -1, start = 0, grouped = false, replacing = false;
  let results = [], byPage = new Map(), history = [], historyAt = -1, draft = '';
  let timer, job, context = '', applying = false;
  try { history = JSON.parse(stored('hist')).filter(q => typeof q === 'string' && q.trim()).slice(0,20); } catch {}
  if (['page','sel'].includes(stored('scope'))) scope.value = stored('scope');

  function remember() {
    if (!input.value.trim()) return;
    history = [input.value, ...history.filter(q => q !== input.value)].slice(0,20);
    historyAt = -1;
    store('hist', JSON.stringify(history));
  }
  function idle() {
    info.textContent = history.length ? '最近查找' : '查找提示';
    if (history.length) {
      const clear = make('button', '清空记录', 'find-forget');
      clear.onclick = () => {
        history = []; historyAt = -1;
        store('hist', '[]');
        list.replaceChildren();
        idle();
        input.focus();
      };
      list.append(clear);
      for (const q of history.slice(0,8)) {
        const b = make('button', q, 'find-recent');
        b.onclick = () => { input.value = q; input.focus(); remember(); search(); };
        list.append(b);
      }
    }
    list.append(make('p', replacing ? '输入要覆盖的原文，先逐处核对再替换。'
      : '用 “双引号” 匹配跨行短语，或输入 /正则/i。按 Enter 跳到下一处，Shift + Enter 返回上一处。', 'find-note'));
  }
  let markedGroup;
  function clearMarks() {
    markedGroup = null;
    $$('.find-mark', $('#text-layer')).forEach(el => el.remove());
  }
  function paint(scroll = false) {
    const group = byPage.get(state.cur);
    if (group && markedGroup === group && $('#text-layer .find-mark')) {
      $$('.find-mark.current').forEach(el => el.classList.remove('current'));
      const current = $$('.find-mark[data-k="' + active + '"]');
      current.forEach(el => el.classList.add('current'));
      if (scroll) current[0]?.scrollIntoView({ block:'nearest', inline:'nearest' });
      return;
    }
    clearMarks();
    if (!group || panel.hidden) return;
    markedGroup = group;
    const spans = $('#text-layer').children;
    let target;
    for (const row of group.rows) {
      for (const { i, left, right } of row.parts) {
        const span = spans[i], str = group.data.items[i].str;
        if (span?.textContent !== str) continue;
        const mark = make('i', '', 'find-mark');
        mark.dataset.k = row.k;
        mark.style.left = (left * 100) + '%';
        mark.style.width = ((right - left) * 100) + '%';
        if (row.k === active) { mark.classList.add('current'); target ||= mark; }
        span.append(mark);
      }
    }
    if (scroll) target?.scrollIntoView({ block:'nearest', inline:'nearest' });
  }
  function actions() {
    const empty = !results.length;
    $('#search-prev').disabled = $('#search-next').disabled = !input.value.trim();
    $('#search-clear').hidden = !input.value;
    $('#find-panel footer').hidden = empty;
    $('#btn-replace-one').disabled = empty || applying || active < 0;
    $('#btn-hi-all').disabled = $('#btn-replace-all').disabled = empty || applying;
    view.hidden = empty;
  }
  function resetResults() {
    clearTimeout(timer);
    job?.abort();
    job = null;
    context = '';
    active = -1;
    start = 0;
    results = [];
    if (byPage.size) { byPage = new Map(); badges(byPage); }
    clearMarks();
    list.replaceChildren();
    info.textContent = '';
    $('#find-panel .find-pages').hidden = true;
    actions();
  }
  function draw() {
    list.replaceChildren();
    list.scrollTop = 0;
    const entries = grouped ? [...byPage.values()] : results;
    const end = Math.min(start + CHUNK, entries.length);
    view.textContent = grouped ? '逐处查看' : '按页查看';
    const frag = document.createDocumentFragment();
    for (const entry of entries.slice(start, end)) {
      const row = grouped ? entry.rows[0] : entry;
      const b = make('button', '', 'find-result');
      b.dataset.k = row.k;
      b.dataset.page = row.page;
      const note = make('span', '第 ' + (row.page + 1) + ' 页', 'find-meta');
      const tag = grouped ? entry.rows.length + ' 处' : '#' + (row.k + 1);
      note.append(make('small', tag));
      if (row.parts.length > 1) note.append(make('small', '跨块'));
      const snippet = make('span', '', 'find-snippet');
      snippet.append(row.before, make('mark', row.hit), row.after);
      b.append(note, snippet);
      if (row.groups.length) {
        b.append(make('small', row.groups.map((v, i) => '$' + (i+1) + '=' + (v ?? '')).join(' · '), 'find-captures'));
      }
      b.onclick = () => navigate(row.k);
      frag.append(b);
    }
    list.append(frag);
    $('#find-panel .find-pages').hidden = entries.length <= CHUNK;
    $('#search-range').textContent = (start + 1) + '–' + end + ' / ' + entries.length;
    $('#search-earlier').disabled = !start;
    $('#search-later').disabled = end >= entries.length;
    indicate(false);
  }
  function indicate(scroll) {
    const row = results[active];
    actions();
    info.textContent = (row ? active + 1 + ' / ' : '') + results.length + ' 处 · ' + byPage.size + ' 页';
    list.querySelector('[aria-current]')?.removeAttribute('aria-current');
    if (!row) return;
    const current = list.querySelector(grouped ? '[data-page="' + row.page + '"]' : '[data-k="' + active + '"]');
    current?.setAttribute('aria-current','true');
    if (scroll) current?.scrollIntoView({ block:'nearest' });
  }
  function windowForActive() {
    const n = grouped ? [...byPage.keys()].indexOf(results[active]?.page) : active;
    return Math.max(0, Math.floor(n / CHUNK) * CHUNK);
  }
  function navigate(k) {
    const row = results[k];
    if (!row) return;
    active = k;
    const pos = windowForActive();
    if (start !== pos) { start = pos; draw(); }
    indicate(true);
    if (state.cur !== row.page) render(row.page);
    else paint(true);
  }
  function targetPages() { return searchPages(state.pages.length, state.cur, state.thumbSel, scope.value); }
  function contextKey() {
    const ids = scope.value === 'all' ? '' : targetPages().join(',');
    return JSON.stringify([input.value, scope.value, mode.value, replacing, ids]);
  }
  function updateRule(pattern) {
    const rule = $('#search-rule');
    mode.hidden = replacing || !!pattern?.regex;
    rule.hidden = !mode.hidden;
    rule.textContent = replacing ? '原样匹配' : '正则匹配';
  }
  async function search(back = false, jump = true) {
    resetResults();
    updateRule();
    if (!input.value.trim()) { restorePages(); return idle(); }
    const ctrl = job = new AbortController();
    context = contextKey();
    const query = input.value;
    try {
      const pages = targetPages();
      if (!pages.length) throw new Error('请先在左侧选择页面，或将范围改为“全文”。');
      const pattern = compileQuery(query, replacing ? 'literal' : mode.value);
      updateRule(pattern);
      const progress = n => { info.textContent = '正在查找 ' + n + ' / ' + pages.length + ' 页'; };
      progress(0);
      const found = await scanPages({ pages, query, pattern, signal:ctrl.signal, progress,
        read:i => index.get(state.pages[i]) });
      if (ctrl.signal.aborted) return;
      if (refreshContext()) return;
      ({ results, byPage } = found);
      actions();
      if (!results.length) {
        info.textContent = '未找到匹配';
        if (!found.readable) {
          list.append(make('p', '范围内没有可搜索的文字层。扫描件可先使用文字识别。', 'find-note'));
          const ocr = make('button', '打开 OCR 工具', 'find-link');
          ocr.onclick = () => { close(); $('#btn-text-edit-ocr').click(); };
          list.append(ocr);
        } else {
          list.append(make('p', pattern.regex ? '请检查正则表达式。不会列出长度为零的匹配。'
            : '请检查大小写和查找范围。查找的是 PDF 原文，不包含批注或覆盖后的文字。', 'find-note'));
        }
        return;
      }
      badges(byPage);
      draw();
      if (jump) navigate(back ? results.length - 1 : 0);
      else { active = byPage.get(state.cur)?.rows[0].k ?? -1; indicate(false); paint(); }
    } catch (err) {
      if (ctrl.signal.aborted) return;
      info.textContent = '无法查找';
      list.append(make('p', err.message, 'find-note find-error'));
    }
  }

  function step(back) {
    if (!input.value.trim()) { input.focus(); return; }
    remember();
    if (!results.length || context !== contextKey()) return search(back);
    const k = active < 0 ? (back ? results.length - 1 : 0)
      : (active + (back ? -1 : 1) + results.length) % results.length;
    navigate(k);
  }
  function open(replace = false) {
    if (document.body.classList.contains('office-settings-open')) $('#btn-panel-close').click();
    const changed = panel.hidden || replace !== replacing;
    // Keep the matched line readable in the short split view. The reader's
    // ResizeObserver fits the new viewport without persisting this override.
    if (panel.hidden && state.viewMode === 'page' && matchMedia('(max-width:810px)').matches) {
      state.viewMode = 'width';
      fitForSearch = true;
    }
    panel.hidden = false;
    toggle.setAttribute('aria-expanded','true');
    replacing = replace;
    $('#find-tab').setAttribute('aria-pressed', String(!replace));
    $('#replace-tab').setAttribute('aria-pressed', String(replace));
    $('#find-replace').hidden = !replace;
    if (changed) search(false, replace);
    input.focus();
    input.select();
  }
  function close(focus = true) {
    if (fitForSearch && state.viewMode === 'width') state.viewMode = 'page';
    fitForSearch = false;
    panel.hidden = true;
    toggle.setAttribute('aria-expanded','false');
    resetResults();
    restorePages();
    if (focus) toggle.focus();
  }
  function refreshContext() {
    if (panel.hidden || !context || context === contextKey()) return false;
    search(false, false);
    return true;
  }
  async function change(kind) {
    if (!results.length || applying || refreshContext()) return;
    const one = kind === 'one', highlight = kind === 'highlight';
    const rows = one ? [results[active]] : results;
    if (!rows[0]) return;
    const snapshot = job, rep = replacement.value;
    const pageCount = one ? 1 : byPage.size;
    const label = one ? '第 ' + (rows[0].page+1) + ' 页的这一处' : pageCount + ' 页的 ' + rows.length + ' 处';
    const detail = highlight ? '将匹配文字添加为批注，已标记的位置会跳过。'
      : '原文「' + input.value + '」→ ' + (rep ? '「' + rep + '」' : '仅覆盖')
        + '。原文仍可复制，不能用于脱敏。';
    applying = true; actions();
    try {
      if (!await confirmDialog((highlight ? '高亮 ' : '覆盖替换 ') + label + '？', detail + ' 可逐页撤销。')) return;
      await ready();
      if (snapshot !== job || context !== contextKey() || replacement.value !== rep) return;
      const n = apply(rows, byPage, highlight ? null : rep);
      if (n) {
        toast((highlight ? '已高亮 ' : '已覆盖 ') + n + ' 处，可在对应页撤销。', 'ok');
        if (one && results.length > 1) step(false);
      } else toast('这些位置已经标记过了。');
    } catch (e) { toast(e.message, 'err'); }
    finally { applying = false; actions(); }
  }
  toggle.onclick = () => panel.hidden ? open() : close();
  $('#btn-replace').onclick = () => open(true);
  $('#find-tab').onclick = () => open();
  $('#replace-tab').onclick = () => open(true);
  $('#search-close').onclick = () => close();
  $('#search-clear').onclick = () => { input.value = ''; historyAt = -1; search(); input.focus(); };
  $('#search-prev').onclick = () => step(true);
  $('#search-next').onclick = () => step(false);
  $('#btn-hi-all').onclick = () => change('highlight');
  $('#btn-replace-one').onclick = () => change('one');
  $('#btn-replace-all').onclick = () => change('all');
  $('#search-earlier').onclick = () => { start -= CHUNK; draw(); };
  $('#search-later').onclick = () => { start += CHUNK; draw(); };
  view.onclick = () => { grouped = !grouped; start = windowForActive(); draw(); indicate(true); };
  $('#sr-select').onclick = () => {
    const count = byPage.size;
    selectPages(byPage.keys());
    toast('已将 ' + count + ' 个命中页加入选择。', 'ok');
  };
  $('#sr-csv').onclick = () => {
    download(new Blob([resultCsv(results)], { type:'text/csv;charset=utf-8' }), baseName(fileName(), '-查找结果.csv'));
  };
  $('#sr-copy').onclick = async () => {
    const text = results.map(r => '第 ' + (r.page + 1) + ' 页\t' + r.before + '【' + r.hit + '】' + r.after).join('\n');
    try { await navigator.clipboard.writeText(text); }
    catch {
      const temp = make('textarea', text);
      panel.append(temp); temp.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch {} finally { temp.remove(); }
      if (!ok) return toast('无法复制，请改用导出 CSV。', 'err');
    }
    toast('已复制查找结果。', 'ok');
  };
  mode.onchange = () => search();
  scope.onchange = () => { store('scope', scope.value); search(); };
  function schedule(e) {
    historyAt = -1;
    resetResults();
    if (e.isComposing) return;
    if (!input.value.trim()) return search();
    info.textContent = '等待输入…';
    timer = setTimeout(() => search(), 280);
  }
  input.oninput = input.oncompositionend = schedule;
  input.onkeydown = e => {
    if (e.isComposing) return;
    if (e.key === 'Enter') { e.preventDefault(); step(e.shiftKey); return; }
    if (e.key === 'ArrowUp' && history.length) {
      if (historyAt === -1) draft = input.value;
      historyAt = Math.min(historyAt + 1, history.length - 1);
    } else if (e.key === 'ArrowDown' && historyAt >= 0) historyAt--;
    else return;
    e.preventDefault();
    input.value = history[historyAt] ?? draft;
    search();
  };
  document.addEventListener('keydown', e => {
    if (e.isComposing || e.defaultPrevented || !state.pages.length || !$('#desk').hidden ||
        $('.dialog:not([hidden]),dialog[open],#sp-mask:not([hidden]),#help-mask:not([hidden])')) return;
    const find = (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f';
    const next = e.key === 'F3' && !e.altKey && !e.ctrlKey && !e.metaKey;
    const escape = e.key === 'Escape' && !panel.hidden && (panel.contains(e.target) || e.target === toggle ||
      (e.target === document.body && !document.body.classList.contains('office-settings-open')));
    if (!find && !next && !escape) return;
    e.preventDefault();
    e.stopPropagation();
    if (escape) close();
    else if (find) open();
    else {
      if (panel.hidden) open();
      step(e.shiftKey);
    }
  }, true);

  return {
    reset() {
      close(false); index.clear();
      input.value = replacement.value = draft = '';
      historyAt = -1; grouped = false;
    },
    rendered() {
      if (panel.hidden || refreshContext()) return;
      const jumped = results[active]?.page === state.cur;
      if (!jumped && byPage.has(state.cur)) {
        active = byPage.get(state.cur).rows[0].k;
        start = windowForActive();
        draw();
        indicate(true);
      }
      paint(jumped);
    },
    selectionChanged() { if (scope.value === 'sel') refreshContext(); },
    jumpPage(i) {
      const row = byPage.get(i)?.rows[0];
      if (row) navigate(row.k);
    }
  };
}
