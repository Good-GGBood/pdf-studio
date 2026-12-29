import { branchEnd, moveBranch, parseBookmarks, relocate, removeEntry } from './bookmark-tree.js';
import { dialog, toast } from './util.js';
import './bookmark-panel.css';

const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
};
function button(text,title,run,cls) {
  const b = el('button',cls,text);
  b.type = 'button';
  b.title = title;
  b.setAttribute('aria-label',title);
  b.onclick = run;
  return b;
}

export function initBookmarks({state,go,changed,revision,menu,exportList,ready}) {
  const box = document.getElementById('outline-list');
  const undone = [], redone = [], folded = new Set();
  let query = '', local = false, dragged = null, version = 0;
  const entries = () => state.bookmarks;
  function reset() {
    version++;
    undone.length = redone.length = 0;
    folded.clear();
    dragged = null;
    box.ondrop = box.ondragover = null;
    query = '';
    local = false;
  }
  function publish(rows, focus = -1) {
    version++;
    state.bookmarks = rows;
    folded.clear();
    query = '';
    local = false;
    changed();
    render();
    box.hidden = false;
    if (focus >= 0) {
      const target = box.querySelector('[data-index="' + focus + '"] .bm-jump');
      target?.focus({preventScroll:true});
      target?.scrollIntoView({block:'nearest'});
    }
  }
  function commit(rows,focus) {
    undone.push(entries());
    if (undone.length > 30) undone.shift();
    redone.length = 0;
    publish(rows,focus);
  }
  function replay(back) {
    const stack = back ? undone : redone;
    if (!stack.length) return;
    (back ? redone : undone).push(entries());
    publish(stack.pop());
    box.querySelector(back ? '.bm-redo' : '.bm-undo')?.focus({preventScroll:true});
  }
  function guard() {
    const rev = revision(), stamp = version;
    return () => {
      const ok = rev === revision() && version === stamp;
      if (!ok) toast('文档或目录已变化，请重新操作。','warn');
      return ok;
    };
  }
  async function add(page) {
    if (!ready()) return;
    const valid = guard();
    if (entries().length >= 10000) return toast('目录最多支持 10000 条书签。','warn');
    const v = await dialog({title:'添加书签',sub:'指向第 ' + (page+1) + ' 页',value:'第 ' + (page+1) + ' 页',multiline:false});
    if (v == null || !valid()) return;
    if (!v.trim()) return toast('书签标题不能为空。','warn');
    const list = entries().slice();
    const index = list.findIndex(b => !b.depth && b.page > page);
    const at = index < 0 ? list.length : index;
    list.splice(at,0,{title:v.trim(),page,depth:0});
    commit(list,at);
    toast('已添加书签','ok');
  }
  async function edit(i,field) {
    const valid = guard(), row = entries()[i];
    const page = field === 'page';
    const value = await dialog({title:page ? '修改目标页' : '重命名书签',multiline:false,
      sub:page ? '输入 1–' + state.pages.length + ' 之间的页码' : '指向第 ' + (row.page+1) + ' 页',
      value:page ? String(row.page+1) : row.title});
    if (value == null || !valid()) return;
    const text = value.trim();
    if (!text) return toast('输入不能为空。','warn');
    if (page && (!/^\d+$/.test(text) || +text < 1 || +text > state.pages.length)) return toast('目标页无效，书签未修改。','warn');
    const result = page ? +text-1 : text;
    if (result === row[field]) return;
    const list = entries().slice();
    list[i] = {...row,[field]:result};
    commit(list,i);
  }
  function move(fn) {
    try {
      const {rows,index} = fn();
      commit(rows,index);
    } catch (e) { toast(e.message,'warn'); }
  }
  function remove(i) {
    commit(removeEntry(entries(),i),Math.min(i,entries().length-2));
    if (!entries().length) box.querySelector('.bm-undo')?.focus();
    toast('已删除书签，可在目录中撤销。','ok');
  }
  function actions(i,x,y) {
    const item = entries()[i], valid = guard();
    const actions = [
      ['重命名',() => edit(i,'title')],['修改目标页',() => edit(i,'page')],
      ['在目标页加书签',() => add(item.page)],
      ['复制标题',async () => {
        try { await navigator.clipboard.writeText(item.title); toast('已复制书签标题','ok'); }
        catch { toast('无法复制，请检查剪贴板权限。','warn'); }
      }],
      ...[['上移','up'],['下移','down'],['降一级','in'],['升一级','out']].map(([text,action]) =>
        [text,() => move(() => moveBranch(entries(),i,action))]),
      ['跳转并关闭目录',() => { box.hidden = true; void go(item.page); }],
      ['删除书签',() => remove(i),true]
    ];
    menu(actions.map(([text,run,danger]) => ({text,danger,run:() => valid() && run()})),x,y);
  }

  function importList() {
    if (!ready()) return;
    const valid = guard(), count = state.pages.length;
    const modal = el('dialog','bm-import');
    modal.setAttribute('aria-labelledby','bm-heading');
    modal.innerHTML = '<header><h2 id="bm-heading">导入目录</h2><button type="button" aria-label="关闭" class="bm-close">×</button></header>' +
      '<div class="bm-import-body"><div class="bm-source"><div class="bm-line"><label for="bm-text">目录内容</label><button id="bm-open">打开文件</button>' +
      '<input type="file" accept=".txt,.md,.csv" hidden></div>' +
      '<textarea id="bm-text" placeholder="第一章  绪论 1&#10;  1.1 研究背景 2&#10;第二章  方法 3" spellcheck="false"></textarea>' +
      '<small>每行写标题和页码，用两个空格缩进一级。也可导入本站导出的 Markdown 或 CSV。</small></div>' +
      '<div class="bm-result"><div class="bm-line"><strong>导入预览</strong><span id="bm-count"></span></div>' +
      '<div class="bm-preview" tabindex="0" aria-label="预览目录"></div></div></div>' +
      '<div class="bm-options"><label>导入方式 <select id="bm-mode"><option value="append">追加到末尾</option><option value="replace">替换现有目录</option></select></label>' +
      '<label>页码偏移 <input id="bm-offset" type="number" step="1" value="0"></label></div>' +
      '<p id="bm-status" role="status"></p><footer><button class="bm-cancel">取消</button><button id="bm-apply" disabled>导入书签</button></footer>';
    const q = selector => modal.querySelector(selector);
    const field = q('#bm-text'), offset = q('#bm-offset'), mode = q('#bm-mode');
    const apply = q('#bm-apply'), status = q('#bm-status'), preview = q('.bm-preview');
    const file = q('input[type=file]');
    let rows = [], pending = 0;
    function error(message) {
      rows = [];
      preview.replaceChildren();
      status.textContent = message;
      status.className = 'bm-error';
      q('#bm-count').textContent = '';
      apply.disabled = true;
    }
    function update() {
      if (!field.value.trim()) {
        error('');
        preview.textContent = '输入后会在这里显示书签层级和目标页。';
        return;
      }
      try {
        rows = parseBookmarks(field.value,count,offset.valueAsNumber);
        const fragment = document.createDocumentFragment();
        for (const row of rows.slice(0,200)) {
          const item = el('div','bm-line');
          item.style.paddingLeft = row.depth*14 + 'px';
          item.append(el('span','',row.title),el('b','',String(row.page+1)));
          fragment.append(item);
        }
        if (rows.length > 200) fragment.append(el('small','','预览仅显示前 200 条，导入包含全部。'));
        preview.replaceChildren(fragment);
        q('#bm-count').textContent = rows.length + ' 条';
        const total = mode.value === 'append' ? entries().length + rows.length : rows.length;
        if (total > 10000) return error('合计超过 10000 条，请减少条数或切换为替换模式。');
        status.textContent = '文档共 ' + count + ' 页，导入后共 ' + total + ' 条书签。' +
          (mode.value === 'replace' ? '将替换原有 ' + entries().length + ' 条。' : '');
        status.className = '';
        apply.disabled = false;
      } catch (e) { error(e.message); }
    }
    field.oninput = () => { pending++; update(); };
    mode.onchange = offset.oninput = update;
    q('#bm-open').onclick = () => file.click();
    file.onchange = async () => {
      const f = file.files[0];
      if (!f) return;
      file.value = '';
      const id = ++pending;
      field.value = '';
      error('');
      if (f.size > 2*1024*1024) return error('目录文件请控制在 2 MB 以内。');
      try {
        const text = await f.text();
        if (id !== pending || !modal.open) return;
        field.value = text;
        update();
      } catch { if (id === pending) error('文件读取失败，请检查文件后重试。'); }
    };
    modal.onkeydown = e => e.stopPropagation();
    modal.onclose = () => modal.remove();
    q('.bm-close').onclick = q('.bm-cancel').onclick = () => modal.close();
    apply.onclick = () => {
      update();
      if (!rows.length) return;
      modal.close();
      if (!valid()) return;
      const before = mode.value === 'append' ? entries() : [];
      commit([...before,...rows],before.length);
      toast('已导入 ' + rows.length + ' 条书签，可在目录中撤销。','ok');
    };
    document.body.append(modal);
    update();
    modal.showModal();
    field.focus();
  }

  function render() {
    const list = entries(), top = box.scrollTop;
    const tools = el('div','bm-tools');
    const search = el('input','ol-q');
    search.type = 'search';
    search.placeholder = '搜索书签';
    search.setAttribute('aria-label','搜索书签');
    search.value = query;
    const label = el('label','ol-curonly'), check = el('input');
    check.type = 'checkbox';
    check.checked = local;
    check.dataset.page = state.cur;
    label.append(check,'本页');
    const controls = el('div','bm-line');
    controls.append(search,label);
    const bar = el('div','bm-line');
    const exp = button('导出','导出全部书签',e => { e.stopPropagation(); exportList(e.currentTarget); });
    exp.disabled = !list.length;
    bar.append(button('＋书签','添加当前页书签',() => add(state.cur),'bm-add'),button('导入','导入目录',importList),exp);
    const info = el('div','bm-line bm-info'), tally = el('span');
    const back = button('↶','撤销目录修改',() => replay(true),'bm-undo');
    const next = button('↷','重做目录修改',() => replay(false),'bm-redo');
    back.disabled = !undone.length;
    next.disabled = !redone.length;
    info.append(tally,back,next);
    tools.append(controls,bar,info);
    const results = el('div','bm-results');
    box.replaceChildren(tools,results);
    function draw() {
      const frag = document.createDocumentFragment();
      const needle = query.trim().toLowerCase();
      const filtered = needle || local;
      let shown = 0;
      for (let cursor=0; cursor<list.length; cursor++) {
        // Event handlers must keep the parent index even when skipping a folded branch.
        const i = cursor, bm = list[i], depth = bm.depth || 0;
        if ((local && bm.page !== state.cur) || !bm.title.toLowerCase().includes(needle)) continue;
        shown++;
        const row = el('div','ol-item');
        row.dataset.index = i;
        row.dataset.page = bm.page;
        row.dataset.bm = '1';
        row.classList.toggle('cur',bm.page === state.cur);
        if (bm.page === state.cur) row.setAttribute('aria-current','page');
        row.style.setProperty('--level',depth);
        const parent = (list[i+1]?.depth || 0) > depth;
        const collapsed = parent && !filtered && folded.has(i);
        if (parent && !filtered) {
          const fold = button(collapsed ? '›' : '⌄',collapsed ? '展开子书签' : '收起子书签',() => {
            if (collapsed) folded.delete(i); else folded.add(i);
            draw();
            results.querySelector('[data-index="' + i + '"] .bm-fold')?.focus({preventScroll:true});
          },'bm-fold');
          fold.setAttribute('aria-expanded',String(!collapsed));
          row.append(fold);
        } else row.append(el('i','bm-leaf'));
        const jump = button('',bm.title + '，第 ' + (bm.page+1) + ' 页',() => go(bm.page),'bm-jump');
        jump.append(el('span','bm-title',bm.title),el('span','bm-page',String(bm.page+1)));
        const more = button('•••',bm.title + ' 的操作',event => {
          event.stopPropagation();
          const r = event.currentTarget.getBoundingClientRect();
          actions(i,r.left,r.bottom);
        },'bm-more');
        row.append(jump,more);
        row.oncontextmenu = e => { e.preventDefault(); e.stopPropagation(); actions(i,e.clientX,e.clientY); };
        row.draggable = !filtered;
        row.ondragstart = e => {
          if (filtered) { e.preventDefault(); return; }
          dragged = i;
          e.dataTransfer.setData('text/plain','bm:'+i);
          e.dataTransfer.effectAllowed = 'move';
          row.classList.add('ol-dragging');
        };
        row.ondragend = clearDrag;
        row.ondragleave = e => { if (!row.contains(e.relatedTarget)) delete row.dataset.drop; };
        const placement = e => {
          const r = row.getBoundingClientRect();
          const y = (e.clientY-r.top)/r.height;
          return y < .3 ? 'before' : y > .7 ? 'after' : 'child';
        };
        row.ondragover = e => {
          if (dragged == null) return;
          e.preventDefault();
          row.dataset.drop = placement(e);
        };
        row.ondrop = e => {
          if (dragged == null) return;
          e.preventDefault(); e.stopPropagation();
          const from = dragged, mode = placement(e);
          clearDrag();
          if (from !== i) move(() => relocate(list,from,i,mode));
        };
        frag.append(row);
        if (collapsed) cursor = branchEnd(list,i)-1;
      }
      tally.textContent = filtered ? shown + ' / ' + list.length + ' 条' : '共 ' + list.length + ' 条';
      if (!shown) {
        const message = !list.length ? '暂无书签，可添加当前页或导入目录。' : needle ? '没有匹配的书签。' : '第 ' + (state.cur+1) + ' 页没有书签。';
        const empty = el('div','bm-empty',message);
        if (list.length) empty.append(button('显示全部','显示全部书签',() => {
          query = ''; local = false; folded.clear(); render();
        }));
        frag.append(empty);
      }
      results.replaceChildren(frag);
    }
    function clearDrag() {
      dragged = null;
      for (const row of results.querySelectorAll('.ol-dragging,[data-drop]')) {
        row.classList.remove('ol-dragging');
        delete row.dataset.drop;
      }
    }
    box.ondragover = e => { if (dragged != null) e.preventDefault(); };
    box.ondrop = e => {
      if (dragged == null) return;
      e.preventDefault();
      const from = dragged;
      clearDrag();
      move(() => relocate(list,from,-1,'last'));
    };
    check.onchange = () => { local = check.checked; check.dataset.page = state.cur; draw(); };
    search.oninput = () => { query = search.value; draw(); box.scrollTop = 0; };
    search.onkeydown = e => {
      if (e.isComposing) return;
      if (e.key === 'Enter') { e.preventDefault(); results.querySelector('.bm-jump')?.click(); }
      if (e.key === 'Escape' && query) { e.preventDefault(); search.value = query = ''; draw(); }
    };
    draw();
    box.scrollTop = top;
  }

  box.addEventListener('keydown', e => {
    if (e.target.tagName === 'INPUT' && e.target.type !== 'checkbox') return;
    const key = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && (key === 'z' || key === 'y')) {
      e.preventDefault(); replay(key === 'z' && !e.shiftKey); return;
    }
    if (e.target.closest('button') && !e.ctrlKey && !e.metaKey && !e.altKey && (key === ' ' || key === 'enter')) {
      e.stopPropagation();
      return;
    }
    if (key === 'backspace' || key === 'delete') e.preventDefault();
    if (!e.target.closest('.ol-item') || e.altKey || e.ctrlKey || e.metaKey) return;
    const i = Number(e.target.closest('.ol-item').dataset.index);
    if (e.key === 'Delete') {
      if (!e.repeat) remove(i);
      return;
    }
    if (e.key === 'F2') { e.preventDefault(); void edit(i,'title'); }
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      const btns = [...box.querySelectorAll('.bm-jump')];
      const at = btns.indexOf(e.target.closest('.ol-item').querySelector('.bm-jump'));
      btns[at + (e.key === 'ArrowUp' ? -1 : 1)]?.focus();
    }
  });
  return {render,reset,add,importList,commit,guard};
}
