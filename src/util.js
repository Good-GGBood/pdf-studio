export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

let toastTimer = null;
export function toast(msg, kind = '') {
  const el = $('#toast');
  el.textContent = msg;
  el.className = `toast show ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = 'toast'; }, 2600);
}

export function download(bytes, filename) {
  const blob = bytes instanceof Blob ? bytes : new Blob([bytes], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

export function baseName(name, ext = '.pdf') {
  return (name || 'document').replace(/\.[^.]+$/, '') + ext;
}

export function bytesToDataUrl(bytes, mime = 'application/pdf') {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result);
    fr.onerror = reject;
    fr.readAsDataURL(new Blob([bytes], { type: mime }));
  });
}

/** 解析 "1-3,5" 这种页码范围，返回 0 基索引数组与错误说明。
 *  除 "1-3,5" 外还认这几种写法：odd / 奇数页、even / 偶数页、
 *  last3 / 末3 / 最后3（最后 N 页）、first2 / 前2（前 N 页）、-3（= 最后 3 页）。
 *  没认出来的片段收进 error，调用方可以据此提示，而不是静默返回空。 */
export function parseRangeEx(text, total) {
  const t = (text || '').trim();
  if (!t) return { idxs: [...Array(total).keys()], error: '' };
  const out = new Set();
  const bad = [];
  const span = (a, b) => {
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) out.add(i - 1);
  };
  for (const raw of t.split(/[,，、\s]+/)) {
    if (!raw) continue;
    const part = raw.toLowerCase();
    if (part === 'odd' || part === '奇' || part === '奇数' || part === '奇数页') {
      for (let i = 1; i <= total; i += 2) out.add(i - 1);
      continue;
    }
    if (part === 'even' || part === '偶' || part === '偶数' || part === '偶数页') {
      for (let i = 2; i <= total; i += 2) out.add(i - 1);
      continue;
    }
    const mTail = part.match(/^(?:last|末|最后)(\d+)$/);
    if (mTail) {
      const n = Math.min(total, +mTail[1]);
      if (n > 0) span(total - n + 1, total);
      continue;
    }
    const mHead = part.match(/^(?:first|前)(\d+)$/);
    if (mHead) {
      const n = Math.min(total, +mHead[1]);
      if (n > 0) span(1, n);
      continue;
    }
    const mNeg = part.match(/^-(\d+)$/);
    if (mNeg) {
      const n = Math.min(total, +mNeg[1]);
      if (n > 0) span(total - n + 1, total);
      continue;
    }
    const m = part.match(/^(\d+)\s*[-~]\s*(\d+)$/);
    if (m) {
      const a = clamp(+m[1], 1, total), b = clamp(+m[2], 1, total);
      span(a, b);
    } else if (/^\d+$/.test(part)) {
      const n = +part;
      if (n >= 1 && n <= total) out.add(n - 1);
    } else {
      bad.push(raw);
    }
  }
  return { idxs: [...out].sort((a, b) => a - b), error: bad.length ? `看不懂「${bad.join('、')}」` : '' };
}

/** 解析 "1-3,5" 这种页码范围，返回 0 基索引数组 */
export function parseRange(text, total) {
  return parseRangeEx(text, total).idxs;
}

/** 把 0 基索引数组压回 "1-3,5" 的写法，最多列 max 段。 */
export function rangeBrief(idxs, max = 6) {
  const list = [...idxs].sort((a, b) => a - b);
  if (!list.length) return '无';
  const parts = [];
  let a = list[0], b = list[0];
  for (let k = 1; k <= list.length; k++) {
    const cur = list[k];
    if (cur === b + 1) { b = cur; continue; }
    parts.push(a === b ? String(a + 1) : `${a + 1}-${b + 1}`);
    a = cur; b = cur;
  }
  return parts.length > max ? parts.slice(0, max).join(',') + '…' : parts.join(',');
}

/**
 * 把 pdf.js 的一行行文字按起始 x 还原缩进，最多 8 级。
 * rows: [{ x0, text, size }]，返回去掉行尾空白后的字符串数组（空行保留为空串）。
 */
export function indentText(rows, maxPad = 8, unit = 1) {
  let baseX = Infinity;
  for (const r of rows || []) if (r && r.text && r.text.trim()) baseX = Math.min(baseX, r.x0);
  if (!Number.isFinite(baseX)) baseX = 0;
  const out = [];
  for (const r of rows || []) {
    if (!r) continue;
    // raw：已经排好的一整行（表格按 | 分格那种），原样输出、不参与缩进计算
    if (r.raw !== undefined) { out.push(String(r.raw)); continue; }
    const t = String(r.text || '').replace(/\s+$/, '');
    if (!t.trim()) { out.push(''); continue; }
    const step = Math.max(2, (r.size || 10) * 0.5);
    const pad = Math.max(0, Math.min(maxPad, Math.round((r.x0 - baseX) / step)));
    out.push(' '.repeat(pad * Math.max(0, unit)) + t.trim());
  }
  while (out.length && !out[out.length - 1]) out.pop();
  return out;
}

export function dialog({ title, sub = '', value = '', multiline = true, password = false, confirm = false, validate = null }) {
  return new Promise(resolve => {
    const dlg = $('#dialog');
    if (!dlg.hidden) { resolve(confirm ? false : null); return; }
    const previous = document.activeElement;
    const input = $(password ? '#dialog-password' : '#dialog-input');
    const ok = $('#dialog-ok'), cancel = $('#dialog-cancel');
    $('#dialog-title').textContent = title;
    $('#dialog-sub').textContent = sub;
    $('#dialog-input').hidden = confirm || password;
    $('#dialog-password').hidden = !password;
    if (!password) input.rows = multiline ? 3 : 1;
    input.value = value;
    dlg.hidden = false;
    const controls = confirm ? [cancel,ok] : [input,cancel,ok];

    function clearValidation() {
      input.removeAttribute('aria-invalid');
      $('#dialog-sub').textContent = sub;
    }
    if (validate) input.addEventListener('input', clearValidation);
    function finish(accepted) {
      if (accepted && validate) {
        const error = validate(input.value);
        if (error) {
          $('#dialog-sub').textContent = error;
          input.setAttribute('aria-invalid','true');
          input.focus();
          input.select();
          return;
        }
      }
      input.removeEventListener('input', clearValidation);
      input.removeAttribute('aria-invalid');
      const result = confirm ? accepted : accepted ? input.value : null;
      input.value = '';
      dlg.hidden = true;
      ok.onclick = cancel.onclick = null;
      window.removeEventListener('keydown', keydown, true);
      if (previous?.isConnected) previous.focus({preventScroll:true});
      resolve(result);
    }
    function keydown(e) {
      // Keep viewer/annotation shortcuts from firing behind the modal.
      e.stopPropagation();
      if (e.isComposing) return;
      if (e.key === 'Escape') { e.preventDefault(); finish(false); }
      else if (e.key === 'Tab') {
        e.preventDefault();
        const i = controls.indexOf(document.activeElement);
        controls[(i + (e.shiftKey ? -1 : 1) + controls.length) % controls.length].focus();
      } else if (e.key === 'Enter' && e.target === input && (!multiline || e.ctrlKey || e.metaKey)) {
        e.preventDefault(); finish(true);
      }
    }
    ok.onclick = () => finish(true);
    cancel.onclick = () => finish(false);
    window.addEventListener('keydown', keydown, true);
    if (confirm) cancel.focus();
    else { input.focus(); input.select(); }
  });
}

export function confirmDialog(title, sub = '') {
  return dialog({ title, sub, confirm:true });
}
