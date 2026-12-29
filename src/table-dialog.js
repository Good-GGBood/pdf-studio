import markup from './table-dialog.html?raw';
import './table-dialog.css';
import { checkedPages } from './export-scope.js';
import { asDelimited, selectTables, tableFile } from './table-export.js';
import { baseName, download, toast } from './util.js';

function node(tag, text) {
  const el = document.createElement(tag);
  el.textContent = text;
  return el;
}

export function openTableDialog({format, count, current, selected, name, valid, extract}) {
  if (document.querySelector('.table-dialog')) return;
  const dlg = document.createElement('dialog');
  dlg.className = 'table-dialog';
  dlg.setAttribute('aria-labelledby','tx-heading');
  dlg.innerHTML = markup;
  const get = id => dlg.querySelector('#tx-'+id);
  const [pages,rows,cols,output,save,copy,all,merge,header] =
    ['pages','rows','cols','format','save','copy','all','merge','header'].map(get);
  const list = get('list'), data = get('data'), status = get('status');
  const pager = dlg.querySelector('.tx-pager');
  const batch = 30;
  let items = [], result = [], index = 0, start = 0, job = 0, timer;
  let scanning = false, writing = false, scanned = '', noTables = '', scanError = '';
  const message = (text, error=false) => {
    status.textContent = text;
    status.classList.toggle('tx-error',error);
  };
  function preview(empty) {
    data.replaceChildren();
    data.scrollTop = data.scrollLeft = 0;
    const t = result[index];
    copy.disabled = !t || writing;
    get('title').textContent = t ? t.name || '第 ' + t.page + ' 页 · 表 ' + t.number : '数据预览';
    get('size').textContent = t ? t.rows.length + ' 行 × ' + t.rows[0].length + ' 列' : '';
    pager.hidden = !t || t.rows.length <= batch;
    for (const [i,b] of [...list.querySelectorAll('button')].entries()) {
      b.setAttribute('aria-pressed',String(!!t && (t.name ? items[i].selected : items[i].page===t.page && items[i].number===t.number)));
    }
    if (!t) {
      data.append(node('p',empty || '勾选一张表格即可预览。'));
      return;
    }
    const table = node('table','');
    table.setAttribute('aria-label',get('title').textContent);
    const end = Math.min(start+batch,t.rows.length);
    const head = header.checked && t.hasFirst!==false;
    if (head) {
      const tr = table.createTHead().insertRow();
      t.rows[0].forEach(v=>tr.append(node('th',v)));
    }
    const body = table.createTBody();
    for (let i=Math.max(start,head?1:0);i<end;i++) {
      const tr = body.insertRow();
      for (const cell of t.rows[i]) {
        const td = node('td',cell);
        if (/^[+-]?\d+(\.\d+)?$/.test(cell) && String(cell).length <= 28) td.className = 'tx-numeric';
        tr.append(td);
      }
    }
    data.append(table);
    pager.querySelector('span').textContent = '第 ' + (start+1) + '–' + end + ' 行，共 ' + t.rows.length + ' 行';
    get('prev').disabled = !start;
    get('next').disabled = end===t.rows.length;
  }

  function options() {
    return {
      format:output.value, rows:rows.value, cols:cols.value, separator:get('sep').value,
      merge:merge.checked && !merge.disabled, header:header.checked,
      source:get('source').checked, text:get('number').value==='text'
    };
  }
  function update(focus) {
    const chosen = items.filter(t=>t.selected);
    const xlsx = output.value === 'xlsx', zip = output.value === 'zip';
    const previous = focus || result[index];
    start = 0;
    result = [];
    get('count').textContent = chosen.length + ' / ' + items.length;
    all.disabled = !items.length;
    all.indeterminate = !!chosen.length && chosen.length < items.length;
    all.checked = !!items.length && chosen.length===items.length;
    get('type').hidden = !xlsx;
    get('delimiter').hidden = xlsx;
    merge.disabled = zip || !header.checked || chosen.length<2;
    merge.parentElement.hidden = zip;
    if (merge.disabled) merge.checked = false;
    get('source').parentElement.hidden = xlsx || merge.checked;
    get('header').parentElement.hidden = zip;
    header.disabled = false;
    save.textContent = '下载 ' + (xlsx ? 'Excel' : zip ? 'ZIP' : 'CSV');
    save.disabled = true;
    get('summary').textContent = '';
    let prompt = scanning ? '正在读取文字层…' : noTables;
    if (!scanning && items.length) {
      try {
        const opt = options();
        result = selectTables(chosen,opt);
        header.disabled = result[0].hasFirst === false;
        index = Math.max(0,result.findIndex(t=>t.page===previous?.page && t.number===previous?.number));
        const total = result.reduce((n,t)=>n+t.rows.length,0);
        get('summary').textContent = (opt.merge ? '已合并为 1 张表' : '已选 ' + chosen.length + ' 张表') + ' · ' + total + ' 行';
        if (header.disabled && xlsx) message('未选择原表首行，导出时不会冻结首行或添加筛选。');
        else if (opt.merge) message('合并后仅保留一行表头，并在前两列记录原页码和表号。');
        else if (xlsx) message(opt.text ? '所有单元格均按文本保存。' : '每表一个工作表。前导零和超过 15 位的长编号按文本保留。');
        else message('公式样式的内容按文本导出。含长编号或前导零时，建议使用 Excel 格式。');
        save.disabled = writing;
      } catch (e) {
        prompt = '请检查下方的导出设置。';
        message(e.message,true);
      }
    } else if (scanError) message(scanError,true);
    else message(noTables ? '请修改页码范围，或使用含文字层的 PDF。' : '');
    preview(prompt);
  }
  function showList() {
    const frag = document.createDocumentFragment();
    for (const t of items) {
      const label = '第 ' + t.page + ' 页 · 表 ' + t.number;
      const row = node('div',''), b = node('button',label), check = document.createElement('input');
      check.type = 'checkbox';
      check.checked = t.selected;
      check.setAttribute('aria-label','导出'+label);
      b.append(node('small',t.rows.length+' 行 × '+t.rows[0].length+' 列'));
      check.onchange = () => { t.selected = check.checked; update(t.selected ? t : null); };
      b.onclick = () => {
        if (!t.selected) check.checked = t.selected = true;
        update(t);
      };
      row.append(check,b);
      frag.append(row);
    }
    list.replaceChildren(frag);
  }
  function scan(delay=0) {
    clearTimeout(timer);
    const id = ++job;
    items = [];
    noTables = scanError = '';
    scanned = pages.value;
    pages.setAttribute('aria-invalid','false');
    scanning = true;
    showList();
    update();
    let picked;
    try { picked = checkedPages(scanned,count,'表格页码'); }
    catch (e) {
      pages.setAttribute('aria-invalid','true');
      scanning = false;
      noTables = '请输入有效页码。';
      scanError = e.message;
      get('scan').textContent = '';
      update();
      return;
    }
    get('scan').textContent = '待识别 ' + picked.length + ' 页';
    timer = setTimeout(async () => {
      const found = [];
      let done = 0;
      try {
        for (const i of picked) {
          if (id!==job || !dlg.open) return;
          if (!valid()) throw new Error('文档已变化，请关闭后重新提取。');
          get('scan').textContent = '识别中 ' + (done+1) + ' / ' + picked.length + ' 页';
          const tables = await extract(i);
          tables.forEach((t,n)=>found.push({page:i+1,number:n+1,rows:t.rows,selected:true}));
          if (++done % 5 === 0) await new Promise(resolve=>setTimeout(resolve,0));
        }
        if (id!==job || !dlg.open) return;
        if (!valid()) throw new Error('文档已变化，请关闭后重新提取。');
        items = found;
        if (!items.length) noTables = '未找到连续 3 行以上的对齐数据。扫描件请先做 OCR。';
        get('scan').textContent = done+' 页 · '+items.length+' 张表';
        scanning = false;
        showList();
        update();
      } catch (e) {
        if (id!==job || !dlg.open) return;
        scanning = false;
        noTables = '无法完成识别。';
        scanError = e.message;
        get('scan').textContent = '';
        update();
      }
    },delay);
  }
  all.onchange = () => {
    items.forEach(t=>{t.selected=all.checked;});
    for (const box of list.querySelectorAll('input')) box.checked=all.checked;
    update();
  };
  get('prev').onclick = () => { start-=batch; preview(); };
  get('next').onclick = () => { start+=batch; preview(); };
  get('reset').onclick = () => { rows.value=cols.value=''; update(); };
  pages.oninput = () => scan(300);
  pages.onkeydown = e => { if (e.key==='Enter' && !e.isComposing) { e.preventDefault(); scan(); } };
  for (const b of dlg.querySelectorAll('[data-pick]')) {
    b.disabled = b.dataset.pick==='picked' && !selected.length;
    b.onclick = () => {
      pages.value = b.dataset.pick==='picked' ? selected.map(i=>i+1).join(',') : b.dataset.pick==='current' ? String(current+1) : '';
      scan();
    };
  }
  for (const el of [rows,cols]) el.oninput = () => update();
  for (const el of [output,header,merge,get('number'),get('source'),get('sep')]) el.onchange = () => update();
  copy.onclick = async () => {
    if (!result[index]) return;
    if (!valid()) return message('文档已变化，请关闭后重新提取。',true);
    try {
      await navigator.clipboard.writeText(asDelimited(result[index],'\t').replace(/\r\n$/,''));
      message('已复制此表的全部行，可粘贴到 Excel。');
    } catch { message('无法写入剪贴板，请允许访问或下载文件。',true); }
  };
  save.onclick = async () => {
    if (scanned !== pages.value) return scan();
    update();
    if (!result.length || writing) return;
    writing = true;
    const opt = options(), id = job;
    if (header.disabled) opt.header = false;
    save.disabled = true;
    dlg.querySelector('.tx-body').inert = true;
    save.textContent = '正在生成…';
    try {
      const blob = await tableFile(result,opt);
      if (!dlg.open || id!==job) return;
      if (!valid()) throw new Error('文档已变化，请关闭后重新提取。');
      download(blob,baseName(name,'-表格.'+opt.format));
      dlg.close();
      toast('已导出 ' + result.length + ' 张表格','ok');
    } catch (e) { message(e.message,true); }
    finally {
      writing = false;
      dlg.querySelector('.tx-body').inert = false;
      save.disabled = false;
      save.textContent = '重新下载';
    }
  };
  dlg.onkeydown = e => e.stopPropagation();
  dlg.onclose = () => { clearTimeout(timer); job++; dlg.remove(); };
  dlg.querySelector('.tx-close').onclick = dlg.querySelector('.tx-cancel').onclick = () => dlg.close();
  document.body.append(dlg);
  output.value = format;
  if (count > 50) pages.value = String(current+1);
  dlg.showModal();
  pages.focus();
  scan();
}
