// Recent entries are source PDFs, not editable draft snapshots.
export function formatSize(bytes) {
  return bytes < 1048576 ? Math.ceil(bytes / 1024) + ' KB' : (bytes / 1048576).toFixed(1) + ' MB';
}

export function formatTime(timestamp) {
  const d = new Date(timestamp);
  const pad = n => String(n).padStart(2, '0');
  return d.getMonth() + 1 + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

export function initLibrary({store, open, confirm, toast}) {
  const get = id => document.getElementById(id);
  const desk = get('desk');
  const box = get('eh-recent');
  const search = get('library-search');
  const order = get('library-order');
  const mode = get('library-select');
  const merge = get('library-merge');
  const clear = get('library-clear');
  let items = [];
  let selection = null; // insertion order, independent of filtering and sorting
  let generation = 0;

  async function refresh() {
    const id = ++generation;
    try {
      const entries = await store.listRecent();
      if (id !== generation) return;
      items = entries;
      selection = null;
      search.value = '';
      draw();
    } catch {
      if (id !== generation) return;
      items = [];
      draw();
      box.hidden = false;
      box.textContent = '无法读取最近文件。请检查浏览器的本机存储设置。';
    }
  }

  async function openEntries(ids) {
    if (desk.hasAttribute('aria-busy')) return;
    desk.setAttribute('aria-busy', 'true');
    try {
      const files = await Promise.all(ids.map(async id => {
        const record = await store.getRecent(id, true);
        if (!record) throw new Error('记录已失效，请重新选择原文件。');
        return record;
      }));
      if (await open(files, false, files.length === 1) && files.length > 1) {
        get('tab-page').click();
        toast('已按选择顺序合并 ' + files.length + ' 份原件，核对后即可下载。', 'ok');
      }
    } catch (e) {
      toast(e.message || '打开失败，请重新选择文件。', 'err');
      await refresh();
    } finally {
      desk.removeAttribute('aria-busy');
    }
  }

  async function remove(item) {
    const title = item ? '移除最近文件？' : '清空全部最近文件？';
    const detail = item ? '移除「' + item.name + '」的本机副本。' : '将移除全部本机副本，包括筛选隐藏的文件。';
    if (!await confirm(title, detail + '不会删除硬盘原件、当前文档或草稿。')) return;
    try {
      if (item) await store.removeRecent(item.id);
      else await store.clearRecent();
      await refresh();
      (items.length ? search : get('recent-title')).focus();
    } catch { toast('移除失败，请检查浏览器的本机存储设置。', 'err'); }
  }

  function draw(focus) {
    const query = search.value.trim().toLowerCase();
    const visible = items.filter(item => item.name.toLowerCase().includes(query));
    if (order.value === 'name') visible.sort((a,b) => a.name.localeCompare(b.name, 'zh-CN', {numeric:true}));
    if (order.value === 'size') visible.sort((a,b) => b.size - a.size);
    box.replaceChildren();
    box.hidden = get('library-controls').hidden = !items.length;
    get('library-info').textContent = items.length ?
      (query ? visible.length + ' / ' : '') + items.length + ' 份 · ' +
      formatSize(items.reduce((n,item) => n + item.size, 0)) : '';
    mode.hidden = items.length < 2;
    mode.setAttribute('aria-pressed', String(!!selection));
    mode.textContent = selection ? '取消选择' : '选择合并';
    clear.hidden = !!selection;
    merge.hidden = !selection;
    merge.disabled = !selection || selection.length < 2;
    merge.textContent = '合并 ' + (selection?.length || 0) + ' 份';
    get('library-hint').hidden = !selection;
    if (!visible.length && items.length) {
      const empty = document.createElement('p');
      empty.textContent = '没有匹配的最近文件。换个文件名试试。';
      box.append(empty);
    }
    for (const item of visible) {
      const entry = document.createElement('div');
      entry.className = 'library-entry';
      const row = document.createElement('button');
      row.className = 'desk-row';
      row.title = item.name + ' · ' + formatSize(item.size) + ' · ' + formatTime(item.at);
      row.innerHTML = '<span><i>PDF</i></span><span></span><span></span><span></span>';
      row.children[0].append(item.name);
      row.children[1].textContent = formatSize(item.size);
      row.children[2].textContent = formatTime(item.at);
      entry.append(row);
      if (selection) {
        const index = selection.indexOf(item.id);
        row.setAttribute('aria-pressed', String(index >= 0));
        row.children[3].textContent = index < 0 ? '选择' : '第 ' + (index + 1) + ' 份';
        row.onclick = () => {
          if (index < 0) selection.push(item.id);
          else selection.splice(index,1);
          draw(item.id);
        };
      } else {
        row.children[3].textContent = '打开';
        row.onclick = () => openEntries([item.id]);
        const del = document.createElement('button');
        del.className = 'library-delete';
        del.title = '从最近文件移除';
        del.setAttribute('aria-label','移除 ' + item.name);
        del.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7"/></svg>';
        del.onclick = () => remove(item);
        entry.append(del);
      }
      box.append(entry);
      if (item.id === focus) row.focus({preventScroll:true});
    }
  }

  mode.onclick = () => { selection = selection ? null : []; draw(); };
  merge.onclick = () => openEntries([...selection]);
  clear.onclick = () => remove();
  search.oninput = order.onchange = () => draw();
  return {
    refresh,
    escape() {
      if (search.value) { search.value = ''; draw(); search.focus(); return true; }
      if (selection) { selection = null; draw(); mode.focus(); return true; }
      return false;
    }
  };
}
