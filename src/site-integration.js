import { initWorkspaceNavigation } from './workspace-nav.js';
import { putTransfer, readTransfer, acknowledgeTransfer } from './pdf-transfer.js';

export async function initSiteIntegration({ openFiles, hasDocument, exportPdf, saveDraft, store, restoreDraft, restoreDefault, notify }) {
  document.querySelectorAll('[data-welcome]').forEach(button => button.addEventListener('click', () => document.getElementById(button.dataset.welcome)?.click()));
  const quickExport = document.getElementById('btn-quick-export');
  quickExport.addEventListener('click', () => document.getElementById('btn-export').click());
  const count = document.getElementById('page-count');
  const sourceExport = document.getElementById('btn-export');
  const updateAvailability = () => {
    quickExport.disabled = !Number(count.textContent) || sourceExport.disabled;
    quickExport.setAttribute('aria-busy', String(sourceExport.disabled && Number(count.textContent) > 0));
  };
  new MutationObserver(updateAvailability).observe(sourceExport, { attributes:true, attributeFilter:['disabled'] });
  new MutationObserver(updateAvailability).observe(count, {childList:true,subtree:true,characterData:true});
  updateAvailability();
  initWorkspaceNavigation();
  const mobilePages = document.getElementById('btn-mobile-side');
  mobilePages.addEventListener('click', () => document.getElementById('btn-side').click());
  const updateMobilePages = () => mobilePages.setAttribute('aria-expanded', String(document.body.classList.contains('mobile-sidebar-open')));
  new MutationObserver(updateMobilePages).observe(document.body, {attributes:true,attributeFilter:['class']});
  document.addEventListener('click', event => {
    if (!document.body.classList.contains('mobile-sidebar-open')) return;
    // Filtering, folding or undo can replace the clicked element before this
    // event bubbles. Use the original path, including the sidebar's dialogs.
    const inside = event.composedPath().some(node => node.matches?.(
      'aside.panel.left, #btn-mobile-side, .workspace-menu, #thumb-menu, .bm-import, #dialog'
    ));
    if (!inside) document.body.classList.remove('mobile-sidebar-open');
  });
  const menu = document.querySelector('.workspace-menu');
  document.addEventListener('click', event => { if (!menu.contains(event.target)) menu.open = false; });
  menu.querySelectorAll('button').forEach(button => button.addEventListener('click', () => {menu.open=false;}));
  async function backupCurrent() {
    if (hasDocument() && !await saveDraft()) throw new Error('当前草稿尚未保存，请稍后重试或先下载。');
    return store.backupDraft();
  }
  const send = document.getElementById('btn-original-editor');
  send.addEventListener('click', async () => {
    if (send.disabled) return;
    send.disabled = true;
    const label = send.textContent;
    send.textContent = '正在准备文档…';
    try {
      const { bytes, name } = await exportPdf();
      if (!await saveDraft()) throw new Error('草稿尚未保存，请稍后重试。');
      const token = await putTransfer({ bytes, name, source: 'studio', target: 'edit' });
      location.assign(`/tools/edit-my-pdf/?transfer=${encodeURIComponent(token)}`);
    } catch (error) { notify(error.message || '无法中转文档，请先下载 PDF。', 'err'); }
    finally { send.disabled = false; send.textContent = label; }
  });

  const previous = document.getElementById('btn-previous-draft');
  previous.hidden = !await store.loadPreviousDraft().catch(() => null);
  previous.addEventListener('click', async () => {
    previous.disabled = true;
    try {
      const backup = await store.loadPreviousDraft();
      if (!backup) throw new Error('没有可恢复的上一个草稿。');
      if (hasDocument() && !await saveDraft()) throw new Error('当前草稿尚未保存，请稍后再试。');
      await store.backupDraft();
      if (!await restoreDraft(backup)) throw new Error('备份没有可恢复的页面。');
      if (!await saveDraft()) throw new Error('已恢复文档，但本机保存失败，请及时下载。');
      notify('已恢复上一个工作台草稿。', 'ok');
    } catch (error) { notify(error.message, 'err'); }
    finally { previous.disabled = false; }
  });

  document.getElementById('btn-demo').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const response = await fetch(`${import.meta.env.BASE_URL}samples/demo.pdf`);
      if (!response.ok) throw new Error('示例加载失败，请重试。');
      await backupCurrent();
      const bytes = await response.arrayBuffer();
      if (!await openFiles([new File([bytes], 'PDF工作台示例.pdf', { type: 'application/pdf' })], false, false)) return;
      if (!await saveDraft()) throw new Error('示例已打开，但本机存储不可用。请及时下载。');
      previous.hidden = !await store.loadPreviousDraft().catch(() => null);
    } catch (error) { notify(error.message, 'err'); }
    finally { button.disabled = false; }
  });

  const url = new URL(location.href);
  const token = url.searchParams.get('transfer');
  if (token) {
    let received = false;
    try {
      const incoming = await readTransfer(token, 'studio');
      if (!incoming) throw new Error('中转文档已过期或已接收，请从原编辑器重新发送。');
      await backupCurrent();
      const imported = await openFiles([new File([incoming.bytes], incoming.name, { type: 'application/pdf' })]);
      received = !!imported;
      if (!imported || !await saveDraft()) throw new Error('文档尚未完整保存，中转记录已保留，请重试。');
      await acknowledgeTransfer(token, 'studio');
      url.searchParams.delete('transfer'); history.replaceState(null, '', url);
      previous.hidden = !await store.loadPreviousDraft().catch(() => null);
      notify('已接收原文编辑器中的 PDF，可继续处理。', 'ok');
      return;
    } catch (error) {
      notify(error.message, 'err');
      // Never replace a newly received document with the old draft after a storage failure.
      if (received) return;
    }
  }
  await restoreDefault();
}
