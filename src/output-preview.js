import * as V from './viewer.js';
import style from './output-preview.css?inline';

// Only fixed markup is written here. Names and page labels are plain text.
// Keep the exact PDF snapshot so downloading the preview never rebuilds it.
export function openOutputPreview(dark) {
  const win = window.open('', '_blank');
  if (!win) throw new Error('请允许本站打开预览窗口后重试。');
  const doc = win.document;
  doc.open();
  doc.write('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"><title>输出预览 · PDF Studio</title>' +
    '<style>' + style + '</style></head><body data-mode="fit"><header>' +
    '<div class="title"><b>输出预览</b><span id="proof-meta" role="status">正在生成 PDF…</span></div>' +
    '<div id="proof-pages" hidden><button aria-label="上一页" id="prev">‹</button>' +
    '<input id="number" type="number" min="1" aria-label="预览页码" value="1"><span id="total"></span>' +
    '<button aria-label="下一页" id="next">›</button></div>' +
    '<div id="proof-modes" hidden><button data-mode="fit" aria-pressed="true">适宽</button>' +
    '<button data-mode="two" aria-pressed="false">双栏</button><button data-mode="one" aria-pressed="false">100%</button></div>' +
    '<div class="actions"><button id="proof-print" disabled>打印</button>' +
    '<a id="proof-save" hidden>下载 PDF</a></div></header><main aria-busy="true"></main></body></html>');
  doc.close();
  doc.body.classList.toggle('dark', dark);
  const el = id => doc.getElementById(id);
  const meta = el('proof-meta'), main = doc.querySelector('main'), print = el('proof-print');
  const slots = [], pending = new Map(), visible = new Set();
  let pdf, observer, url, stopped = false, printing = false, running = false;
  const closed = () => stopped || win.closed;
  function stop() {
    if (stopped) return;
    stopped = true;
    observer?.disconnect();
    if (url) URL.revokeObjectURL(url);
    if (pdf) void V.disposeDocument(pdf);
    visible.clear();
    slots.length = 0;
  }
  win.addEventListener('pagehide', stop, { once:true });

  async function draw(i) {
    const slot = slots[i];
    if (closed() || slot.querySelector('canvas')) return;
    if (pending.has(i)) return pending.get(i);
    const work = (async () => {
      const page = await pdf.getPage(i + 1);
      if (closed()) return;
      // PDF.js registers embedded fonts in the editor document, not the
      // popup. Paint there first and only then adopt the finished bitmap.
      const cv = document.createElement('canvas');
      const natural = page.getViewport({ scale:1 });
      // Bound bitmap dimensions even for unusually large PDF pages.
      const scale = Math.min(2, 5000 / Math.max(natural.width,natural.height),
        Math.sqrt(6000000 / (natural.width * natural.height)));
      await V.renderPage(page, cv, scale, page.rotate, 1);
      if (closed() || (!visible.has(i) && !printing)) return;
      cv.removeAttribute('style');
      slot.prepend(cv);
      slot.classList.remove('failed');
    })();
    pending.set(i,work);
    try { await work; } finally { pending.delete(i); }
  }
  async function pump() {
    if (running || printing) return;
    running = true;
    try {
      while (!closed() && !printing) {
        const i = [...visible].find(n => !slots[n].querySelector('canvas') && !slots[n].classList.contains('failed'));
        if (i == null) return;
        try { await draw(i); } catch {
          if (!closed()) slots[i].classList.add('failed');
        }
      }
    } finally { running = false; }
  }
  function releaseOffscreen() {
    slots.forEach((slot,i) => {
      if (!visible.has(i)) slot.querySelector('canvas')?.remove();
    });
    void pump();
  }
  async function printAll() {
    if (printing || print.disabled || closed()) return;
    printing = true;
    print.disabled = true;
    const prior = meta.textContent;
    try {
      for (let i = 0; i < slots.length; i++) {
        meta.textContent = '准备打印 ' + (i+1) + ' / ' + slots.length;
        await draw(i);
        if (closed()) return;
      }
      win.focus();
      win.print();
      if (!closed()) meta.textContent = prior;
    } catch {
      if (!closed()) meta.textContent = '准备打印失败，请下载 PDF 后打印。';
    } finally {
      printing = false;
      if (!closed()) { print.disabled = false; releaseOffscreen(); }
    }
  }
  print.onclick = printAll;
  win.addEventListener('keydown', e => {
    if (!e.ctrlKey && !e.metaKey) return;
    if (e.key.toLowerCase() === 's') {
      e.preventDefault();
      if (!el('proof-save').hidden) el('proof-save').click();
    } else if (e.key.toLowerCase() === 'p') {
      e.preventDefault();
      void printAll();
    }
  });
  function jump(n) {
    const page = Math.max(1, Math.min(slots.length, Math.round(n) || 1));
    el('number').value = page;
    slots[page-1]?.scrollIntoView({ block:'start' });
  }
  el('prev').onclick = () => jump(+el('number').value-1);
  el('next').onclick = () => jump(+el('number').value+1);
  el('number').onchange = () => jump(+el('number').value);
  el('number').onkeydown = e => { if (e.key === 'Enter') jump(+e.target.value); };
  const modes = [...doc.querySelectorAll('button[data-mode]')];
  for (const b of modes) b.onclick = () => {
    doc.body.dataset.mode = b.dataset.mode;
    modes.forEach(other => other.setAttribute('aria-pressed',String(other === b)));
    jump(+el('number').value);
  };

  return {
    closed,
    close() { stop(); if (!win.closed) win.close(); },
    async show(bytes, name, labels, autoPrint) {
      if (closed()) return;
      doc.title = name + ' · 输出预览';
      doc.querySelector('.title b').textContent = name;
      url = URL.createObjectURL(new Blob([bytes],{type:'application/pdf'}));
      const save = el('proof-save');
      save.href = url;
      save.download = name;
      save.hidden = false;
      meta.textContent = '正在读取成品…';
      pdf = await V.openDocument(bytes);
      if (closed()) { await V.disposeDocument(pdf); return; }
      const number = el('number');
      number.max = pdf.numPages;
      el('total').textContent = '/ ' + pdf.numPages;
      let queued = false;
      win.addEventListener('scroll', () => {
        if (queued) return;
        queued = true;
        win.requestAnimationFrame(() => {
          queued = false;
          if (closed() || doc.activeElement === number) return;
          const first = [...visible].sort((a,b) => a-b)
            .find(i => slots[i].getBoundingClientRect().bottom > doc.querySelector('header').offsetHeight + 24);
          if (first != null) number.value = first + 1;
        });
      }, {passive:true});
      observer = new win.IntersectionObserver(entries => {
        for (const entry of entries) {
          const i = +entry.target.dataset.index;
          if (entry.isIntersecting) visible.add(i);
          else {
            visible.delete(i);
            if (!printing) entry.target.querySelector('canvas')?.remove();
          }
        }
        void pump();
      }, { rootMargin:'640px 0px' });
      const sizes = new Map();
      for (let i=0; i<pdf.numPages; i++) {
        if (closed()) return;
        const page = await pdf.getPage(i+1);
        if (closed()) return;
        const {width, height} = page.getViewport({scale:1});
        const dims = width.toFixed(2) + 'pt ' + height.toFixed(2) + 'pt';
        if (!sizes.has(dims)) sizes.set(dims, 'sheet' + sizes.size);
        const slot = doc.createElement('section');
        slot.className = 'pg';
        slot.dataset.index = i;
        slot.style.page = sizes.get(dims);
        slot.style.aspectRatio = width + ' / ' + height;
        slot.style.setProperty('--width', width * 96/72 + 'px');
        const tag = doc.createElement('span');
        tag.textContent = (i+1) + ' / ' + pdf.numPages + ' · ' +
          Math.round(width * 25.4/72) + ' × ' + Math.round(height * 25.4/72) + ' mm' +
          (labels[i] ? ' · ' + labels[i] : '');
        slot.append(tag);
        slots.push(slot);
        main.append(slot);
        observer.observe(slot);
      }
      const sheet = doc.createElement('style');
      sheet.textContent = [...sizes].map(([dims, key]) => '@page ' + key + '{size:' + dims + ';margin:0}').join('\n');
      doc.head.append(sheet);
      meta.textContent = pdf.numPages + ' 页 · ' + (bytes.length / 1024).toFixed(0) + ' KB' +
        (sizes.size > 1 ? ' · 混合纸张' : '');
      el('proof-pages').hidden = el('proof-modes').hidden = print.disabled = false;
      main.removeAttribute('aria-busy');
      if (autoPrint) await printAll();
    }
  };
}
