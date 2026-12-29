// Keep the current editor mounted: returning to the desk must not discard undo history.
export function initDesk({ store, save, library, toast, hasDocument, choose, open, reveal }) {
  const get = id => document.getElementById(id);
  const desk = get('desk');
  const resume = get('desk-resume');
  const marker = get('empty-hint');
  const doc = get('doc-name');
  const name = document.querySelector('.current-file');
  const back = get('desk-back');
  const syncName = () => {
    name.textContent = doc.textContent;
    name.title = doc.textContent;
    resume.querySelector('strong').textContent = doc.textContent;
  };
  syncName();
  new MutationObserver(syncName).observe(doc, { childList:true, characterData:true, subtree:true });

  function syncView() {
    const home = !marker.hidden;
    desk.hidden = !home;
    get('ribbon').inert = home;
    document.querySelector('#app main').inert = home;
    if (home) {
      get('toast').classList.remove('show');
      resume.hidden = !hasDocument();
      desk.scrollTop = 0;
      void library.refresh();
    }
  }
  new MutationObserver(syncView).observe(marker, { attributes:true, attributeFilter:['hidden'] });
  syncView();
  resume.querySelector('button').addEventListener('click', () => {
    marker.hidden = true;
    requestAnimationFrame(() => back.focus());
  });
  back.addEventListener('click', async () => {
    back.disabled = true;
    try {
      if (hasDocument()) {
        if (!await save()) throw new Error('未能保存当前草稿，请先下载 PDF。');
        await store.backupDraft();
        get('btn-previous-draft').hidden = false;
      }
      document.body.classList.remove('mobile-sidebar-open', 'office-settings-open');
      marker.hidden = false;
      requestAnimationFrame(() => resume.querySelector('button').focus());
    } catch (e) { toast(e.message || '无法备份草稿，请先下载 PDF。', 'err'); }
    finally { back.disabled = false; }
  });

  let busy = false;
  for (const button of desk.querySelectorAll('[data-start]')) {
    const command = button.dataset.start;
    button.addEventListener('click', () => {
      if (busy) return;
      choose(command === 'merge', async files => {
        if (busy) return;
        busy = true;
        back.disabled = true;
        desk.setAttribute('aria-busy', 'true');
        try {
          if (!await open(files)) return;
          if (command === 'merge') {
            get('tab-page').click();
            toast(files.length > 1 ? '请核对页面顺序，下载即可保存合并结果。' : '可在「开始」中继续合并其他 PDF。');
          } else {
            // Expose the command, don't auto-run a conversion or compression.
            reveal(get(command));
            toast('已定位到「' + button.textContent.trim() + '」，请核对文档后操作。');
          }
        } catch (e) { toast(e.message || '文件打开失败，请重试。', 'err'); }
        finally { busy = false; back.disabled = false; desk.removeAttribute('aria-busy'); }
      });
    });
  }
  // The original editor has global page/annotation shortcuts. Avoid mutating
  // the document behind the desk when navigating the launcher with a keyboard.
  document.addEventListener('keydown', event => {
    if (desk.hidden || !get('dialog').hidden || !get('help-mask').hidden) return;
    if (busy || desk.hasAttribute('aria-busy')) { event.stopPropagation(); return; }
    if (event.key === 'Escape' && !event.isComposing && library.escape()) {
      event.preventDefault(); event.stopPropagation(); return;
    }
    if (event.isComposing || (event.target.matches('input,select') && event.key !== 'Escape')) {
      event.stopPropagation(); return;
    }
    if (event.key === 'Escape' && hasDocument()) resume.querySelector('button').click();
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'o') {
      event.preventDefault();
      get('btn-open').click();
    }
    if (event.key === 'F1' || event.key === '?' ||
        (event.shiftKey && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'd')) return;
    event.stopPropagation();
  }, true);
}
